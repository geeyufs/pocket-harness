import * as fs from "node:fs";
import { throwIfAborted } from "../../abort.js";
import { languageForFile } from "../../outline.js";
import type { ToolResult } from "../../types.js";
import { decodeTextBuffer, DEFAULT_READ_LINES, detectUtf16Bom, hasDisallowedBinaryControlByte, hasDisallowedTextControlChar, isChunkValidUtf8, MAX_LINE_COUNT_FILE_BYTES, MAX_MODEL_OUTPUT_CHARS } from "../common.js";
import { detectImageMimeType, incompleteUtf8SuffixLength, openRegularFileReadOnly, readRegularFileBuffer } from "./common.js";
import { splitSearchLines } from "../search/format.js";

interface FileLineStats {
  isBinary: boolean;
  lines: number | null;
  lineCountStatus: "exact" | "bounded" | "unavailable";
  minLines?: number;
}

export async function inspectFileLineStats(
  filePath: string,
  bytes: number,
  signal: AbortSignal,
): Promise<FileLineStats> {
  throwIfAborted(signal);
  if (bytes === 0) {
    return { isBinary: false, lines: 0, lineCountStatus: "exact" };
  }
  const { handle } = await openRegularFileReadOnly(filePath);
  try {
    if (bytes >= 2) {
      const head = Buffer.alloc(12);
      const { bytesRead } = await handle.read(head, 0, Math.min(12, bytes), 0);
      const headSlice = head.subarray(0, bytesRead);
      if (headSlice.subarray(0, 5).toString("ascii") === "%PDF-" || detectImageMimeType(headSlice) !== undefined) {
        return { isBinary: true, lines: null, lineCountStatus: "unavailable" };
      }
      const utf16Encoding = detectUtf16Bom(headSlice.subarray(0, Math.min(4, headSlice.length)));
      if (utf16Encoding !== undefined) {
        if (bytes % 2 !== 0) return { isBinary: true, lines: null, lineCountStatus: "unavailable" };
        if (bytes <= MAX_LINE_COUNT_FILE_BYTES) {
          const fullBuffer = await handle.readFile();
          try {
            const decodedText = decodeTextBuffer(fullBuffer, filePath, "read").text;
            const totalLines = decodedText.length === 0 ? 0 : splitSearchLines(decodedText).length;
            return { isBinary: false, lines: totalLines, lineCountStatus: "exact" };
          } catch (error) {
            if (error instanceof Error && error.message.endsWith("looks like a binary file.")) {
              return { isBinary: true, lines: null, lineCountStatus: "unavailable" };
            }
            return { isBinary: false, lines: null, lineCountStatus: "unavailable" };
          }
        }
        const scanLimit = MAX_LINE_COUNT_FILE_BYTES - (MAX_LINE_COUNT_FILE_BYTES % 2);
        const buf = Buffer.allocUnsafe(scanLimit);
        let filled = 0;
        while (filled < scanLimit) {
          throwIfAborted(signal);
          const { bytesRead: readCount } = await handle.read(buf, filled, scanLimit - filled, filled);
          if (readCount <= 0) break;
          filled += readCount;
        }
        const sample = buf.subarray(0, filled - (filled % 2));
        const payload = sample.subarray(2);
        const leBytes = utf16Encoding === "utf-16be" ? Buffer.from(payload).swap16() : payload;
        const text = leBytes.toString("utf16le");
        if (text.includes("\0") || hasDisallowedTextControlChar(text)) {
          return { isBinary: true, lines: null, lineCountStatus: "unavailable" };
        }
        const minLines = text.length === 0 ? 0 : splitSearchLines(text).length;
        return { isBinary: false, lines: null, lineCountStatus: "bounded", minLines };
      }
    }

    let totalLines = 0;
    let lineHasChars = false;
    let pendingCR = false;
    let bytesScanned = 0;
    let position = 0;
    let sawInvalidUtf8 = false;
    let sawBinaryControlByte = false;
    let utf8Carry: Buffer = Buffer.alloc(0);
    const buffer = Buffer.alloc(64 * 1024);
    while (bytesScanned < MAX_LINE_COUNT_FILE_BYTES && position < bytes) {
      throwIfAborted(signal);
      const toRead = Math.min(buffer.length, MAX_LINE_COUNT_FILE_BYTES - bytesScanned);
      const { bytesRead } = await handle.read(buffer, 0, toRead, position);
      if (bytesRead <= 0) break;
      const slice = buffer.subarray(0, bytesRead);
      if (slice.indexOf(0) >= 0) {
        return { isBinary: true, lines: null, lineCountStatus: "unavailable" };
      }
      if (!sawBinaryControlByte && hasDisallowedBinaryControlByte(slice)) {
        sawBinaryControlByte = true;
      }
      if (!sawInvalidUtf8) {
        const combined = utf8Carry.length > 0 ? Buffer.concat([utf8Carry, slice]) : slice;
        const suffixLen = position + slice.length < bytes ? incompleteUtf8SuffixLength(combined) : 0;
        const validCheckEnd = combined.length - suffixLen;
        if (validCheckEnd > 0 && !isChunkValidUtf8(combined.subarray(0, validCheckEnd))) {
          sawInvalidUtf8 = true;
          utf8Carry = Buffer.alloc(0);
        } else {
          utf8Carry = suffixLen > 0 ? Buffer.from(combined.subarray(validCheckEnd)) : Buffer.alloc(0);
        }
      }
      if (sawInvalidUtf8 && sawBinaryControlByte) {
        return { isBinary: true, lines: null, lineCountStatus: "unavailable" };
      }
      bytesScanned += bytesRead;
      position += bytesRead;
      let index = 0;
      let nextLF = slice.indexOf(10);
      let nextCR = slice.indexOf(13);
      while (index < slice.length) {
        if (pendingCR) {
          pendingCR = false;
          if (slice[index] === 10) {
            index++;
            if (nextLF < index) nextLF = slice.indexOf(10, index);
            continue;
          }
        }
        const lineEnd = Math.min(nextLF < 0 ? slice.length : nextLF, nextCR < 0 ? slice.length : nextCR);
        if (lineEnd === index) {
          totalLines++;
          lineHasChars = false;
          const wasCR = slice[index] === 13;
          index++;
          if (wasCR) {
            pendingCR = true;
            nextCR = slice.indexOf(13, index);
          } else {
            nextLF = slice.indexOf(10, index);
          }
          continue;
        }
        lineHasChars = true;
        index = lineEnd;
      }
    }
    const scanLimitReached = position < bytes;
    if (!scanLimitReached && utf8Carry.length > 0) sawInvalidUtf8 = true;
    if (sawInvalidUtf8 && sawBinaryControlByte) {
      return { isBinary: true, lines: null, lineCountStatus: "unavailable" };
    }
    if (scanLimitReached) {
      return { isBinary: false, lines: null, lineCountStatus: "bounded", minLines: totalLines + (lineHasChars ? 1 : 0) };
    }
    if (lineHasChars) totalLines++;
    return { isBinary: false, lines: totalLines, lineCountStatus: "exact" };
  } finally {
    await handle.close();
  }
}

