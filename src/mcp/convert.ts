import { compressImageBufferAsync } from "../imageCompress.js";
import { isCompressibleImageMime, isProviderNativeImageMime, normalizeImageBaseMime } from "../imageDecoders.js";
import { normalizeAudioMime, normalizeMimeType } from "../llm/chat.js";
import { truncateMiddle } from "../tools.js";
import { detectUtf16Bom, isBinary } from "../tools/common.js";
import { detectImageMimeType, MAX_IMAGE_HEADER_PEEK_BYTES, requiredImageHeaderBytes } from "../tools/read/common.js";
import type { McpCallOutcome, ToolContent, ToolKind, WireContentPart, WireImage } from "../types.js";
import { checkMcpAttachment, checkMcpImage, isRecord, MAX_ACP_TEXT, MAX_MCP_ACP_BLOCKS, MAX_MCP_ACP_TEXT_CHARS, MAX_MCP_IMAGE_BYTES, MAX_MCP_RAW_OUTPUT_CHARS, MAX_MCP_RESULT_IMAGE_CHARS, MAX_MODEL_TOOL_TEXT, type McpRemoteTool } from "./types.js";

const MAX_BLOB_PREFIX_BASE64_CHARS = Math.ceil(MAX_IMAGE_HEADER_PEEK_BYTES / 3) * 4;

function isDeclaredImageMime(mimeType: string | undefined): boolean {
  return mimeType !== undefined && normalizeImageBaseMime(mimeType).startsWith("image/");
}

function isDeclaredPdfMime(mimeType: string | undefined): boolean {
  return mimeType !== undefined && normalizeMimeType(mimeType) === "application/pdf";
}

function isDeclaredAudioMime(mimeType: string | undefined): boolean {
  return mimeType !== undefined && normalizeMimeType(mimeType).startsWith("audio/");
}

function sniffPdfBlob(base64Data: string): boolean {
  if (base64Data.length < 8) return false;
  const cleanPrefix = base64Data.slice(0, 16).replace(/\s+/gu, "");
  if (cleanPrefix.length < 8) return false;
  const prefixBuf = Buffer.from(cleanPrefix.slice(0, 8), "base64");
  return prefixBuf.length >= 5 && prefixBuf.subarray(0, 5).toString("ascii") === "%PDF-";
}

const OGG_AUDIO_CODEC_SIGNATURES = [
  Buffer.from("\x01vorbis", "latin1"),
  Buffer.from("OpusHead", "ascii"),
  Buffer.from("\x7fFLAC", "latin1"),
  Buffer.from("Speex   ", "ascii"),
];

const OGG_VIDEO_CODEC_SIGNATURES = [
  Buffer.from("\x80theora", "latin1"),
  Buffer.from("BBCD", "ascii"),
  Buffer.from("\x80daala", "latin1"),
  Buffer.from("OVP80", "ascii"),
  Buffer.from("fishead\x00", "latin1"),
];

const MPEG1_LAYER3_BITRATES_KBPS: readonly number[] = [
  0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
];

const MPEG2_LAYER3_BITRATES_KBPS: readonly number[] = [
  0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160,
];

const MPEG_SAMPLE_RATES_HZ: Record<number, readonly number[]> = {
  3: [44_100, 48_000, 32_000],
  2: [22_050, 24_000, 16_000],
  0: [11_025, 12_000, 8_000],
};

function oggFirstPagePayload(buffer: Buffer): Buffer | undefined {
  if (buffer.length < 27 || buffer.subarray(0, 4).toString("ascii") !== "OggS" || buffer[4] !== 0) {
    return undefined;
  }
  const segmentCount = buffer[26]!;
  const headerEnd = 27 + segmentCount;
  if (buffer.length <= headerEnd) return undefined;
  return buffer.subarray(headerEnd);
}

function startsWithAny(buffer: Buffer, signatures: readonly Buffer[]): boolean {
  return signatures.some(
    (sig) => buffer.length >= sig.length && buffer.subarray(0, sig.length).equals(sig),
  );
}

function decodeBase64Slice(base64Data: string, byteOffset: number, byteLength: number): Buffer | undefined {
  if (byteOffset < 0 || byteLength <= 0) return undefined;
  const startGroup = Math.floor(byteOffset / 3);
  const startChar = startGroup * 4;
  const endGroup = Math.ceil((byteOffset + byteLength) / 3);
  const endChar = endGroup * 4;
  if (startChar >= base64Data.length) return undefined;
  const chunk = base64Data.slice(startChar, Math.min(endChar, base64Data.length));
  if (chunk.length < 4 || chunk.length % 4 !== 0) return undefined;
  const decoded = Buffer.from(chunk, "base64");
  const localOffset = byteOffset - startGroup * 3;
  if (localOffset + byteLength > decoded.length) return undefined;
  return decoded.subarray(localOffset, localOffset + byteLength);
}

function mp3FrameSize(buffer: Buffer, offset: number): number {
  if (offset + 4 > buffer.length) return -1;
  const b0 = buffer[offset]!;
  const b1 = buffer[offset + 1]!;
  const b2 = buffer[offset + 2]!;
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return -1;
  const versionBits = (b1 >> 3) & 0x03;
  const layerBits = (b1 >> 1) & 0x03;
  const bitrateIndex = (b2 >> 4) & 0x0f;
  const sampleRateIndex = (b2 >> 2) & 0x03;
  const padding = (b2 >> 1) & 0x01;
  // Only MPEG Layer III (MP3) frames are accepted; reject Layer I/II (MP1/MP2) and reserved fields.
  if (versionBits === 1 || layerBits !== 1 || bitrateIndex === 15 || sampleRateIndex === 3) {
    return -1;
  }
  const sampleRate = MPEG_SAMPLE_RATES_HZ[versionBits]?.[sampleRateIndex];
  if (sampleRate === undefined) return -1;
  if (bitrateIndex === 0) return 0;
  const bitrateTable = versionBits === 3 ? MPEG1_LAYER3_BITRATES_KBPS : MPEG2_LAYER3_BITRATES_KBPS;
  const bitrateKbps = bitrateTable[bitrateIndex];
  if (bitrateKbps === undefined || bitrateKbps === 0) return -1;
  const bitrateBps = bitrateKbps * 1000;
  const factor = versionBits === 3 ? 144 : 72;
  return Math.floor((factor * bitrateBps) / sampleRate) + padding;
}

function parseId3v2Offset(
  base64Data: string,
  prefix: Buffer,
  totalBytes: number,
): { ok: true; audioOffset: number } | { ok: false } {
  let offset = 0;
  for (let tags = 0; tags < 4; tags++) {
    const header =
      offset + 10 <= prefix.length
        ? prefix.subarray(offset, offset + 10)
        : decodeBase64Slice(base64Data, offset, 10);
    if (header === undefined || header.length < 10) {
      return tags === 0 ? { ok: false } : { ok: true, audioOffset: offset };
    }
    if (header.subarray(0, 3).toString("ascii") !== "ID3") {
      return { ok: true, audioOffset: offset };
    }
    if (
      (header[6]! & 0x80) !== 0 ||
      (header[7]! & 0x80) !== 0 ||
      (header[8]! & 0x80) !== 0 ||
      (header[9]! & 0x80) !== 0
    ) {
      return { ok: false };
    }
    const tagSize =
      ((header[6]! & 0x7f) << 21) |
      ((header[7]! & 0x7f) << 14) |
      ((header[8]! & 0x7f) << 7) |
      (header[9]! & 0x7f);
    const footerBytes = (header[5]! & 0x10) !== 0 ? 10 : 0;
    const nextOffset = offset + 10 + tagSize + footerBytes;
    if (nextOffset > totalBytes) return { ok: false };
    offset = nextOffset;
  }
  return { ok: true, audioOffset: offset };
}

