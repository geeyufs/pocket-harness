import { compressImageBufferAsync } from "../imageCompress.js";
import { isCompressibleImageMime, isProviderNativeImageMime, normalizeImageBaseMime } from "../imageDecoders.js";
import { truncateMiddle } from "../tools.js";
import { detectUtf16Bom, isBinary } from "../tools/common.js";
import { detectImageMimeType, MAX_IMAGE_HEADER_PEEK_BYTES, requiredImageHeaderBytes } from "../tools/read/common.js";
import type { McpCallOutcome, ToolContent, ToolKind, WireImage } from "../types.js";
import { checkMcpImage, isRecord, MAX_ACP_TEXT, MAX_MCP_ACP_BLOCKS, MAX_MCP_ACP_TEXT_CHARS, MAX_MCP_IMAGE_BYTES, MAX_MCP_RAW_OUTPUT_CHARS, MAX_MCP_RESULT_IMAGE_CHARS, MAX_MODEL_TOOL_TEXT, type McpRemoteTool } from "./types.js";

const MAX_BLOB_PREFIX_BASE64_CHARS = Math.ceil(MAX_IMAGE_HEADER_PEEK_BYTES / 3) * 4;

function isDeclaredImageMime(mimeType: string | undefined): boolean {
  return mimeType !== undefined && normalizeImageBaseMime(mimeType).startsWith("image/");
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

export function boundMcpOutcome(outcome: McpCallOutcome): McpCallOutcome {
  let imageChars = 0;
  let imagesOmitted = false;
  const images = outcome.images?.filter((image) => {
    if (imageChars + image.data.length > MAX_MCP_RESULT_IMAGE_CHARS) { imagesOmitted = true; return false; }
    imageChars += image.data.length;
    return true;
  });
  let acpImageChars = 0;
  let acpTextChars = 0;
  let contentOmitted = false;
  const acpContent: ToolContent[] = [];
  for (const block of outcome.acpContent ?? []) {
    if (acpContent.length >= MAX_MCP_ACP_BLOCKS) { contentOmitted = true; break; }
    if (block.type === "content" && block.content.type === "image") {
      if (acpImageChars + block.content.data.length > MAX_MCP_RESULT_IMAGE_CHARS) { contentOmitted = true; continue; }
      acpImageChars += block.content.data.length;
      acpContent.push(block);
    } else if (block.type === "content" && block.content.type === "text") {
      const remaining = MAX_MCP_ACP_TEXT_CHARS - acpTextChars;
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
  const text = imagesOmitted
    ? truncateMiddle(`${outcome.text}\n[Additional MCP images omitted due to result limits.]`, MAX_MODEL_TOOL_TEXT)
    : outcome.text;
  return {
    ...outcome,
    text,
    ...(outcome.rawOutput === undefined ? {} : { rawOutput: boundMcpRawOutput(outcome.rawOutput) }),
    ...(outcome.acpContent === undefined ? {} : { acpContent }),
    ...(outcome.images === undefined ? {} : { images }),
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
  const acpContent: ToolContent[] = [];
  const images: WireImage[] = [];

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
      textParts.push(`[audio returned: ${mimeType}]`);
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
        } else {
          textParts.push(`[Binary resource: ${uri} (${mimeType})]`);
        }
      }
    } else if (block.type === "resource_link") {
      const uri = typeof block.uri === "string" ? block.uri : "resource";
      const name = typeof block.name === "string" ? block.name : uri;
      textParts.push(`[Resource link: ${name}] ${uri}`);
    }
  }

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
      boundedText = truncateMiddle(preText, MAX_MODEL_TOOL_TEXT);
    } else if (preText.length === 0) {
      boundedText = truncateMiddle(serialized, MAX_MODEL_TOOL_TEXT);
    } else {
      const structuredSection = `[Structured content]\n${serialized}`;
      if (preText.length + 2 + structuredSection.length <= MAX_MODEL_TOOL_TEXT) {
        boundedText = `${preText}\n\n${structuredSection}`;
      } else if (structuredSection.length <= MAX_MODEL_TOOL_TEXT) {
        const textBudget = Math.max(0, MAX_MODEL_TOOL_TEXT - structuredSection.length - 2);
        if (textBudget === 0) {
          boundedText = structuredSection;
        } else {
          const keptPre = truncateMiddle(preText, textBudget);
          boundedText = `${keptPre}\n\n${structuredSection}`;
        }
      } else {
        const maxReservedTextBudget = Math.min(preText.length, 4_000);
        const keptPre = truncateMiddle(preText, maxReservedTextBudget);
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
    boundedText = truncateMiddle(text, MAX_MODEL_TOOL_TEXT);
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
  const acpContent: ToolContent[] = [];
  const images: WireImage[] = [];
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
      } else {
        sanitizedContents.push(block);
        const label = mimeType ?? "binary";
        textParts.push(`[Binary resource: ${blockUri} (${label}, ${block.blob.length} base64 chars)]`);
      }
    } else {
      sanitizedContents.push(block);
    }
  }
  if (textParts.length === 0) textParts.push(`Resource ${uri} returned no content.`);
  const text = textParts.join("\n\n");
  return {
    text: truncateMiddle(text, MAX_MODEL_TOOL_TEXT),
    isError: false,
    rawOutput: sanitized ? { ...result, contents: sanitizedContents } : result,
    acpContent:
      acpContent.length > 0
        ? acpContent
        : [
            {
              type: "content",
              content: { type: "text", text: truncateMiddle(text, MAX_ACP_TEXT) },
            },
          ],
    ...(images.length > 0 ? { images } : {}),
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
  const images: WireImage[] = [];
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
        parts.push(`${role}:\n${processed.text}`);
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
          parts.push(`${role}:\n${processed.text}`);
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
      } else {
        sanitizedMessages.push(message);
      }
    } else {
      sanitizedMessages.push(message);
    }
  }
  const text = parts.join("\n\n");
  return {
    text: truncateMiddle(text, MAX_MODEL_TOOL_TEXT),
    isError: false,
    rawOutput: sanitized ? { ...result, messages: sanitizedMessages } : result,
    acpContent: [
      {
        type: "content",
        content: { type: "text", text: truncateMiddle(text, MAX_ACP_TEXT) },
      },
    ],
    ...(images.length > 0 ? { images } : {}),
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
