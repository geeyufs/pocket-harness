import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import * as avifEnc from "@jsquash/avif/encode.js";
import * as jxlEnc from "@jsquash/jxl/encode.js";
import * as webpEnc from "@jsquash/webp/encode.js";
import * as bmp from "bmp-ts";
import * as jpeg from "jpeg-js";
import { PNG } from "pngjs";
import UTIF from "utif2";

import { HarnessCore } from "../dist/agent.js";
import { readImageAttachment } from "../dist/cli/args.js";
import { validateAndSanitizePatch } from "../dist/configUi/validation.js";
import {
  CHECKERBOARD_DARK,
  CHECKERBOARD_LIGHT,
  compressImageBase64,
  compressImageBuffer,
  compressImageBufferAsync,
  targetScaledDimensions,
} from "../dist/imageCompress.js";
import { extractJpegMetadata, injectJpegMetadataSegments, readTiffOrientation } from "../dist/imageMetadata.js";
import { streamChatCompletion } from "../dist/llm.js";
import { convertMcpCallResult, convertPromptResult, convertResourceReadResult } from "../dist/mcp/convert.js";
import { MAX_MCP_MESSAGE_CHARS, MAX_MCP_RAW_IMAGE_BYTES } from "../dist/mcp/types.js";
import { SessionStore } from "../dist/sessionStore.js";
import { detectImageMimeType } from "../dist/tools/read/common.js";
import { toolReadFile } from "../dist/tools/read/file.js";
import { toolWebFetch } from "../dist/tools/web/fetch.js";
import { Workspace } from "../dist/workspace.js";

function makePngBuffer(width, height, fillFn) {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const [r, g, b, a] = fillFn(x, y);
      png.data[idx] = r;
      png.data[idx + 1] = g;
      png.data[idx + 2] = b;
      png.data[idx + 3] = a;
    }
  }
  return PNG.sync.write(png);
}

function makeNoisyOpaquePng(width, height, seed = 1) {
  let state = seed >>> 0;
  return makePngBuffer(width, height, (x, y) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const r = (x * 7 + (state & 0x3f)) & 0xff;
    const g = (y * 5 + ((state >>> 8) & 0x3f)) & 0xff;
    const b = ((x + y) * 3 + ((state >>> 16) & 0x3f)) & 0xff;
    return [r, g, b, 255];
  });
}

function makeTransparentPng(width, height) {
  let state = 42;
  return makePngBuffer(width, height, (x, y) => {
    // Left third fully transparent, middle band pure white opaque, right third noisy opaque
    if (x < Math.floor(width / 3)) return [0, 0, 0, 0];
    if (x < Math.floor((width * 2) / 3)) return [255, 255, 255, 255];
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return [
      (x * 11 + (state & 0x7f)) & 0xff,
      (y * 13 + ((state >>> 8) & 0x7f)) & 0xff,
      ((x ^ y) + ((state >>> 16) & 0x7f)) & 0xff,
      255,
    ];
  });
}

function makeJpegBuffer(width, height, fillFn) {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const [r, g, b] = fillFn
        ? fillFn(x, y)
        : [(x * 3) & 0xff, (y * 5) & 0xff, ((x + y) * 2) & 0xff];
      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = 255;
    }
  }
  return Buffer.from(jpeg.encode({ data: rgba, width, height }, 90).data);
}