function validateMp3Payload(
  base64Data: string,
  prefix: Buffer,
  totalBytes: number,
): "ok" | "invalid" | "truncated" {
  let audioOffset = 0;
  if (prefix.length >= 3 && prefix.subarray(0, 3).toString("ascii") === "ID3") {
    const id3 = parseId3v2Offset(base64Data, prefix, totalBytes);
    if (!id3.ok) return "truncated";
    audioOffset = id3.audioOffset;
  }
  if (totalBytes < audioOffset + 4) return "truncated";
  const frameHeader =
    audioOffset + 4 <= prefix.length
      ? prefix.subarray(audioOffset, audioOffset + 4)
      : decodeBase64Slice(base64Data, audioOffset, 4);
  if (frameHeader === undefined || frameHeader.length < 4) return "truncated";
  const frameSize = mp3FrameSize(frameHeader, 0);
  if (frameSize < 0) return "invalid";
  if (frameSize === 0) return totalBytes <= audioOffset + 4 ? "truncated" : "ok";
  return totalBytes < audioOffset + frameSize ? "truncated" : "ok";
}

function sniffAudioMime(buffer: Buffer, options?: { strictAudioOnly?: boolean }): string | undefined {
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WAVE"
  ) {
    return "audio/wav";
  }
  if (buffer.length >= 3 && buffer.subarray(0, 3).toString("ascii") === "ID3") {
    return "audio/mpeg";
  }
  if (mp3FrameSize(buffer, 0) >= 0) {
    return "audio/mpeg";
  }
  if (buffer.length >= 8 && buffer.subarray(4, 8).toString("ascii") === "ftyp") {
    if (options?.strictAudioOnly === true) {
      const brand = buffer.length >= 12 ? buffer.subarray(8, 12).toString("ascii") : "";
      if (brand === "M4A " || brand === "M4B ") return "audio/mp4";
      return undefined;
    }
    return "audio/mp4";
  }
  if (
    buffer.length >= 4 &&
    buffer[0] === 0x1a &&
    buffer[1] === 0x45 &&
    buffer[2] === 0xdf &&
    buffer[3] === 0xa3
  ) {
    return options?.strictAudioOnly === true ? undefined : "audio/webm";
  }
  if (buffer.length >= 4 && buffer.subarray(0, 4).toString("ascii") === "OggS") {
    const payload = oggFirstPagePayload(buffer);
    if (options?.strictAudioOnly === true) {
      return payload !== undefined && startsWithAny(payload, OGG_AUDIO_CODEC_SIGNATURES)
        ? "audio/ogg"
        : undefined;
    }
    if (payload !== undefined && startsWithAny(payload, OGG_VIDEO_CODEC_SIGNATURES)) {
      return undefined;
    }
    return "audio/ogg";
  }
  return undefined;
}

function sniffAudioBlobHeader(
  base64Data: string,
  options?: { strictAudioOnly?: boolean },
): { mimeType: string; prefix: Buffer } | undefined {
  // 400 base64 chars decode to 300 bytes, enough for a full Ogg page header (27 + 255 segment bytes).
  const cleanPrefix = base64Data.slice(0, 400).replace(/\s+/gu, "");
  const alignedLen = cleanPrefix.length - (cleanPrefix.length % 4);
  if (alignedLen < 4) return undefined;
  const prefix = Buffer.from(cleanPrefix.slice(0, alignedLen), "base64");
  const mimeType = sniffAudioMime(prefix, options);
  return mimeType === undefined ? undefined : { mimeType, prefix };
}

function sniffAudioBlobMime(
  base64Data: string,
  options?: { strictAudioOnly?: boolean },
): string | undefined {
  return sniffAudioBlobHeader(base64Data, options)?.mimeType;
}

function isTruncatedAudioPayload(mimeType: string, prefix: Buffer, totalBytes: number): boolean {
  if (mimeType === "audio/wav") {
    if (totalBytes < 44 || prefix.length < 16) return true;
    const riffSize = prefix.readUInt32LE(4);
    if (riffSize > 0 && riffSize < 0xffffffff && (riffSize < 36 || totalBytes < 8 + riffSize)) {
      return true;
    }
    return false;
  }
  if (mimeType === "audio/mp4") {
    if (totalBytes < 16 || prefix.length < 8) return true;
    const boxSize = prefix.readUInt32BE(0);
    return boxSize > 0 && (boxSize < 8 || totalBytes < boxSize);
  }
  if (mimeType === "audio/ogg") {
    if (totalBytes < 27 || prefix.length < 27 || prefix[4] !== 0) return true;
    const segmentCount = prefix[26]!;
    const headerEnd = 27 + segmentCount;
    if (totalBytes < headerEnd || prefix.length < headerEnd) return true;
    let pageBodyBytes = 0;
    for (let i = 0; i < segmentCount; i++) {
      pageBodyBytes += prefix[27 + i]!;
    }
    return totalBytes < headerEnd + pageBodyBytes;
  }
  if (mimeType === "audio/webm") {
    return totalBytes < 16;
  }
  return false;
}

function truncatePreservingNotices(
  sourceText: string,
  allParts: readonly string[],
  omissionNotices: readonly string[],
  maxChars: number,
): string {
  const truncated = truncateMiddle(sourceText, maxChars);
  if (omissionNotices.length === 0 || omissionNotices.every((notice) => truncated.includes(notice))) {
    return truncated;
  }
  const noticeBlock = truncateMiddle(omissionNotices.join("\n"), Math.min(4_000, Math.floor(maxChars * 0.4)));
  const remaining = Math.max(0, maxChars - noticeBlock.length - 2);
  const otherText = allParts
    .filter((part) => !omissionNotices.includes(part))
    .join("\n\n")
    .trim();
  return remaining > 0 && otherText.length > 0
    ? `${truncateMiddle(otherText, remaining)}\n\n${noticeBlock}`
    : noticeBlock;
}

