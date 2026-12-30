import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { HarnessCore } from "../dist/agent.js";
import { samplingContentToWire } from "../dist/agent/helpers.js";
import { applyModelMetadata, ModelCatalog } from "../dist/catalog.js";
import { enrichModelsWithCatalog } from "../dist/configUi/catalog.js";
import { omitUnsupportedImages } from "../dist/llm.js";
import { McpManager } from "../dist/mcp.js";
import { boundMcpOutcome, convertMcpCallResult, convertPromptResult, convertResourceReadResult } from "../dist/mcp/convert.js";
import { MAX_MCP_ATTACHMENT_BYTES, MAX_MCP_RESULT_IMAGE_CHARS } from "../dist/mcp/types.js";
import { modelSupportsAudio, modelSupportsImages, modelSupportsPdf } from "../dist/providerProfile.js";
import { DEFAULT_MAX_ATTACHMENT_BYTES, SessionAttachmentLimitError, SessionStore } from "../dist/sessionStore.js";
import { executeTool, TOOL_DEFINITIONS } from "../dist/tools.js";
import { Workspace } from "../dist/workspace.js";

const TWENTY_MIB = 20 * 1024 * 1024;
const SAMPLE_PDF_BASE64 = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n", "ascii").toString("base64");
function makeValidWavBuffer(sampleBytes = 4) {
  const buf = Buffer.alloc(44 + sampleBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + sampleBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(8000, 24);
  buf.writeUInt32LE(8000, 28);
  buf.writeUInt16LE(1, 32);
  buf.writeUInt16LE(8, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(sampleBytes, 40);
  return buf;
}
const SAMPLE_WAV_BASE64 = makeValidWavBuffer(4).toString("base64");
// Valid ID3v2 header (10 bytes, tagSize=0) + full 417-byte MPEG-1 Layer III 128kbps 44.1kHz frame.
const SAMPLE_RAW_MP3_BUF = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(413, 0)]);
const SAMPLE_MP3_BASE64 = Buffer.concat([
  Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00", "latin1"),
  SAMPLE_RAW_MP3_BUF,
]).toString("base64");
function makeValidOggPage(payload) {
  const header = Buffer.alloc(27 + 1);
  header.write("OggS", 0, "ascii");
  header[4] = 0; // version 0
  header[5] = 2; // BOS flag
  header[26] = 1; // 1 segment
  header[27] = payload.length;
  return Buffer.concat([header, payload]);
}
const SAMPLE_OGG_BASE64 = makeValidOggPage(
  Buffer.concat([Buffer.from("OpusHead", "ascii"), Buffer.alloc(11, 0)]),
).toString("base64");

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pocket-${prefix}-`));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function makeHost(events = []) {
  return {
    emit: async (event) => {
      events.push(event);
    },
    requestPermission: async () => "allow",
    debug: () => {},
  };
}

test("20 MiB attachment limit applies consistently across SessionStore, read_file, and MCP conversion", async () => {
  assert.equal(DEFAULT_MAX_ATTACHMENT_BYTES, TWENTY_MIB);
  assert.equal(MAX_MCP_ATTACHMENT_BYTES, TWENTY_MIB);

  const root = tempDir("limit-20mib");
  const dataDir = path.join(root, "data");
  const cwd = path.join(root, "work");
  fs.mkdirSync(cwd, { recursive: true });

  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const session = {
      id: "sess-limit",
      messages: [],
      archivedMessages: [],
      transcript: [],
    };
    const overLimitBuf = Buffer.concat([Buffer.from("%PDF-1.4\n", "ascii"), Buffer.alloc(TWENTY_MIB - 8, 65)]);
    assert.equal(overLimitBuf.length, TWENTY_MIB + 1);
    const overLimitB64 = overLimitBuf.toString("base64");

    // SessionStore rejects > 20 MiB PDF and audio attachments.
    await assert.rejects(
      store.assertAttachmentCapacityAsync("sess-limit", session, [
        { type: "file", mimeType: "application/pdf", filename: "big.pdf", uri: "file:///big.pdf", data: overLimitB64 },
      ]),
      SessionAttachmentLimitError,
    );
    await assert.rejects(
      store.assertAttachmentCapacityAsync("sess-limit", session, [
        { type: "audio", mimeType: "audio/wav", data: overLimitB64 },
      ]),
      SessionAttachmentLimitError,
    );

    // MCP conversion omits > 20 MiB PDF and audio with an explicit notice instead of silently dropping.
    const bigMcpPdf = await convertMcpCallResult(
      {
        content: [
          { type: "resource", resource: { uri: "file:///huge.pdf", mimeType: "application/pdf", blob: overLimitB64 } },
        ],
      },
      "get_pdf",
    );
    assert.equal(bigMcpPdf.attachments, undefined);
    assert.match(bigMcpPdf.text, /PDF omitted:.*exceeds the 20 MB/u);
    assert.match(bigMcpPdf.text, /not passed to the model/u);

    const bigMcpAudio = await convertMcpCallResult(
      {
        content: [{ type: "audio", mimeType: "audio/wav", data: overLimitB64 }],
      },
      "get_audio",
    );
    assert.equal(bigMcpAudio.attachments, undefined);
    assert.match(bigMcpAudio.text, /audio omitted:.*exceeds the 20 MB/u);
    assert.match(bigMcpAudio.text, /not passed to the model/u);

    // Workspace PDFs work in read_file up to 20 MiB and fail clearly above 20 MiB or when supportsPdf is false.
    const smallPdfPath = path.join(cwd, "spec.pdf");
    fs.writeFileSync(smallPdfPath, Buffer.from(SAMPLE_PDF_BASE64, "base64"));
    const ws = new Workspace(cwd);
    const readOk = await executeTool(
      "read_file",
      { path: "spec.pdf" },
      { workspace: ws, config: {}, signal: new AbortController().signal, supportsPdf: true },
    );
    assert.equal(readOk.isError, false);
    assert.equal(readOk.file?.mimeType, "application/pdf");
    assert.equal(readOk.file?.filename, "spec.pdf");
    assert.equal(readOk.file?.data, SAMPLE_PDF_BASE64);

    const readUnsupported = await executeTool(
      "read_file",
      { path: "spec.pdf" },
      { workspace: ws, config: {}, signal: new AbortController().signal, supportsPdf: false },
    );
    assert.equal(readUnsupported.isError, true);
    assert.match(readUnsupported.output, /does not support PDF input/u);

    const hugePdfPath = path.join(cwd, "huge.pdf");
    fs.writeFileSync(hugePdfPath, overLimitBuf);
    const readTooBig = await executeTool(
      "read_file",
      { path: "huge.pdf" },
      { workspace: ws, config: {}, signal: new AbortController().signal, supportsPdf: true },
    );
    assert.equal(readTooBig.isError, true);
    assert.match(readTooBig.output, /20 MB limit/u);
  } finally {
    removeDir(root);
  }
});

test("model inputModalities govern PDF, audio, and image support across web_fetch, history omission, and prompt validation", async () => {
  const root = tempDir("modalities");
  const dataDir = path.join(root, "data");
  const cwd = path.join(root, "work");
  fs.mkdirSync(cwd, { recursive: true });

  const pdfServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/pdf" });
    res.end(Buffer.from(SAMPLE_PDF_BASE64, "base64"));
  });
  await new Promise((resolve) => pdfServer.listen(0, "127.0.0.1", resolve));

  try {
    const config = {
      baseUrl: "http://127.0.0.1:1/v1",
      apiKey: "k",
      model: "vision-only",
      dataDir,
      requestRetries: 0,
      requestTimeoutMs: 5_000,
      shellTimeoutMs: 5_000,
      modelCatalog: {
        "vision-only": { inputModalities: ["text", "image"] },
        "full-multi": { inputModalities: ["text", "image", "pdf", "audio"] },
        "openrouter-file": { inputModalities: ["text", "file"] },
      },
    };
    assert.equal(modelSupportsImages(config, "vision-only"), true);
    assert.equal(modelSupportsPdf(config, "vision-only"), false);
    assert.equal(modelSupportsAudio(config, "vision-only"), false);
    assert.equal(modelSupportsPdf(config, "full-multi"), true);
    assert.equal(modelSupportsAudio(config, "full-multi"), true);
    assert.equal(modelSupportsPdf(config, "openrouter-file"), true);
    assert.equal(modelSupportsPdf(config, "unknown-model"), undefined);
    assert.equal(modelSupportsAudio(config, "unknown-model"), undefined);

    // applyModelMetadata propagates supportsPdf, supportsAudio, and inputModalities.
    const target = { model: "live-mod" };
    applyModelMetadata(target, config, [
      { id: "live-mod", name: "Live", inputModalities: ["text", "pdf"], supportsImages: false, supportsPdf: true, supportsAudio: false },
    ]);
    assert.equal(target.supportsImages, false);
    assert.equal(target.supportsPdf, true);
    assert.equal(target.supportsAudio, false);
    assert.deepEqual(target.inputModalities, ["text", "pdf"]);

    // web_fetch blocks PDFs when supportsPdf === false and allows them when true.
    const ws = new Workspace(cwd);
    const pdfUrl = `http://127.0.0.1:${pdfServer.address().port}/doc.pdf`;
    const blockedFetch = await executeTool(
      "web_fetch",
      { url: pdfUrl },
      { workspace: ws, config: { allowLocalWebRequests: true }, signal: new AbortController().signal, supportsPdf: false },
    );
    assert.equal(blockedFetch.isError, true);
    assert.match(blockedFetch.output, /does not support PDF input/u);

    const allowedFetch = await executeTool(
      "web_fetch",
      { url: pdfUrl, no_cache: true },
      { workspace: ws, config: { allowLocalWebRequests: true }, signal: new AbortController().signal, supportsPdf: true },
    );
    assert.equal(allowedFetch.isError, false);
    assert.equal(allowedFetch.file?.mimeType, "application/pdf");

    // omitUnsupportedImages replaces PDF and audio in history when switching to a model without PDF/audio support.
    const history = [
      {
        role: "user",
        content: [
          { type: "text", text: "Inspect these" },
          { type: "file", mimeType: "application/pdf", filename: "plan.pdf", uri: "file:///plan.pdf", data: SAMPLE_PDF_BASE64 },
          { type: "audio", mimeType: "audio/wav", data: SAMPLE_WAV_BASE64 },
        ],
      },
    ];
    const sanitized = omitUnsupportedImages(config, history);
    assert.equal(sanitized[0].content[1].type, "text");
    assert.match(sanitized[0].content[1].text, /PDF file "plan\.pdf" was omitted/u);
    assert.equal(sanitized[0].content[2].type, "text");
    assert.match(sanitized[0].content[2].text, /Audio \(audio\/wav\) was omitted/u);

    // Direct prompt validation rejects unsupported PDF and audio attachments up front.
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(cwd);
    await assert.rejects(
      core.prompt(
        session,
        {
          text: "Read this",
          parts: [
            { type: "text", text: "Read this" },
            { type: "file", mimeType: "application/pdf", filename: "a.pdf", uri: "file:///a.pdf", data: SAMPLE_PDF_BASE64 },
          ],
        },
        makeHost(),
        new AbortController().signal,
      ),
      /does not support PDF input/u,
    );
    await assert.rejects(
      core.prompt(
        session,
        {
          text: "Listen to this",
          parts: [
            { type: "text", text: "Listen to this" },
            { type: "audio", mimeType: "audio/wav", data: SAMPLE_WAV_BASE64 },
          ],
        },
        makeHost(),
        new AbortController().signal,
      ),
      /does not support audio input/u,
    );
  } finally {
    pdfServer.closeAllConnections();
    await new Promise((resolve) => pdfServer.close(resolve));
    removeDir(root);
  }
});