function buildMinimalExifPayload({ orientation, width, height, make }) {
  // Little-endian TIFF with 4 IFD0 entries: ImageWidth, ImageLength, Make, Orientation
  const makeBuf = Buffer.from(`${make}\0`, "ascii");
  const entryCount = 4;
  const ifdOffset = 8;
  const dataOffset = ifdOffset + 2 + entryCount * 12 + 4;
  const tiff = Buffer.alloc(dataOffset + makeBuf.length);
  tiff.write("II", 0, "ascii");
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(ifdOffset, 4);
  tiff.writeUInt16LE(entryCount, ifdOffset);

  const writeEntry = (idx, tag, type, count, val) => {
    const off = ifdOffset + 2 + idx * 12;
    tiff.writeUInt16LE(tag, off);
    tiff.writeUInt16LE(type, off + 2);
    tiff.writeUInt32LE(count, off + 4);
    if (type === 3 && count === 1) tiff.writeUInt16LE(val, off + 8);
    else tiff.writeUInt32LE(val, off + 8);
  };
  writeEntry(0, 0x0100, 4, 1, width); // ImageWidth
  writeEntry(1, 0x0101, 4, 1, height); // ImageLength
  writeEntry(2, 0x010f, 2, makeBuf.length, dataOffset); // Make (ASCII)
  writeEntry(3, 0x0112, 3, 1, orientation); // Orientation
  tiff.writeUInt32LE(0, ifdOffset + 2 + entryCount * 12); // next IFD = 0
  makeBuf.copy(tiff, dataOffset);
  return Buffer.concat([Buffer.from("Exif\0\0", "ascii"), tiff]);
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function insertPngTextChunk(pngBuffer, keyword, text) {
  const payload = Buffer.concat([Buffer.from(`${keyword}\0`, "latin1"), Buffer.from(text, "utf8")]);
  const type = Buffer.from("tEXt", "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(payload.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([type, payload])), 0);
  const chunk = Buffer.concat([len, type, payload, crc]);
  // Insert right before the trailing IEND chunk (last 12 bytes)
  return Buffer.concat([pngBuffer.subarray(0, pngBuffer.length - 12), chunk, pngBuffer.subarray(pngBuffer.length - 12)]);
}

function sse(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

async function readRawRequest(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const raw = Buffer.concat(chunks);
  return { rawBytes: raw.length, body: raw.length === 0 ? undefined : JSON.parse(raw.toString("utf8")) };
}

function makeConfig(baseUrl, dataDir, overrides = {}) {
  return {
    baseUrl,
    apiKey: "test-key",
    model: "fake-model",
    reasoningEffort: "off",
    compactionModel: [],
    compactionModels: {},
    modelRoles: {},
    compactionEffort: "inherit",
    modelEfforts: {},
    contextWindow: 1_000_000,
    autoCompact: true,
    precomputeCompaction: false,
    compactBuffer: undefined,
    keepRecentTokens: undefined,
    summaryMaxTokens: undefined,
    maxSteps: 12,
    maxTokens: undefined,
    temperature: undefined,
    requestRetries: 0,
    requestTimeoutMs: 5000,
    shellTimeoutMs: 5000,
    dataDir,
    debug: false,
    ...overrides,
  };
}

test("targetScaledDimensions scales by short side like ffmpeg without crushing tall or ultra-wide images", () => {
  assert.deepEqual(targetScaledDimensions(1920, 1080), { width: 1280, height: 720, resized: true });
  assert.deepEqual(targetScaledDimensions(1080, 1920), { width: 720, height: 1280, resized: true });
  assert.deepEqual(targetScaledDimensions(1280, 800), { width: 1152, height: 720, resized: true });
  assert.deepEqual(targetScaledDimensions(2048, 2048), { width: 720, height: 720, resized: true });
  // Tall scrolling screenshot stays 720px wide instead of shrinking to ~400px
  assert.deepEqual(targetScaledDimensions(1280, 3000), { width: 720, height: 1688, resized: true });
  // Ultra-wide stays 720px tall
  assert.deepEqual(targetScaledDimensions(3840, 1080), { width: 2560, height: 720, resized: true });
  // Already <= 720 on short side -> untouched
  assert.deepEqual(targetScaledDimensions(1400, 720), { width: 1400, height: 720, resized: false });
  assert.deepEqual(targetScaledDimensions(800, 600), { width: 800, height: 600, resized: false });
  assert.deepEqual(targetScaledDimensions(200, 10000), { width: 200, height: 10000, resized: false });
  assert.deepEqual(targetScaledDimensions(100, 70_000), { width: 94, height: 65_535, resized: true });
});

test("compressImageBuffer uses subtle gray checkerboard for transparency and includes coordinate-scaling note", () => {
  const transparentLarge = makeTransparentPng(1600, 900);
  const res = compressImageBuffer(transparentLarge, "image/png");
  assert.equal(res.converted, true);
  assert.equal(res.resized, true);
  assert.equal(res.transparencyFlattened, true);
  assert.equal(res.mimeType, "image/jpeg");
  assert.equal(res.width, 1280);
  assert.equal(res.height, 720);
  assert.ok(res.rawBytes < transparentLarge.length);
  assert.match(res.note ?? "", /resized from 1600x900 to 1280x720/);
  assert.match(res.note ?? "", /scale them from 1280x720 back to 1600x900/);
  assert.match(res.note ?? "", /subtle gray checkerboard background/i);

  const decoded = jpeg.decode(Buffer.from(res.data, "base64"), { useTArray: true, formatAsRGBA: true });
  assert.equal(decoded.width, 1280);
  assert.equal(decoded.height, 720);

  // Inside the transparent left third, adjacent 8x8 tiles should alternate light (~212) and dark (~172) gray
  const tileA = (4 * 1280 + 4) * 4;
  const tileB = (4 * 1280 + 12) * 4;
  assert.ok(Math.abs(decoded.data[tileA] - CHECKERBOARD_LIGHT) < 12, `expected light checker ~${CHECKERBOARD_LIGHT}, got ${decoded.data[tileA]}`);
  assert.ok(Math.abs(decoded.data[tileB] - CHECKERBOARD_DARK) < 12, `expected dark checker ~${CHECKERBOARD_DARK}, got ${decoded.data[tileB]}`);

  // White pixels in the middle third remain clearly visible (> 245) against the gray checkerboard
  const whitePixel = (360 * 1280 + 640) * 4;
  assert.ok(decoded.data[whitePixel] > 245 && decoded.data[whitePixel + 1] > 245 && decoded.data[whitePixel + 2] > 245);
});

test("compressImageBuffer leaves small PNGs untouched, compresses large PNGs (>64KB), and keeps <=720 JPEGs", () => {
  // Small PNG (<= 64KB, short side <= 720) stays PNG even with transparency
  const smallTransparentPng = makeTransparentPng(200, 200);
  assert.ok(smallTransparentPng.length <= 64 * 1024);
  const keptSmallPng = compressImageBuffer(smallTransparentPng, "image/png");
  assert.equal(keptSmallPng.converted, false);
  assert.equal(keptSmallPng.mimeType, "image/png");

  // Large noisy PNG (> 64KB, short side <= 720) converts to smaller JPEG
  const largeNoisyPng = makeNoisyOpaquePng(600, 600, 7);
  assert.ok(largeNoisyPng.length > 64 * 1024);
  const compressedPng = compressImageBuffer(largeNoisyPng, "image/png");
  assert.equal(compressedPng.converted, true);
  assert.equal(compressedPng.resized, false);
  assert.equal(compressedPng.transparencyFlattened, false);
  assert.equal(compressedPng.mimeType, "image/jpeg");
  assert.ok(compressedPng.rawBytes < largeNoisyPng.length);
  assert.equal(compressedPng.note, undefined);

  // <= 720 short-side JPEG passes through untouched
  const smallJpg = makeJpegBuffer(640, 480);
  const keptJpg = compressImageBuffer(smallJpg, "image/jpeg");
  assert.equal(keptJpg.converted, false);
  assert.equal(keptJpg.rawBytes, smallJpg.length);
});

test("compressImageBuffer applies EXIF orientation upright and copies unchanged JPEG & PNG metadata tags", () => {
  // Build a 1600x1200 JPEG with a bright red stripe along the TOP edge (y < 150) and EXIF Orientation=6 (90 deg CW).
  // Rotating 90 deg CW makes it portrait 1200x1600 (resized to 720x960) with the red stripe on the RIGHT edge.
  const baseJpg = makeJpegBuffer(1600, 1200, (_x, y) => (y < 150 ? [240, 20, 20] : [20, 40, 220]));
  const exifPayload = buildMinimalExifPayload({ orientation: 6, width: 1600, height: 1200, make: "TestCam" });
  const xmpPayload = Buffer.from(
    'http://ns.adobe.com/xap/1.0/\0<x:xmpmeta><rdf:Description tiff:Orientation="6"><tiff:Orientation>6</tiff:Orientation>kept-xmp</rdf:Description></x:xmpmeta>',
    "utf8",
  );
  const comPayload = Buffer.from("kept-comment-tag", "utf8");
  const taggedJpg = injectJpegMetadataSegments(baseJpg, [
    { marker: 0xe1, payload: exifPayload },
    { marker: 0xe1, payload: xmpPayload },
    { marker: 0xfe, payload: comPayload },
  ]);

  const res = compressImageBuffer(taggedJpg, "image/jpeg");
  assert.equal(res.converted, true);
  assert.equal(res.resized, true);
  assert.equal(res.originalWidth, 1200);
  assert.equal(res.originalHeight, 1600);
  assert.equal(res.width, 720);
  assert.equal(res.height, 960);

  const outBuf = Buffer.from(res.data, "base64");
  const decoded = jpeg.decode(outBuf, { useTArray: true, formatAsRGBA: true });
  assert.equal(decoded.width, 720);
  assert.equal(decoded.height, 960);
  // Top edge (x=100, y=20) should now be blue; right edge (x=700, y=480) should now be red!
  const topLeftIdx = (20 * 720 + 100) * 4;
  assert.ok(decoded.data[topLeftIdx + 2] > 180 && decoded.data[topLeftIdx] < 60);
  const rightMidIdx = (480 * 720 + 700) * 4;
  assert.ok(decoded.data[rightMidIdx] > 190 && decoded.data[rightMidIdx + 2] < 60);

  // Verify unchanged metadata tags were preserved and EXIF Orientation was reset to 1
  const outMeta = extractJpegMetadata(outBuf);
  assert.equal(outMeta.orientation, 1);
  const outExif = outMeta.segments.find((s) => s.marker === 0xe1 && s.payload.subarray(0, 6).toString("ascii") === "Exif\0\0");
  assert.ok(outExif, "EXIF segment should be preserved");
  assert.equal(readTiffOrientation(outExif.payload.subarray(6)), 1);
  assert.ok(outExif.payload.includes(Buffer.from("TestCam", "ascii")), "unchanged Make tag should be preserved");
  // Check updated IFD0 ImageWidth (720) and ImageLength (960)
  assert.equal(outExif.payload.subarray(6).readUInt32LE(8 + 2 + 8), 720);
  assert.equal(outExif.payload.subarray(6).readUInt32LE(8 + 2 + 12 + 8), 960);
  assert.ok(outMeta.segments.some((s) => s.marker === 0xe1 && s.payload.toString("utf8").includes("kept-xmp")));
  const outXmp = outMeta.segments.find((s) => s.marker === 0xe1 && s.payload.toString("utf8").includes("kept-xmp"));
  assert.ok(outXmp);
  assert.match(outXmp.payload.toString("utf8"), /tiff:Orientation="1"/);
  assert.match(outXmp.payload.toString("utf8"), /<tiff:Orientation>1<\/tiff:Orientation>/);
  assert.ok(outMeta.segments.some((s) => s.marker === 0xfe && s.payload.toString("utf8") === "kept-comment-tag"));

  // PNG -> JPEG also preserves PNG Comment & XMP chunks
  let bigPng = makeNoisyOpaquePng(800, 800, 11);
  bigPng = insertPngTextChunk(bigPng, "Comment", "png-author-note");
  bigPng = insertPngTextChunk(bigPng, "XML:com.adobe.xmp", "<x:xmpmeta>png-xmp</x:xmpmeta>");
  const pngRes = compressImageBuffer(bigPng, "image/png");
  assert.equal(pngRes.mimeType, "image/jpeg");
  const pngOutMeta = extractJpegMetadata(Buffer.from(pngRes.data, "base64"));
  assert.ok(pngOutMeta.segments.some((s) => s.marker === 0xfe && s.payload.toString("utf8") === "png-author-note"));
  assert.ok(pngOutMeta.segments.some((s) => s.marker === 0xe1 && s.payload.toString("utf8").includes("png-xmp")));
});

test("compressImageBufferAsync runs compression in background worker and respects AbortSignal", async () => {
  const largePng = makeTransparentPng(1200, 900);
  const res = await compressImageBufferAsync(largePng, "image/png");
  assert.equal(res.converted, true);
  assert.equal(res.resized, true);
  assert.equal(res.transparencyFlattened, true);
  assert.equal(res.width, 960);
  assert.equal(res.height, 720);
  assert.match(res.note ?? "", /subtle gray checkerboard/i);
  assert.match(res.note ?? "", /scale them from 960x720 back to 1200x900/);

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    compressImageBufferAsync(largePng, "image/png", { signal: ac.signal }),
    (err) => err?.name === "AbortError",
  );
});

test("compressImageBuffer safely passes through malformed, empty, and huge-dimension bomb headers", () => {
  const empty = compressImageBuffer(Buffer.alloc(0), "image/png");
  assert.equal(empty.converted, false);

  const junk = compressImageBase64("AAEC", "image/png");
  assert.equal(junk.converted, false);
  assert.equal(junk.data, "AAEC");
  assert.equal(junk.mimeType, "image/png");

  const bomb = Buffer.alloc(32);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bomb, 0);
  bomb.write("IHDR", 12, "ascii");
  bomb.writeUInt32BE(10000, 16);
  bomb.writeUInt32BE(10000, 20);
  const skipped = compressImageBuffer(bomb, "image/png");
  assert.equal(skipped.converted, false);
  assert.equal(skipped.mimeType, "image/png");
});

test("read_file and MCP image conversion compress large PNGs to JPEG with checkerboard and coordinate notes", async () => {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-img-read-"));
  try {
    const transparentPng = makeTransparentPng(1280, 800);
    const imgPath = path.join(workspaceDir, "sprite.png");
    fs.writeFileSync(imgPath, transparentPng);
    const workspace = new Workspace(workspaceDir);
    const readRes = await toolReadFile(
      { path: imgPath },
      {
        workspace,
        config: {},
        signal: new AbortController().signal,
        supportsImages: true,
      },
    );
    assert.equal(readRes.images?.length, 1);
    assert.equal(readRes.images[0].mimeType, "image/jpeg");
    assert.match(readRes.output, /subtle gray checkerboard background/i);
    assert.match(readRes.output, /scale them from 1152x720 back to 1280x800/);

    const mcpRes = await convertMcpCallResult(
      {
        content: [
          { type: "image", mimeType: "image/png", data: transparentPng.toString("base64") },
        ],
      },
      "preview_snapshot",
    );
    assert.equal(mcpRes.images?.length, 1);
    assert.equal(mcpRes.images[0].mimeType, "image/jpeg");
    assert.match(mcpRes.text, /subtle gray checkerboard background/i);
    assert.match(mcpRes.text, /scale them from 1152x720 back to 1280x800/);
  } finally {
    fs.rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("HTTP 413 prunes older tool images and retries without compacting conversation history", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-413-img-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-413-img-data-"));
  const sockets = new Set();
  const mainRequests = [];
  const summarizerRequests = [];
  let toolStep = 0;
  const BYTE_LIMIT = 450_000;

  const server = http.createServer(async (request, response) => {
    const { rawBytes, body } = await readRawRequest(request);
    if (body.tools === undefined) {
      summarizerRequests.push(body);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(sse({ choices: [{ delta: { content: "SHOULD NOT COMPACT" } }] }));
      response.write(sse({ choices: [{ delta: {}, finish_reason: "stop" }] }));
      response.end("data: [DONE]\n\n");
      return;
    }
    mainRequests.push({ rawBytes, body });
    if (rawBytes > BYTE_LIMIT) {
      response.writeHead(413, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "The provider rejected this request (type: invalid_request_error).", type: "server_error" } }));
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (toolStep < 4) {
      toolStep += 1;
      response.write(
        sse({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: `call_shot_${toolStep}`,
                type: "function",
                function: { name: "take_shot", arguments: JSON.stringify({ n: toolStep }) },
              }],
            },
          }],
        }),
      );
      response.write(sse({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }));
    } else {
      response.write(sse({ choices: [{ delta: { content: "All shots inspected." } }] }));
      response.write(sse({ choices: [{ delta: {}, finish_reason: "stop" }] }));
    }
    response.write(sse({ choices: [], usage: { prompt_tokens: 15000, completion_tokens: 50, total_tokens: 15050 } }));
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  try {
    const config = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dataDir, {
      apiStyle: "chat",
      maxRequestBytes: 5_000_000,
    });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    session.mcpTools = [{
      modelName: "take_shot",
      mcpName: "take_shot",
      serverName: "test",
      title: "Take shot",
      kind: "read",
      definition: { type: "function", function: { name: "take_shot", description: "Return an image", parameters: { type: "object" } } },
      call: async ({ n }) => ({
        text: `Shot ${n} captured`,
        isError: false,
        images: [{ mimeType: "image/webp", data: Buffer.alloc(105_000, n).toString("base64") }],
      }),
    }];
    const events = [];
    const host = { emit: async (event) => { events.push(event); }, requestPermission: async () => "allow" };
    const result = await core.prompt(
      session,
      {
        text: "Inspect these shots",
        images: [{ mimeType: "image/png", data: makeNoisyOpaquePng(100, 100, 99).toString("base64") }],
      },
      host,
      new AbortController().signal,
    );

    assert.equal(result, "end_turn");
    assert.equal(summarizerRequests.length, 0, "HTTP 413 with old tool images must not invoke LLM compaction");
    assert.equal(events.some((e) => e.type === "compaction_started"), false);
    assert.equal(session.historySummary, undefined);
    assert.ok(session.learnedRequestByteLimit !== undefined && session.learnedRequestByteLimit < BYTE_LIMIT);
    const userMsg = session.messages[0];
    assert.ok(Array.isArray(userMsg.content) && userMsg.content.some((p) => p.type === "image"));
    const remainingToolImageMsgs = session.messages.filter(
      (m) => m.role === "user" && m.origin === "tool" && Array.isArray(m.content) && m.content.some((p) => p.type === "image"),
    );
    assert.ok(remainingToolImageMsgs.length >= 1, "most recent tool image should be preserved");
    const marker = "[This image was dropped because of size limits.]";
    assert.ok(
      session.messages.some(
        (m) => m.role === "user" && m.origin === "tool" && Array.isArray(m.content) &&
          m.content.some((p) => p.type === "text" && p.text === marker),
      ),
    );
    const turn1Messages = mainRequests.at(-1).body.messages;
    assert.ok(
      turn1Messages.some(
        (m) => m.role === "user" && Array.isArray(m.content) &&
          m.content.some((p) => p.type === "text" && p.text === marker),
      ),
    );
    assert.doesNotMatch(JSON.stringify(turn1Messages), /If the image is essential, stop and tell the user/);

    const followUp = await core.prompt(session, { text: "Summarize what you saw" }, host, new AbortController().signal);
    assert.equal(followUp, "end_turn");
    const turn2Messages = mainRequests.at(-1).body.messages;
    assert.deepEqual(
      turn2Messages.slice(0, turn1Messages.length),
      turn1Messages,
      "pruned tool-image notice must stay byte-for-byte identical on the next turn",
    );
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("proactive byte-budget pruning trims older tool images with hysteresis before hitting provider limit", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-proactive-bytes-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-proactive-bytes-data-"));
  const sockets = new Set();
  const maxSeenBytes = { value: 0 };
  let lastRequestBody;
  let toolStep = 0;

  const server = http.createServer(async (request, response) => {
    const { rawBytes, body } = await readRawRequest(request);
    lastRequestBody = body;
    maxSeenBytes.value = Math.max(maxSeenBytes.value, rawBytes);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (toolStep < 4) {
      toolStep += 1;
      response.write(
        sse({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: `call_p_${toolStep}`,
                type: "function",
                function: { name: "take_shot", arguments: JSON.stringify({ n: toolStep }) },
              }],
            },
          }],
        }),
      );
      response.write(sse({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }));
    } else {
      response.write(sse({ choices: [{ delta: { content: "Done." } }] }));
      response.write(sse({ choices: [{ delta: {}, finish_reason: "stop" }] }));
    }
    response.write(sse({ choices: [], usage: { prompt_tokens: 10000, completion_tokens: 40, total_tokens: 10040 } }));
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  try {
    const config = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dataDir, {
      apiStyle: "chat",
      maxRequestBytes: 300_000,
    });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    session.mcpTools = [{
      modelName: "take_shot",
      mcpName: "take_shot",
      serverName: "test",
      title: "Take shot",
      kind: "read",
      definition: { type: "function", function: { name: "take_shot", description: "Return an image", parameters: { type: "object" } } },
      call: async ({ n }) => ({
        text: `Shot ${n}`,
        isError: false,
        images: [{ mimeType: "image/webp", data: Buffer.alloc(90_000, n).toString("base64") }],
      }),
    }];
    const debug = [];
    const events = [];
    const host = {
      emit: async (event) => { events.push(event); },
      requestPermission: async () => "allow",
      debug: (msg) => { debug.push(msg); },
    };

    assert.equal(await core.prompt(session, { text: "Take 4 shots" }, host, new AbortController().signal), "end_turn");
    assert.equal(events.some((e) => e.type === "compaction_started"), false);
    assert.ok(debug.some((line) => line.includes("Pruned") && line.includes("older tool image")));
    assert.ok(maxSeenBytes.value <= config.maxRequestBytes, `expected bounded request bytes, saw ${maxSeenBytes.value}`);
    assert.ok(
      lastRequestBody.messages.some(
        (m) => m.role === "user" && Array.isArray(m.content) &&
          m.content.some((p) => p.type === "text" && p.text === "[This image was dropped because of size limits.]"),
      ),
    );
    assert.doesNotMatch(JSON.stringify(lastRequestBody.messages), /If the image is essential, stop and tell the user/);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("explicit request cap uses final UTF-8 JSON bytes for Chat and Responses", async (t) => {
  const seenBytes = [];
  const server = http.createServer(async (request, response) => {
    seenBytes.push((await readRawRequest(request)).rawBytes);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (request.url.endsWith("/responses")) {
      response.end(sse({ type: "response.completed", response: { status: "completed", output: [] } }));
    } else {
      response.write(sse({ choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] }));
      response.end("data: [DONE]\n\n");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  for (const apiStyle of ["chat", "responses"]) {
    const config = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, ".", {
      apiStyle,
      requestRetries: 2,
      extraBody: { metadata: { custom: "😀".repeat(70_000) } },
    });
    const send = (maxRequestBytes) => streamChatCompletion(
      { ...config, maxRequestBytes }, [{ role: "user", content: "Hi" }], [], AbortSignal.timeout(5000), () => {},
    );
    await send(undefined);
    const measured = seenBytes.at(-1);
    assert.ok(measured > 280_000);
    await send(measured);
    assert.equal(seenBytes.at(-1), measured);
    const beforeRejection = seenBytes.length;
    await assert.rejects(send(measured - 1), {
      requestBytes: measured,
      limit: measured - 1,
      message: new RegExp(`${measured} bytes.*maxRequestBytes \\(${measured - 1} bytes\\).*not sent`),
    });
    assert.equal(seenBytes.length, beforeRejection);
  }
  assert.equal(seenBytes.length, 4);
});

test("an irreducible explicit cap failure sends no request and keeps proactively pruned images", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-local-cap-"));
  let requests = 0;
  const server = http.createServer((request, response) => {
    requests++;
    request.resume();
    response.writeHead(500).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const store = new SessionStore(dir, { snapshotFsync: false });
  const config = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dir, {
    autoCompact: false,
    maxRequestBytes: 300_000,
  });
  const core = new HarnessCore(config, store);
  const session = await core.newSession(dir);
  const originalImages = ["A", "B"].map((part) => ({
    role: "user", origin: "tool", content: [{ type: "image", mimeType: "image/webp", data: part.repeat(120_000) }],
  }));
  session.messages.push(...originalImages, { role: "assistant", content: "Saw both images." });
  const debug = [];
  const host = { emit: async () => {}, requestPermission: async () => "allow", debug: (line) => debug.push(line) };
  await assert.rejects(core.prompt(session, { text: "😀".repeat(90_000) }, host, AbortSignal.timeout(5000)),
    /exceeds maxRequestBytes \(300000 bytes\).*not sent/);
  assert.ok(debug.some((line) => line.includes("Pruned 1 older tool image")));
  assert.equal(requests, 0);
  const saved = await store.loadAsync(session.id);
  for (const state of [session, saved]) {
    assert.deepEqual(state.messages.slice(0, 2), originalImages);
    assert.equal(state.learnedRequestByteLimit, undefined);
    assert.deepEqual(state.archivedMessages ?? [], []);
  }
});

test("automatic pruning trims old inline images above 25 MiB and protects user images under a learned budget", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-auto-image-window-"));
  const sentImages = [];
  const server = http.createServer(async (request, response) => {
    const { body } = await readRawRequest(request);
    sentImages.push(body.messages.flatMap((message) => Array.isArray(message.content) ? message.content : [])
      .filter((part) => part.type === "image_url")
      .map((part) => part.image_url.url.slice("data:image/webp;base64,".length, "data:image/webp;base64,".length + 1)));
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] }));
    response.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const config = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dir, { autoCompact: false });
  const core = new HarnessCore(config, new SessionStore(dir, { snapshotFsync: false }));
  const session = await core.newSession(dir);
  const imageMessage = (part, origin, bytes = 9 * 1024 * 1024) => ({
    role: "user", ...(origin === undefined ? {} : { origin }),
    content: [{ type: "image", mimeType: "image/webp", data: part.repeat(bytes) }],
  });
  const host = { emit: async () => {}, requestPermission: async () => "allow" };
  session.messages.push(imageMessage("A"), imageMessage("B", "tool"));
  assert.equal(await core.prompt(session, { text: "Describe both" }, host, AbortSignal.timeout(15_000)), "end_turn");
  session.messages.push(imageMessage("C"));
  assert.equal(await core.prompt(session, { text: "Describe the latest" }, host, AbortSignal.timeout(15_000)), "end_turn");
  assert.deepEqual(sentImages, [["A", "B"], ["C"]]);
  assert.equal(session.learnedRequestByteLimit, undefined);

  const learnedSession = await core.newSession(dir);
  learnedSession.learnedRequestByteLimit = 1_000_000;
  learnedSession.messages.push(
    imageMessage("D", "tool", 120_000),
    imageMessage("E", undefined, 700_000),
    imageMessage("F", undefined, 700_000),
    imageMessage("G", "tool", 120_000),
  );
  assert.equal(await core.prompt(learnedSession, { text: "Compare the screenshots" }, host, AbortSignal.timeout(5000)), "end_turn");
  assert.deepEqual(sentImages.at(-1), ["E", "F", "G"]);
});