function inferPdfFilename(uri: string): string {
  const rawName = uri.split(/[?#]/u)[0]?.split(/[\\/]/u).at(-1) ?? "";
  let filename: string;
  try {
    filename = decodeURIComponent(rawName);
  } catch {
    filename = rawName;
  }
  filename = filename.replace(/[\\/<>:"|?*\x00-\x1f\x7f]/gu, "_").trim() || "document.pdf";
  return filename.toLowerCase().endsWith(".pdf") ? filename : `${filename}.pdf`;
}

function estimateBase64Bytes(data: string): number {
  const trimmed = data.trim();
  const padding = trimmed.endsWith("==") ? 2 : trimmed.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding);
}

type ProcessedMcpAudio =
  | { kind: "omitted"; text: string }
  | { kind: "audio"; part: Extract<WireContentPart, { type: "audio" }>; bytes: number };

function processMcpAudio(
  data: string,
  declaredMimeType: string,
  uri?: string,
): ProcessedMcpAudio {
  const normalized = normalizeAudioMime(declaredMimeType);
  if (normalized === undefined) {
    return {
      kind: "omitted",
      text: `[audio omitted: unsupported audio format (${declaredMimeType}) — not passed to the model]`,
    };
  }
  const checked = checkMcpAttachment(data, normalized, "audio");
  if (!checked.ok) return { kind: "omitted", text: checked.text };
  const sniffed = sniffAudioBlobHeader(data);
  if (sniffed === undefined || sniffed.mimeType !== normalized) {
    return {
      kind: "omitted",
      text: `[audio omitted: data is not valid ${normalized} audio (${declaredMimeType}) — not passed to the model]`,
    };
  }
  if (normalized === "audio/mpeg") {
    const mp3Status = validateMp3Payload(data, sniffed.prefix, checked.bytes);
    if (mp3Status === "invalid") {
      return {
        kind: "omitted",
        text: `[audio omitted: data is not valid ${normalized} audio (${declaredMimeType}) — not passed to the model]`,
      };
    }
    if (mp3Status === "truncated") {
      return {
        kind: "omitted",
        text: `[audio omitted: ${normalized} audio data appears truncated (${checked.bytes} bytes) — not passed to the model]`,
      };
    }
  } else if (isTruncatedAudioPayload(normalized, sniffed.prefix, checked.bytes)) {
    return {
      kind: "omitted",
      text: `[audio omitted: ${normalized} audio data appears truncated (${checked.bytes} bytes) — not passed to the model]`,
    };
  }
  return {
    kind: "audio",
    part: {
      type: "audio",
      mimeType: normalized,
      data,
      ...(uri === undefined ? {} : { uri }),
    },
    bytes: checked.bytes,
  };
}

type ProcessedMcpPdf =
  | { kind: "omitted"; text: string }
  | { kind: "pdf"; part: Extract<WireContentPart, { type: "file" }>; bytes: number };

function processMcpPdf(
  data: string,
  declaredMimeType: string,
  uri: string,
): ProcessedMcpPdf {
  const checked = checkMcpAttachment(data, "application/pdf", "PDF");
  if (!checked.ok) return { kind: "omitted", text: checked.text };
  if (!sniffPdfBlob(data)) {
    return {
      kind: "omitted",
      text: `[PDF omitted: ${uri} is not valid PDF data (${declaredMimeType}) — not passed to the model]`,
    };
  }
  return {
    kind: "pdf",
    part: {
      type: "file",
      mimeType: "application/pdf",
      filename: inferPdfFilename(uri),
      uri,
      data,
    },
    bytes: checked.bytes,
  };
}

function isSniffableResourceMime(mimeType: string | undefined): boolean {
  if (mimeType === undefined) return true;
  const base = normalizeImageBaseMime(mimeType);
  return base.length === 0 || base === "application/octet-stream" || base === "binary";
}

function extractMimeCharset(mimeType: string): string | undefined {
  const parts = mimeType.split(";").slice(1);
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    if (key !== "charset") continue;
    const value = part.slice(eq + 1).trim().replace(/^["']|["']$/gu, "").trim().toLowerCase();
    if (value.length > 0) return value;
  }
  return undefined;
}

function isExplicitWideTextCharset(charset: string | undefined): boolean {
  return (
    charset === "utf-16" ||
    charset === "utf-16le" ||
    charset === "utf-16be" ||
    charset === "utf16" ||
    charset === "utf16le" ||
    charset === "utf16be" ||
    charset === "ucs-2"
  );
}

function makeTextDecoder(encoding: string): TextDecoder {
  try {
    return new TextDecoder(encoding, { fatal: false });
  } catch {
    return new TextDecoder("utf-8", { fatal: false });
  }
}

function sniffBlobImageMime(base64Data: string): string | undefined {
  if (base64Data.length === 0) return undefined;
  const cleanPrefix = base64Data.slice(0, MAX_BLOB_PREFIX_BASE64_CHARS).replace(/\s+/gu, "");
  const alignedLen = cleanPrefix.length - (cleanPrefix.length % 4);
  if (alignedLen < 4) return undefined;
  const prefixBuf = Buffer.from(cleanPrefix.slice(0, alignedLen), "base64");
  return detectImageMimeType(prefixBuf);
}

function decodeBoundedSvgText(
  buffer: Buffer,
  encoding: string,
): string {
  const decoder = makeTextDecoder(encoding);
  const maxPreviewChars = Math.max(1_024, MAX_MODEL_TOOL_TEXT - 512);
  const headChars = Math.floor(maxPreviewChars * 0.6);
  const tailChars = maxPreviewChars - headChars;
  const maxDecodeBytes = MAX_MODEL_TOOL_TEXT * 4;
  if (buffer.length <= maxDecodeBytes) {
    const decoded = decoder.decode(buffer);
    if (decoded.length <= maxPreviewChars) return decoded;
    const omittedChars = decoded.length - headChars - tailChars;
    return `${decoded.slice(0, headChars)}\n... (${omittedChars} chars omitted) ...\n${decoded.slice(-tailChars)}`;
  }
  const halfBytes = Math.floor(maxDecodeBytes / 2) & ~1;
  const headText = decoder.decode(buffer.subarray(0, halfBytes));
  const tailStart = (buffer.length - halfBytes) & ~1;
  const tailText = makeTextDecoder(decoder.encoding).decode(buffer.subarray(tailStart));
  const keptHead = headText.slice(0, headChars);
  const keptTail = tailText.slice(-tailChars);
  const bytesPerCodeUnit = decoder.encoding.startsWith("utf-16") ? 2 : 1;
  const approxKeptBytes =
    bytesPerCodeUnit === 2
      ? (keptHead.length + keptTail.length) * 2
      : Buffer.byteLength(keptHead, "utf8") + Buffer.byteLength(keptTail, "utf8");
  const omittedBytes = Math.max(1, buffer.length - approxKeptBytes);
  return `${keptHead}\n... (${omittedBytes} bytes omitted from ${buffer.length}-byte SVG) ...\n${keptTail}`;
}

type ProcessedMcpImage =
  | { kind: "omitted"; text: string }
  | { kind: "svg_text"; text: string }
  | { kind: "image"; mimeType: string; data: string; converted: boolean; note?: string };

async function processMcpImage(
  data: string,
  declaredMimeType: string,
  signal?: AbortSignal,
): Promise<ProcessedMcpImage> {
  const omitted = checkMcpImage(data, declaredMimeType);
  if (omitted !== undefined) return { kind: "omitted", text: omitted };
  const buffer = Buffer.from(data, "base64");
  const sniffedMime = detectImageMimeType(buffer.subarray(0, requiredImageHeaderBytes(buffer)));
  const normalizedDeclared = normalizeImageBaseMime(declaredMimeType);
  if (sniffedMime === undefined) {
    if (normalizedDeclared === "image/svg+xml") {
      const bomEncoding = detectUtf16Bom(buffer);
      const headerCharset = extractMimeCharset(declaredMimeType);
      const isWideCharset = bomEncoding !== undefined || isExplicitWideTextCharset(headerCharset);
      if (!isWideCharset && isBinary(buffer.subarray(0, Math.min(buffer.length, 8_192)))) {
        return { kind: "omitted", text: `[image omitted: invalid binary SVG data (${declaredMimeType})]` };
      }
      return { kind: "svg_text", text: decodeBoundedSvgText(buffer, bomEncoding ?? headerCharset ?? "utf-8") };
    }
    if (!isCompressibleImageMime(normalizedDeclared)) {
      return { kind: "omitted", text: `[image omitted: unsupported image format (${normalizedDeclared || declaredMimeType})]` };
    }
    return { kind: "omitted", text: `[image omitted: data is not a valid supported image (${declaredMimeType})]` };
  }
  if (!isCompressibleImageMime(sniffedMime)) {
    return { kind: "omitted", text: `[image omitted: unsupported image format (${sniffedMime})]` };
  }
  const compressed = await compressImageBufferAsync(buffer, sniffedMime, {
    precomputedBase64: data,
    signal,
  });
  if (compressed.exceedsResolutionLimit) {
    return { kind: "omitted", text: `[image omitted: ${sniffedMime} exceeds supported resolution limits]` };
  }
  if (!compressed.converted && !isProviderNativeImageMime(compressed.mimeType)) {
    return { kind: "omitted", text: `[image omitted: could not decode or convert ${sniffedMime} image]` };
  }
  if (compressed.rawBytes > MAX_MCP_IMAGE_BYTES) {
    return {
      kind: "omitted",
      text: `[image omitted: ${compressed.mimeType} exceeds the ${MAX_MCP_IMAGE_BYTES} byte limit after compression (${compressed.rawBytes} bytes)]`,
    };
  }
  return {
    kind: "image",
    mimeType: compressed.mimeType,
    data: compressed.data,
    converted: compressed.converted || normalizeImageBaseMime(compressed.mimeType) !== normalizedDeclared,
    ...(compressed.note === undefined ? {} : { note: compressed.note }),
  };
}

function boundMcpRawOutput(value: unknown): unknown {
  let budget = MAX_MCP_RAW_OUTPUT_CHARS;
  const seen = new WeakSet<object>();
  const visit = (item: unknown, depth: number): unknown => {
    if (budget <= 0 || depth > 20) return "[truncated]";
    if (typeof item === "string") {
      const allowed = Math.max(0, budget);
      budget -= Math.min(item.length, allowed) + 4;
      return item.length > allowed ? `${item.slice(0, Math.max(0, allowed - 15))}...[truncated]` : item;
    }
    if (item === null || typeof item !== "object") { budget -= 16; return item; }
    if (seen.has(item)) return "[circular]";
    seen.add(item);
    if (Array.isArray(item)) {
      const result: unknown[] = [];
      for (const entry of item) {
        if (budget <= 0 || result.length >= 1000) { result.push("[truncated]"); break; }
        budget -= 2;
        result.push(visit(entry, depth + 1));
      }
      seen.delete(item);
      return result;
    }
    const result: Record<string, unknown> = {};
    let count = 0;
    for (const key in item) {
      if (!Object.hasOwn(item, key)) continue;
      if (budget <= 0 || count++ >= 1000 || key.length > budget) { result._truncated = true; break; }
      budget -= key.length + 4;
      Object.defineProperty(result, key, { value: visit((item as Record<string, unknown>)[key], depth + 1), enumerable: true, writable: true, configurable: true });
    }
    seen.delete(item);
    return result;
  };
  const bounded = visit(value, 0);
  const serialized = JSON.stringify(bounded);
  if (serialized === undefined || serialized.length <= MAX_MCP_RAW_OUTPUT_CHARS) return bounded;
  // The preview is itself a JSON string, so quotes, backslashes and control
  // characters can expand again when the result is persisted.
  let low = 0;
  let high = Math.min(serialized.length, MAX_MCP_RAW_OUTPUT_CHARS);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const candidate = { truncated: true, preview: serialized.slice(0, middle) };
    if (JSON.stringify(candidate).length <= MAX_MCP_RAW_OUTPUT_CHARS) low = middle;
    else high = middle - 1;
  }
  return { truncated: true, preview: serialized.slice(0, low) };
}

function isMcpOmissionNoticeBlock(
  block: ToolContent,
): block is { type: "content"; content: { type: "text"; text: string } } {
  return (
    block.type === "content" &&
    block.content.type === "text" &&
    /^\[(?:image|audio|PDF|Binary resource) omitted: /u.test(block.content.text)
  );
}

export function boundMcpOutcome(outcome: McpCallOutcome): McpCallOutcome {
  let mediaChars = 0;
  let imagesOmitted = false;
  const images = outcome.images?.filter((image) => {
    if (mediaChars + image.data.length > MAX_MCP_RESULT_IMAGE_CHARS) { imagesOmitted = true; return false; }
    mediaChars += image.data.length;
    return true;
  });
  let attachmentsOmitted = false;
  const attachments = outcome.attachments?.filter((attachment) => {
    if (mediaChars + attachment.data.length > MAX_MCP_RESULT_IMAGE_CHARS) { attachmentsOmitted = true; return false; }
    mediaChars += attachment.data.length;
    return true;
  });
  let acpImageChars = 0;
  let acpTextChars = 0;
  let contentOmitted = false;
  const rawAcpBlocks = outcome.acpContent ?? [];
  let rawNoticeChars = 0;
  let noticeBlockCount = 0;
  for (const block of rawAcpBlocks) {
    if (isMcpOmissionNoticeBlock(block)) {
      rawNoticeChars += block.content.text.length;
      noticeBlockCount += 1;
    }
  }
  let remainingReservedNoticeChars = Math.min(
    rawNoticeChars,
    Math.min(4_000, Math.floor(MAX_MCP_ACP_TEXT_CHARS * 0.4)),
  );
  let remainingReservedNoticeBlocks = Math.min(noticeBlockCount, 10);
  const acpContent: ToolContent[] = [];
  for (const block of rawAcpBlocks) {
    if (isMcpOmissionNoticeBlock(block)) {
      if (acpContent.length >= MAX_MCP_ACP_BLOCKS) { contentOmitted = true; continue; }
      const remaining = MAX_MCP_ACP_TEXT_CHARS - acpTextChars;
      if (remaining <= 0) { contentOmitted = true; continue; }
      const text = block.content.text.slice(0, remaining);
      if (text.length < block.content.text.length) contentOmitted = true;
      acpTextChars += text.length;
      remainingReservedNoticeChars = Math.max(0, remainingReservedNoticeChars - text.length);
      remainingReservedNoticeBlocks = Math.max(0, remainingReservedNoticeBlocks - 1);
      acpContent.push({ type: "content", content: { type: "text", text } });
      continue;
    }
    if (acpContent.length >= MAX_MCP_ACP_BLOCKS - remainingReservedNoticeBlocks) {
      contentOmitted = true;
      continue;
    }
    if (block.type === "content" && block.content.type === "image") {
      if (acpImageChars + block.content.data.length > MAX_MCP_RESULT_IMAGE_CHARS) { contentOmitted = true; continue; }
      acpImageChars += block.content.data.length;
      acpContent.push(block);
    } else if (block.type === "content" && block.content.type === "text") {
      const remaining = MAX_MCP_ACP_TEXT_CHARS - remainingReservedNoticeChars - acpTextChars;
      if (remaining <= 0) { contentOmitted = true; continue; }
      const text = block.content.text.slice(0, remaining);
      if (text.length < block.content.text.length) contentOmitted = true;
      acpTextChars += text.length;
      acpContent.push({ type: "content", content: { type: "text", text } });
    } else {
      // Direct MCP conversion produces content blocks; do not persist unbounded extras.
      contentOmitted = true;
    }
  }
  if (contentOmitted) acpContent.push({ type: "content", content: { type: "text", text: "[Additional MCP content omitted due to result limits.]" } });
  const omissionNotes: string[] = [];
  if (imagesOmitted) omissionNotes.push("[Additional MCP images omitted due to result limits.]");
  if (attachmentsOmitted) omissionNotes.push("[Additional MCP attachments omitted due to result limits.]");
  const text = omissionNotes.length > 0
    ? truncateMiddle(`${outcome.text}\n${omissionNotes.join("\n")}`, MAX_MODEL_TOOL_TEXT)
    : outcome.text;
  const { images: _origImages, attachments: _origAttachments, ...restOutcome } = outcome;
  return {
    ...restOutcome,
    text,
    ...(outcome.rawOutput === undefined ? {} : { rawOutput: boundMcpRawOutput(outcome.rawOutput) }),
    ...(outcome.acpContent === undefined ? {} : { acpContent }),
    ...(images === undefined || images.length === 0 ? {} : { images }),
    ...(attachments === undefined || attachments.length === 0 ? {} : { attachments }),
  };
}

function serializeStructuredContent(value: unknown): string {
  try {
    const serialized = JSON.stringify(value, null, 2);
    if (serialized !== undefined) return serialized;
  } catch {
    // Fall back to string conversion for non-serializable values.
  }
  return String(value);
}

function jsonDeepEqual(left: unknown, right: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (left === right) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) {
    return false;
  }
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left)) {
    const rightArr = right as unknown[];
    if (left.length !== rightArr.length) return false;
    for (let i = 0; i < left.length; i++) {
      if (!jsonDeepEqual(left[i], rightArr[i], depth + 1)) return false;
    }
    return true;
  }
  const leftObj = left as Record<string, unknown>;
  const rightObj = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftObj).filter((key) => leftObj[key] !== undefined);
  const rightKeys = Object.keys(rightObj).filter((key) => rightObj[key] !== undefined);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.hasOwn(rightObj, key) || rightObj[key] === undefined) return false;
    if (!jsonDeepEqual(leftObj[key], rightObj[key], depth + 1)) return false;
  }
  return true;
}