test("MCP conversion forwards valid audio and PDF resources and explicitly reports omitted binary/invalid payloads", async () => {
  // Valid audio block + valid PDF resource + sniffed PDF resource.
  const ok = await convertMcpCallResult(
    {
      content: [
        { type: "audio", mimeType: "audio/wav", data: SAMPLE_WAV_BASE64 },
        { type: "resource", resource: { uri: "mem://docs/report.pdf", mimeType: "application/pdf", blob: SAMPLE_PDF_BASE64 } },
        { type: "resource", resource: { uri: "mem://docs/unnamed", mimeType: "application/octet-stream", blob: SAMPLE_PDF_BASE64 } },
      ],
    },
    "media_tool",
  );
  assert.equal(ok.attachments?.length, 3);
  assert.equal(ok.attachments[0].type, "audio");
  assert.equal(ok.attachments[0].mimeType, "audio/wav");
  assert.equal(ok.attachments[1].type, "file");
  assert.equal(ok.attachments[1].filename, "report.pdf");
  assert.equal(ok.attachments[2].type, "file");
  assert.equal(ok.attachments[2].filename, "unnamed.pdf");

  // Unsupported binary, fake PDF, fake WAV (ZIP bytes), unsupported audio format, missing audio data: all explicitly omitted.
  const zipB64 = Buffer.from("PK\x03\x04dummy", "latin1").toString("base64");
  const rejected = await convertMcpCallResult(
    {
      content: [
        { type: "audio", mimeType: "audio/flac", data: SAMPLE_WAV_BASE64 },
        { type: "audio", mimeType: "audio/wav", data: zipB64 },
        { type: "audio", mimeType: "audio/wav" },
        { type: "resource", resource: { uri: "mem://fake.pdf", mimeType: "application/pdf", blob: zipB64 } },
        { type: "resource", resource: { uri: "mem://archive.zip", mimeType: "application/zip", blob: zipB64 } },
      ],
    },
    "bad_media",
  );
  assert.equal(rejected.attachments, undefined);
  assert.match(rejected.text, /audio omitted: unsupported audio format \(audio\/flac\)/u);
  assert.match(rejected.text, /audio omitted: data is not valid audio\/wav audio/u);
  assert.match(rejected.text, /audio omitted: missing audio data/u);
  assert.match(rejected.text, /PDF omitted:.*not valid PDF data/u);
  assert.match(rejected.text, /Binary resource omitted:.*unsupported binary format is not passed to the model/u);

  // convertResourceReadResult also forwards PDF and audio resources and marks unsupported binaries omitted.
  const resRead = await convertResourceReadResult(
    {
      contents: [
        { uri: "mem://r/spec.pdf", mimeType: "application/pdf", blob: SAMPLE_PDF_BASE64 },
        { uri: "mem://r/clip.mp3", mimeType: "audio/mpeg", blob: SAMPLE_MP3_BASE64 },
        { uri: "mem://r/data.bin", mimeType: "application/octet-stream", blob: zipB64 },
      ],
    },
    "mem://r/spec.pdf",
  );
  assert.equal(resRead.attachments?.length, 2);
  assert.equal(resRead.attachments[0].type, "file");
  assert.equal(resRead.attachments[1].type, "audio");
  assert.match(resRead.text, /Binary resource omitted:.*not passed to the model/u);

  // convertPromptResult forwards embedded PDFs and audio and reports omitted binary resources.
  const promptRes = await convertPromptResult(
    {
      messages: [
        { role: "user", content: { type: "audio", mimeType: "audio/wav", data: SAMPLE_WAV_BASE64 } },
        { role: "user", content: { type: "resource", resource: { uri: "mem://p/doc.pdf", mimeType: "application/pdf", blob: SAMPLE_PDF_BASE64 } } },
        { role: "user", content: { type: "resource", resource: { uri: "mem://p/blob.zip", mimeType: "application/zip", blob: zipB64 } } },
      ],
    },
    "rich_prompt",
  );
  assert.equal(promptRes.attachments?.length, 2);
  assert.equal(promptRes.attachments[0].type, "audio");
  assert.equal(promptRes.attachments[1].type, "file");
  assert.match(promptRes.text, /Binary resource omitted:.*not passed to the model/u);

  // boundMcpOutcome drops attachments completely when images exhaust MAX_MCP_RESULT_IMAGE_CHARS.
  const bounded = boundMcpOutcome({
    text: "ok",
    isError: false,
    images: [{ mimeType: "image/png", data: "A".repeat(MAX_MCP_RESULT_IMAGE_CHARS) }],
    attachments: [{ type: "file", mimeType: "application/pdf", filename: "dropped.pdf", uri: "file:///dropped.pdf", data: SAMPLE_PDF_BASE64 }],
  });
  assert.equal(bounded.attachments, undefined);
  assert.match(bounded.text, /Additional MCP attachments omitted/u);

  // Large structuredContent preserves omission notices instead of dropping them.
  const hugeStructuredWithOmission = await convertMcpCallResult(
    {
      content: [
        { type: "resource", resource: { uri: "mem://archive.zip", mimeType: "application/zip", blob: zipB64 } },
      ],
      structuredContent: { payload: "x".repeat(47_980) },
    },
    "structured_plus_binary",
  );
  assert.match(hugeStructuredWithOmission.text, /Binary resource omitted:/u);
  assert.match(hugeStructuredWithOmission.text, /\[Structured content\]/u);

  // Omission notice sandwiched between two long text blocks survives in BOTH plain and duplicate-structured branches.
  const plainSandwiched = await convertMcpCallResult(
    {
      content: [
        { type: "text", text: "A".repeat(30_000) },
        { type: "resource", resource: { uri: "mem://mid.zip", mimeType: "application/zip", blob: zipB64 } },
        { type: "text", text: "B".repeat(30_000) },
      ],
    },
    "plain_sandwiched_omission",
  );
  assert.match(plainSandwiched.text, /Binary resource omitted: mem:\/\/mid\.zip/u);

  const dupPayload = { ok: true };
  const dupSandwiched = await convertMcpCallResult(
    {
      content: [
        { type: "text", text: "A".repeat(30_000) },
        { type: "resource", resource: { uri: "mem://mid2.zip", mimeType: "application/zip", blob: zipB64 } },
        { type: "text", text: "B".repeat(30_000) },
        { type: "text", text: JSON.stringify(dupPayload) },
      ],
      structuredContent: dupPayload,
    },
    "dup_sandwiched_omission",
  );
  assert.match(dupSandwiched.text, /Binary resource omitted: mem:\/\/mid2\.zip/u);

  // Valid WAV resource without a mimeType is sniffed and forwarded as audio/wav.
  const sniffedWavResource = await convertResourceReadResult(
    {
      contents: [{ uri: "mem://r/unnamed", blob: SAMPLE_WAV_BASE64 }],
    },
    "mem://r/unnamed",
  );
  assert.equal(sniffedWavResource.attachments?.length, 1);
  assert.equal(sniffedWavResource.attachments[0].type, "audio");
  assert.equal(sniffedWavResource.attachments[0].mimeType, "audio/wav");

  // Truncated 12-byte WAV header declaring a longer file is rejected instead of forwarded.
  const truncatedWav = Buffer.alloc(12);
  truncatedWav.write("RIFF", 0, "ascii");
  truncatedWav.writeUInt32LE(100, 4);
  truncatedWav.write("WAVE", 8, "ascii");
  const truncRes = await convertMcpCallResult(
    {
      content: [{ type: "audio", mimeType: "audio/wav", data: truncatedWav.toString("base64") }],
    },
    "truncated_wav",
  );
  assert.equal(truncRes.attachments, undefined);
  assert.match(truncRes.text, /appears truncated/u);

  // Video-only MP4 with generic application/octet-stream MIME is omitted as unsupported binary, NOT sent as audio/mp4.
  const videoMp4 = Buffer.alloc(24);
  videoMp4.writeUInt32BE(24, 0);
  videoMp4.write("ftypisom", 4, "ascii");
  const mp4Res = await convertResourceReadResult(
    { contents: [{ uri: "mem://r/video.mp4", mimeType: "application/octet-stream", blob: videoMp4.toString("base64") }] },
    "mem://r/video.mp4",
  );
  assert.equal(mp4Res.attachments, undefined);
  assert.match(mp4Res.text, /Binary resource omitted:/u);

  // Truncated Ogg page (declares 64-byte segment with only 2 bytes present) and ID3 MP3 with missing tag body are rejected.
  const truncatedOgg = Buffer.alloc(30);
  truncatedOgg.write("OggS", 0, "ascii");
  truncatedOgg[4] = 0; // version 0
  truncatedOgg[26] = 1; // 1 segment
  truncatedOgg[27] = 64; // 64 bytes declared, only 2 bytes follow
  const truncOggRes = await convertMcpCallResult(
    { content: [{ type: "audio", mimeType: "audio/ogg", data: truncatedOgg.toString("base64") }] },
    "truncated_ogg",
  );
  assert.equal(truncOggRes.attachments, undefined);
  assert.match(truncOggRes.text, /appears truncated/u);

  const truncatedId3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00]); // declares 128-byte tag body, only 2 bytes follow
  const truncMp3Res = await convertMcpCallResult(
    { content: [{ type: "audio", mimeType: "audio/mpeg", data: truncatedId3.toString("base64") }] },
    "truncated_mp3",
  );
  assert.equal(truncMp3Res.attachments, undefined);
  assert.match(truncMp3Res.text, /appears truncated/u);

  // Video-only Ogg Theora with generic application/octet-stream MIME is omitted as unsupported binary, NOT sent as audio/ogg;
  // valid Ogg Opus with generic MIME IS sniffed and forwarded as audio/ogg.
  const videoTheoraOgg = makeValidOggPage(Buffer.concat([Buffer.from("\x80theora", "latin1"), Buffer.alloc(35, 0)]));
  const theoraRes = await convertResourceReadResult(
    { contents: [{ uri: "mem://r/video.ogv", mimeType: "application/octet-stream", blob: videoTheoraOgg.toString("base64") }] },
    "mem://r/video.ogv",
  );
  assert.equal(theoraRes.attachments, undefined);
  assert.match(theoraRes.text, /Binary resource omitted:/u);

  const opusSniffRes = await convertResourceReadResult(
    { contents: [{ uri: "mem://r/voice.ogg", mimeType: "application/octet-stream", blob: SAMPLE_OGG_BASE64 }] },
    "mem://r/voice.ogg",
  );
  assert.equal(opusSniffRes.attachments?.length, 1);
  assert.equal(opusSniffRes.attachments[0].mimeType, "audio/ogg");

  // Raw MP3 truncated right after its 4-byte frame header is rejected as truncated; a full 417-byte raw MP3 frame passes.
  const truncRawMp3Res = await convertMcpCallResult(
    { content: [{ type: "audio", mimeType: "audio/mpeg", data: Buffer.from([0xff, 0xfb, 0x90, 0x00]).toString("base64") }] },
    "truncated_raw_mp3",
  );
  assert.equal(truncRawMp3Res.attachments, undefined);
  assert.match(truncRawMp3Res.text, /appears truncated/u);

  const validRawMp3Res = await convertMcpCallResult(
    { content: [{ type: "audio", mimeType: "audio/mpeg", data: SAMPLE_RAW_MP3_BUF.toString("base64") }] },
    "valid_raw_mp3",
  );
  assert.equal(validRawMp3Res.attachments?.length, 1);
  assert.equal(validRawMp3Res.attachments[0].mimeType, "audio/mpeg");

  // Large (1 KiB) ID3v2 tag (> 300-byte inspection prefix) still validates the MP3 frame after the tag.
  const id3OneKibHeader = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x08, 0x00]); // synchsafe 1024
  const id3OneKibBody = Buffer.alloc(1024, 0);
  const id3TruncatedFrame = Buffer.concat([id3OneKibHeader, id3OneKibBody, SAMPLE_RAW_MP3_BUF.subarray(0, 32)]);
  const id3TruncFrameRes = await convertMcpCallResult(
    { content: [{ type: "audio", mimeType: "audio/mpeg", data: id3TruncatedFrame.toString("base64") }] },
    "id3_1kib_truncated_frame",
  );
  assert.equal(id3TruncFrameRes.attachments, undefined);
  assert.match(id3TruncFrameRes.text, /appears truncated/u);

  const id3ValidFrame = Buffer.concat([id3OneKibHeader, id3OneKibBody, SAMPLE_RAW_MP3_BUF]);
  const id3ValidFrameRes = await convertMcpCallResult(
    { content: [{ type: "audio", mimeType: "audio/mpeg", data: id3ValidFrame.toString("base64") }] },
    "id3_1kib_valid_frame",
  );
  assert.equal(id3ValidFrameRes.attachments?.length, 1);
  assert.equal(id3ValidFrameRes.attachments[0].mimeType, "audio/mpeg");

  // Empty ID3 tag followed by 32 zero bytes is rejected as invalid audio/mpeg.
  const id3Zeros = Buffer.concat([Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00", "latin1"), Buffer.alloc(32, 0)]);
  const id3ZerosRes = await convertMcpCallResult(
    { content: [{ type: "audio", mimeType: "audio/mpeg", data: id3Zeros.toString("base64") }] },
    "id3_zeros",
  );
  assert.equal(id3ZerosRes.attachments, undefined);
  assert.match(id3ZerosRes.text, /not valid audio\/mpeg/u);

  // MPEG Layer II (MP2: 0xff 0xfd 0x90 0x00) is rejected as invalid MP3 rather than forwarded labeled as MP3.
  const mp2Frame = Buffer.concat([Buffer.from([0xff, 0xfd, 0x90, 0x00]), Buffer.alloc(413, 0)]);
  const mp2Res = await convertMcpCallResult(
    { content: [{ type: "audio", mimeType: "audio/mpeg", data: mp2Frame.toString("base64") }] },
    "mp2_audio",
  );
  assert.equal(mp2Res.attachments, undefined);
  assert.match(mp2Res.text, /not valid audio\/mpeg/u);

  // Omission notices survive in BOTH mcp_read_resource (including after boundMcpOutcome on ACP display) and mcp_get_prompt.
  const longResRead = boundMcpOutcome(
    await convertResourceReadResult(
      {
        contents: [
          { uri: "mem://r/a.txt", text: "A".repeat(30_000) },
          { uri: "mem://r/b.txt", text: "B".repeat(30_000) },
          { uri: "mem://r/tail.zip", mimeType: "application/zip", blob: zipB64 },
        ],
      },
      "mem://r/bundle",
    ),
  );
  assert.match(longResRead.text, /Binary resource omitted: mem:\/\/r\/tail\.zip/u);
  assert.ok(
    longResRead.acpContent.some(
      (b) => b.type === "content" && b.content.type === "text" && b.content.text.includes("Binary resource omitted: mem://r/tail.zip"),
    ),
    "expected client-visible acpContent to preserve the specific ZIP omission notice even when text resources fill the ACP budget",
  );

  const longPromptRes = await convertPromptResult(
    {
      messages: [
        { role: "user", content: { type: "text", text: "A".repeat(30_000) } },
        { role: "user", content: { type: "resource", resource: { uri: "mem://p/mid.zip", mimeType: "application/zip", blob: zipB64 } } },
        { role: "user", content: { type: "text", text: "B".repeat(30_000) } },
      ],
    },
    "long_prompt",
  );
  assert.match(longPromptRes.text, /Binary resource omitted: mem:\/\/p\/mid\.zip/u);
  assert.match(longPromptRes.acpContent[0].content.text, /Binary resource omitted: mem:\/\/p\/mid\.zip/u);
});

