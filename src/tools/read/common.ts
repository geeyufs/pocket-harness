import * as fs from "node:fs";
import { throwIfAborted } from "../../abort.js";
import { IMAGE_HEADER_PEEK_BYTES } from "../../imageDecoders.js";
import { languageForFile } from "../../outline.js";
import type { ToolResult } from "../../types.js";
import { decodeTextBuffer, formatT3FileExcerptText, MAX_EDIT_FILE_BYTES, MAX_LINE_COUNT_FILE_BYTES, tryDecodeTextBuffer } from "../common.js";
import { splitSearchLines } from "../search/format.js";

export async function openRegularFileReadOnly(
  filePath: string,
  displayPath: string = filePath,
): Promise<{ handle: fs.promises.FileHandle; stat: fs.Stats }> {
  const preStat = await fs.promises.stat(filePath);
  if (!preStat.isFile()) {
    throw new Error(`${displayPath} is not a regular file.`);
  }
  const openFlags = process.platform !== "win32" && typeof fs.constants.O_NONBLOCK === "number"
    ? fs.constants.O_RDONLY | fs.constants.O_NONBLOCK
    : "r";
  const handle = await fs.promises.open(filePath, openFlags);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error(`${displayPath} is not a regular file.`);
    }
    return { handle, stat };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

export async function readRegularFileBuffer(
  filePath: string,
  displayPath: string = filePath,
  maxBytes?: number,
): Promise<{ buffer: Buffer; stat: fs.Stats }> {
  const { handle, stat } = await openRegularFileReadOnly(filePath, displayPath);
  try {
    if (maxBytes !== undefined && stat.size > maxBytes) {
      throw new Error(
        `${displayPath} is too large to read for editing (${stat.size} bytes, limit ${maxBytes}).`,
      );
    }
    const buffer = await handle.readFile();
    return { buffer, stat };
  } finally {
    await handle.close();
  }
}