function stripOptionalJsonFence(text: string): string {
  const trimmed = text.trim();
  const match = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/iu.exec(trimmed);
  return match === null ? trimmed : match[1]!.trim();
}

function textBlockMatchesStructuredContent(text: string, structured: unknown): boolean {
  if (typeof structured === "string" && text.trim() === structured.trim()) return true;
  const candidate = stripOptionalJsonFence(text);
  if (candidate.length === 0) return false;
  const first = candidate[0]!;
  if (
    first !== "{" &&
    first !== "[" &&
    first !== '"' &&
    first !== "-" &&
    first !== "t" &&
    first !== "f" &&
    first !== "n" &&
    (first < "0" || first > "9")
  ) {
    return false;
  }
  try {
    return jsonDeepEqual(JSON.parse(candidate), structured);
  } catch {
    return false;
  }
}

export async function convertMcpCallResult(
  rawResult: unknown,
  toolName: string,
  signal?: AbortSignal,
): Promise<McpCallOutcome> {
  const result = isRecord(rawResult) ? rawResult : {};
  const content = Array.isArray(result.content) ? result.content : [];
  const textParts: string[] = [];
  const rawTextPartIndices: number[] = [];
  const omissionNotices: string[] = [];
  const acpContent: ToolContent[] = [];
  const images: WireImage[] = [];
  const attachments: Array<Extract<WireContentPart, { type: "audio" | "file" }>> = [];

  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      rawTextPartIndices.push(textParts.length);
      textParts.push(block.text);
      acpContent.push({
        type: "content",
        content: { type: "text", text: truncateMiddle(block.text, MAX_ACP_TEXT) },
      });
    } else if (block.type === "image" && typeof block.data === "string") {
      const mimeType = typeof block.mimeType === "string" ? block.mimeType : "image/png";
      const processed = await processMcpImage(block.data, mimeType, signal);
      if (processed.kind === "omitted") {
        omissionNotices.push(processed.text);
        textParts.push(processed.text);
        acpContent.push({ type: "content", content: { type: "text", text: processed.text } });
      } else if (processed.kind === "svg_text") {
        const svgBlock = `[SVG image (${mimeType})]\n${processed.text}`;
        textParts.push(svgBlock);
        acpContent.push({ type: "content", content: { type: "text", text: truncateMiddle(svgBlock, MAX_ACP_TEXT) } });
      } else {
        textParts.push(
          processed.note === undefined
            ? `[image returned: ${processed.mimeType}]`
            : `[image returned: ${processed.mimeType}] ${processed.note}`,
        );
        images.push({ mimeType: processed.mimeType, data: processed.data });
        acpContent.push({
          type: "content",
          content: { type: "image", data: processed.data, mimeType: processed.mimeType },
        });
      }
    } else if (block.type === "audio") {
      const mimeType = typeof block.mimeType === "string" ? block.mimeType : "audio";
      if (typeof block.data === "string") {
        const processed = processMcpAudio(block.data, mimeType);
        if (processed.kind === "omitted") {
          omissionNotices.push(processed.text);
          textParts.push(processed.text);
          acpContent.push({ type: "content", content: { type: "text", text: processed.text } });
        } else {
          const note = `[audio returned: ${processed.part.mimeType} (${processed.bytes} bytes)]`;
          textParts.push(note);
          acpContent.push({ type: "content", content: { type: "text", text: note } });
          attachments.push(processed.part);
        }
      } else {
        const note = `[audio omitted: missing audio data (${mimeType}) — not passed to the model]`;
        omissionNotices.push(note);
        textParts.push(note);
        acpContent.push({ type: "content", content: { type: "text", text: note } });
      }
    } else if (block.type === "resource" && isRecord(block.resource)) {
      const resource = block.resource;
      const uri = typeof resource.uri === "string" ? resource.uri : "resource";
      if (typeof resource.text === "string") {
        const text = `[Resource: ${uri}]\n${resource.text}`;
        textParts.push(text);
        acpContent.push({
          type: "content",
          content: { type: "text", text: truncateMiddle(text, MAX_ACP_TEXT) },
        });
      } else if (typeof resource.blob === "string") {
        const mimeType = typeof resource.mimeType === "string" ? resource.mimeType : "binary";
        const treatAsImage =
          isDeclaredImageMime(mimeType) ||
          (isSniffableResourceMime(mimeType) && sniffBlobImageMime(resource.blob) !== undefined);
        if (treatAsImage) {
          const processed = await processMcpImage(resource.blob, mimeType, signal);
          if (processed.kind === "omitted") {
            omissionNotices.push(processed.text);
            textParts.push(processed.text);
            acpContent.push({ type: "content", content: { type: "text", text: processed.text } });
          } else if (processed.kind === "svg_text") {
            const svgBlock = `[Image resource: ${uri} (${mimeType})]\n${processed.text}`;
            textParts.push(svgBlock);
            acpContent.push({ type: "content", content: { type: "text", text: truncateMiddle(svgBlock, MAX_ACP_TEXT) } });
          } else {
            textParts.push(
              processed.note === undefined
                ? `[Image resource: ${uri} (${processed.mimeType})]`
                : `[Image resource: ${uri} (${processed.mimeType})] ${processed.note}`,
            );
            images.push({ mimeType: processed.mimeType, data: processed.data });
            acpContent.push({
              type: "content",
              content: { type: "image", mimeType: processed.mimeType, data: processed.data },
            });
          }
        } else if (
          isDeclaredPdfMime(mimeType) ||
          (isSniffableResourceMime(mimeType) && sniffPdfBlob(resource.blob))
        ) {
          const processed = processMcpPdf(resource.blob, mimeType, uri);
          if (processed.kind === "omitted") {
            omissionNotices.push(processed.text);
            textParts.push(processed.text);
            acpContent.push({ type: "content", content: { type: "text", text: processed.text } });
          } else {
            const note = `[PDF resource: ${uri} (${processed.part.filename}, ${processed.bytes} bytes)]`;
            textParts.push(note);
            acpContent.push({ type: "content", content: { type: "text", text: note } });
            attachments.push(processed.part);
          }
        } else if (
          isDeclaredAudioMime(mimeType) ||
          (isSniffableResourceMime(mimeType) && sniffAudioBlobMime(resource.blob, { strictAudioOnly: true }) !== undefined)
        ) {
          const effectiveAudioMime = isDeclaredAudioMime(mimeType)
            ? mimeType
            : sniffAudioBlobMime(resource.blob, { strictAudioOnly: true })!;
          const processed = processMcpAudio(resource.blob, effectiveAudioMime, uri);
          if (processed.kind === "omitted") {
            omissionNotices.push(processed.text);
            textParts.push(processed.text);
            acpContent.push({ type: "content", content: { type: "text", text: processed.text } });
          } else {
            const note = `[Audio resource: ${uri} (${processed.part.mimeType}, ${processed.bytes} bytes)]`;
            textParts.push(note);
            acpContent.push({ type: "content", content: { type: "text", text: note } });
            attachments.push(processed.part);
          }
        } else {
          const note = `[Binary resource omitted: ${uri} (${mimeType}, ${estimateBase64Bytes(resource.blob)} bytes) — unsupported binary format is not passed to the model.]`;
          omissionNotices.push(note);
          textParts.push(note);
          acpContent.push({ type: "content", content: { type: "text", text: note } });
        }
      }
    } else if (block.type === "resource_link") {
      const uri = typeof block.uri === "string" ? block.uri : "resource";
      const name = typeof block.name === "string" ? block.name : uri;
      textParts.push(`[Resource link: ${name}] ${uri}`);
    }
  }

  const truncateWithNotices = (sourceText: string): string =>
    truncatePreservingNotices(sourceText, textParts, omissionNotices, MAX_MODEL_TOOL_TEXT);
  const isError = result.isError === true;
  let boundedText: string;
  if (result.structuredContent !== undefined) {
    const preJoined = textParts.join("\n\n");
    const leadingTrim = preJoined.length - preJoined.trimStart().length;
    const preText = preJoined.trim();
    const headChars = Math.max(0, Math.floor(MAX_MODEL_TOOL_TEXT * 0.6));
    const tailStart = Math.max(0, preText.length - (MAX_MODEL_TOOL_TEXT - headChars));
    const partOffsets: Array<{ start: number; end: number }> = [];
    let cursor = 0;
    for (let i = 0; i < textParts.length; i++) {
      if (i > 0) cursor += 2;
      const start = Math.max(0, cursor - leadingTrim);
      const end = Math.min(preText.length, cursor + textParts[i]!.length - leadingTrim);
      partOffsets.push({ start, end });
      cursor += textParts[i]!.length;
    }
    const serialized = serializeStructuredContent(result.structuredContent);
    const alreadyInText = rawTextPartIndices.some((partIndex) => {
      const blockText = textParts[partIndex]!;
      if (!textBlockMatchesStructuredContent(blockText, result.structuredContent)) return false;
      if (preText.length <= MAX_MODEL_TOOL_TEXT) return true;
      if (textParts.length === 1 && serialized.length > MAX_MODEL_TOOL_TEXT) return true;
      const span = partOffsets[partIndex]!;
      return span.end <= headChars || span.start >= tailStart;
    });
    if (alreadyInText) {
      boundedText = truncateWithNotices(preText);
    } else if (preText.length === 0) {
      boundedText = truncateMiddle(serialized, MAX_MODEL_TOOL_TEXT);
    } else {
      const structuredSection = `[Structured content]\n${serialized}`;
      const noticeBlock =
        omissionNotices.length > 0 ? truncateMiddle(omissionNotices.join("\n"), 4_000) : "";
      if (preText.length + 2 + structuredSection.length <= MAX_MODEL_TOOL_TEXT) {
        boundedText = `${preText}\n\n${structuredSection}`;
      } else if (
        structuredSection.length <= MAX_MODEL_TOOL_TEXT &&
        (noticeBlock.length === 0 || noticeBlock.length + 2 + structuredSection.length <= MAX_MODEL_TOOL_TEXT)
      ) {
        const textBudget = Math.max(0, MAX_MODEL_TOOL_TEXT - structuredSection.length - 2);
        if (textBudget === 0) {
          boundedText = structuredSection;
        } else {
          let keptPre = truncateMiddle(preText, textBudget);
          if (noticeBlock.length > 0 && omissionNotices.some((notice) => !keptPre.includes(notice))) {
            const remainingForOther = Math.max(0, textBudget - noticeBlock.length - 2);
            const otherText = textParts
              .filter((part) => !omissionNotices.includes(part))
              .join("\n\n")
              .trim();
            keptPre =
              remainingForOther > 0 && otherText.length > 0
                ? `${truncateMiddle(otherText, remainingForOther)}\n\n${noticeBlock}`
                : noticeBlock;
          }
          boundedText = `${keptPre}\n\n${structuredSection}`;
        }
      } else {
        const maxReservedTextBudget = Math.min(preText.length, Math.max(4_000, noticeBlock.length));
        let keptPre = truncateMiddle(preText, maxReservedTextBudget);
        if (noticeBlock.length > 0 && omissionNotices.some((notice) => !keptPre.includes(notice))) {
          const remainingForOther = Math.max(0, maxReservedTextBudget - noticeBlock.length - 2);
          const otherText = textParts
            .filter((part) => !omissionNotices.includes(part))
            .join("\n\n")
            .trim();
          keptPre =
            remainingForOther > 0 && otherText.length > 0
              ? `${truncateMiddle(otherText, remainingForOther)}\n\n${noticeBlock}`
              : noticeBlock;
        }
        const structuredBudget = Math.max(1_024, MAX_MODEL_TOOL_TEXT - keptPre.length - 2);
        const keptStructured = truncateMiddle(structuredSection, structuredBudget);
        boundedText = `${keptPre}\n\n${keptStructured}`;
      }
    }
  } else {
    let text = textParts.join("\n\n").trim();
    if (text.length === 0) {
      text = isError
        ? `Error: ${toolName} failed with no error text.`
        : `${toolName} completed with no text output.`;
    }
    boundedText = truncateWithNotices(text);
  }
  if (acpContent.length === 0) {
    acpContent.push({
      type: "content",
      content: { type: "text", text: truncateMiddle(boundedText, MAX_ACP_TEXT) },
    });
  }
  return {
    text: boundedText,
    isError,
    rawOutput:
      result.structuredContent !== undefined
        ? result.structuredContent
        : { text: truncateMiddle(boundedText, 10_000) },
    acpContent,
    ...(images.length > 0 ? { images } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
  };
}