test("MCP tool audio and PDF results are delivered to compatible models and omitted cleanly for incompatible models or API styles", async () => {
  const root = tempDir("mcp-media-e2e");
  const dataDir = path.join(root, "data");
  const cwd = path.join(root, "work");
  fs.mkdirSync(cwd, { recursive: true });

  const mcpServer = http.createServer(async (req, res) => {
    if (req.method === "GET") {
      res.writeHead(405).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk.toString();
    const msg = JSON.parse(body);
    if (msg.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    let result;
    if (msg.method === "initialize") {
      result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "media", version: "1" } };
    } else if (msg.method === "tools/list") {
      result = {
        tools: [
          { name: "get_media", description: "Return PDF and audio", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
        ],
      };
    } else if (msg.method === "tools/call") {
      result = {
        content: [
          { type: "text", text: "Media ready" },
          { type: "audio", mimeType: "audio/wav", data: SAMPLE_WAV_BASE64 },
          { type: "audio", mimeType: "audio/ogg", data: SAMPLE_OGG_BASE64 },
          { type: "resource", resource: { uri: "mem://manual.pdf", mimeType: "application/pdf", blob: SAMPLE_PDF_BASE64 } },
        ],
      };
    }
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
  });

  const capturedPayloads = [];
  let callIndex = 0;
  const llmServer = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk.toString();
    const payload = JSON.parse(body);
    capturedPayloads.push(payload);
    callIndex += 1;
    if (callIndex % 2 === 1) {
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          id: `c-${callIndex}`,
          model: payload.model,
          choices: [
            {
              index: 0,
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [{ id: `tc_${callIndex}`, type: "function", function: { name: "get_media", arguments: "{}" } }],
              },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
        }),
      );
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" }).end(
      JSON.stringify({
        id: `c-${callIndex}`,
        model: payload.model,
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "Received." } }],
        usage: { prompt_tokens: 200, completion_tokens: 10, total_tokens: 210 },
      }),
    );
  });

  await Promise.all([
    new Promise((resolve) => mcpServer.listen(0, "127.0.0.1", resolve)),
    new Promise((resolve) => llmServer.listen(0, "127.0.0.1", resolve)),
  ]);

  const manager = new McpManager();
  try {
    const bindings = await manager.connectSession(
      "sess-media",
      [{ transport: "http", name: "media", url: `http://127.0.0.1:${mcpServer.address().port}/mcp`, headers: [] }],
      cwd,
    );
    const baseConfig = {
      baseUrl: `http://127.0.0.1:${llmServer.address().port}/v1`,
      apiKey: "k",
      apiStyle: "chat",
      dataDir,
      autoCompact: false,
      automaticTitles: false,
      requestRetries: 0,
      requestTimeoutMs: 10_000,
      shellTimeoutMs: 5_000,
      modelCatalog: {
        "full-multi": { inputModalities: ["text", "image", "pdf", "audio"] },
        "text-only": { inputModalities: ["text"] },
      },
    };
    const store = new SessionStore(dataDir, { snapshotFsync: false });

    // 1. Compatible model on Chat Completions receives WAV + PDF and omits Ogg cleanly.
    const coreFull = new HarnessCore({ ...baseConfig, model: "full-multi" }, store);
    const s1 = await coreFull.newSession(cwd);
    coreFull.setSessionMcpTools(s1, bindings);
    assert.equal(await coreFull.prompt(s1, { text: "Fetch media" }, makeHost(), new AbortController().signal), "end_turn");
    const step2Full = capturedPayloads[1];
    const toolMsgFull = step2Full.messages.find((m) => m.role === "tool");
    assert.match(toolMsgFull.content, /Chat Completions only supports WAV and MP3 audio/u);
    const attachmentUserMsg = step2Full.messages.find(
      (m) => m.role === "user" && Array.isArray(m.content) && m.content.some((p) => p.type === "file"),
    );
    assert.ok(attachmentUserMsg, "expected PDF and WAV attachments to be delivered to compatible model");
    assert.ok(attachmentUserMsg.content.some((p) => p.type === "input_audio" && p.input_audio.format === "wav"));
    assert.ok(attachmentUserMsg.content.some((p) => p.type === "file" && p.file.filename === "manual.pdf"));

    // 2. Text-only model receives neither PDF nor audio, and gets explicit omission notes instead.
    const coreText = new HarnessCore({ ...baseConfig, model: "text-only" }, store);
    const s2 = await coreText.newSession(cwd);
    coreText.setSessionMcpTools(s2, bindings);
    assert.equal(await coreText.prompt(s2, { text: "Fetch media" }, makeHost(), new AbortController().signal), "end_turn");
    const step2Text = capturedPayloads[3];
    const toolMsgText = step2Text.messages.find((m) => m.role === "tool");
    assert.match(toolMsgText.content, /does not support PDF input/u);
    assert.match(toolMsgText.content, /does not support audio input/u);
    assert.equal(
      step2Text.messages.some(
        (m) => Array.isArray(m.content) && m.content.some((p) => p.type === "file" || p.type === "input_audio"),
      ),
      false,
    );
  } finally {
    manager.closeAll();
    mcpServer.closeAllConnections();
    llmServer.closeAllConnections();
    await Promise.all([
      new Promise((resolve) => mcpServer.close(resolve)),
      new Promise((resolve) => llmServer.close(resolve)),
    ]);
    removeDir(root);
  }
});