function formatMetadataReadAdvice(totalLines: number, bytes: number, canOutline: boolean): string {
  const outlineSuffix = canOutline ? " or use outline: true" : "";
  if (totalLines <= DEFAULT_READ_LINES && bytes <= MAX_MODEL_OUTPUT_CHARS) {
    return "Fits in a single read_file call.";
  }
  if (totalLines > DEFAULT_READ_LINES) {
    return `Exceeds default ${DEFAULT_READ_LINES}-line read window; read a slice with offset/limit${outlineSuffix}.`;
  }
  return `Exceeds single-read output limit; read a slice with offset/limit (and cursor if needed)${outlineSuffix}.`;
}

export async function buildFileMetadataResult(
  filePath: string,
  display: string,
  stat: fs.Stats,
  headSlice: Buffer | undefined,
  signal: AbortSignal,
): Promise<ToolResult> {
  throwIfAborted(signal);
  const bytes = stat.size;
  if (!stat.isFile()) {
    const output = `${display}: ${bytes} bytes, line count unavailable (not a regular file).`;
    return {
      output,
      isError: false,
      rawOutput: {
        path: filePath,
        metadataOnly: true,
        bytes,
        isBinary: false,
        lines: null,
        lineCountStatus: "unavailable",
        type: "text",
        text: output,
      },
    };
  }
  if (bytes === 0) {
    const output = `${display}: 0 bytes, 0 lines (empty text file).`;
    return {
      output,
      isError: false,
      rawOutput: {
        path: filePath,
        metadataOnly: true,
        bytes: 0,
        isBinary: false,
        lines: 0,
        lineCountStatus: "exact",
        type: "text",
        text: output,
      },
    };
  }

  const binaryResult = (reason: string, mimeType?: string): ToolResult => {
    const output = `${display}: ${bytes} bytes, line count unavailable (${reason}).`;
    return {
      output,
      isError: false,
      rawOutput: {
        path: filePath,
        metadataOnly: true,
        bytes,
        isBinary: true,
        lines: null,
        lineCountStatus: "unavailable",
        ...(mimeType === undefined ? {} : { mimeType }),
        type: "text",
        text: output,
      },
    };
  };

  if (headSlice !== undefined) {
    if (headSlice.subarray(0, 5).toString("ascii") === "%PDF-") {
      return binaryResult("binary: application/pdf", "application/pdf");
    }
    const imageMime = detectImageMimeType(headSlice);
    if (imageMime !== undefined) {
      return binaryResult(`binary image: ${imageMime}`, imageMime);
    }
    const utf16Encoding = detectUtf16Bom(headSlice.subarray(0, Math.min(4, headSlice.length)));
    if (utf16Encoding !== undefined) {
      if (bytes <= MAX_LINE_COUNT_FILE_BYTES) {
        throwIfAborted(signal);
        const { buffer: fullBuffer } = await readRegularFileBuffer(filePath, display);
        let decodedText: string;
        try {
          decodedText = decodeTextBuffer(fullBuffer, display, "read").text;
        } catch (error) {
          if (error instanceof Error && error.message.endsWith("looks like a binary file.")) {
            return binaryResult("binary file");
          }
          const output = `${display}: ${bytes} bytes, line count unavailable (${utf16Encoding} could not be decoded).`;
          return {
            output,
            isError: false,
            rawOutput: {
              path: filePath,
              metadataOnly: true,
              bytes,
              isBinary: false,
              lines: null,
              lineCountStatus: "unavailable",
              encoding: utf16Encoding,
              type: "text",
              text: output,
            },
          };
        }
        const totalLines = decodedText.length === 0 ? 0 : splitSearchLines(decodedText).length;
        const canOutline = languageForFile(filePath) !== null;
        const advice = formatMetadataReadAdvice(totalLines, bytes, canOutline);
        const output = `${display}: ${bytes} bytes, ${totalLines} ${totalLines === 1 ? "line" : "lines"} (text; ${utf16Encoding}). ${advice}`;
        return {
          output,
          isError: false,
          rawOutput: {
            path: filePath,
            metadataOnly: true,
            bytes,
            isBinary: false,
            lines: totalLines,
            lineCountStatus: "exact",
            encoding: utf16Encoding,
            ...(canOutline ? { outlineSupported: true } : {}),
            type: "text",
            text: output,
          },
        };
      }
      // UTF-16 file larger than the line-count scan limit: scan a bounded prefix.
      if (bytes % 2 !== 0) return binaryResult("binary file");
      const scanLimit = MAX_LINE_COUNT_FILE_BYTES - (MAX_LINE_COUNT_FILE_BYTES % 2);
      const { handle } = await openRegularFileReadOnly(filePath, display);
      let sample: Buffer;
      try {
        const buf = Buffer.allocUnsafe(scanLimit);
        let filled = 0;
        while (filled < scanLimit) {
          throwIfAborted(signal);
          const { bytesRead } = await handle.read(buf, filled, scanLimit - filled, filled);
          if (bytesRead <= 0) break;
          filled += bytesRead;
        }
        sample = buf.subarray(0, filled - (filled % 2));
      } finally {
        await handle.close();
      }
      const payload = sample.subarray(2);
      const leBytes = utf16Encoding === "utf-16be" ? Buffer.from(payload).swap16() : payload;
      const text = leBytes.toString("utf16le");
      if (text.includes("\0") || hasDisallowedTextControlChar(text)) return binaryResult("binary file");
      const minLines = text.length === 0 ? 0 : splitSearchLines(text).length;
      const output = `${display}: ${bytes} bytes, line count bounded (at least ${minLines} ${minLines === 1 ? "line" : "lines"} in first ${sample.length} bytes; scan limit ${MAX_LINE_COUNT_FILE_BYTES} bytes; ${utf16Encoding}). Large file; read a slice with offset/limit (and cursor if needed).`;
      return {
        output,
        isError: false,
        rawOutput: {
          path: filePath,
          metadataOnly: true,
          bytes,
          isBinary: false,
          lines: null,
          lineCountStatus: "bounded",
          minLines,
          bytesScanned: sample.length,
          scanLimitBytes: MAX_LINE_COUNT_FILE_BYTES,
          encoding: utf16Encoding,
          type: "text",
          text: output,
        },
      };
    }
  }

  let totalLines = 0;
  let lineHasChars = false;
  let pendingCR = false;
  let bytesScanned = 0;
  let position = 0;
  let sawInvalidUtf8 = false;
  let sawBinaryControlByte = false;
  let utf8Carry: Buffer = Buffer.alloc(0);
  const { handle } = await openRegularFileReadOnly(filePath, display);
  const buffer = Buffer.alloc(64 * 1024);
  try {
    while (bytesScanned < MAX_LINE_COUNT_FILE_BYTES && position < bytes) {
      throwIfAborted(signal);
      const toRead = Math.min(buffer.length, MAX_LINE_COUNT_FILE_BYTES - bytesScanned);
      const { bytesRead } = await handle.read(buffer, 0, toRead, position);
      if (bytesRead <= 0) break;
      const slice = buffer.subarray(0, bytesRead);
      if (slice.indexOf(0) >= 0) {
        return binaryResult("binary file");
      }
      if (!sawBinaryControlByte && hasDisallowedBinaryControlByte(slice)) {
        sawBinaryControlByte = true;
      }
      if (!sawInvalidUtf8) {
        const combined = utf8Carry.length > 0 ? Buffer.concat([utf8Carry, slice]) : slice;
        const suffixLen = position + slice.length < bytes ? incompleteUtf8SuffixLength(combined) : 0;
        const validCheckEnd = combined.length - suffixLen;
        if (validCheckEnd > 0 && !isChunkValidUtf8(combined.subarray(0, validCheckEnd))) {
          sawInvalidUtf8 = true;
          utf8Carry = Buffer.alloc(0);
        } else {
          utf8Carry = suffixLen > 0 ? Buffer.from(combined.subarray(validCheckEnd)) : Buffer.alloc(0);
        }
      }
      if (sawInvalidUtf8 && sawBinaryControlByte) {
        return binaryResult("binary file");
      }
      bytesScanned += bytesRead;
      position += bytesRead;
      let index = 0;
      let nextLF = slice.indexOf(10);
      let nextCR = slice.indexOf(13);
      while (index < slice.length) {
        if (pendingCR) {
          pendingCR = false;
          if (slice[index] === 10) {
            index++;
            if (nextLF < index) nextLF = slice.indexOf(10, index);
            continue;
          }
        }
        const lineEnd = Math.min(nextLF < 0 ? slice.length : nextLF, nextCR < 0 ? slice.length : nextCR);
        if (lineEnd === index) {
          totalLines++;
          lineHasChars = false;
          const wasCR = slice[index] === 13;
          index++;
          if (wasCR) {
            pendingCR = true;
            nextCR = slice.indexOf(13, index);
          } else {
            nextLF = slice.indexOf(10, index);
          }
          continue;
        }
        lineHasChars = true;
        index = lineEnd;
      }
    }
  } finally {
    await handle.close();
  }

  const scanLimitReached = position < bytes;
  if (!scanLimitReached && utf8Carry.length > 0) {
    sawInvalidUtf8 = true;
  }
  if (sawInvalidUtf8 && sawBinaryControlByte) {
    return binaryResult("binary file");
  }
  const encodingNote = sawInvalidUtf8 ? "; contains non-UTF-8 bytes" : "";
  if (scanLimitReached) {
    const minLines = totalLines + (lineHasChars ? 1 : 0);
    const output = `${display}: ${bytes} bytes, line count bounded (at least ${minLines} ${minLines === 1 ? "line" : "lines"} in first ${bytesScanned} bytes; scan limit ${MAX_LINE_COUNT_FILE_BYTES} bytes${encodingNote}). Large file; read a slice with offset/limit (and cursor if needed).`;
    return {
      output,
      isError: false,
      rawOutput: {
        path: filePath,
        metadataOnly: true,
        bytes,
        isBinary: false,
        lines: null,
        lineCountStatus: "bounded",
        minLines,
        bytesScanned,
        scanLimitBytes: MAX_LINE_COUNT_FILE_BYTES,
        ...(sawInvalidUtf8 ? { encoding: "unknown" } : {}),
        type: "text",
        text: output,
      },
    };
  }

  if (lineHasChars) totalLines++;
  const canOutline = !sawInvalidUtf8 && bytes <= MAX_LINE_COUNT_FILE_BYTES && languageForFile(filePath) !== null;
  const advice = formatMetadataReadAdvice(totalLines, bytes, canOutline);
  const output = `${display}: ${bytes} bytes, ${totalLines} ${totalLines === 1 ? "line" : "lines"} (text${encodingNote}). ${advice}`;
  return {
    output,
    isError: false,
    rawOutput: {
      path: filePath,
      metadataOnly: true,
      bytes,
      isBinary: false,
      lines: totalLines,
      lineCountStatus: "exact",
      ...(sawInvalidUtf8 ? { encoding: "unknown" } : {}),
      ...(canOutline ? { outlineSupported: true } : {}),
      type: "text",
      text: output,
    },
  };
}