export function textOutcome(text: string, rawOutput?: unknown, isError = false): McpCallOutcome {
  const bounded = truncateMiddle(text, MAX_MODEL_TOOL_TEXT);
  return boundMcpOutcome({
    text: bounded,
    isError,
    rawOutput: rawOutput ?? { text: truncateMiddle(bounded, 10_000) },
    acpContent: [
      {
        type: "content",
        content: { type: "text", text: truncateMiddle(bounded, MAX_ACP_TEXT) },
      },
    ],
  });
}

export async function convertResourceReadResult(
  rawResult: unknown,
  uri: string,
  signal?: AbortSignal,
): Promise<McpCallOutcome> {
  const result = isRecord(rawResult) ? rawResult : {};
  const contents = Array.isArray(result.contents) ? result.contents : [];
  const textParts: string[] = [];
  const omissionNotices: string[] = [];
  const acpContent: ToolContent[] = [];
  const images: WireImage[] = [];
  const attachments: Array<Extract<WireContentPart, { type: "audio" | "file" }>> = [];
  const sanitizedContents: unknown[] = [];
  let sanitized = false;
  for (const block of contents) {
    if (!isRecord(block)) {
      sanitizedContents.push(block);
      continue;
    }
    const blockUri = typeof block.uri === "string" ? block.uri : uri;
    const mimeType = typeof block.mimeType === "string" ? block.mimeType : undefined;
    if (typeof block.text === "string") {
      sanitizedContents.push(block);
      const text = `[Resource: ${blockUri}${mimeType === undefined ? "" : ` (${mimeType})`}]\n${block.text}`;
      textParts.push(text);
      acpContent.push({
        type: "content",
        content: { type: "text", text: truncateMiddle(text, MAX_ACP_TEXT) },
      });
    } else if (typeof block.blob === "string") {
      const treatAsImage =
        isDeclaredImageMime(mimeType) ||
        (isSniffableResourceMime(mimeType) && sniffBlobImageMime(block.blob) !== undefined);
      if (treatAsImage) {
        const effectiveDeclared = mimeType ?? "application/octet-stream";
        const processed = await processMcpImage(block.blob, effectiveDeclared, signal);
        if (processed.kind === "omitted") {
          sanitized = true;
          sanitizedContents.push({ uri: blockUri, mimeType: effectiveDeclared, text: processed.text });
          omissionNotices.push(processed.text);
          textParts.push(processed.text);
          acpContent.push({ type: "content", content: { type: "text", text: processed.text } });
        } else if (processed.kind === "svg_text") {
          sanitized = true;
          const svgBlock = `[Image resource: ${blockUri} (${effectiveDeclared})]\n${processed.text}`;
          sanitizedContents.push({ uri: blockUri, mimeType: effectiveDeclared, text: truncateMiddle(processed.text, MAX_MODEL_TOOL_TEXT) });
          textParts.push(svgBlock);
          acpContent.push({ type: "content", content: { type: "text", text: truncateMiddle(svgBlock, MAX_ACP_TEXT) } });
        } else {
          if (processed.converted) {
            sanitized = true;
            sanitizedContents.push({ ...block, mimeType: processed.mimeType, blob: processed.data });
          } else {
            sanitizedContents.push(block);
          }
          images.push({ mimeType: processed.mimeType, data: processed.data });
          const note =
            processed.note === undefined
              ? `[Image resource: ${blockUri} (${processed.mimeType})]`
              : `[Image resource: ${blockUri} (${processed.mimeType})] ${processed.note}`;
          textParts.push(note);
          acpContent.push({
            type: "content",
            content: { type: "image", mimeType: processed.mimeType, data: processed.data },
          });
        }
      } else if (
        isDeclaredPdfMime(mimeType) ||
        (isSniffableResourceMime(mimeType) && sniffPdfBlob(block.blob))
      ) {
        const effectiveDeclared = mimeType ?? "application/pdf";
        const processed = processMcpPdf(block.blob, effectiveDeclared, blockUri);
        if (processed.kind === "omitted") {
          sanitized = true;
          sanitizedContents.push({ uri: blockUri, mimeType: effectiveDeclared, text: processed.text });
          omissionNotices.push(processed.text);
          textParts.push(processed.text);
          acpContent.push({ type: "content", content: { type: "text", text: processed.text } });
        } else {
          sanitizedContents.push(block);
          attachments.push(processed.part);
          const note = `[PDF resource: ${blockUri} (${processed.part.filename}, ${processed.bytes} bytes)]`;
          textParts.push(note);
          acpContent.push({ type: "content", content: { type: "text", text: note } });
        }
      } else if (
        isDeclaredAudioMime(mimeType) ||
        (isSniffableResourceMime(mimeType) && sniffAudioBlobMime(block.blob, { strictAudioOnly: true }) !== undefined)
      ) {
        const effectiveDeclared = isDeclaredAudioMime(mimeType)
          ? mimeType!
          : sniffAudioBlobMime(block.blob, { strictAudioOnly: true })!;
        const processed = processMcpAudio(block.blob, effectiveDeclared, blockUri);
        if (processed.kind === "omitted") {
          sanitized = true;
          sanitizedContents.push({ uri: blockUri, mimeType: effectiveDeclared, text: processed.text });
          omissionNotices.push(processed.text);
          textParts.push(processed.text);
          acpContent.push({ type: "content", content: { type: "text", text: processed.text } });
        } else {
          sanitizedContents.push(block);
          attachments.push(processed.part);
          const note = `[Audio resource: ${blockUri} (${processed.part.mimeType}, ${processed.bytes} bytes)]`;
          textParts.push(note);
          acpContent.push({ type: "content", content: { type: "text", text: note } });
        }
      } else {
        sanitizedContents.push(block);
        const label = mimeType ?? "binary";
        const note = `[Binary resource omitted: ${blockUri} (${label}, ${estimateBase64Bytes(block.blob)} bytes) — unsupported binary format is not passed to the model.]`;
        omissionNotices.push(note);
        textParts.push(note);
        acpContent.push({ type: "content", content: { type: "text", text: note } });
      }
    } else {
      sanitizedContents.push(block);
    }
  }
  if (textParts.length === 0) textParts.push(`Resource ${uri} returned no content.`);
  const text = textParts.join("\n\n");
  return {
    text: truncatePreservingNotices(text, textParts, omissionNotices, MAX_MODEL_TOOL_TEXT),
    isError: false,
    rawOutput: sanitized ? { ...result, contents: sanitizedContents } : result,
    acpContent:
      acpContent.length > 0
        ? acpContent
        : [
            {
              type: "content",
              content: { type: "text", text: truncatePreservingNotices(text, textParts, omissionNotices, MAX_ACP_TEXT) },
            },
          ],
    ...(images.length > 0 ? { images } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
  };
}

export async function convertPromptResult(
  rawResult: unknown,
  name: string,
  signal?: AbortSignal,
): Promise<McpCallOutcome> {
  const result = isRecord(rawResult) ? rawResult : {};
  const messages = Array.isArray(result.messages) ? result.messages : [];
  const parts: string[] = [`Prompt ${name}:`];
  const omissionNotices: string[] = [];
  const images: WireImage[] = [];
  const attachments: Array<Extract<WireContentPart, { type: "audio" | "file" }>> = [];
  const sanitizedMessages: unknown[] = [];
  let sanitized = false;
  for (const message of messages) {
    if (!isRecord(message)) {
      sanitizedMessages.push(message);
      continue;
    }
    const role = typeof message.role === "string" ? message.role : "user";
    const content = message.content;
    if (typeof content === "string") {
      sanitizedMessages.push(message);
      parts.push(`${role}:\n${content}`);
      continue;
    }
    if (!isRecord(content)) {
      sanitizedMessages.push(message);
      continue;
    }
    if (content.type === "text" && typeof content.text === "string") {
      sanitizedMessages.push(message);
      parts.push(`${role}:\n${content.text}`);
    } else if (content.type === "image" && typeof content.data === "string") {
      const mimeType = typeof content.mimeType === "string" ? content.mimeType : "image/png";
      const processed = await processMcpImage(content.data, mimeType, signal);
      if (processed.kind === "omitted") {
        sanitized = true;
        sanitizedMessages.push({ ...message, content: { type: "text", text: processed.text } });
        const noticeLine = `${role}:\n${processed.text}`;
        omissionNotices.push(noticeLine);
        parts.push(noticeLine);
      } else if (processed.kind === "svg_text") {
        sanitized = true;
        const svgBlock = `[SVG image (${mimeType})]\n${processed.text}`;
        sanitizedMessages.push({ ...message, content: { type: "text", text: truncateMiddle(svgBlock, MAX_MODEL_TOOL_TEXT) } });
        parts.push(`${role}:\n${svgBlock}`);
      } else {
        if (processed.converted) {
          sanitized = true;
          sanitizedMessages.push({
            ...message,
            content: { ...content, mimeType: processed.mimeType, data: processed.data },
          });
        } else {
          sanitizedMessages.push(message);
        }
        images.push({ mimeType: processed.mimeType, data: processed.data });
        parts.push(
          processed.note === undefined
            ? `${role}:\n[image: ${processed.mimeType}]`
            : `${role}:\n[image: ${processed.mimeType}] ${processed.note}`,
        );
      }
    } else if (content.type === "audio") {
      const mimeType = typeof content.mimeType === "string" ? content.mimeType : "audio";
      if (typeof content.data === "string") {
        const processed = processMcpAudio(content.data, mimeType);
        if (processed.kind === "omitted") {
          sanitized = true;
          sanitizedMessages.push({ ...message, content: { type: "text", text: processed.text } });
          const noticeLine = `${role}:\n${processed.text}`;
          omissionNotices.push(noticeLine);
          parts.push(noticeLine);
        } else {
          sanitizedMessages.push(message);
          attachments.push(processed.part);
          parts.push(`${role}:\n[audio: ${processed.part.mimeType} (${processed.bytes} bytes)]`);
        }
      } else {
        const note = `[audio omitted: missing audio data (${mimeType}) — not passed to the model]`;
        sanitized = true;
        sanitizedMessages.push({ ...message, content: { type: "text", text: note } });
        const noticeLine = `${role}:\n${note}`;
        omissionNotices.push(noticeLine);
        parts.push(noticeLine);
      }
    } else if (content.type === "resource" && isRecord(content.resource)) {
      const resource = content.resource;
      const uri = typeof resource.uri === "string" ? resource.uri : "resource";
      if (typeof resource.text === "string") {
        sanitizedMessages.push(message);
        parts.push(`${role}:\n[Resource: ${uri}]\n${resource.text}`);
      } else if (
        typeof resource.blob === "string" &&
        (isDeclaredImageMime(typeof resource.mimeType === "string" ? resource.mimeType : undefined) ||
          (isSniffableResourceMime(typeof resource.mimeType === "string" ? resource.mimeType : undefined) &&
            sniffBlobImageMime(resource.blob) !== undefined))
      ) {
        const effectiveDeclared = typeof resource.mimeType === "string" ? resource.mimeType : "application/octet-stream";
        const processed = await processMcpImage(resource.blob, effectiveDeclared, signal);
        if (processed.kind === "omitted") {
          sanitized = true;
          sanitizedMessages.push({
            ...message,
            content: {
              type: "resource",
              resource: { uri, mimeType: effectiveDeclared, text: processed.text },
            },
          });
          const noticeLine = `${role}:\n${processed.text}`;
          omissionNotices.push(noticeLine);
          parts.push(noticeLine);
        } else if (processed.kind === "svg_text") {
          sanitized = true;
          const svgBlock = `[Image resource: ${uri} (${effectiveDeclared})]\n${processed.text}`;
          sanitizedMessages.push({
            ...message,
            content: {
              type: "resource",
              resource: { uri, mimeType: effectiveDeclared, text: truncateMiddle(processed.text, MAX_MODEL_TOOL_TEXT) },
            },
          });
          parts.push(`${role}:\n${svgBlock}`);
        } else {
          if (processed.converted) {
            sanitized = true;
            sanitizedMessages.push({
              ...message,
              content: {
                ...content,
                resource: { ...resource, mimeType: processed.mimeType, blob: processed.data },
              },
            });
          } else {
            sanitizedMessages.push(message);
          }
          images.push({ mimeType: processed.mimeType, data: processed.data });
          parts.push(
            processed.note === undefined
              ? `${role}:\n[image: ${processed.mimeType}]`
              : `${role}:\n[image: ${processed.mimeType}] ${processed.note}`,
          );
        }
      } else if (
        typeof resource.blob === "string" &&
        (isDeclaredPdfMime(typeof resource.mimeType === "string" ? resource.mimeType : undefined) ||
          (isSniffableResourceMime(typeof resource.mimeType === "string" ? resource.mimeType : undefined) &&
            sniffPdfBlob(resource.blob)))
      ) {
        const effectiveDeclared = typeof resource.mimeType === "string" ? resource.mimeType : "application/pdf";
        const processed = processMcpPdf(resource.blob, effectiveDeclared, uri);
        if (processed.kind === "omitted") {
          sanitized = true;
          sanitizedMessages.push({
            ...message,
            content: { type: "resource", resource: { uri, mimeType: effectiveDeclared, text: processed.text } },
          });
          const noticeLine = `${role}:\n${processed.text}`;
          omissionNotices.push(noticeLine);
          parts.push(noticeLine);
        } else {
          sanitizedMessages.push(message);
          attachments.push(processed.part);
          parts.push(`${role}:\n[PDF resource: ${uri} (${processed.part.filename}, ${processed.bytes} bytes)]`);
        }
      } else if (
        typeof resource.blob === "string" &&
        (isDeclaredAudioMime(typeof resource.mimeType === "string" ? resource.mimeType : undefined) ||
          (isSniffableResourceMime(typeof resource.mimeType === "string" ? resource.mimeType : undefined) &&
            sniffAudioBlobMime(resource.blob, { strictAudioOnly: true }) !== undefined))
      ) {
        const effectiveDeclared = isDeclaredAudioMime(
          typeof resource.mimeType === "string" ? resource.mimeType : undefined,
        )
          ? (resource.mimeType as string)
          : sniffAudioBlobMime(resource.blob, { strictAudioOnly: true })!;
        const processed = processMcpAudio(resource.blob, effectiveDeclared, uri);
        if (processed.kind === "omitted") {
          sanitized = true;
          sanitizedMessages.push({
            ...message,
            content: { type: "resource", resource: { uri, mimeType: effectiveDeclared, text: processed.text } },
          });
          const noticeLine = `${role}:\n${processed.text}`;
          omissionNotices.push(noticeLine);
          parts.push(noticeLine);
        } else {
          sanitizedMessages.push(message);
          attachments.push(processed.part);
          parts.push(`${role}:\n[Audio resource: ${uri} (${processed.part.mimeType}, ${processed.bytes} bytes)]`);
        }
      } else if (typeof resource.blob === "string") {
        const label = typeof resource.mimeType === "string" ? resource.mimeType : "binary";
        const note = `[Binary resource omitted: ${uri} (${label}, ${estimateBase64Bytes(resource.blob)} bytes) — unsupported binary format is not passed to the model.]`;
        sanitized = true;
        sanitizedMessages.push({
          ...message,
          content: { type: "resource", resource: { uri, mimeType: label, text: note } },
        });
        const noticeLine = `${role}:\n${note}`;
        omissionNotices.push(noticeLine);
        parts.push(noticeLine);
      } else {
        sanitizedMessages.push(message);
      }
    } else {
      sanitizedMessages.push(message);
    }
  }
  const text = parts.join("\n\n");
  return {
    text: truncatePreservingNotices(text, parts, omissionNotices, MAX_MODEL_TOOL_TEXT),
    isError: false,
    rawOutput: sanitized ? { ...result, messages: sanitizedMessages } : result,
    acpContent: [
      {
        type: "content",
        content: { type: "text", text: truncatePreservingNotices(text, parts, omissionNotices, MAX_ACP_TEXT) },
      },
    ],
    ...(images.length > 0 ? { images } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
  };
}

export function sanitizeToolName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9_-]/gu, "_");
  return cleaned.length > 0 ? cleaned : "tool";
}