test("compactActiveTurn skips tiny exchanges before an image barrier instead of failing on 2 messages", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-active-min-batch-"));
  try {
    const config = makeConfig("http://127.0.0.1:9/v1", workspace, { contextWindow: 128_000, keepRecentTokens: 2_000 });
    const core = new HarnessCore(config, new SessionStore(workspace));
    const session = await core.newSession(workspace, [], undefined, { persist: false });
    const tinyExchange = [
      { role: "assistant", content: null, tool_calls: [{ id: "tiny", type: "function", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "tiny", content: "tiny output ".repeat(80) },
    ];
    const imageBarrier = [
      { role: "assistant", content: null, tool_calls: [{ id: "img", type: "function", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "img", content: "Image read" },
      { role: "user", origin: "tool", content: [{ type: "image", mimeType: "image/jpeg", data: "AAAA" }] },
    ];
    const bigExchange = (id) => [
      { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", tool_call_id: id, content: `${id} ${"line ".repeat(2_000)}` },
    ];
    const request = { role: "user", content: "Do the work" };
    const earlyAfterBarrier = [...bigExchange("b1"), ...bigExchange("b2")];
    const latest = bigExchange("latest");
    session.messages = [request, ...tinyExchange, ...imageBarrier, ...earlyAfterBarrier, ...latest];

    const compactedBatches = [];
    core.runCompaction = async (_session, source) => {
      compactedBatches.push(source);
      return "Summary of big work after barrier.";
    };
    const host = { emit: async () => {}, requestPermission: async () => "allow" };
    const compacted = await core.compactActiveTurn(session, host, new AbortController().signal, config, "overflow");
    assert.equal(compacted, true);
    assert.equal(compactedBatches.length, 1);
    assert.deepEqual(compactedBatches[0], earlyAfterBarrier);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("malformed JPEG without SOF before SOS passes through, and re-encoding never grows a JPEG", () => {
  // SOI + SOS (0xDA) followed by fake SOF0 bytes inside entropy data
  const malformedJpg = Buffer.from([
    0xff, 0xd8,
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x08, 0x00, 0x08, 0x00, 0x01, 0x01, 0x11, 0x00,
    0xff, 0xd9,
  ]);
  const skipped = compressImageBuffer(malformedJpg, "image/jpeg");
  assert.equal(skipped.converted, false);

  // Heavily compressed low-quality large JPEG (quality 10) must not grow when re-encoded at quality 82
  const rgba = new Uint8Array(1000 * 1000 * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    const px = i >> 2;
    rgba[i] = (px * 17) & 0xff;
    rgba[i + 1] = (px * 31) & 0xff;
    rgba[i + 2] = (px * 47) & 0xff;
    rgba[i + 3] = 255;
  }
  const tinyLowQ = Buffer.from(jpeg.encode({ data: rgba, width: 1000, height: 1000 }, 5).data);
  const res = compressImageBuffer(tinyLowQ, "image/jpeg", { quality: 95 });
  assert.ok(res.rawBytes <= tinyLowQ.length, `re-encoded bytes (${res.rawBytes}) must not exceed original (${tinyLowQ.length})`);
});

test("aborting a prompt with an attached image returns cancelled instead of throwing AbortError", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-abort-img-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-abort-img-data-"));
  try {
    const config = makeConfig("http://127.0.0.1:9/v1", dataDir);
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    const ac = new AbortController();
    ac.abort();
    const host = { emit: async () => {}, requestPermission: async () => "allow" };
    const largePng = makeTransparentPng(1200, 900);
    const stop = await core.prompt(
      session,
      { text: "Look at this", images: [{ mimeType: "image/png", data: largePng.toString("base64") }] },
      host,
      ac.signal,
    );
    assert.equal(stop, "cancelled");
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("failed 413 retries preserve the original image for a later prompt", async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-failed-413-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-failed-413-data-"));
  const store = new SessionStore(dataDir, { snapshotFsync: false });
  const attempts = [];
  let outcome;
  let sessionId;
  const server = http.createServer(async (request, response) => {
    const { body } = await readRawRequest(request);
    const image = body.messages.flatMap((message) =>
      Array.isArray(message.content) ? message.content : [],
    ).find((part) => part.type === "image_url")?.image_url.url;
    const attempt = { image };
    attempts.push(attempt);
    if (outcome === "success" || (outcome === "stop during usage reporting" && image === undefined)) {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(sse({ choices: [{ delta: { content: "Got it." }, finish_reason: "stop" }] }));
      response.write(sse({ choices: [], usage: { prompt_tokens: 40, completion_tokens: 3, total_tokens: 43 } }));
      response.end("data: [DONE]\n\n");
      return;
    }
    if (image === undefined) {
      attempt.saved = await store.loadAsync(sessionId);
      if (outcome === "interrupted stream") {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.end(sse({ choices: [{ delta: { content: "Partial reply." } }] }));
        return;
      }
    }
    response.writeHead(413, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: { message: "Payload too large" } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const config = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dataDir, { apiStyle: "chat" });
  const core = new HarnessCore(config, store);
  const host = { emit: async () => {}, requestPermission: async () => "allow" };
  const uploadedImage = makePngBuffer(1, 1, () => [255, 255, 255, 255]).toString("base64");
  for (const failure of ["terminal 413", "interrupted stream"]) {
    outcome = failure;
    attempts.length = 0;
    const session = await core.newSession(workspace);
    sessionId = session.id;
    await assert.rejects(core.prompt(session, {
      text: "Explain this screenshot",
      images: [{ mimeType: "image/png", data: uploadedImage }],
    }, host, AbortSignal.timeout(5000)), failure === "terminal 413" ? /413/ : /ended|incomplete/i);
    const originalUrl = attempts[0].image;
    assert.match(originalUrl, /^data:image\//);
    const reduced = attempts.at(-1);
    assert.equal(reduced.image, undefined, "the provider must have received a retry without the image");
    const saved = await store.loadAsync(sessionId);
    for (const state of [reduced.saved, session, saved]) {
      const image = state.messages[0].content.find((part) => part.type === "image");
      assert.ok(image, "the original image must stay in active history");
      assert.equal(`data:${image.mimeType};base64,${image.data}`, originalUrl);
      assert.equal(state.learnedRequestByteLimit, undefined);
      assert.deepEqual(state.archivedMessages ?? [], []);
    }
    if (failure === "interrupted stream") {
      assert.equal(saved.messages.at(-1).content, "Partial reply.");
    }
    outcome = "success";
    const reloaded = await core.loadSessionAsync(sessionId);
    assert.equal(await core.prompt(reloaded, { text: "Try again" }, host, AbortSignal.timeout(5000)), "end_turn");
    assert.equal(attempts.at(-1).image, originalUrl);
  }

  await t.test("stopping after a completed 413 retry clears the previous prompt measurement", async () => {
    outcome = "success";
    const session = await core.newSession(workspace);
    sessionId = session.id;
    assert.equal(await core.prompt(session, { text: "Hello" }, host, AbortSignal.timeout(5000)), "end_turn");
    assert.equal(session.providerPromptTokens, 40);
    assert.equal(session.providerPromptMessageCount, 1);

    outcome = "stop during usage reporting";
    attempts.length = 0;
    const controller = new AbortController();
    const result = await core.prompt(session, {
      text: "Explain this screenshot",
      images: [{ mimeType: "image/png", data: uploadedImage }],
    }, {
      ...host,
      async emit(event) {
        if (event.type === "token_usage") controller.abort();
      },
    }, AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]));
    assert.equal(result, "cancelled");
    assert.match(attempts[0].image, /^data:image\//);
    assert.equal(attempts.at(-1).image, undefined);
    const saved = await store.loadAsync(sessionId);
    assert.ok(saved.archivedMessages.some((message) =>
      Array.isArray(message.content) && message.content.some((part) => part.type === "image"),
    ));
    assert.equal(saved.providerPromptTokens, undefined);
    assert.equal(saved.providerPromptMessageCount, undefined);
  });
});

test("413 followed by context overflow only saves compaction after a completed reply", async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-413-overflow-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-413-overflow-data-"));
  const store = new SessionStore(dataDir, { snapshotFsync: false });
  const summary = "The user shared a screenshot during the first turn.";
  const mainCalls = [];
  let stateDuringFinalRequest;
  let sessionId;
  let finalOutcome;
  let controller;
  const server = http.createServer(async (request, response) => {
    const { body } = await readRawRequest(request);
    let reply = "First turn complete.";
    if (body.tools === undefined) {
      reply = summary;
    } else {
      mainCalls.push(body);
      if (mainCalls.length === 2) {
        response.writeHead(413, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: "Payload too large" } }));
        return;
      }
      if (mainCalls.length === 3) {
        response.writeHead(400, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { code: "context_length_exceeded", message: "maximum context length exceeded" } }));
        return;
      }
      if (mainCalls.length === 4) {
        stateDuringFinalRequest = await store.loadAsync(sessionId);
        if (finalOutcome === "cancelled") {
          controller.abort();
          return;
        }
        if (finalOutcome === "failed") {
          response.writeHead(500, { "Content-Type": "application/json" });
          response.end(JSON.stringify({ error: { message: "Final request failed" } }));
          return;
        }
        reply = "Recovered reply.";
      }
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ delta: { content: reply }, finish_reason: "stop" }] }));
    response.write(sse({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }));
    response.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const config = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dataDir, { apiStyle: "chat" });
  const core = new HarnessCore(config, store);
  const image = { mimeType: "image/png", data: makePngBuffer(1, 1, () => [255, 255, 255, 255]).toString("base64") };
  const imageParts = (messages) => messages.flatMap((message) =>
    Array.isArray(message.content) ? message.content.filter((part) => part.type === "image") : [],
  );
  for (const outcome of ["failed", "cancelled", "end_turn"]) {
    await t.test(outcome, async () => {
      mainCalls.length = 0;
      stateDuringFinalRequest = undefined;
      finalOutcome = outcome;
      controller = new AbortController();
      const session = await core.newSession(workspace);
      sessionId = session.id;
      const events = [];
      const host = { emit: async (event) => events.push(event), requestPermission: async () => "allow" };
      await core.prompt(session, { text: "Here is a screenshot", images: [image] }, host, AbortSignal.timeout(5000));
      const originalImage = imageParts(session.messages)[0];
      assert.ok(originalImage);
      const prompt = core.prompt(session, { text: "Describe what happened" }, host,
        AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]));
      if (outcome === "failed") await assert.rejects(prompt, /Final request failed/);
      else assert.equal(await prompt, outcome);

      assert.equal(mainCalls.length, 4);
      assert.match(mainCalls[3].messages[0].content, new RegExp(summary));
      assert.deepEqual(imageParts(stateDuringFinalRequest.messages), [originalImage]);
      assert.equal(stateDuringFinalRequest.historySummary, undefined);
      assert.deepEqual(stateDuringFinalRequest.archivedMessages ?? [], []);
      const saved = await store.loadAsync(sessionId);
      assert.equal(saved.tokenUsage.totalTokens, outcome === "end_turn" ? 36 : 24);
      const completedCompactions = events.filter((event) => event.type === "compaction_completed");
      if (outcome === "end_turn") {
        assert.equal(completedCompactions.length, 1);
        assert.equal(saved.historySummary, summary);
        assert.equal(saved.lastCompaction.trigger, "overflow");
        assert.ok(saved.learnedRequestByteLimit > 0);
        assert.ok(imageParts(saved.archivedMessages).some((part) =>
          part.data === originalImage.data && part.mimeType === originalImage.mimeType,
        ));
        assert.deepEqual(saved.messages, [
          { role: "user", content: "Describe what happened" },
          { role: "assistant", content: "Recovered reply." },
        ]);
      } else {
        assert.equal(completedCompactions.length, 0);
        for (const state of [session, saved]) {
          assert.equal(state.historySummary, undefined);
          assert.equal(state.learnedRequestByteLimit, undefined);
          assert.deepEqual(state.archivedMessages ?? [], []);
          assert.deepEqual(imageParts(state.messages), [originalImage]);
        }
      }
    });
  }
});