export async function readExistingSnapshotIfPresent(
  filePath: string,
): Promise<{ text: string | null; bytes: Buffer } | null> {
  try {
    const preStat = await fs.promises.stat(filePath);
    if (!preStat.isFile() || preStat.size > MAX_EDIT_FILE_BYTES) return null;
    const { handle, stat } = await openRegularFileReadOnly(filePath);
    try {
      if (stat.size > MAX_EDIT_FILE_BYTES) return null;
      const buffer = await handle.readFile();
      const decoded = tryDecodeTextBuffer(buffer);
      return {
        text: decoded?.text ?? null,
        bytes: buffer,
      };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function utf8SequenceLength(first: number): number {
  if (first >= 0xc2 && first <= 0xdf) return 2;
  if (first >= 0xe0 && first <= 0xef) return 3;
  if (first >= 0xf0 && first <= 0xf4) return 4;
  return 1;
}

function invalidUtf8SecondByte(first: number, second: number): boolean {
  return (first === 0xe0 && second < 0xa0) || (first === 0xed && second >= 0xa0) ||
    (first === 0xf0 && second < 0x90) || (first === 0xf4 && second >= 0x90);
}

/** Number of trailing bytes that might start a UTF-8 character in the next chunk. */
export function incompleteUtf8SuffixLength(bytes: Buffer): number {
  let lead = bytes.length - 1;
  let continuation = 0;
  while (lead >= 0 && continuation < 3 && (bytes[lead]! & 0xc0) === 0x80) {
    lead--;
    continuation++;
  }
  if (lead < 0 || (bytes[lead]! & 0xc0) === 0x80) return 0;
  const first = bytes[lead]!;
  const expected = utf8SequenceLength(first);
  const present = bytes.length - lead;
  if (expected <= present) return 0;
  const second = bytes[lead + 1];
  if (second !== undefined && invalidUtf8SecondByte(first, second)) return 0;
  return present;
}

/** Find a byte boundary whose decoded UTF-16 text fits without splitting a character. */
export function utf8PrefixWithinChars(bytes: Buffer, maxChars: number): number {
  let index = 0;
  let chars = 0;
  while (index < bytes.length) {
    const first = bytes[index]!;
    const expected = utf8SequenceLength(first);
    let consumed = 1;
    if (expected > 1) {
      while (consumed < expected && index + consumed < bytes.length) {
        const byte = bytes[index + consumed]!;
        if ((byte & 0xc0) !== 0x80 || (consumed === 1 && invalidUtf8SecondByte(first, byte))) break;
        consumed++;
      }
    }
    const charCount = expected === 4 && consumed === expected ? 2 : 1;
    if (chars + charCount > maxChars) break;
    chars += charCount;
    index += consumed;
  }
  return index;
}

export async function readBoundedFileBuffer(
  filePath: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ kind: "ok"; buffer: Buffer; mtimeMs: number } | { kind: "too_large"; bytesRead: number }> {
  const CHUNK_BYTES = 64 * 1024;
  let handle: fs.promises.FileHandle | undefined;
  try {
    throwIfAborted(signal);
    const opened = await openRegularFileReadOnly(filePath);
    handle = opened.handle;
    const fileStat = opened.stat;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    while (true) {
      throwIfAborted(signal);
      const remaining = maxBytes - totalBytes + 1;
      const toRead = Math.min(CHUNK_BYTES, remaining);
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(buf, 0, toRead, null);
      throwIfAborted(signal);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) {
        return { kind: "too_large", bytesRead: totalBytes };
      }
      chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
    }
    return { kind: "ok", buffer: Buffer.concat(chunks, totalBytes), mtimeMs: fileStat.mtimeMs };
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
}

export function sliceWithinChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let end = maxChars;
  // Avoid splitting a UTF-16 surrogate pair.
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end--;
  return text.slice(0, end);
}

export async function readWholeDecodedFile(
  filePath: string,
  display: string,
  headerPath: string,
  offset: number,
  limit: number,
  contentBudget: number,
  options?: { returnUndefinedOnUnknownEncoding?: boolean },
): Promise<ToolResult | undefined> {
  const { buffer: fullBuffer } = await readRegularFileBuffer(filePath, display);
  let fullText: string;
  let encodingLabel: string | undefined;
  let encodingNote = "";
  try {
    const decoded = decodeTextBuffer(fullBuffer, display, "read");
    if (options?.returnUndefinedOnUnknownEncoding && decoded.convertedFrom === undefined) {
      return undefined;
    }
    fullText = decoded.text;
    encodingLabel = decoded.convertedFrom;
    if (encodingLabel !== undefined) {
      encodingNote = `; decoded as ${encodingLabel} (not UTF-8; editing will convert to UTF-8)`;
    }
  } catch (error) {
    if (error instanceof Error && error.message.endsWith("looks like a binary file.")) {
      throw error;
    }
    if (options?.returnUndefinedOnUnknownEncoding) {
      return undefined;
    }
    fullText = fullBuffer.toString("utf8");
    encodingLabel = "unknown";
    encodingNote = "; contains non-UTF-8 bytes (encoding could not be identified; editing will be refused)";
  }

  const allLines = fullText.length === 0 ? [] : splitSearchLines(fullText);
  const fileBytes = fullBuffer.byteLength;
  if (allLines.length === 0) {
    return {
      output: `${display}: empty file (0 lines, ${fileBytes} bytes${encodingNote})`,
      isError: false,
      rawOutput: {
        path: filePath,
        bytes: fileBytes,
        lines: 0,
        ...(encodingLabel === undefined ? {} : { encoding: encodingLabel }),
        type: "text",
        file: { filePath, content: "", startLine: 1, numLines: 0, totalLines: 0 },
      },
    };
  }
  if (offset > allLines.length) {
    const output = `${display} has ${allLines.length} lines (${fileBytes} bytes${encodingNote}); offset ${offset} is past the end.`;
    return {
      output,
      isError: false,
      rawOutput: {
        path: filePath,
        bytes: fileBytes,
        lines: allLines.length,
        ...(encodingLabel === undefined ? {} : { encoding: encodingLabel }),
        type: "text",
        text: output,
      },
    };
  }

  const windowEnd = Math.min(allLines.length, offset + limit - 1);
  const maxLineWidth = String(windowEnd).length;
  const selected: Array<{ lineNumber: number; text: string; clipped: boolean }> = [];
  let selectedChars = 0;
  let outputLimitReached = false;
  for (let lineNumber = offset; lineNumber <= windowEnd; lineNumber++) {
    const line = allLines[lineNumber - 1]!;
    const prefixCost = maxLineWidth + 3 + (selected.length > 0 ? 1 : 0);
    if (selectedChars + prefixCost > contentBudget) {
      outputLimitReached = true;
      break;
    }
    const remaining = contentBudget - (selectedChars + prefixCost);
    if (line.length <= remaining) {
      selected.push({ lineNumber, text: line, clipped: false });
      selectedChars += prefixCost + line.length;
    } else {
      const clippedText = sliceWithinChars(line, remaining);
      selected.push({ lineNumber, text: clippedText, clipped: true });
      selectedChars += prefixCost + clippedText.length;
      outputLimitReached = true;
      break;
    }
  }

  if (outputLimitReached && selected.length === 0) {
    const canOutline =
      encodingLabel !== "unknown" &&
      fullBuffer.byteLength <= MAX_LINE_COUNT_FILE_BYTES &&
      languageForFile(filePath) !== null;
    const outlineHint = canOutline ? "; use outline: true to list declarations" : "";
    const output = `${headerPath} (${fileBytes} bytes): output limit reached before displaying line ${offset}${encodingNote}${outlineHint}.`;
    return {
      output,
      isError: false,
      rawOutput: {
        path: filePath,
        bytes: fileBytes,
        lines: allLines.length,
        linesTruncated: true,
        stopReason: "output_limit",
        ...(encodingLabel === undefined ? {} : { encoding: encodingLabel }),
        offset,
        type: "text",
        text: output,
      },
    };
  }

  const lastShown = selected.at(-1)?.lineNumber ?? offset - 1;
  const width = String(Math.max(1, lastShown)).length;
  const chunks = selected.map((line) =>
    `${String(line.lineNumber).padStart(width, " ")} | ${line.text}${line.clipped ? " … (line clipped due to output limit)" : ""}`);
  const anyClipped = selected.some((line) => line.clipped);
  const isTruncated = outputLimitReached || anyClipped;
  const reason = `output limit reached at line ${lastShown}`;
  const showOutlineHint =
    encodingLabel !== "unknown" &&
    fullBuffer.byteLength <= MAX_LINE_COUNT_FILE_BYTES &&
    languageForFile(filePath) !== null &&
    (outputLimitReached || (selected.length < allLines.length && allLines.length >= 300));
  const outlineHint = showOutlineHint ? "; use outline: true to list declarations" : "";
  const header = outputLimitReached
    ? `${headerPath} (lines ${offset}-${lastShown} of ${allLines.length}, ${fileBytes} bytes${encodingNote}; ${reason}${outlineHint}).`
    : `${display} (lines ${offset}-${lastShown} of ${allLines.length}, ${fileBytes} bytes${encodingNote}${outlineHint})`;
  const excerptLines = selected.map((line) => (line.clipped ? `${line.text} …` : line.text));
  const t3FileField = isTruncated
    ? { text: formatT3FileExcerptText(filePath, offset, excerptLines, `lines ${offset}-${lastShown} of ${allLines.length}; ${reason}`) }
    : {
        file: {
          filePath,
          content: excerptLines.join("\n"),
          startLine: offset,
          numLines: selected.length,
          totalLines: allLines.length,
        },
      };
  return {
    output: `${header}\n${chunks.join("\n")}`,
    isError: false,
    rawOutput: {
      path: filePath,
      bytes: fileBytes,
      lines: allLines.length,
      ...(outputLimitReached ? { linesTruncated: true, stopReason: "output_limit" } : {}),
      ...(encodingLabel === undefined ? {} : { encoding: encodingLabel }),
      offset,
      endLine: lastShown,
      type: "text",
      ...t3FileField,
    },
  };
}

export const MAX_IMAGE_HEADER_PEEK_BYTES = 512;

export function requiredImageHeaderBytes(head: Buffer): number {
  if (head.length >= 8 && head.subarray(4, 8).toString("ascii") === "ftyp") {
    const size = head.readUInt32BE(0);
    if (size === 1) {
      if (head.length < 16) return Math.max(IMAGE_HEADER_PEEK_BYTES, 24);
      const largeSize = head.readBigUInt64BE(8);
      if (largeSize >= 24n) {
        const clamped =
          largeSize > BigInt(MAX_IMAGE_HEADER_PEEK_BYTES)
            ? MAX_IMAGE_HEADER_PEEK_BYTES
            : Number(largeSize);
        return Math.max(IMAGE_HEADER_PEEK_BYTES, clamped);
      }
    } else if (size >= 16) {
      return Math.max(IMAGE_HEADER_PEEK_BYTES, Math.min(size, MAX_IMAGE_HEADER_PEEK_BYTES));
    }
  }
  return IMAGE_HEADER_PEEK_BYTES;
}

export function detectImageMimeType(head: Buffer): string | undefined {
  if (
    head.length >= 8 &&
    head[0] === 0x89 &&
    head[1] === 0x50 &&
    head[2] === 0x4e &&
    head[3] === 0x47 &&
    head[4] === 0x0d &&
    head[5] === 0x0a &&
    head[6] === 0x1a &&
    head[7] === 0x0a
  ) {
    return "image/png";
  }
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    head.length >= 6 &&
    head[0] === 0x47 &&
    head[1] === 0x49 &&
    head[2] === 0x46 &&
    head[3] === 0x38 &&
    (head[4] === 0x37 || head[4] === 0x39) &&
    head[5] === 0x61
  ) {
    return "image/gif";
  }
  if (
    head.length >= 12 &&
    head[0] === 0x52 &&
    head[1] === 0x49 &&
    head[2] === 0x46 &&
    head[3] === 0x46 &&
    head[8] === 0x57 &&
    head[9] === 0x45 &&
    head[10] === 0x42 &&
    head[11] === 0x50
  ) {
    return "image/webp";
  }
  if (
    head.length >= 18 &&
    head[0] === 0x42 &&
    head[1] === 0x4d &&
    head[6] === 0x00 &&
    head[7] === 0x00 &&
    head[8] === 0x00 &&
    head[9] === 0x00
  ) {
    const dibSize = head.readUInt32LE(14);
    if (dibSize === 12 || dibSize === 40 || dibSize === 52 || dibSize === 56 || dibSize === 108 || dibSize === 124) {
      return "image/bmp";
    }
  }
  if (
    head.length >= 4 &&
    ((head[0] === 0x49 && head[1] === 0x49 && head[2] === 0x2a && head[3] === 0x00) ||
      (head[0] === 0x4d && head[1] === 0x4d && head[2] === 0x00 && head[3] === 0x2a))
  ) {
    return "image/tiff";
  }
  if (head.length >= 16 && head.subarray(4, 8).toString("ascii") === "ftyp") {
    const boxSize = head.readUInt32BE(0);
    const maxScan = Math.min(head.length, MAX_IMAGE_HEADER_PEEK_BYTES);
    let majorOffset = 8;
    let compatOffset = 16;
    let scanEnd = maxScan;
    if (boxSize === 1) {
      if (head.length < 24) return undefined;
      const largeSize = head.readBigUInt64BE(8);
      if (largeSize < 24n) return undefined;
      majorOffset = 16;
      compatOffset = 24;
      scanEnd = largeSize < BigInt(maxScan) ? Number(largeSize) : maxScan;
    } else if (boxSize >= 16) {
      scanEnd = Math.min(maxScan, boxSize);
    } else if (boxSize !== 0) {
      return undefined;
    }
    const brand = head.subarray(majorOffset, majorOffset + 4).toString("ascii");
    if (brand === "avif" || brand === "avis") return "image/avif";
    for (let off = compatOffset; off + 4 <= scanEnd; off += 4) {
      const compat = head.subarray(off, off + 4).toString("ascii");
      if (compat === "avif" || compat === "avis") return "image/avif";
    }
  }
  if (
    (head.length >= 2 && head[0] === 0xff && head[1] === 0x0a) ||
    (head.length >= 12 &&
      head[0] === 0x00 &&
      head[1] === 0x00 &&
      head[2] === 0x00 &&
      head[3] === 0x0c &&
      head[4] === 0x4a &&
      head[5] === 0x58 &&
      head[6] === 0x4c &&
      head[7] === 0x20 &&
      head[8] === 0x0d &&
      head[9] === 0x0a &&
      head[10] === 0x87 &&
      head[11] === 0x0a)
  ) {
    return "image/jxl";
  }
  return undefined;
}