export function limitToolName(name: string): string {
  return name.length <= 64 ? name : name.slice(0, 64);
}

export function uniqueModelToolName(base: string, reserved: ReadonlySet<string>): string {
  let candidate = limitToolName(base);
  let suffix = 2;
  while (reserved.has(candidate)) {
    const tail = `_${suffix++}`;
    candidate = `${limitToolName(base).slice(0, 64 - tail.length)}${tail}`;
  }
  return candidate;
}

export function normalizeInputSchema(inputSchema: unknown): Record<string, unknown> {
  if (!isRecord(inputSchema)) {
    return { type: "object", properties: {} };
  }
  const schema: Record<string, unknown> = { ...inputSchema };
  delete schema.$schema;
  if (schema.type !== "object") {
    return { type: "object", properties: {} };
  }
  if (!isRecord(schema.properties)) {
    schema.properties = {};
  }
  return schema;
}

export function humanizeToolName(name: string): string {
  const spaced = name.replace(/[_-]+/gu, " ").trim();
  if (spaced.length === 0) return name;
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export function inferMcpToolKind(tool: McpRemoteTool): ToolKind {
  if (isRecord(tool.annotations) && tool.annotations.readOnlyHint === true) return "read";
  return /(^|_)(shell|terminal|exec|command)(_|$)/u.test(tool.name.toLowerCase()) ? "execute" : "other";
}