test("cancelling 413 recompression leaves tool images intact in memory and storage", async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-abort-413-ws-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-abort-413-data-"));
  const server = http.createServer(async (request, response) => {
    await readRawRequest(request);
    response.writeHead(413, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: { message: "Payload too large" } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const cfg = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dataDir, {
      apiStyle: "chat",
      autoCompact: false,
      maxRequestBytes: 5_000_000,
    });
    const core = new HarnessCore(cfg, store);
    const session = await core.newSession(workspace);
    const shots = [10_000, 250_000].map((size) => ({
      role: "user",
      origin: "tool",
      content: [{ type: "image", mimeType: "image/jpeg", data: Buffer.alloc(size, 9).toString("base64") }],
    }));
    session.messages.push({ role: "user", content: "Take two shots" }, ...shots, { role: "assistant", content: "Captured both." });
    const controller = new AbortController();
    const recompress = core.rt.compaction.recompressImagesForPayloadLimit.bind(core.rt.compaction);
    const mock = t.mock.method(core.rt.compaction, "recompressImagesForPayloadLimit", (retrySession, ...args) => {
      assert.equal(retrySession.messages[1].content[0].text, "[This image was dropped because of size limits.]");
      assert.deepEqual(session.messages.slice(1, 3), shots);
      controller.abort();
      return recompress(retrySession, ...args);
    });
    const host = { emit: async () => {}, requestPermission: async () => "allow" };

    assert.equal(await core.prompt(session, { text: "Compare them" }, host, controller.signal), "cancelled");
    assert.equal(mock.mock.callCount(), 1);
    assert.deepEqual(session.messages.slice(1, 3), shots);
    assert.deepEqual(session.archivedMessages, []);
    assert.equal(session.learnedRequestByteLimit, undefined);
    const saved = await store.loadAsync(session.id);
    assert.deepEqual(saved.messages.slice(1, 3), shots);
    assert.deepEqual(saved.archivedMessages ?? [], []);
    assert.equal(saved.learnedRequestByteLimit, undefined);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("learnedRequestByteLimit persists, checkpoints, forks, resets on model switch, and maxRequestBytes validates in config UI", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-learned-cap-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-learned-cap-data-"));
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const config = makeConfig("http://127.0.0.1:9/v1", dataDir);
    const core = new HarnessCore(config, store);
    const session = await core.newSession(workspace);
    session.learnedRequestByteLimit = 500_000;
    await core.persistSessionAsync(session);

    const reloaded = await core.loadSessionAsync(session.id, workspace, [], undefined, { persist: false });
    assert.equal(reloaded.learnedRequestByteLimit, 500_000);

    const forked = await core.forkSession(session, workspace, [], undefined, { persist: false });
    assert.equal(forked.learnedRequestByteLimit, 500_000);

    const cp = core.rt.checkpoints.makeCheckpoint(session);
    session.learnedRequestByteLimit = 200_000;
    core.rt.checkpoints.restoreCheckpoint(session, cp);
    assert.equal(session.learnedRequestByteLimit, 500_000);

    core.setSessionModel(session, "other-model");
    assert.equal(session.learnedRequestByteLimit, undefined);

    const validated = validateAndSanitizePatch({ maxRequestBytes: 4 * 1024 * 1024 }, {});
    assert.deepEqual(validated.errors, []);
    assert.equal(validated.sanitized.maxRequestBytes, 4 * 1024 * 1024);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("HTTP 413 recovers below 256KB ceiling and pruneOldToolOutputsByBytes protects the latest parallel tool batch", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-small-413-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-small-413-data-"));
  const sockets = new Set();
  const summarizerCalls = [];
  let step = 0;
  const STRICT_LIMIT = 140_000;

  const server = http.createServer(async (request, response) => {
    const { rawBytes, body } = await readRawRequest(request);
    if (body.tools === undefined) {
      summarizerCalls.push(body);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(sse({ choices: [{ delta: { content: "UNEXPECTED" } }] }));
      response.write(sse({ choices: [{ delta: {}, finish_reason: "stop" }] }));
      response.end("data: [DONE]\n\n");
      return;
    }
    if (rawBytes > STRICT_LIMIT) {
      response.writeHead(413, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Payload too large" } }));
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (step < 3) {
      step += 1;
      response.write(sse({
        choices: [{
          delta: {
            tool_calls: [{
              index: 0,
              id: `c_${step}`,
              type: "function",
              function: { name: "small_shot", arguments: JSON.stringify({ n: step }) },
            }],
          },
        }],
      }));
      response.write(sse({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }));
    } else {
      response.write(sse({ choices: [{ delta: { content: "Recovered under 256KB." } }] }));
      response.write(sse({ choices: [{ delta: {}, finish_reason: "stop" }] }));
    }
    response.write(sse({ choices: [], usage: { prompt_tokens: 4000, completion_tokens: 20, total_tokens: 4020 } }));
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  try {
    const config = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dataDir, {
      apiStyle: "chat",
      autoCompact: false,
    });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    session.mcpTools = [{
      modelName: "small_shot",
      mcpName: "small_shot",
      serverName: "test",
      title: "Small shot",
      kind: "read",
      definition: { type: "function", function: { name: "small_shot", description: "Return small image", parameters: { type: "object" } } },
      call: async ({ n }) => ({
        text: `Shot ${n}`,
        isError: false,
        images: [{ mimeType: "image/webp", data: Buffer.alloc(45_000, n).toString("base64") }],
      }),
    }];
    const host = { emit: async () => {}, requestPermission: async () => "allow" };
    assert.equal(await core.prompt(session, { text: "Take 3 small shots" }, host, new AbortController().signal), "end_turn");
    assert.equal(summarizerCalls.length, 0);
    assert.ok(session.learnedRequestByteLimit !== undefined && session.learnedRequestByteLimit < 256 * 1024);

    // Verify pruneOldToolOutputsByBytes protects ALL tool outputs in the latest parallel batch
    const batchSession = await core.newSession(workspace, [], undefined, { persist: false });
    batchSession.messages = [
      { role: "user", content: "Run tools" },
      { role: "assistant", content: null, tool_calls: [{ id: "old1", type: "function", function: { name: "shell", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "old1", content: "x".repeat(20_000) },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "new1", type: "function", function: { name: "shell", arguments: "{}" } },
          { id: "new2", type: "function", function: { name: "shell", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "new1", content: "y".repeat(25_000) },
      { role: "tool", tool_call_id: "new2", content: "z".repeat(25_000) },
    ];
    const pruned = core.rt.compaction.pruneOldToolOutputsByBytes(batchSession, 10_000, []);
    assert.equal(pruned.changed, true);
    assert.equal(pruned.prunedCount, 1);
    assert.match(String(batchSession.messages[2].content), /Earlier tool output omitted/);
    assert.equal(batchSession.messages[4].content, "y".repeat(25_000));
    assert.equal(batchSession.messages[5].content, "z".repeat(25_000));

    // Once the assistant finishes replying after that tool batch, those outputs become eligible for 413 byte pruning
    batchSession.messages.push({ role: "assistant", content: "I reviewed both outputs." }, { role: "user", content: "Next step" });
    const prunedAfterReply = core.rt.compaction.pruneOldToolOutputsByBytes(batchSession, 10_000, []);
    assert.equal(prunedAfterReply.changed, true);
    assert.equal(prunedAfterReply.prunedCount, 2);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("web_fetch compresses large fetched PNGs, Responses chaining skips pruning unsent history, and subagent sync clears stale byte cap", async () => {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-webfetch-img-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-webfetch-img-data-"));
  const sockets = new Set();
  const transparentPng = makeTransparentPng(1280, 800);
  const imgServer = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "image/png" });
    res.end(transparentPng);
  });
  imgServer.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve) => imgServer.listen(0, "127.0.0.1", resolve));

  try {
    const workspace = new Workspace(workspaceDir);
    const fetched = await toolWebFetch(
      { url: `http://127.0.0.1:${imgServer.address().port}/shot.png` },
      {
        workspace,
        config: { allowLocalWebRequests: true },
        signal: new AbortController().signal,
        supportsImages: true,
        isWebSiteApproved: () => true,
      },
    );
    assert.equal(fetched.images?.length, 1);
    assert.equal(fetched.images[0].mimeType, "image/jpeg");
    assert.match(fetched.output, /subtle gray checkerboard background/i);
    assert.match(fetched.output, /scale them from 1152x720 back to 1280x800/);

    // Responses API chaining: unsent earlier images do not trigger proactive byte pruning
    const cfg = makeConfig("http://127.0.0.1:9/v1", dataDir, {
      apiStyle: "responses",
      responsesPreviousResponseId: true,
      maxRequestBytes: 300_000,
    });
    const core = new HarnessCore(cfg, new SessionStore(dataDir, { snapshotFsync: false }));
    const chained = await core.newSession(workspaceDir, [], undefined, { persist: false });
    chained.messages = [
      { role: "user", content: "Start" },
      { role: "user", origin: "tool", content: [{ type: "image", mimeType: "image/webp", data: Buffer.alloc(350_000, 1).toString("base64") }] },
      { role: "assistant", content: "Saw it." },
      { role: "user", content: "Follow up" },
    ];
    chained.providerResponseState = { responseId: "resp_1", nextInputIndex: 3 };
    const host = { emit: async () => {}, requestPermission: async () => "allow" };
    assert.equal(core.rt.promptRunner.prepareProactiveImageReduction(chained, cfg, [], host), undefined);
    // Earlier chained image must still be untouched and chain intact
    assert.equal(chained.providerResponseState?.responseId, "resp_1");
    assert.ok(Array.isArray(chained.messages[1].content) && chained.messages[1].content[0].type === "image");

    // Subagent sync clears stale learnedRequestByteLimit after parent model switch
    const parent = await core.newSession(workspaceDir, [], undefined, { persist: false });
    const child = await core.newSession(workspaceDir, [], undefined, { persist: false });
    parent.learnedRequestByteLimit = 400_000;
    core.rt.subagentState.syncChildFromParent(parent, child);
    assert.equal(child.learnedRequestByteLimit, 400_000);
    core.setSessionModel(parent, "different-model");
    core.rt.subagentState.syncChildFromParent(parent, child);
    assert.equal(child.learnedRequestByteLimit, undefined);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => imgServer.close(resolve));
    fs.rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("automatic JPEG quality step-down targets maxOutputBytes within the resolution and quality limits", () => {
  // Very noisy 700x700 PNG: at quality 82 it exceeds 60KB; quality step-down must bring it under 60KB.
  const noisyPng = makeNoisyOpaquePng(700, 700, 123);
  const res = compressImageBuffer(noisyPng, "image/png", { maxOutputBytes: 60 * 1024 });
  assert.equal(res.converted, true);
  assert.equal(res.mimeType, "image/jpeg");
  assert.ok(res.rawBytes <= 60 * 1024, `expected <= 60KB after quality step-down, got ${res.rawBytes}`);

  // High-quality 640x480 JPEG gets smaller while keeping the short edge at 350 pixels.
  const rgba = new Uint8Array(640 * 480 * 4);
  let s = 99;
  for (let i = 0; i < rgba.length; i += 4) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    rgba[i] = s & 0xff;
    rgba[i + 1] = (s >>> 8) & 0xff;
    rgba[i + 2] = (s >>> 16) & 0xff;
    rgba[i + 3] = 255;
  }
  const heavySmallJpg = Buffer.from(jpeg.encode({ data: rgba, width: 640, height: 480 }, 98).data);
  assert.ok(heavySmallJpg.length > 60 * 1024);
  const steppedJpg = compressImageBuffer(heavySmallJpg, "image/jpeg", { maxOutputBytes: 50 * 1024 });
  assert.equal(steppedJpg.converted, true);
  assert.ok(steppedJpg.rawBytes < heavySmallJpg.length);
  assert.equal(Math.min(steppedJpg.width, steppedJpg.height), 350);
});

test("multi-format compression converts WebP, AVIF, JXL, BMP, and TIFF to JPEG (preserving 24-bit BMP opacity)", async () => {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-multiformat-"));
  try {
    // 1. 24-bit opaque BMP (solid red BGR=[10,20,245]) must convert to opaque red JPEG (no false transparency!)
    const bmpHdr = Buffer.alloc(54 + 64 * 64 * 3);
    bmpHdr.write("BM", 0, "ascii");
    bmpHdr.writeUInt32LE(bmpHdr.length, 2);
    bmpHdr.writeUInt32LE(54, 10);
    bmpHdr.writeUInt32LE(40, 14);
    bmpHdr.writeInt32LE(64, 18);
    bmpHdr.writeInt32LE(64, 22);
    bmpHdr.writeUInt16LE(1, 26);
    bmpHdr.writeUInt16LE(24, 28);
    for (let i = 54; i < bmpHdr.length; i += 3) {
      bmpHdr[i] = 10;
      bmpHdr[i + 1] = 20;
      bmpHdr[i + 2] = 245;
    }
    const bmpRes = await compressImageBufferAsync(bmpHdr, "image/bmp");
    assert.equal(bmpRes.converted, true);
    assert.equal(bmpRes.mimeType, "image/jpeg");
    assert.equal(bmpRes.transparencyFlattened, false);
    const decodedBmpJpg = jpeg.decode(Buffer.from(bmpRes.data, "base64"), { useTArray: true, formatAsRGBA: true });
    assert.ok(decodedBmpJpg.data[0] > 220 && decodedBmpJpg.data[2] < 40, "24-bit BMP red channel must be preserved");

    // 2. TIFF -> JPEG
    const tiffRgba = new Uint8Array(80 * 80 * 4);
    for (let i = 0; i < tiffRgba.length; i += 4) {
      tiffRgba[i] = 30;
      tiffRgba[i + 1] = 200;
      tiffRgba[i + 2] = 40;
      tiffRgba[i + 3] = 255;
    }
    const tiffBuf = Buffer.from(UTIF.encodeImage(tiffRgba, 80, 80));
    const tiffRes = await compressImageBufferAsync(tiffBuf, "image/tiff");
    assert.equal(tiffRes.converted, true);
    assert.equal(tiffRes.mimeType, "image/jpeg");

    // 3. Large lossless WebP (> 720 short side with transparency) -> 720-short-side JPEG with checkerboard + coordinate note
    const webpEncWasm = fs.readFileSync(path.resolve("node_modules/@jsquash/webp/codec/enc/webp_enc.wasm"));
    await webpEnc.init(await WebAssembly.compile(new Uint8Array(webpEncWasm)));
    const webpSrc = new Uint8ClampedArray(1000 * 800 * 4);
    let ws = 1;
    for (let y = 0; y < 800; y++) {
      for (let x = 0; x < 1000; x++) {
        const idx = (y * 1000 + x) * 4;
        if (x < 300) {
          webpSrc[idx] = 0; webpSrc[idx + 1] = 0; webpSrc[idx + 2] = 0; webpSrc[idx + 3] = 0;
        } else {
          ws = (Math.imul(ws, 1664525) + 1013904223) >>> 0;
          webpSrc[idx] = ws & 0xff; webpSrc[idx + 1] = (ws >>> 8) & 0xff; webpSrc[idx + 2] = (ws >>> 16) & 0xff; webpSrc[idx + 3] = 255;
        }
      }
    }
    const webpBuf = Buffer.from(await webpEnc.default({ data: webpSrc, width: 1000, height: 800 }, { lossless: 1 }));
    assert.ok(webpBuf.length > 500 * 1024);
    const webpRes = await compressImageBufferAsync(webpBuf, "image/webp");
    assert.equal(webpRes.converted, true);
    assert.equal(webpRes.resized, true);
    assert.equal(webpRes.transparencyFlattened, true);
    assert.equal(webpRes.mimeType, "image/jpeg");
    assert.equal(webpRes.width, 900);
    assert.equal(webpRes.height, 720);
    assert.ok(webpRes.rawBytes <= 500 * 1024, `expected <= 500KB after quality step-down, got ${webpRes.rawBytes}`);
    assert.match(webpRes.note ?? "", /subtle gray checkerboard/i);
    assert.match(webpRes.note ?? "", /scale them from 900x720 back to 1000x800/);

    // 4. AVIF -> JPEG (and detected by read_file!)
    const avifEncWasm = fs.readFileSync(path.resolve("node_modules/@jsquash/avif/codec/enc/avif_enc.wasm"));
    await avifEnc.init(await WebAssembly.compile(new Uint8Array(avifEncWasm)));
    const smallImgData = { data: new Uint8ClampedArray(64 * 64 * 4).fill(180), width: 64, height: 64 };
    const avifBuf = Buffer.from(await avifEnc.default(smallImgData));
    const avifPath = path.join(workspaceDir, "photo.avif");
    fs.writeFileSync(avifPath, avifBuf);
    const workspace = new Workspace(workspaceDir);
    const avifRead = await toolReadFile(
      { path: avifPath },
      { workspace, config: {}, signal: new AbortController().signal, supportsImages: true },
    );
    assert.equal(avifRead.images?.length, 1);
    assert.equal(avifRead.images[0].mimeType, "image/jpeg");

    // 5. JPEG XL (JXL) -> JPEG (and detected by read_file!)
    const jxlEncWasm = fs.readFileSync(path.resolve("node_modules/@jsquash/jxl/codec/enc/jxl_enc.wasm"));
    await jxlEnc.init(await WebAssembly.compile(new Uint8Array(jxlEncWasm)));
    const jxlBuf = Buffer.from(await jxlEnc.default(smallImgData));
    const jxlPath = path.join(workspaceDir, "photo.jxl");
    fs.writeFileSync(jxlPath, jxlBuf);
    const jxlRead = await toolReadFile(
      { path: jxlPath },
      { workspace, config: {}, signal: new AbortController().signal, supportsImages: true },
    );
    assert.equal(jxlRead.images?.length, 1);
    assert.equal(jxlRead.images[0].mimeType, "image/jpeg");
  } finally {
    fs.rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("Unsupported attachments are handed off before the request and supported attachments recover from HTTP 413", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-413-userimg-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-413-userimg-data-"));
  const sockets = new Set();
  const mainBodies = [];
  const summarizerBodies = [];
  const STRICT_LIMIT = 120_000;

  const server = http.createServer(async (request, response) => {
    const { rawBytes, body } = await readRawRequest(request);
    if (body.tools === undefined) {
      summarizerBodies.push(body);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(sse({ choices: [{ delta: { content: "SHOULD NOT RUN" } }] }));
      response.write(sse({ choices: [{ delta: {}, finish_reason: "stop" }] }));
      response.end("data: [DONE]\n\n");
      return;
    }
    mainBodies.push(body);
    if (rawBytes > STRICT_LIMIT) {
      response.writeHead(413, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Payload too large" } }));
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ delta: { content: "Handled cleanly." } }] }));
    response.write(sse({ choices: [{ delta: {}, finish_reason: "stop" }] }));
    response.write(sse({ choices: [], usage: { prompt_tokens: 2000, completion_tokens: 20, total_tokens: 2020 } }));
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  try {
    const config = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dataDir, {
      apiStyle: "chat",
      maxRequestBytes: 5_000_000,
    });
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore(config, store);
    const session = await core.newSession(workspace);
    session.messages.push(
      { role: "user", content: "Earlier important context" },
      { role: "assistant", content: "Understood earlier context." },
    );
    const events = [];
    const permissionRequests = [];
    const host = {
      emit: async (event) => { events.push(event); },
      requestPermission: async (req) => { permissionRequests.push(req); return "deny"; },
    };
    const unsupportedBytes = Buffer.alloc(130_000, 7);
    const stop = await core.prompt(
      session,
      { text: "Inspect my image", images: [{ mimeType: "image/x-custom", data: unsupportedBytes.toString("base64") }] },
      host,
      new AbortController().signal,
    );
    assert.equal(stop, "end_turn");
    assert.equal(mainBodies.length, 1);
    assert.equal(summarizerBodies.length, 0);
    assert.equal(events.some((e) => e.type === "compaction_started"), false);
    assert.equal(session.historySummary, undefined);
    assert.equal(session.messages[0].content, "Earlier important context");
    assert.equal(permissionRequests.length, 0);
    const userMsg = mainBodies[0].messages.findLast((m) => m.role === "user");
    assert.ok(userMsg.content.every((part) => part.type === "text"));
    const handoff = userMsg.content.at(-1).text;
    assert.match(handoff, /User uploaded an image \(image\/x-custom/);
    assert.match(handoff, /could not decode.*available tool.*convert/i);
    const tempDir = store.tempImageDirectory(session.id);
    const tempFiles = fs.readdirSync(tempDir);
    assert.equal(tempFiles.length, 1);
    const savedTempPath = path.join(tempDir, tempFiles[0]);
    assert.ok(handoff.includes(savedTempPath));
    assert.ok(fs.readFileSync(savedTempPath).equals(unsupportedBytes));
    assert.equal(session.workspace.resolveReadableFile(savedTempPath), fs.realpathSync.native(savedTempPath));

    const noisyPng = makeNoisyOpaquePng(700, 700, 77);
    const preCompressed = compressImageBuffer(noisyPng, "image/png"); // ~120-200KB JPEG
    assert.ok(preCompressed.rawBytes * 4 / 3 > STRICT_LIMIT);
    mainBodies.length = 0;
    const stop2 = await core.prompt(
      session,
      { text: "Inspect this real photo", images: [{ mimeType: "image/png", data: noisyPng.toString("base64") }] },
      host,
      new AbortController().signal,
    );
    assert.equal(stop2, "end_turn");
    assert.equal(summarizerBodies.length, 0);
    assert.equal(permissionRequests.length, 0, "built-in re-compression should succeed without prompting");
    const finalUserMsg = mainBodies.at(-1).messages.findLast((m) => m.role === "user");
    assert.ok(
      Array.isArray(finalUserMsg.content) && finalUserMsg.content.some((p) => p.type === "image_url"),
      "model must still receive the automatically re-compressed image instead of an omission placeholder",
    );

    await store.deleteAsync(session.id);
    assert.equal(fs.existsSync(tempDir), false);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function makeUncompressed24BitBmp(width, height) {
  const rowStride = (width * 3 + 3) & ~3;
  const pixelBytes = rowStride * height;
  const fileSize = 54 + pixelBytes;
  const buf = Buffer.alloc(fileSize);
  buf.write("BM", 0, "ascii");
  buf.writeUInt32LE(fileSize, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(0, 30);
  buf.writeUInt32LE(pixelBytes, 34);
  // Fill subtle gradient quickly
  for (let y = 0; y < height; y++) {
    const rowStart = 54 + y * rowStride;
    const val = (y * 255) / height | 0;
    buf.fill(val, rowStart, rowStart + width * 3);
  }
  return buf;
}

test("read_file automatically compresses >20MB local image without prompting and includes detailed compression note", async () => {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-huge-read-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-huge-read-data-"));
  const sockets = new Set();
  const seenToolImages = [];
  const seenToolTexts = [];
  let step = 0;

  const server = http.createServer(async (request, response) => {
    const { body } = await readRawRequest(request);
    step += 1;
    for (const msg of body.messages ?? []) {
      if (msg.role === "tool" && typeof msg.content === "string") {
        seenToolTexts.push(msg.content);
      }
      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (part.type === "image_url") seenToolImages.push(part);
        }
      }
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (step === 1) {
      response.write(sse({
        choices: [{
          delta: {
            tool_calls: [{
              index: 0,
              id: "call_read_huge",
              type: "function",
              function: { name: "read_file", arguments: JSON.stringify({ path: "huge.bmp" }) },
            }],
          },
        }],
      }));
      response.write(sse({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }));
    } else {
      response.write(sse({ choices: [{ delta: { content: "Saw the compressed image." } }] }));
      response.write(sse({ choices: [{ delta: {}, finish_reason: "stop" }] }));
    }
    response.write(sse({ choices: [], usage: { prompt_tokens: 500, completion_tokens: 10, total_tokens: 510 } }));
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  try {
    // 3000x2400 24-bit BMP = ~21.6 MB (> 20 MB limit)
    const hugeBmp = makeUncompressed24BitBmp(3000, 2400);
    assert.ok(hugeBmp.length > 20 * 1024 * 1024);
    const hugePath = path.join(workspaceDir, "huge.bmp");
    fs.writeFileSync(hugePath, hugeBmp);

    const workspace = new Workspace(workspaceDir);
    const config = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dataDir);

    // 1. Direct toolReadFile compresses >20MB image automatically and includes full details note
    const direct = await toolReadFile(
      { path: "huge.bmp" },
      { workspace, config, signal: new AbortController().signal },
    );
    assert.equal(direct.isError, false);
    assert.equal(direct.images?.length, 1);
    assert.equal(direct.images[0].mimeType, "image/jpeg");
    assert.ok(Buffer.from(direct.images[0].data, "base64").length < 500 * 1024);
    assert.match(direct.output, /image\/jpeg, 900x720/i);
    assert.match(direct.output, /original on disk: image\/bmp, 3000x2400/i);
    assert.match(direct.output, /exceeded 20 MB and was automatically compressed for viewing/i);
    assert.match(direct.output, /original file on disk was not modified/i);
    assert.match(direct.output, /scale them from 900x720 back to 3000x2400/i);

    // 2. End-to-end through HarnessCore does NOT prompt the user and immediately shows compressed JPEG + detail note to the model
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspaceDir);
    const prompts = [];
    const host = {
      emit: async () => {},
      requestPermission: async (req) => {
        prompts.push(req);
        return "deny";
      },
    };
    const stop = await core.prompt(session, { text: "Open huge.bmp" }, host, new AbortController().signal);
    assert.equal(stop, "end_turn");
    assert.equal(prompts.length, 0, "local read_file >20MB image must not prompt the user");
    assert.equal(seenToolImages.length, 1, "model must receive the compressed image immediately");
    assert.ok(
      seenToolTexts.some((t) => /exceeded 20 MB and was automatically compressed/i.test(t) && /3000x2400/.test(t)),
      "model must receive the detailed compression note",
    );
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("Large CLI and inline image uploads compress automatically and unsupported CLI uploads stay readable", async () => {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-attach20-"));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-attach20-out-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-attach20-data-"));
  const sockets = new Set();
  const seenBodies = [];

  const server = http.createServer(async (request, response) => {
    const { body } = await readRawRequest(request);
    seenBodies.push(body);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ delta: { content: "Got the file path." } }] }));
    response.write(sse({ choices: [{ delta: {}, finish_reason: "stop" }] }));
    response.write(sse({ choices: [], usage: { prompt_tokens: 200, completion_tokens: 10, total_tokens: 210 } }));
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  try {
    const hugeBmp = makeUncompressed24BitBmp(3000, 2400);
    const outsideBmp = path.join(outsideDir, "huge-outside.bmp");
    const outsideSvg = path.join(outsideDir, "outside.svg");
    const siblingSecret = path.join(outsideDir, "sibling-secret.txt");
    fs.writeFileSync(outsideBmp, hugeBmp);
    fs.writeFileSync(outsideSvg, '<svg xmlns="http://www.w3.org/2000/svg"/>');
    fs.writeFileSync(siblingSecret, "secret");

    const cliAttachment = readImageAttachment(outsideBmp);
    assert.equal(cliAttachment.image.data, "");
    assert.equal(cliAttachment.image.sourcePath, outsideBmp);
    assert.equal(cliAttachment.image.rawBytes, hugeBmp.length);

    const config = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dataDir, { apiStyle: "chat" });
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore(config, store);
    const session = await core.newSession(workspaceDir);
    const perms = [];
    const host = {
      emit: async () => {},
      requestPermission: async (req) => { perms.push(req); return "deny"; },
    };

    const tempDir = store.tempImageDirectory(session.id);
    for (const prompt of [
      { text: "Analyze CLI image", images: [cliAttachment.image] },
      {
        text: "Analyze inline image",
        parts: [
          { type: "text", text: "Analyze inline image" },
          { type: "image", mimeType: "image/bmp", data: hugeBmp.toString("base64") },
        ],
      },
    ]) {
      assert.equal(await core.prompt(session, prompt, host, new AbortController().signal), "end_turn");
      const user = seenBodies.at(-1).messages.findLast((message) => message.role === "user");
      const image = user.content.find((part) => part.type === "image_url");
      assert.match(image.image_url.url, /^data:image\/jpeg;base64,/);
      assert.ok(image.image_url.url.length < 700_000);
    }
    assert.equal(seenBodies.length, 2);
    assert.equal(perms.length, 0);
    assert.equal(fs.existsSync(tempDir), false);

    const deferredPng = path.join(workspaceDir, "deferred.png");
    fs.writeFileSync(deferredPng, makePngBuffer(10, 10, () => [20, 40, 60, 255]));
    const deferredAttachment = readImageAttachment(deferredPng).image;
    assert.equal(deferredAttachment.data, "");
    assert.equal(deferredAttachment.sourcePath, deferredPng);
    fs.writeFileSync(deferredPng, makePngBuffer(5000, 400, () => [20, 40, 60, 255]));
    assert.equal(await core.prompt(
      session,
      { text: "Analyze the panorama", images: [deferredAttachment] },
      host,
      new AbortController().signal,
    ), "end_turn");
    const panoramaUser = seenBodies.at(-1).messages.findLast((message) => message.role === "user");
    const panoramaUrl = panoramaUser.content.find((part) => part.type === "image_url").image_url.url;
    const panorama = jpeg.decode(Buffer.from(panoramaUrl.split(",")[1], "base64"));
    assert.equal(panorama.width, 5000);
    assert.equal(panorama.height, 400);
    assert.equal(fs.existsSync(tempDir), false);

    const unsupported = readImageAttachment(outsideSvg);
    assert.equal(await core.prompt(
      session,
      { text: "Analyze SVG", images: [unsupported.image] },
      host,
      new AbortController().signal,
    ), "end_turn");
    assert.equal(perms.length, 0);
    const user = seenBodies.at(-1).messages.findLast((message) => message.role === "user");
    const handoff = user.content.at(-1).text;
    const linkedFiles = fs.readdirSync(tempDir);
    assert.equal(linkedFiles.length, 1);
    const linkedPath = path.join(tempDir, linkedFiles[0]);
    assert.ok(handoff.includes(linkedPath));
    assert.match(handoff, /could not decode.*available tool/i);
    assert.equal(fs.readFileSync(linkedPath, "utf8"), fs.readFileSync(outsideSvg, "utf8"));
    assert.equal(session.workspace.resolveReadableFile(linkedPath), fs.realpathSync.native(linkedPath));
    assert.throws(() => session.workspace.resolveReadableFile(siblingSecret), /outside the workspace/i);

    const resumed = await core.loadSessionAsync(session.id);
    assert.equal(resumed.workspace.resolveReadableFile(linkedPath), fs.realpathSync.native(linkedPath));

    const forked = await core.forkSession(session);
    const forkTempDir = store.tempImageDirectory(forked.id);
    const forkFiles = fs.readdirSync(forkTempDir);
    assert.equal(forkFiles.length, 1);
    const forkSavedPath = path.join(forkTempDir, forkFiles[0]);
    const forkedUser = forked.messages.findLast((message) => message.role === "user");
    assert.ok(forkedUser.content.at(-1).text.includes(forkSavedPath));
    assert.equal(forked.workspace.resolveReadableFile(forkSavedPath), fs.realpathSync.native(forkSavedPath));

    await store.deleteAsync(session.id);
    assert.equal(fs.existsSync(tempDir), false);
    // Original outside file and forked session's copy remain intact after deleting parent session
    assert.ok(fs.existsSync(outsideSvg));
    assert.ok(fs.existsSync(forkSavedPath));
    await store.deleteAsync(forked.id);
    assert.equal(fs.existsSync(forkTempDir), false);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(outsideDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function makeAnimatedTwoFrameWebp(frame1Webp, frame2Webp, width, height) {
  const extractBitstream = (webpBuf) => {
    let off = 12;
    while (off + 8 <= webpBuf.length) {
      const id = webpBuf.toString("ascii", off, off + 4);
      const sz = webpBuf.readUInt32LE(off + 4);
      const end = off + 8 + sz;
      const padded = 8 + sz + (sz & 1);
      if (id === "VP8 " || id === "VP8L") {
        const out = Buffer.alloc(padded);
        webpBuf.copy(out, 0, off, end);
        return out;
      }
      off = end + (sz & 1);
    }
    throw new Error("No VP8/VP8L chunk found");
  };
  const makeAnmf = (bitstream) => {
    const payloadLen = 16 + bitstream.length;
    const chunk = Buffer.alloc(8 + payloadLen + (payloadLen & 1));
    chunk.write("ANMF", 0, "ascii");
    chunk.writeUInt32LE(payloadLen, 4);
    const w1 = width - 1;
    const h1 = height - 1;
    chunk[8 + 6] = w1 & 0xff;
    chunk[8 + 7] = (w1 >>> 8) & 0xff;
    chunk[8 + 8] = (w1 >>> 16) & 0xff;
    chunk[8 + 9] = h1 & 0xff;
    chunk[8 + 10] = (h1 >>> 8) & 0xff;
    chunk[8 + 11] = (h1 >>> 16) & 0xff;
    chunk[8 + 12] = 100; // duration 100ms
    bitstream.copy(chunk, 8 + 16);
    return chunk;
  };
  const vp8x = Buffer.alloc(18);
  vp8x.write("VP8X", 0, "ascii");
  vp8x.writeUInt32LE(10, 4);
  vp8x[8] = 0x02; // animation flag
  const w1 = width - 1;
  const h1 = height - 1;
  vp8x[12] = w1 & 0xff; vp8x[13] = (w1 >>> 8) & 0xff; vp8x[14] = (w1 >>> 16) & 0xff;
  vp8x[15] = h1 & 0xff; vp8x[16] = (h1 >>> 8) & 0xff; vp8x[17] = (h1 >>> 16) & 0xff;
  const anim = Buffer.alloc(14);
  anim.write("ANIM", 0, "ascii");
  anim.writeUInt32LE(6, 4);
  const anmf1 = makeAnmf(extractBitstream(frame1Webp));
  const anmf2 = makeAnmf(extractBitstream(frame2Webp));
  const body = Buffer.concat([vp8x, anim, anmf1, anmf2]);
  const header = Buffer.alloc(12);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(4 + body.length, 4);
  header.write("WEBP", 8, "ascii");
  return Buffer.concat([header, body]);
}

test("Review fixes: 413 handoff before compaction, chained 413 scoping, animated WebP, compression limits, custom commands, hook temp cleanup, and subagent limit", async () => {
  // 1. Animated WebP extracts the first frame during automatic compression
  const w = 120;
  const h = 90;
  const rgba1 = new Uint8ClampedArray(w * h * 4);
  const rgba2 = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h * 4; i += 4) {
    rgba1[i] = 220; rgba1[i + 1] = 40; rgba1[i + 2] = 40; rgba1[i + 3] = 255;
    rgba2[i] = 40; rgba2[i + 1] = 40; rgba2[i + 2] = 220; rgba2[i + 3] = 255;
  }
  const f1 = Buffer.from(await webpEnc.default({ data: rgba1, width: w, height: h }, { quality: 85 }));
  const f2 = Buffer.from(await webpEnc.default({ data: rgba2, width: w, height: h }, { quality: 85 }));
  const animWebp = makeAnimatedTwoFrameWebp(f1, f2, w, h);
  const animCompressed = await compressImageBufferAsync(animWebp, "image/webp", { forceConvert: true });
  assert.equal(animCompressed.converted, true);
  assert.equal(animCompressed.mimeType, "image/jpeg");
  assert.match(animCompressed.note ?? "", /first frame extracted from animated image/i);

  // 2. A small PNG above 4096 px is kept.
  const giantSolidPng = makePngBuffer(4200, 100, () => [20, 40, 60, 255]);
  assert.ok(giantSolidPng.length < 30_000);
  assert.equal(compressImageBuffer(giantSolidPng, "image/png").resized, false);

  // 3. Compression strips large metadata and steps down resolution to fit the byte target.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-revfixes-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-revfixes-data-"));
  const sockets = new Set();
  try {
    const smallJpeg = Buffer.from(jpeg.encode({ data: new Uint8Array(64 * 64 * 4).fill(180), width: 64, height: 64 }, 75).data);
    const bigComPayload = Buffer.alloc(10_000, 0x41);
    const jpgWithBigCom = injectJpegMetadataSegments(smallJpeg, [{ marker: 0xfe, payload: bigComPayload }]);
    const fitted = compressImageBuffer(jpgWithBigCom, "image/jpeg", { maxOutputBytes: 8192 });
    assert.ok(fitted.rawBytes <= 8192);
    assert.match(fitted.note ?? "", /metadata removed to fit size limit \(comment\)/i);

    // 25% resolution step-down (720 -> 540) at 80% -> 60% after metadata removal
    const noisyLarge = makeNoisyOpaquePng(960, 720, 44);
    const at60 = compressImageBuffer(noisyLarge, "image/png", { quality: 60, maxOutputBytes: 5_000_000, forceConvert: true });
    // Target just below the 60%-quality size at 960x720 so it steps down by 25% to 720x540!
    const stepped = compressImageBuffer(noisyLarge, "image/png", {
      maxOutputBytes: Math.max(12_000, at60.rawBytes - 5_000),
      forceConvert: true,
    });
    assert.ok(stepped.rawBytes <= Math.max(12_000, at60.rawBytes - 5_000));
    assert.equal(stepped.height, 540, "first resolution step-down should reduce by 25% (720 -> 540)");
    assert.equal(stepped.width, 720, "aspect ratio preserved (960 -> 720)");

    // 4. Retry with a smaller image and then report the omission if the provider still rejects it.
    const strictBodies = [];
    const strictSummaryCalls = [];
    const strictServer = http.createServer(async (request, response) => {
      const { body } = await readRawRequest(request);
      if (body.tools === undefined) {
        strictSummaryCalls.push(body);
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.write(sse({ choices: [{ delta: { content: "BAD COMPACTION" } }] }));
        response.write(sse({ choices: [{ delta: {}, finish_reason: "stop" }] }));
        response.end("data: [DONE]\n\n");
        return;
      }
      strictBodies.push(body);
      const user = body.messages.findLast((message) => message.role === "user");
      if (Array.isArray(user.content) && user.content.some((part) => part.type === "image_url")) {
        response.writeHead(413, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: "Payload too large" } }));
        return;
      }
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(sse({ choices: [{ delta: { content: "Recovered cleanly." } }] }));
      response.write(sse({ choices: [{ delta: {}, finish_reason: "stop" }] }));
      response.write(sse({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }));
      response.end("data: [DONE]\n\n");
    });
    strictServer.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
    await new Promise((resolve) => strictServer.listen(0, "127.0.0.1", resolve));
    try {
      const strictCfg = makeConfig(`http://127.0.0.1:${strictServer.address().port}/v1`, dataDir, { apiStyle: "chat" });
      const strictStore = new SessionStore(dataDir, { snapshotFsync: false });
      const strictCore = new HarnessCore(strictCfg, strictStore);
      const strictSession = await strictCore.newSession(tmpDir);
      strictSession.messages.push(
        { role: "user", content: "Important history" },
        { role: "assistant", content: "Saved." },
      );
      const strictPerms = [];
      const noisyPng = makeNoisyOpaquePng(800, 800, 99);
      const stopStrict = await strictCore.prompt(
        strictSession,
        { text: "See this noisy image", images: [{ mimeType: "image/png", data: noisyPng.toString("base64") }] },
        { emit: async () => {}, requestPermission: async (req) => { strictPerms.push(req); return "allow"; } },
        new AbortController().signal,
      );
      assert.equal(stopStrict, "end_turn");
      assert.equal(strictSummaryCalls.length, 0, "must report the omitted image without compacting");
      assert.equal(strictPerms.length, 0);
      const imageUrls = strictBodies.flatMap((body) => {
        const user = body.messages.findLast((message) => message.role === "user");
        return user.content.filter((part) => part.type === "image_url").map((part) => part.image_url.url);
      });
      assert.ok(imageUrls.length >= 2, "must send the recompressed image before omitting it");
      assert.ok(imageUrls[1].length < imageUrls[0].length);
      for (const url of imageUrls) {
        const img = jpeg.decode(Buffer.from(url.split(",")[1], "base64"));
        assert.ok(Math.min(img.width, img.height) >= 350);
      }
      const marker = "[This image was dropped because of size limits.]";
      const turn1Messages = strictBodies.at(-1).messages;
      const finalUser = turn1Messages.findLast((message) => message.role === "user");
      assert.ok(finalUser.content.every((part) => part.type === "text"));
      assert.ok(finalUser.content.some((part) => part.text === marker));
      const finalText = finalUser.content.map((part) => part.text).join("\n");
      assert.doesNotMatch(finalText, /If the image is essential|save_compress_image|file is available/);
      assert.ok(strictBodies.every((body) =>
        body.tools.every((tool) => tool.function?.name !== "save_compress_image")));
      assert.equal(fs.existsSync(strictStore.tempImageDirectory(strictSession.id)), false);
      assert.equal(strictSession.historySummary, undefined);

      const droppedMessage = strictSession.messages.find((message) =>
        Array.isArray(message.content) && message.content.some((part) => part.text === "See this noisy image"));
      assert.ok(droppedMessage.content.some((part) => part.text === marker));
      await strictCore.prompt(
        strictSession,
        { text: "Follow-up question" },
        { emit: async () => {}, requestPermission: async () => "allow" },
        new AbortController().signal,
      );
      const turn2Messages = strictBodies.at(-1).messages;
      assert.deepEqual(
        turn2Messages.slice(0, turn1Messages.length),
        turn1Messages,
        "dropped user-image notice must stay byte-for-byte identical on the next turn",
      );
      const priorUser = turn2Messages.find((message) =>
        Array.isArray(message.content) && message.content.some((part) => part.text === "See this noisy image"));
      assert.deepEqual(priorUser, finalUser);
      await strictStore.deleteAsync(strictSession.id);
    } finally {
      await new Promise((resolve) => strictServer.close(resolve));
    }

    // 5. Chained Responses API 2-turn 413 only touches turn 2's image and preserves turn 1 + response chain
    const chainBodies = [];
    let chainReqNum = 0;
    const chainServer = http.createServer(async (request, response) => {
      const { rawBytes, body } = await readRawRequest(request);
      chainReqNum += 1;
      chainBodies.push(body);
      if (chainReqNum === 2 && rawBytes > 100_000) {
        response.writeHead(413, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: "Payload too large" } }));
        return;
      }
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(`event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        response: {
          id: `resp_${chainReqNum}`,
          status: "completed",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: `ok ${chainReqNum}` }] }],
          usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
        },
      })}\n\n`);
      response.end();
    });
    chainServer.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
    await new Promise((resolve) => chainServer.listen(0, "127.0.0.1", resolve));
    try {
      const chainCfg = makeConfig(`http://127.0.0.1:${chainServer.address().port}/v1`, dataDir, { apiStyle: "responses", responsesPreviousResponseId: true });
      const chainStore = new SessionStore(dataDir, { snapshotFsync: false });
      const chainCore = new HarnessCore(chainCfg, chainStore);
      const chainSession = await chainCore.newSession(tmpDir);
      const chainPerms = [];
      const chainHost = { emit: async () => {}, requestPermission: async (req) => { chainPerms.push(req); return "allow"; } };
      const img1 = makeNoisyOpaquePng(200, 200, 1).toString("base64");
      const img2 = makeNoisyOpaquePng(700, 700, 2).toString("base64");
      await chainCore.prompt(chainSession, { text: "Turn 1", images: [{ mimeType: "image/png", data: img1 }] }, chainHost, new AbortController().signal);
      await chainCore.prompt(chainSession, { text: "Turn 2", images: [{ mimeType: "image/png", data: img2 }] }, chainHost, new AbortController().signal);
      assert.equal(chainPerms.length, 0);
      assert.equal(chainBodies.length, 3, "the second turn should retry after the first request exceeds the limit");
      assert.ok(Array.isArray(chainSession.messages[0].content) && chainSession.messages[0].content.some((p) => p.type === "image"));
      assert.equal(chainBodies.at(-1).previous_response_id, "resp_1");
      await chainStore.deleteAsync(chainSession.id);
    } finally {
      await new Promise((resolve) => chainServer.close(resolve));
    }

    // 6. Custom command does not erase multipart oversized image handoff; denied hook cleans up temp image files
    const cmdDir = path.join(tmpDir, ".pocket-harness", "commands");
    fs.mkdirSync(cmdDir, { recursive: true });
    fs.writeFileSync(path.join(cmdDir, "picture.md"), "Expanded picture command body");
    const cmdBodies = [];
    const cmdServer = http.createServer(async (request, response) => {
      const { body } = await readRawRequest(request);
      cmdBodies.push(body);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(sse({ choices: [{ delta: { content: "Got both command and image path." } }] }));
      response.write(sse({ choices: [{ delta: {}, finish_reason: "stop" }] }));
      response.write(sse({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 } }));
      response.end("data: [DONE]\n\n");
    });
    cmdServer.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
    await new Promise((resolve) => cmdServer.listen(0, "127.0.0.1", resolve));
    try {
      const cmdCfg = makeConfig(`http://127.0.0.1:${cmdServer.address().port}/v1`, dataDir, { apiStyle: "chat" });
      const cmdStore = new SessionStore(dataDir, { snapshotFsync: false });
      const cmdCore = new HarnessCore(cmdCfg, cmdStore);
      const cmdSession = await cmdCore.newSession(tmpDir);
      const huge21MbBase64 = Buffer.alloc(21 * 1024 * 1024, 5).toString("base64");
      await cmdCore.prompt(
        cmdSession,
        {
          text: "/picture",
          parts: [
            { type: "text", text: "/picture" },
            { type: "image", mimeType: "image/bmp", data: huge21MbBase64 },
          ],
        },
        { emit: async () => {}, requestPermission: async () => "allow" },
        new AbortController().signal,
      );
      const sentContent = JSON.stringify(cmdBodies[0].messages.at(-1).content);
      assert.match(sentContent, /Expanded picture command body/);
      assert.match(sentContent, /User uploaded an image.*could not decode/);

      // Denied userPromptSubmit hook cleans up created temp image file
      const hookSession = await cmdCore.newSession(tmpDir);
      hookSession.extensionsLoaded = true;
      hookSession.hooks = [{ event: "userPromptSubmit", command: "node -e \"console.log(JSON.stringify({ decision: 'deny', reason: 'nope' }))\"", source: "test" }];
      const stopHooked = await cmdCore.prompt(
        hookSession,
        { text: "Blocked", images: [{ mimeType: "image/bmp", data: huge21MbBase64 }] },
        { emit: async () => {}, requestPermission: async () => "allow" },
        new AbortController().signal,
      );
      assert.equal(stopHooked, "end_turn");
      const hookTempDir = cmdStore.tempImageDirectory(hookSession.id);
      const remaining = fs.existsSync(hookTempDir) ? fs.readdirSync(hookTempDir) : [];
      assert.equal(remaining.length, 0, "temp image file must be removed when a hook rejects the prompt");

      // 7. Subagent sync preserves stricter child learnedRequestByteLimit on same model
      const parent = await cmdCore.newSession(tmpDir);
      const child = await cmdCore.newSession(tmpDir);
      parent.learnedRequestByteLimit = 400_000;
      child.learnedRequestByteLimit = 200_000;
      cmdCore.rt.subagentState.syncChildFromParent(parent, child);
      assert.equal(child.learnedRequestByteLimit, 200_000);
      await cmdStore.deleteAsync(cmdSession.id);
      await cmdStore.deleteAsync(hookSession.id);
      await cmdStore.deleteAsync(parent.id);
      await cmdStore.deleteAsync(child.id);
    } finally {
      await new Promise((resolve) => cmdServer.close(resolve));
    }
  } finally {
    for (const socket of sockets) socket.destroy();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("Round-2 fixes: tiny-image 413 handoff replaces without compacting, proactive chained pruning preserves earlier turns, animated WebP preserves canvas/offset, and fork rewrites historySummary", async () => {
  // 1. Animated WebP with 320x240 canvas and 100x80 frame offset at (40, 30) preserves 320x240 canvas
  const fw = 100;
  const fh = 80;
  const rgba = new Uint8ClampedArray(fw * fh * 4);
  for (let i = 0; i < fw * fh * 4; i += 4) {
    rgba[i] = 200; rgba[i + 1] = 60; rgba[i + 2] = 60; rgba[i + 3] = 255;
  }
  const frameBuf = Buffer.from(await webpEnc.default({ data: rgba, width: fw, height: fh }, { quality: 85 }));
  const canvasW = 320;
  const canvasH = 240;
  const extractBitstream = (webpBuf) => {
    let off = 12;
    while (off + 8 <= webpBuf.length) {
      const id = webpBuf.toString("ascii", off, off + 4);
      const sz = webpBuf.readUInt32LE(off + 4);
      const end = off + 8 + sz;
      if (id === "VP8 " || id === "VP8L") {
        const out = Buffer.alloc(8 + sz + (sz & 1));
        webpBuf.copy(out, 0, off, end);
        return out;
      }
      off = end + (sz & 1);
    }
    throw new Error("missing bitstream");
  };
  const bs = extractBitstream(frameBuf);
  const anmfPayload = 16 + bs.length;
  const anmf = Buffer.alloc(8 + anmfPayload + (anmfPayload & 1));
  anmf.write("ANMF", 0, "ascii");
  anmf.writeUInt32LE(anmfPayload, 4);
  anmf[8 + 0] = 20; // frameX = 20 * 2 = 40
  anmf[8 + 3] = 15; // frameY = 15 * 2 = 30
  anmf[8 + 6] = (fw - 1) & 0xff;
  anmf[8 + 9] = (fh - 1) & 0xff;
  bs.copy(anmf, 8 + 16);
  const vp8x = Buffer.alloc(18);
  vp8x.write("VP8X", 0, "ascii");
  vp8x.writeUInt32LE(10, 4);
  vp8x[8] = 0x02;
  vp8x[12] = (canvasW - 1) & 0xff; vp8x[13] = ((canvasW - 1) >>> 8) & 0xff;
  vp8x[15] = (canvasH - 1) & 0xff; vp8x[16] = ((canvasH - 1) >>> 8) & 0xff;
  const anim = Buffer.alloc(14);
  anim.write("ANIM", 0, "ascii");
  anim.writeUInt32LE(6, 4);
  const animBody = Buffer.concat([vp8x, anim, anmf]);
  const animHdr = Buffer.alloc(12);
  animHdr.write("RIFF", 0, "ascii");
  animHdr.writeUInt32LE(4 + animBody.length, 4);
  animHdr.write("WEBP", 8, "ascii");
  const offsetAnimWebp = Buffer.concat([animHdr, animBody]);
  const resAnim = await compressImageBufferAsync(offsetAnimWebp, "image/webp", { forceConvert: true });
  assert.equal(resAnim.width, 320);
  assert.equal(resAnim.height, 240);

  // 2. A tiny image rejected with 413 is handed off without compaction
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-r2-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-r2-data-"));
  const sockets = new Set();
  const summaries = [];
  const requestBodies = [];
  let chainedBody;
  const server = http.createServer(async (request, response) => {
    const { body } = await readRawRequest(request);
    if (request.url.endsWith("/responses")) {
      chainedBody = body;
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(sse({ type: "response.completed", response: { id: "resp_next", status: "completed", output: [] } }));
      return;
    }
    if (body.tools === undefined) {
      summaries.push(body);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(sse({ choices: [{ delta: { content: "BAD" } }] }));
      response.write(sse({ choices: [{ delta: {}, finish_reason: "stop" }] }));
      response.end("data: [DONE]\n\n");
      return;
    }
    requestBodies.push(body);
    const imageUrls = body.messages.flatMap((message) =>
      Array.isArray(message.content)
        ? message.content.filter((part) => part.type === "image_url").map((part) => part.image_url.url)
        : []);
    const currentUser = body.messages.findLast((message) => message.role === "user");
    const hasNewGif = Array.isArray(currentUser.content) && currentUser.content.some((part) => part.text === "New GIF");
    if (hasNewGif ? imageUrls.some((url) => url.startsWith("data:image/svg+xml;")) : imageUrls.length > 0) {
      response.writeHead(413, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Payload too large" } }));
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ delta: { content: "Tiny gif handoff ok." } }] }));
    response.write(sse({ choices: [{ delta: {}, finish_reason: "stop" }] }));
    response.write(sse({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 } }));
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const cfg = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dataDir, { apiStyle: "chat" });
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore(cfg, store);
    const session = await core.newSession(ws);
    const onePxGifBase64 = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
    const stop = await core.prompt(
      session,
      { text: "Tiny gif", images: [{ mimeType: "image/gif", data: onePxGifBase64 }] },
      { emit: async () => {}, requestPermission: async () => "allow" },
      new AbortController().signal,
    );
    assert.equal(stop, "end_turn");
    assert.equal(summaries.length, 0, "must hand off the tiny image without compacting");
    assert.ok(requestBodies.length >= 2);

    // 3. Proactive pruning during Responses chaining does NOT remove accepted earlier tool images or clear responseId
    const chainCore = new HarnessCore({ ...cfg, apiStyle: "responses", responsesPreviousResponseId: true }, store);
    const chainSession = await chainCore.newSession(ws);
    const fakeToolImg = Buffer.alloc(60_000, 9).toString("base64");
    const latestToolImg = Buffer.alloc(1_000, 8).toString("base64");
    chainSession.messages.push(
      { role: "user", content: "Turn 1" },
      { role: "user", origin: "tool", content: [{ type: "image", mimeType: "image/jpeg", data: fakeToolImg }] },
      { role: "assistant", content: "Done turn 1" },
      { role: "user", origin: "tool", content: [{ type: "image", mimeType: "image/jpeg", data: fakeToolImg }] },
      { role: "user", origin: "tool", content: [{ type: "image", mimeType: "image/jpeg", data: latestToolImg }] },
    );
    chainSession.providerResponseState = { responseId: "resp_accepted", nextInputIndex: 3 };
    chainSession.learnedRequestByteLimit = 30_000;
    assert.equal(await chainCore.prompt(
      chainSession,
      { text: "Follow up" },
      { emit: async () => {}, requestPermission: async () => "allow" },
      new AbortController().signal,
    ), "end_turn");
    assert.equal(chainedBody.previous_response_id, "resp_accepted");
    assert.equal(chainSession.providerResponseState?.responseId, "resp_next");
    const chainedImages = chainedBody.input.flatMap((item) => item.content ?? []).filter((part) => part.type === "input_image");
    assert.deepEqual(chainedImages.map((part) => part.image_url), [`data:image/jpeg;base64,${latestToolImg}`]);
    assert.equal(chainSession.messages[3].content[0].type, "text", "older unsent image should be pruned");
    assert.ok(
      Array.isArray(chainSession.messages[1].content) && chainSession.messages[1].content.some((p) => p.type === "image"),
      "earlier accepted tool image must remain untouched during proactive chained pruning",
    );

    // 4. Fork rewrites historySummary references to source temp image directory
    const srcTempDir = store.tempImageDirectory(session.id);
    session.historySummary = `Earlier image saved at "${path.join(srcTempDir, "attached-1.gif")}".`;
    const forked = await core.forkSession(session);
    const forkTempDir = store.tempImageDirectory(forked.id);
    assert.ok(forked.historySummary?.includes(forkTempDir));
    assert.equal(forked.historySummary?.includes(srcTempDir), false);

    await store.deleteAsync(session.id);
    await store.deleteAsync(chainSession.id);
    await store.deleteAsync(forked.id);

    // 5. Drop the oldest user image first, preserving the new attachment on the retry.
    const svgTurnSession = await core.newSession(ws);
    svgTurnSession.messages.push(
      { role: "user", content: [{ type: "text", text: "Earlier SVG" }, { type: "image", mimeType: "image/svg+xml", data: Buffer.alloc(6_000, 65).toString("base64") }] },
      { role: "assistant", content: "Accepted SVG." },
    );
    const svgPerms = [];
    const beforeSvg = requestBodies.length;
    const svgStop = await core.prompt(
      svgTurnSession,
      { text: "New GIF", images: [{ mimeType: "image/gif", data: onePxGifBase64 }] },
      { emit: async () => {}, requestPermission: async (req) => { svgPerms.push(req); return "allow"; } },
      new AbortController().signal,
    );
    assert.equal(svgStop, "end_turn");
    assert.equal(summaries.length, 0);
    assert.equal(svgPerms.length, 0);
    assert.ok(requestBodies.length - beforeSvg >= 2);
    const marker = "[This image was dropped because of size limits.]";
    assert.deepEqual(svgTurnSession.messages[0].content, [
      { type: "text", text: "Earlier SVG" },
      { type: "text", text: marker },
    ]);
    for (const body of requestBodies.slice(beforeSvg)) {
      const currentUser = body.messages.findLast((message) => message.role === "user");
      assert.ok(currentUser.content.some((part) => part.type === "image_url"));
    }
    const acceptedUsers = requestBodies.at(-1).messages.filter((message) => message.role === "user");
    assert.ok(acceptedUsers[0].content.some((part) => part.text === marker));

    await store.deleteAsync(svgTurnSession.id);

    // 6. An unattainable byte target stops at the automatic resolution and quality limits.
    const largeNoisy = makeNoisyOpaquePng(720, 720, 55);
    const tinyTarget = compressImageBuffer(largeNoisy, "image/png", {
      maxOutputBytes: 1,
      forceConvert: true,
    });
    const minimumQuality = compressImageBuffer(largeNoisy, "image/png", {
      maxShortEdge: 350,
      quality: 40,
      forceConvert: true,
    });
    assert.equal(Math.min(tinyTarget.width, tinyTarget.height), 350);
    assert.equal(tinyTarget.data, minimumQuality.data);

  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("unified image formats, 64-byte sniffing, MCP compression/SVG/sniffing, and safe decode-failure fallbacks", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ph-img-unified-ws-"));
  const workspace = new Workspace(ws);
  const sockets = new Set();

  // Build valid BMP and TIFF fixtures + corrupt TIFF fixture (valid magic header, broken body).
  const rgba40 = new Uint8Array(40 * 40 * 4);
  for (let i = 0; i < 40 * 40; i++) {
    rgba40[i * 4] = (i * 7) & 0xff;
    rgba40[i * 4 + 1] = (i * 13) & 0xff;
    rgba40[i * 4 + 2] = (i * 19) & 0xff;
    rgba40[i * 4 + 3] = 255;
  }
  const bmpBuf = Buffer.from(bmp.encode({ width: 40, height: 40, data: Buffer.from(rgba40), bitPP: 24 }).data);
  const tiffBuf = Buffer.from(UTIF.encodeImage(rgba40, 40, 40));
  const corruptTiffBuf = Buffer.concat([Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]), Buffer.alloc(64, 0xff)]);

  // Build an ISO-BMFF ftyp box with major brand "mif1" and compatible brand "avif" at byte offset 36 (past 32 bytes).
  const avifMultiBrandHeader = Buffer.alloc(44);
  avifMultiBrandHeader.writeUInt32BE(44, 0);
  avifMultiBrandHeader.write("ftyp", 4, "ascii");
  avifMultiBrandHeader.write("mif1", 8, "ascii");
  avifMultiBrandHeader.writeUInt32BE(0, 12);
  avifMultiBrandHeader.write("miaf", 16, "ascii");
  avifMultiBrandHeader.write("MA1B", 20, "ascii");
  avifMultiBrandHeader.write("heic", 24, "ascii");
  avifMultiBrandHeader.write("heix", 28, "ascii");
  avifMultiBrandHeader.write("msf1", 32, "ascii");
  avifMultiBrandHeader.write("avif", 36, "ascii");
  avifMultiBrandHeader.write("avis", 40, "ascii");

  // 1. 64-byte AVIF compatible-brand detection + normal and 64-bit extended ftyp box boundary checks.
  assert.equal(detectImageMimeType(avifMultiBrandHeader), "image/avif");
  const nonAvifTrailingAvif = Buffer.alloc(44);
  nonAvifTrailingAvif.writeUInt32BE(24, 0); // ftyp box ends at byte 24
  nonAvifTrailingAvif.write("ftyp", 4, "ascii");
  nonAvifTrailingAvif.write("isom", 8, "ascii");
  nonAvifTrailingAvif.write("mp41", 16, "ascii");
  nonAvifTrailingAvif.write("iso2", 20, "ascii");
  nonAvifTrailingAvif.write("avif", 28, "ascii"); // outside ftyp box
  assert.equal(detectImageMimeType(nonAvifTrailingAvif), undefined);

  // Extended 64-bit ftyp box (size === 1): must honor largesize boundary and not read into following box.
  const extNonAvif = Buffer.alloc(44);
  extNonAvif.writeUInt32BE(1, 0);
  extNonAvif.write("ftyp", 4, "ascii");
  extNonAvif.writeBigUInt64BE(32n, 8); // ftyp ends at byte 32
  extNonAvif.write("isom", 16, "ascii");
  extNonAvif.write("mp41", 24, "ascii");
  extNonAvif.write("iso2", 28, "ascii");
  extNonAvif.write("avif", 36, "ascii"); // outside ftyp box
  assert.equal(detectImageMimeType(extNonAvif), undefined);

  const extValidAvif = Buffer.alloc(40);
  extValidAvif.writeUInt32BE(1, 0);
  extValidAvif.write("ftyp", 4, "ascii");
  extValidAvif.writeBigUInt64BE(36n, 8);
  extValidAvif.write("mif1", 16, "ascii");
  extValidAvif.write("miaf", 24, "ascii");
  extValidAvif.write("avif", 28, "ascii");
  assert.equal(detectImageMimeType(extValidAvif), "image/avif");

  // Build a real AVIF whose ftyp box places "avif" at byte offset 68 (past 64 bytes) to test chunked HTTP sniffing.
  const avifEncWasm = fs.readFileSync(path.resolve("node_modules/@jsquash/avif/codec/enc/avif_enc.wasm"));
  await avifEnc.init(await WebAssembly.compile(new Uint8Array(avifEncWasm)));
  const rawAvif = Buffer.from(
    await avifEnc.default({ data: new Uint8ClampedArray(rgba40), width: 40, height: 40 }),
  );
  const origFtypSize = rawAvif.readUInt32BE(0);
  const paddedFtypSize = 76;
  const delta = paddedFtypSize - origFtypSize;
  const paddedFtyp = Buffer.alloc(paddedFtypSize);
  paddedFtyp.writeUInt32BE(paddedFtypSize, 0);
  paddedFtyp.write("ftyp", 4, "ascii");
  paddedFtyp.write("mif1", 8, "ascii");
  paddedFtyp.writeUInt32BE(0, 12);
  paddedFtyp.write("mif1", 16, "ascii");
  for (let off = 20; off < 64; off += 4) paddedFtyp.write("miaf", off, "ascii");
  paddedFtyp.write("MA1B", 64, "ascii");
  paddedFtyp.write("avif", 68, "ascii");
  paddedFtyp.write("miaf", 72, "ascii");
  const rest = Buffer.from(rawAvif.subarray(origFtypSize));
  // Shift iloc extent_offset inside meta so libavif decodes the padded-ftyp AVIF cleanly.
  const ilocIdx = rest.indexOf("iloc", 0, "ascii");
  if (ilocIdx >= 4 && delta !== 0) {
    const ilocStart = ilocIdx - 4;
    const ilocEnd = ilocStart + rest.readUInt32BE(ilocStart);
    const version = rest[ilocStart + 8];
    const sizeByte1 = rest[ilocStart + 12];
    const sizeByte2 = rest[ilocStart + 13];
    const offsetSize = (sizeByte1 >> 4) & 0xf;
    const lengthSize = sizeByte1 & 0xf;
    const baseOffsetSize = (sizeByte2 >> 4) & 0xf;
    const indexSize = version >= 1 ? sizeByte2 & 0xf : 0;
    let pos = ilocStart + 14;
    const itemCount = version < 2 ? rest.readUInt16BE(pos) : rest.readUInt32BE(pos);
    pos += version < 2 ? 2 : 4;
    for (let item = 0; item < itemCount && pos < ilocEnd; item++) {
      pos += version < 2 ? 2 : 4; // item_ID
      if (version >= 1) pos += 2; // construction_method
      pos += 2; // data_reference_index
      if (baseOffsetSize === 4) {
        rest.writeUInt32BE(rest.readUInt32BE(pos) + delta, pos);
      } else if (baseOffsetSize === 8) {
        rest.writeBigUInt64BE(rest.readBigUInt64BE(pos) + BigInt(delta), pos);
      }
      pos += baseOffsetSize;
      const extentCount = rest.readUInt16BE(pos);
      pos += 2;
      for (let ext = 0; ext < extentCount && pos < ilocEnd; ext++) {
        pos += indexSize;
        if (baseOffsetSize === 0) {
          if (offsetSize === 4) rest.writeUInt32BE(rest.readUInt32BE(pos) + delta, pos);
          else if (offsetSize === 8) rest.writeBigUInt64BE(rest.readBigUInt64BE(pos) + BigInt(delta), pos);
        }
        pos += offsetSize + lengthSize;
      }
    }
  }
  const longHeaderAvifBuf = Buffer.concat([paddedFtyp, rest]);

  const server = http.createServer((req, res) => {
    if (req.url === "/valid.bmp") {
      res.writeHead(200, { "Content-Type": "image/bmp" });
      res.end(bmpBuf);
      return;
    }
    if (req.url === "/chunked.bmp") {
      // Generic Content-Type + 16-byte first chunk to verify streaming sniff waits for full BMP header (18 bytes).
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.write(bmpBuf.subarray(0, 16));
      setTimeout(() => res.end(bmpBuf.subarray(16)), 10);
      return;
    }
    if (req.url === "/chunked-long-header.avif") {
      // Split right at byte 64 (before "avif" at byte 68) to prove chunk-boundary-independent AVIF detection.
      res.writeHead(200, { "Content-Type": "image/avif" });
      res.write(longHeaderAvifBuf.subarray(0, 64));
      setTimeout(() => res.end(longHeaderAvifBuf.subarray(64)), 10);
      return;
    }
    if (req.url === "/valid.tiff") {
      res.writeHead(200, { "Content-Type": "image/tiff" });
      res.end(tiffBuf);
      return;
    }
    if (req.url === "/corrupt.tiff") {
      res.writeHead(200, { "Content-Type": "image/tiff" });
      res.end(corruptTiffBuf);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const fetchCtx = {
      workspace,
      config: { allowLocalWebRequests: true },
      signal: new AbortController().signal,
      supportsImages: true,
    };

    // 2. web_fetch accepts BMP (direct & 16-byte chunked) and TIFF and converts them to JPEG.
    const webBmp = await toolWebFetch({ url: `${baseUrl}/valid.bmp` }, fetchCtx);
    assert.equal(webBmp.isError, false);
    assert.equal(webBmp.images?.length, 1);
    assert.equal(webBmp.images[0].mimeType, "image/jpeg");

    const webChunkedBmp = await toolWebFetch({ url: `${baseUrl}/chunked.bmp` }, fetchCtx);
    assert.equal(webChunkedBmp.isError, false);
    assert.equal(webChunkedBmp.images?.length, 1);
    assert.equal(webChunkedBmp.images[0].mimeType, "image/jpeg");

    const webChunkedAvif = await toolWebFetch({ url: `${baseUrl}/chunked-long-header.avif` }, fetchCtx);
    assert.equal(webChunkedAvif.isError, false);
    assert.equal(webChunkedAvif.images?.length, 1);
    assert.equal(webChunkedAvif.images[0].mimeType, "image/jpeg");

    const webTiff = await toolWebFetch({ url: `${baseUrl}/valid.tiff` }, fetchCtx);
    assert.equal(webTiff.isError, false);
    assert.equal(webTiff.images?.length, 1);
    assert.equal(webTiff.images[0].mimeType, "image/jpeg");

    // 3. Corrupt must-convert TIFF throws cleanly in both web_fetch and read_file instead of passing raw TIFF to the model.
    await assert.rejects(
      () => toolWebFetch({ url: `${baseUrl}/corrupt.tiff` }, fetchCtx),
      /could not be decoded or converted/i,
    );
    const corruptTiffPath = path.join(ws, "corrupt.tiff");
    fs.writeFileSync(corruptTiffPath, corruptTiffBuf);
    await assert.rejects(
      () =>
        toolReadFile(
          { path: "corrupt.tiff" },
          { workspace, config: {}, signal: new AbortController().signal, supportsImages: true },
        ),
      /could not be decoded or converted/i,
    );

    // 4. MCP sniffs mislabeled image bytes, reads SVG as text, omits unsupported/corrupt images, and compresses >20 MB BMPs.
    const jpegBuf = makeJpegBuffer(80, 60);
    const svgText = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>';
    const heicBytes = Buffer.from([0x00, 0x00, 0x00, 0x18, ...Buffer.from("ftypheic"), 0, 0, 0, 0, ...Buffer.from("mif1heic")]);

    const mcpMislabeled = await convertMcpCallResult(
      { content: [{ type: "image", mimeType: "image/png", data: jpegBuf.toString("base64") }] },
      "screenshot",
    );
    assert.equal(mcpMislabeled.images?.length, 1);
    assert.equal(mcpMislabeled.images[0].mimeType, "image/jpeg");

    const mcpSvg = await convertMcpCallResult(
      { content: [{ type: "image", mimeType: "image/svg+xml", data: Buffer.from(svgText, "utf8").toString("base64") }] },
      "diagram",
    );
    assert.equal(mcpSvg.images, undefined, "SVG should be returned as text, not binary image");
    assert.ok(mcpSvg.text.includes("<rect width=\"10\" height=\"10\"/>"));

    const mcpHeic = await convertMcpCallResult(
      { content: [{ type: "image", mimeType: "image/heic", data: heicBytes.toString("base64") }] },
      "photo",
    );
    assert.equal(mcpHeic.images, undefined);
    assert.match(mcpHeic.text, /unsupported image format/i);

    const mcpCorruptTiff = await convertResourceReadResult(
      { contents: [{ uri: "file:///bad.tiff", mimeType: "image/tiff", blob: corruptTiffBuf.toString("base64") }] },
      "file:///bad.tiff",
    );
    assert.equal(mcpCorruptTiff.images, undefined);
    assert.match(mcpCorruptTiff.text, /could not decode or convert/i);

    // Non-image bytes declared as image/png must be omitted rather than forwarded as a PNG attachment.
    const mcpPlainTextAsPng = await convertMcpCallResult(
      { content: [{ type: "image", mimeType: "image/png", data: Buffer.from("not actually a png", "utf8").toString("base64") }] },
      "fake-png",
    );
    assert.equal(mcpPlainTextAsPng.images, undefined);
    assert.match(mcpPlainTextAsPng.text, /not a valid supported image/i);

    // MCP resource blobs with generic/missing MIME sniff valid images (e.g. JPEG labeled application/octet-stream).
    const mcpOctetJpegCall = await convertMcpCallResult(
      {
        content: [
          {
            type: "resource",
            resource: {
              uri: "file:///photo.bin",
              mimeType: "application/octet-stream",
              blob: jpegBuf.toString("base64"),
            },
          },
        ],
      },
      "fetch-blob",
    );
    assert.equal(mcpOctetJpegCall.images?.length, 1);
    assert.equal(mcpOctetJpegCall.images[0].mimeType, "image/jpeg");

    const mcpMissingMimeResource = await convertResourceReadResult(
      { contents: [{ uri: "file:///no-mime", blob: jpegBuf.toString("base64") }] },
      "file:///no-mime",
    );
    assert.equal(mcpMissingMimeResource.images?.length, 1);
    assert.equal(mcpMissingMimeResource.images[0].mimeType, "image/jpeg");

    // UTF-16LE BOM and BOM-less charset-declared SVGs decode as readable text, and large SVGs keep an accurate omission count.
    const utf16SvgBuf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(svgText, "utf16le")]);
    const mcpUtf16Svg = await convertMcpCallResult(
      { content: [{ type: "image", mimeType: "image/svg+xml", data: utf16SvgBuf.toString("base64") }] },
      "utf16-svg",
    );
    assert.equal(mcpUtf16Svg.images, undefined);
    assert.ok(mcpUtf16Svg.text.includes("<rect width=\"10\" height=\"10\"/>"));

    const mcpBomlessUtf16Svg = await convertMcpCallResult(
      {
        content: [
          {
            type: "image",
            mimeType: "image/svg+xml; charset=utf-16le",
            data: Buffer.from(svgText, "utf16le").toString("base64"),
          },
        ],
      },
      "bomless-utf16-svg",
    );
    assert.equal(mcpBomlessUtf16Svg.images, undefined);
    assert.ok(mcpBomlessUtf16Svg.text.includes("<rect width=\"10\" height=\"10\"/>"));

    const hugeSvgBuf = Buffer.from(`<svg>${"<g/>".repeat(150_000)}</svg>`, "utf8");
    const mcpHugeSvg = await convertMcpCallResult(
      { content: [{ type: "image", mimeType: "image/svg+xml", data: hugeSvgBuf.toString("base64") }] },
      "huge-svg",
    );
    assert.equal(mcpHugeSvg.images, undefined);
    assert.ok(mcpHugeSvg.text.length <= 48_000, `expected bounded SVG text <= 48000, got ${mcpHugeSvg.text.length} chars`);
    assert.ok(mcpHugeSvg.text.includes("<svg>") && mcpHugeSvg.text.includes("</svg>"));
    assert.match(mcpHugeSvg.text, /55\d{4} bytes omitted from 600011-byte SVG/);

    // Leading whitespace in MCP resource MIME routes identically to normalized image processing.
    const mcpLeadingSpaceMime = await convertResourceReadResult(
      { contents: [{ uri: "file:///spaced.jpg", mimeType: " image/jpeg", blob: jpegBuf.toString("base64") }] },
      "file:///spaced.jpg",
    );
    assert.equal(mcpLeadingSpaceMime.images?.length, 1);
    assert.equal(mcpLeadingSpaceMime.images[0].mimeType, "image/jpeg");

    // Effective MCP raw image limit fits well inside the 128 Mi-char JSON-RPC transport cap after 4/3 base64 expansion.
    assert.ok(Math.ceil(MAX_MCP_RAW_IMAGE_BYTES / 3) * 4 < MAX_MCP_MESSAGE_CHARS);

    // >20 MB compressible 24-bit BMP (~21 MB) compresses cleanly in MCP instead of failing pre-compression 20 MB gate.
    const hugeBmpW = 2660;
    const hugeBmpH = 2660;
    const rowStride = Math.ceil((hugeBmpW * 3) / 4) * 4;
    const hugeBmp = Buffer.alloc(54 + rowStride * hugeBmpH, 0x7f);
    hugeBmp.fill(0, 0, 54);
    hugeBmp.write("BM", 0, "ascii");
    hugeBmp.writeUInt32LE(hugeBmp.length, 2);
    hugeBmp.writeUInt32LE(54, 10);
    hugeBmp.writeUInt32LE(40, 14);
    hugeBmp.writeInt32LE(hugeBmpW, 18);
    hugeBmp.writeInt32LE(hugeBmpH, 22);
    hugeBmp.writeUInt16LE(1, 26);
    hugeBmp.writeUInt16LE(24, 28);
    hugeBmp.writeUInt32LE(rowStride * hugeBmpH, 34);
    assert.ok(hugeBmp.length > 20 * 1024 * 1024);

    const mcpHugeBmp = await convertPromptResult(
      { messages: [{ role: "user", content: { type: "image", mimeType: "image/bmp", data: hugeBmp.toString("base64") } }] },
      "huge-bmp",
    );
    assert.equal(mcpHugeBmp.images?.length, 1, "21 MB compressible BMP should compress to JPEG and succeed in MCP");
    assert.equal(mcpHugeBmp.images[0].mimeType, "image/jpeg");
    assert.ok(Buffer.from(mcpHugeBmp.images[0].data, "base64").length < 500 * 1024);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