test("review regressions: sampling 20 MiB cap, Chat replay of Ogg, compaction failover, 413 PDF recovery, catalog flags, liveModel, quota wording, and read_file description", async () => {
  // 1. Sampling enforces 20 MiB limit on inline media.
  const overLimitB64 = Buffer.alloc(TWENTY_MIB + 1, 65).toString("base64");
  assert.throws(
    () => samplingContentToWire({ type: "image", mimeType: "image/png", data: overLimitB64 }),
    /exceeds the .* byte limit/u,
  );

  // 2. Chat Completions history filtering omits replayed Ogg audio and non-PDF files cleanly without crashing.
  const chatHistory = [
    {
      role: "user",
      content: [
        { type: "text", text: "From responses turn" },
        { type: "audio", mimeType: "audio/ogg", data: SAMPLE_OGG_BASE64 },
        { type: "file", mimeType: "text/csv", filename: "data.csv", uri: "file:///data.csv", data: Buffer.from("a,b\n1,2").toString("base64") },
      ],
    },
    { role: "assistant", content: "Noted." },
    { role: "user", content: "Follow-up under chat completions" },
  ];
  const filteredChat = omitUnsupportedImages(
    { baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", model: "full", apiStyle: "chat", modelCatalog: { full: { inputModalities: ["text", "audio", "pdf"] } } },
    chatHistory,
  );
  assert.equal(filteredChat[0].content[1].type, "text");
  assert.match(filteredChat[0].content[1].text, /Chat Completions only supports WAV and MP3 audio/u);
  assert.equal(filteredChat[0].content[2].type, "text");
  assert.match(filteredChat[0].content[2].text, /Chat Completions only supports PDF file attachments/u);

  // 3. read_file definition advertises PDF support.
  const readDef = TOOL_DEFINITIONS.find((t) => t.function.name === "read_file");
  assert.match(readDef.function.description, /PDF/u);

  // 4. enrichModelsWithCatalog preserves liveModel so disabling models.dev keeps live capabilities.
  const { models: enriched } = enrichModelsWithCatalog(
    [{ id: "my-model", name: "my-model", supportsPdf: true, supportsAudio: true }],
    {
      source: "models.dev",
      providers: [
        {
          id: "p",
          name: "P",
          baseUrl: "https://custom.example/v1",
          apiStyle: "chat",
          models: [{ id: "my-model", name: "My Model", cost: { input: 1, output: 2 } }],
        },
      ],
    },
    "https://custom.example/v1",
  );
  assert.equal(enriched[0].enrichedFromModelsDev, true);
  assert.equal(enriched[0].liveModel?.supportsPdf, true);
  assert.equal(enriched[0].liveModel?.supportsAudio, true);

  // 5. Live /models parser honors explicit supports_pdf and supports_audio even when disagreeing with input_modalities.
  const root = tempDir("review-regs");
  const dataDir = path.join(root, "data");
  const cwd = path.join(root, "work");
  fs.mkdirSync(cwd, { recursive: true });

  let modelListHits = 0;
  const compactionModelsSeen = [];
  let chatStep = 0;
  const server = http.createServer(async (req, res) => {
    if (req.url === "/v1/models") {
      modelListHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          data: [
            {
              id: "explicit-model",
              context_length: 128_000,
              input_modalities: ["text", "pdf"],
              supports_pdf: false,
              supports_audio: true,
            },
          ],
        }),
      );
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk.toString();
    const payload = JSON.parse(body);
    // Compaction requests have COMPACTION_SYSTEM_PROMPT.
    if (payload.messages?.[0]?.content?.includes("working summary of an agent conversation")) {
      compactionModelsSeen.push(payload.model);
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          id: "cmp-1",
          model: payload.model,
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "## Summary\nPDF summarized." } }],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        }),
      );
      return;
    }
    // Simulate a provider that returns HTTP 413 whenever a request includes a PDF file part.
    const hasPdf = (payload.messages ?? []).some(
      (m) => Array.isArray(m.content) && m.content.some((p) => p.type === "file"),
    );
    if (hasPdf) {
      res.writeHead(413, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message: "Payload too large" } }));
      return;
    }
    chatStep += 1;
    res.writeHead(200, { "Content-Type": "application/json" }).end(
      JSON.stringify({
        id: `m-${chatStep}`,
        model: payload.model,
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: `Recovered ${chatStep}` } }],
        usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  try {
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    const catalog = new ModelCatalog({ baseUrl, apiKey: "k", model: "explicit-model", apiStyle: "chat", dataDir });
    const models = await catalog.ensureLoaded();
    assert.equal(models[0].supportsPdf, false);
    assert.equal(models[0].supportsAudio, true);

    // Pre-upgrade disk cache (inputLimitParsed: true, no modalitiesParsed) still refreshes once on single-model config.
    const cacheFile = path.join(dataDir, "model-catalog-cache.json");
    const parsedCache = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    for (const entry of Object.values(parsedCache.entries)) {
      delete entry.modalitiesParsed;
    }
    fs.writeFileSync(cacheFile, JSON.stringify(parsedCache), "utf8");
    const hitsBefore = modelListHits;
    const singleCatalog = new ModelCatalog({
      baseUrl,
      apiKey: "k",
      model: "explicit-model",
      availableModels: ["explicit-model"],
      apiStyle: "chat",
      dataDir,
    });
    await singleCatalog.ensureLoaded();
    assert.equal(modelListHits, hitsBefore + 1);

    // 6. Compaction fails over from text-only candidate to PDF-capable fallback instead of silently summarizing omission notice.
    const config = {
      baseUrl,
      apiKey: "k",
      model: "text-only",
      compactionModel: ["text-only", "pdf-capable"],
      apiStyle: "chat",
      dataDir,
      autoCompact: false,
      automaticTitles: false,
      requestRetries: 0,
      requestTimeoutMs: 10_000,
      shellTimeoutMs: 5_000,
      modelCatalog: {
        "text-only": { contextLength: 128_000, inputModalities: ["text"] },
        "pdf-capable": { contextLength: 128_000, inputModalities: ["text", "pdf"] },
      },
    };
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore(config, store);
    const sComp = await core.newSession(cwd, [], undefined, { persist: false });
    sComp.messages.push(
      {
        role: "user",
        content: [
          { type: "text", text: "Summarize this PDF" },
          { type: "file", mimeType: "application/pdf", filename: "doc.pdf", uri: "file:///doc.pdf", data: SAMPLE_PDF_BASE64 },
        ],
      },
      { role: "assistant", content: "Noted." },
    );
    await core.rt.compaction.runCompaction(sComp, sComp.messages, makeHost(), new AbortController().signal, config);
    assert.ok(compactionModelsSeen.includes("pdf-capable"), "expected compaction to fall back to PDF-capable model");

    // 7. HTTP 413 on a tool-origin PDF attachment prunes the PDF so both the current turn and next plain-text turn succeed.
    const core413 = new HarnessCore({ ...config, model: "pdf-capable" }, store);
    const s413 = await core413.newSession(cwd);
    s413.messages.push(
      { role: "user", content: "Read pdf" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: "Read PDF file spec.pdf" },
      {
        role: "user",
        origin: "tool",
        content: [
          { type: "text", text: "Attachments returned by tool read_file" },
          { type: "file", mimeType: "application/pdf", filename: "spec.pdf", uri: "file:///spec.pdf", data: SAMPLE_PDF_BASE64 },
        ],
      },
    );
    assert.equal(await core413.prompt(s413, { text: "What did it say?" }, makeHost(), new AbortController().signal), "end_turn");
    assert.equal(await core413.prompt(s413, { text: "Next plain question" }, makeHost(), new AbortController().signal), "end_turn");

    // 8. PDF-only MCP quota rejection uses attachment wording, not image wording.
    const tinyStore = new SessionStore(path.join(root, "tiny-data"), {
      snapshotFsync: false,
      maxAttachmentBytes: 4,
      maxSessionAttachmentBytes: 4,
    });
    const coreQuota = new HarnessCore({ ...config, model: "pdf-capable" }, tinyStore);
    const sQuota = await coreQuota.newSession(cwd);
    const quotaOut = await coreQuota.rt.toolPermissions.runMcpToolCall(
      sQuota,
      { id: "call_q", name: "pdf_tool", arguments: "{}" },
      {},
      {
        modelName: "pdf_tool",
        serverName: "s",
        mcpName: "pdf_tool",
        title: "pdf_tool",
        kind: "read",
        readOnly: true,
        requiresPermission: false,
        definition: { type: "function", function: { name: "pdf_tool", description: "d", parameters: { type: "object", properties: {} } } },
        call: async () => ({
          text: "[PDF resource: mem://a.pdf]",
          isError: false,
          attachments: [{ type: "file", mimeType: "application/pdf", filename: "a.pdf", uri: "mem://a.pdf", data: SAMPLE_PDF_BASE64 }],
          acpContent: [{ type: "content", content: { type: "text", text: "[PDF resource: mem://a.pdf]" } }],
        }),
      },
      makeHost(),
      new AbortController().signal,
      [],
      [],
    );
    assert.match(quotaOut, /tool attachments were omitted/u);
    assert.doesNotMatch(quotaOut, /tool images were omitted/u);

    // 9. Legacy saved config with only supportsImages + inputModalities: ["text", "image"]
    // does NOT override positive live requestSupportsPdf / requestSupportsAudio capabilities.
    const legacyConfig = {
      baseUrl,
      apiKey: "k",
      model: "legacy-img-model",
      apiStyle: "chat",
      requestSupportsPdf: true,
      requestSupportsAudio: true,
      modelCatalog: {
        "legacy-img-model": { supportsImages: true, inputModalities: ["text", "image"] },
      },
    };
    assert.equal(modelSupportsPdf(legacyConfig, "legacy-img-model"), true);
    assert.equal(modelSupportsAudio(legacyConfig, "legacy-img-model"), true);

    // 10. Switching from Responses to Chat still allows /compact on a session containing historical Ogg audio.
    const sOggCompact = await core.newSession(cwd, [], undefined, { persist: false });
    sOggCompact.messages.push(
      {
        role: "user",
        content: [
          { type: "text", text: "Recorded under Responses" },
          { type: "audio", mimeType: "audio/ogg", data: SAMPLE_OGG_BASE64 },
        ],
      },
      { role: "assistant", content: "Heard it." },
    );
    const oggSummary = await core.rt.compaction.runCompaction(
      sOggCompact,
      sOggCompact.messages,
      makeHost(),
      new AbortController().signal,
      { ...config, model: "pdf-capable", compactionModel: ["pdf-capable"] },
    );
    assert.match(oggSummary, /Summary/u);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
  }
});
