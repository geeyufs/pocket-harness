import * as NodeCrypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { throwIfAborted } from "../../abort.js";
import { compressImageBufferAsync } from "../../imageCompress.js";
import { isProviderNativeImageMime } from "../../imageDecoders.js";
import { languageForFile } from "../../outline.js";
import type { ToolContext, ToolResult } from "../../types.js";
import { booleanArg, DEFAULT_READ_LINES, detectUtf16Bom, formatT3FileExcerptText, integerArg, isChunkValidUtf8, MAX_EDIT_FILE_BYTES, MAX_LINE_COUNT_FILE_BYTES, MAX_MODEL_OUTPUT_CHARS, MAX_READ_IMAGE_BYTES, MAX_READ_LINES, MAX_READ_RAW_IMAGE_BYTES, MAX_READ_SCAN_BYTES, stringArg, ToolInputError } from "../common.js";
import { detectImageMimeType, incompleteUtf8SuffixLength, MAX_IMAGE_HEADER_PEEK_BYTES, openRegularFileReadOnly, readBoundedFileBuffer, readWholeDecodedFile, utf8PrefixWithinChars } from "./common.js";
import { buildFileOutlineResult, buildFileSymbolResult } from "./outline.js";
import { buildFileMetadataResult } from "./metadata.js";
import { parseReadSlicesArg, toolReadFileBatch, toolReadFileSlices } from "./slices.js";

export async function toolReadFile(
  args: Record<string, unknown>,
  context: ToolContext,
  internalOptions?: { maxOutputChars?: number; allowImages?: boolean },
): Promise<ToolResult> {
  const rawPath = stringArg(args, "path", { optional: true });
  const rawPaths = args.paths;
  const rawSlices = args.slices;
  const providedTargets = [rawPath !== undefined, rawPaths !== undefined, rawSlices !== undefined].filter(Boolean).length;
  if (providedTargets !== 1) {
    throw new ToolInputError('Provide exactly one of "path", "paths", or "slices".');
  }
  const outline = booleanArg(args, "outline") === true;
  const rawTopLevelOnly = booleanArg(args, "top_level_only");
  const topLevelOnly = rawTopLevelOnly === true;
  const metadataOnly = booleanArg(args, "metadata_only") === true;
  const rawSymbol = stringArg(args, "symbol", { optional: true });
  let symbol: string | undefined;
  if (rawSymbol !== undefined) {
    const trimmed = rawSymbol.trim();
    if (trimmed.length === 0) {
      throw new ToolInputError('Argument "symbol" cannot be empty.');
    }
    symbol = trimmed;
  }
  if (topLevelOnly && !outline) {
    throw new ToolInputError('Argument "top_level_only" can only be used with "outline: true".');
  }
  const requestedOffset = integerArg(args, "offset", { optional: true, min: 1 });
  const requestedLimit = integerArg(args, "limit", { optional: true, min: 1, max: MAX_READ_LINES });
  const cursorArg = stringArg(args, "cursor", { optional: true });
  if (rawSlices !== undefined) {
    if (
      outline ||
      topLevelOnly ||
      metadataOnly ||
      symbol !== undefined ||
      requestedOffset !== undefined ||
      requestedLimit !== undefined ||
      cursorArg !== undefined
    ) {
      throw new ToolInputError(
        'Argument "slices" cannot be combined with "offset", "limit", "cursor", "outline", "top_level_only", "metadata_only", or "symbol".',
      );
    }
    const parsedSlices = parseReadSlicesArg(rawSlices);
    return await toolReadFileSlices(parsedSlices, context, toolReadFile);
  }
  if (rawPaths !== undefined) {
    if (!Array.isArray(rawPaths) || rawPaths.length === 0 || rawPaths.length > 50) {
      throw new ToolInputError('Argument "paths" must be an array of 1 to 50 non-empty path strings.');
    }
    const inputPaths: string[] = [];
    for (const item of rawPaths) {
      if (typeof item !== "string" || item.trim().length === 0) {
        throw new ToolInputError('Argument "paths" must be an array of 1 to 50 non-empty path strings.');
      }
      inputPaths.push(item);
    }
    if (metadataOnly === outline) {
      throw new ToolInputError('Argument "paths" requires either "metadata_only: true" or "outline: true" (not both).');
    }
    if (symbol !== undefined || requestedOffset !== undefined || requestedLimit !== undefined || cursorArg !== undefined) {
      throw new ToolInputError('Argument "paths" cannot be combined with "offset", "limit", "cursor", or "symbol".');
    }
    return await toolReadFileBatch(inputPaths, metadataOnly ? "metadata_only" : "outline", context, {
      ...(topLevelOnly ? { topLevelOnly: true } : {}),
    });
  }
  const inputPath = rawPath!;
  if (inputPath.trim().length === 0) {
    throw new ToolInputError('Argument "path" cannot be empty.');
  }
  if (
    symbol !== undefined &&
    (outline || topLevelOnly || metadataOnly || requestedOffset !== undefined || requestedLimit !== undefined || cursorArg !== undefined)
  ) {
    throw new ToolInputError(
      'Argument "symbol" cannot be combined with "offset", "limit", "cursor", "outline", "top_level_only", or "metadata_only".',
    );
  }
  if (metadataOnly && (outline || topLevelOnly || requestedOffset !== undefined || requestedLimit !== undefined || cursorArg !== undefined)) {
    throw new ToolInputError('Argument "metadata_only" cannot be combined with "offset", "limit", "cursor", "outline", or "top_level_only".');
  }
  if (requestedOffset !== undefined && !Number.isSafeInteger(requestedOffset)) {
    throw new ToolInputError('Argument "offset" must be a safe integer.');
  }
  const filePath = context.workspace.resolveReadableFile(inputPath);
  const display = context.workspace.display(filePath);
  throwIfAborted(context.signal);
  const stat = await fs.promises.stat(filePath);
  if (stat.isDirectory()) throw new Error(`${display} is a directory. Use list_dir instead.`);

  let headSlice: Buffer | undefined;
  if (stat.isFile() && stat.size >= 2) {
    const head = Buffer.alloc(MAX_IMAGE_HEADER_PEEK_BYTES);
    const { handle: peekHandle } = await openRegularFileReadOnly(filePath, display);
    let headBytes = 0;
    try {
      const readRes = await peekHandle.read(head, 0, Math.min(MAX_IMAGE_HEADER_PEEK_BYTES, stat.size), 0);
      headBytes = readRes.bytesRead;
    } finally {
      await peekHandle.close();
    }
    headSlice = head.subarray(0, headBytes);
    if (metadataOnly) {
      return buildFileMetadataResult(filePath, display, stat, headSlice, context.signal);
    }
    if (headSlice.subarray(0, 5).toString("ascii") === "%PDF-") {
      if (internalOptions?.allowImages === false) {
        throw new ToolInputError(`${display} is a PDF file and cannot be read inside "slices".`);
      }
      if (context.supportsPdf === false) {
        throw new ToolInputError(`${display} is a PDF file. The current model does not support PDF input.`);
      }
      if (outline || symbol !== undefined || requestedOffset !== undefined || requestedLimit !== undefined || cursorArg !== undefined) {
        throw new ToolInputError("PDF files must be read as a whole.");
      }
      const read = await readBoundedFileBuffer(filePath, MAX_READ_IMAGE_BYTES, context.signal);
      if (read.kind !== "ok") throw new Error("PDF file exceeds the 20 MB limit.");
      return {
        output: `Read PDF file ${display} (${read.buffer.length} bytes).`,
        isError: false,
        file: {
          type: "file", mimeType: "application/pdf", filename: path.basename(filePath),
          uri: pathToFileURL(filePath).href, data: read.buffer.toString("base64"),
        },
      };
    }
    const imageMime = detectImageMimeType(headSlice);
    if (imageMime !== undefined) {
      if (internalOptions?.allowImages === false) {
        throw new ToolInputError(`${display} is an image (${imageMime}) and cannot be read inside "slices".`);
      }
      if (context.supportsImages === false) {
        throw new ToolInputError(`${display} is an image (${imageMime}). The current model does not support image input.`);
      }
      if (outline || symbol !== undefined || requestedOffset !== undefined || requestedLimit !== undefined || cursorArg !== undefined) {
        throw new ToolInputError(
          `${display} is an image (${imageMime}); "offset", "limit", "cursor", "outline", and "symbol" are not supported for image files.`,
        );
      }
      if (stat.size > MAX_READ_RAW_IMAGE_BYTES) {
        throw new Error(
          `${display} is an image (${imageMime}) larger than the ${Math.round(MAX_READ_RAW_IMAGE_BYTES / (1024 * 1024))} MB raw read limit (${stat.size} bytes).`,
        );
      }
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      const { handle: imgHandle } = await openRegularFileReadOnly(filePath, display);
      try {
        const chunkBuf = Buffer.alloc(64 * 1024);
        while (true) {
          throwIfAborted(context.signal);
          const remaining = MAX_READ_RAW_IMAGE_BYTES - totalBytes + 1;
          const toRead = Math.min(chunkBuf.length, remaining);
          const { bytesRead } = await imgHandle.read(chunkBuf, 0, toRead, null);
          if (bytesRead === 0) break;
          totalBytes += bytesRead;
          if (totalBytes > MAX_READ_RAW_IMAGE_BYTES) {
            throw new Error(
              `${display} is an image (${imageMime}) larger than the ${Math.round(MAX_READ_RAW_IMAGE_BYTES / (1024 * 1024))} MB raw read limit.`,
            );
          }
          chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
        }
      } finally {
        await imgHandle.close();
      }
      const bytes = Buffer.concat(chunks, totalBytes);
      const compressed = await compressImageBufferAsync(bytes, imageMime, { signal: context.signal });
      if (compressed.exceedsResolutionLimit) {
        throw new Error(
          `${display} is an image (${imageMime}) whose dimensions exceed the supported resolution limit for automatic resizing. Use the shell tool to crop or resize it before viewing.`,
        );
      }
      if (!compressed.converted && !isProviderNativeImageMime(compressed.mimeType)) {
        throw new Error(
          `${display} is an image (${imageMime}) that could not be decoded or converted to a model-supported format. Use the shell tool (for example with ffmpeg, python/Pillow, or ImageMagick) to convert it to PNG or JPEG first.`,
        );
      }
      if (compressed.rawBytes > MAX_READ_IMAGE_BYTES) {
        throw new Error(
          `${display} is an image (${compressed.mimeType}) that remains larger than the ${Math.round(MAX_READ_IMAGE_BYTES / (1024 * 1024))} MB limit after compression (${compressed.rawBytes} bytes).`,
        );
      }
      const originalDims =
        compressed.originalWidth !== undefined && compressed.originalHeight !== undefined
          ? `${compressed.originalWidth}x${compressed.originalHeight}, `
          : "";
      const finalDims =
        compressed.width !== undefined && compressed.height !== undefined
          ? `${compressed.width}x${compressed.height}, `
          : "";
      const oversizedNote =
        bytes.length > MAX_READ_IMAGE_BYTES
          ? ` The file on disk (${(bytes.length / (1024 * 1024)).toFixed(1)} MB) exceeded 20 MB and was automatically compressed for viewing; the original file on disk was not modified.`
          : "";
      const output = compressed.converted
        ? `Image ${display} (${compressed.mimeType}, ${finalDims}${compressed.rawBytes} bytes; original on disk: ${imageMime}, ${originalDims}${bytes.length} bytes).${oversizedNote}${compressed.note === undefined ? "" : ` ${compressed.note}`}`
        : `Image ${display} (${imageMime}, ${bytes.length} bytes).`;
      return {
        output,
        isError: false,
        images: [{ mimeType: compressed.mimeType, data: compressed.data }],
        acpContent: [
          { type: "content", content: { type: "text", text: output } },
          { type: "content", content: { type: "image", mimeType: compressed.mimeType, data: compressed.data } },
        ],
        rawOutput: {
          path: filePath,
          mimeType: compressed.mimeType,
          bytes: compressed.rawBytes,
          output,
        },
      };
    }
  }

  if (metadataOnly) {
    return buildFileMetadataResult(filePath, display, stat, headSlice, context.signal);
  }
  if (symbol !== undefined) {
    if (!stat.isFile()) {
      throw new Error(`${display} is not a regular file and cannot be inspected by symbol.`);
    }
    return buildFileSymbolResult(filePath, display, stat.size, symbol, context.signal);
  }
  if (outline) {
    if (!stat.isFile()) {
      throw new Error(`${display} is not a regular file and cannot be outlined.`);
    }
    const outlineFileKey = NodeCrypto.createHash("sha256")
      .update(JSON.stringify([filePath, stat.dev, stat.ino, stat.size, stat.mtimeMs]))
      .digest("hex");
    return buildFileOutlineResult(filePath, display, stat.size, context.signal, {
      fileKey: outlineFileKey,
      ...(requestedOffset === undefined ? {} : { offset: requestedOffset }),
      ...(requestedLimit === undefined ? {} : { limit: requestedLimit }),
      ...(cursorArg === undefined ? {} : { cursor: cursorArg }),
      ...(rawTopLevelOnly === undefined ? {} : { topLevelOnly: rawTopLevelOnly }),
    });
  }
  if (!stat.isFile()) {
    throw new Error(`${display} is not a regular file and cannot be read.`);
  }
  const effectiveMaxOutputChars = internalOptions?.maxOutputChars ?? MAX_MODEL_OUTPUT_CHARS;
  const reserveForBudget =
    internalOptions?.maxOutputChars === undefined
      ? 2048
      : Math.min(2048, Math.max(128, Math.floor(effectiveMaxOutputChars * 0.2)));
  const normalizedInputPathForBom = path.normalize(inputPath);
  let continuationPathForBom = JSON.stringify(inputPath).length <= JSON.stringify(normalizedInputPathForBom).length
    ? inputPath
    : normalizedInputPathForBom;
  if (process.platform === "win32" && JSON.stringify(continuationPathForBom).length > effectiveMaxOutputChars - 4096) {
    continuationPathForBom = continuationPathForBom.replace(/\\/gu, "/");
  }
  const headerPathForBom = display.length + JSON.stringify(continuationPathForBom).length > Math.max(256, effectiveMaxOutputChars - 4096) ? "(file)" : display;
  const contentBudgetForBom = Math.max(2, effectiveMaxOutputChars - headerPathForBom.length - JSON.stringify(continuationPathForBom).length - reserveForBudget);

  if (cursorArg === undefined && headSlice !== undefined) {
    const utf16Encoding = detectUtf16Bom(headSlice.subarray(0, Math.min(4, headSlice.length)));
    if (utf16Encoding !== undefined) {
      if (stat.size > MAX_EDIT_FILE_BYTES) {
        throw new Error(
          `${display} is a ${utf16Encoding} file larger than the ${Math.round(MAX_EDIT_FILE_BYTES / (1024 * 1024))} MB limit.`,
        );
      }
      return (await readWholeDecodedFile(
        filePath,
        display,
        headerPathForBom,
        requestedOffset ?? 1,
        requestedLimit ?? DEFAULT_READ_LINES,
        contentBudgetForBom,
      ))!;
    }
  }
  const fileKey = NodeCrypto.createHash("sha256").update(JSON.stringify([filePath, stat.dev, stat.ino, stat.size, stat.mtimeMs])).digest("hex");
  let startPosition = 0;
  let completeLines = 0;
  let previousCR = false;
  let continuedLine = false;
  let cursorTarget: number | undefined;
  let cursorLimit: number | undefined;
  let cursorInvalidUtf8 = false;
  let cursorCheckedUnknownEncoding = false;
  if (cursorArg !== undefined) {
    const invalidCursor = (): ToolInputError => new ToolInputError(
      "Invalid read_file cursor. Copy the complete cursor from the previous result and try again, or restart without a cursor.",
    );
    let value: unknown;
    try {
      if (!/^[a-zA-Z0-9_-]{1,4096}$/u.test(cursorArg)) throw new Error();
      value = JSON.parse(Buffer.from(cursorArg, "base64url").toString("utf8")) as unknown;
    } catch {
      throw invalidCursor();
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw invalidCursor();
    const cursor = value as Record<string, unknown>;
    if (cursor.v !== 1 || typeof cursor.file !== "string" || !/^[a-f0-9]{64}$/u.test(cursor.file) ||
        !Number.isSafeInteger(cursor.position) || (cursor.position as number) <= 0 ||
        !Number.isSafeInteger(cursor.lines) || (cursor.lines as number) < 0 || (cursor.lines as number) >= Number.MAX_SAFE_INTEGER ||
        typeof cursor.cr !== "boolean" || typeof cursor.open !== "boolean" ||
        !Number.isSafeInteger(cursor.target) || (cursor.target as number) < 1 ||
        !Number.isSafeInteger(cursor.limit) || (cursor.limit as number) < 1 || (cursor.limit as number) > MAX_READ_LINES ||
        (cursor.invalidUtf8 !== undefined && typeof cursor.invalidUtf8 !== "boolean") ||
        (cursor.unknownEncoding !== undefined && typeof cursor.unknownEncoding !== "boolean")) {
      throw invalidCursor();
    }
    if (cursor.file !== fileKey) {
      throw new ToolInputError(
        "The read_file cursor does not match this file, or the file changed since the previous read. If the path was incorrect, retry the cursor with the original path. Restart without a cursor using the original offset and limit if the file changed.",
      );
    }
    if ((cursor.position as number) > stat.size) throw invalidCursor();
    startPosition = cursor.position as number;
    completeLines = cursor.lines as number;
    previousCR = cursor.cr;
    continuedLine = cursor.open;
    cursorTarget = cursor.target as number;
    cursorLimit = cursor.limit as number;
    cursorCheckedUnknownEncoding = cursor.unknownEncoding === true;
    cursorInvalidUtf8 = cursor.invalidUtf8 === true || cursorCheckedUnknownEncoding;
  }
  const target = requestedOffset ?? cursorTarget ?? 1;
  const limit = requestedLimit ?? cursorLimit ?? DEFAULT_READ_LINES;
  const windowEnd = Math.min(Number.MAX_SAFE_INTEGER, target + limit - 1);
  const offset = Math.max(target, completeLines + 1);
  if (offset > windowEnd) {
    throw new ToolInputError("The read_file cursor is past the requested line range. Use a later offset or a larger limit.");
  }
  const stopAfterWindow = stat.size > MAX_LINE_COUNT_FILE_BYTES;
  // Normalize redundant path segments without replacing symlinks, so a long
  // input spelling cannot crowd the continuation instructions out of the output.
  const normalizedInputPath = path.normalize(inputPath);
  let continuationPath = JSON.stringify(inputPath).length <= JSON.stringify(normalizedInputPath).length
    ? inputPath
    : normalizedInputPath;
  if (process.platform === "win32" && JSON.stringify(continuationPath).length > MAX_MODEL_OUTPUT_CHARS - 4096) {
    continuationPath = continuationPath.replace(/\\/gu, "/");
  }
  const continuationPathLength = JSON.stringify(continuationPath).length;
  const headerPath = display.length + continuationPathLength > Math.max(256, effectiveMaxOutputChars - 4096) ? "(file)" : display;
  // Reserve space for the path, line labels, the cursor, and explanatory text.
  // That keeps the actual text sent to the model below its output limit.
  const contentBudget = Math.max(2, effectiveMaxOutputChars - headerPath.length - continuationPathLength - reserveForBudget);
  const maxLineWidth = String(windowEnd).length;
  const selected: Array<{ lineNumber: number; text: string; clipped: boolean }> = [];
  let selectedChars = 0;
  let current: { lineNumber: number; parts: string[] } | undefined;
  let totalLines = completeLines;
  let lineHasChars = continuedLine;
  let pendingCR = previousCR;
  let stoppedEarly = false;
  let scanLimitReached = false;
  let outputLimitReached = false;
  let sawInvalidUtf8 = cursorInvalidUtf8;
  let checkedUnknownEncoding = cursorCheckedUnknownEncoding;
  let position = startPosition;
  const maybeDecodeLegacyFile = async (): Promise<ToolResult | undefined> => {
    if (checkedUnknownEncoding || cursorArg !== undefined || !stat.isFile() || stat.size > MAX_EDIT_FILE_BYTES) {
      return undefined;
    }
    const decodedResult = await readWholeDecodedFile(
      filePath,
      display,
      headerPath,
      target,
      limit,
      contentBudget,
      { returnUndefinedOnUnknownEncoding: true },
    );
    if (decodedResult === undefined) {
      checkedUnknownEncoding = true;
    }
    return decodedResult;
  };
  let bytesScanned = 0;

  const inWindow = (): boolean => totalLines + 1 >= offset && totalLines + 1 <= windowEnd;
  const ensureSelectedLine = (): boolean => {
    if (current !== undefined) return true;
    const prefixCost = maxLineWidth + 3 + (selected.length > 0 ? 1 : 0);
    if (selectedChars + prefixCost > contentBudget) {
      outputLimitReached = true;
      return false;
    }
    selectedChars += prefixCost;
    current = { lineNumber: totalLines + 1, parts: [] };
    return true;
  };
  const finishLine = (): boolean => {
    if (inWindow()) {
      if (!ensureSelectedLine()) return false;
      selected.push({ lineNumber: current!.lineNumber, text: current!.parts.join(""), clipped: false });
    }
    totalLines++;
    current = undefined;
    lineHasChars = false;
    return true;
  };

  const { handle } = await openRegularFileReadOnly(filePath, display);
  const buffer = Buffer.alloc(64 * 1024);
  try {
    while (!stoppedEarly && !outputLimitReached) {
      throwIfAborted(context.signal);
      // A CR already completes the requested line; its optional LF need not
      // be scanned when there are no more requested lines to return.
      if (stopAfterWindow && totalLines >= windowEnd) {
        stoppedEarly = position < stat.size;
        break;
      }
      if (bytesScanned >= MAX_READ_SCAN_BYTES) {
        scanLimitReached = position < stat.size;
        break;
      }
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, MAX_READ_SCAN_BYTES - bytesScanned), position);
      if (bytesRead <= 0) break;
      bytesScanned += bytesRead;
      const slice = buffer.subarray(0, bytesRead);
      let index = 0;
      let nextLF = slice.indexOf(10);
      let nextCR = slice.indexOf(13);
      const nextNul = slice.indexOf(0);
      while (index < slice.length) {
        if (pendingCR) {
          pendingCR = false;
          if (slice[index] === 10) {
            index++;
            position++;
            if (nextLF < index) nextLF = slice.indexOf(10, index);
            continue;
          }
        }
        if (stopAfterWindow && totalLines >= windowEnd) {
          stoppedEarly = position < stat.size;
          break;
        }
        const lineEnd = Math.min(nextLF < 0 ? slice.length : nextLF, nextCR < 0 ? slice.length : nextCR);
        if (lineEnd === index) {
          if (!finishLine()) break;
          const wasCR = slice[index] === 13;
          index++;
          position++;
          if (wasCR) {
            pendingCR = true;
            nextCR = slice.indexOf(13, index);
          } else {
            nextLF = slice.indexOf(10, index);
          }
          continue;
        }
        let safeEnd = lineEnd;
        if (lineEnd === slice.length && position + (lineEnd - index) < stat.size) {
          safeEnd -= incompleteUtf8SuffixLength(slice.subarray(index, lineEnd));
        }
        // Re-read a partial UTF-8 suffix with the next chunk or cursor.
        if (safeEnd === index) break;
        const bytes = slice.subarray(index, safeEnd);
        if (inWindow()) {
          if (!ensureSelectedLine()) break;
          if (!sawInvalidUtf8 && !isChunkValidUtf8(bytes)) {
            const legacyResult = await maybeDecodeLegacyFile();
            if (legacyResult !== undefined) return legacyResult;
            sawInvalidUtf8 = true;
          }
          const decoded = bytes.toString("utf8");
          const remaining = contentBudget - selectedChars;
          const accepted = decoded.length <= remaining ? bytes.length : utf8PrefixWithinChars(bytes, remaining);
          if (nextNul >= index && nextNul < index + accepted) throw new Error(`${display} looks like a binary file.`);
          if (accepted > 0) {
            const text = accepted === bytes.length ? decoded : bytes.subarray(0, accepted).toString("utf8");
            current!.parts.push(text);
            selectedChars += text.length;
            lineHasChars = true;
            index += accepted;
            position += accepted;
          }
          if (accepted < bytes.length) {
            outputLimitReached = true;
            break;
          }
        } else {
          if (nextNul >= index && nextNul < safeEnd) throw new Error(`${display} looks like a binary file.`);
          if (!sawInvalidUtf8 && bytesScanned <= MAX_EDIT_FILE_BYTES && !isChunkValidUtf8(bytes)) {
            const legacyResult = await maybeDecodeLegacyFile();
            if (legacyResult !== undefined) return legacyResult;
            sawInvalidUtf8 = true;
          }
          lineHasChars = true;
          position += safeEnd - index;
          index = safeEnd;
        }
        if (safeEnd < lineEnd) break;
      }
    }
  } finally {
    await handle.close();
  }

  const hasMore = outputLimitReached || scanLimitReached;
  const nextCursor = hasMore ? Buffer.from(JSON.stringify({
    v: 1, file: fileKey, position, lines: totalLines, cr: pendingCR, open: lineHasChars,
    target, limit,
    ...(checkedUnknownEncoding ? { unknownEncoding: true } : sawInvalidUtf8 ? { invalidUtf8: true } : {}),
  })).toString("base64url") : undefined;
  if (hasMore && current !== undefined) {
    selected.push({ lineNumber: current.lineNumber, text: current.parts.join(""), clipped: true });
  } else if (!hasMore && !stoppedEarly && lineHasChars) {
    finishLine();
  }

  const reason = outputLimitReached
    ? `output limit reached at line ${totalLines + 1}`
    : `stopped after scanning ${bytesScanned} bytes`;
  const continuation = nextCursor === undefined ? "" :
    ` To continue, call read_file with ${JSON.stringify({ path: continuationPath, cursor: nextCursor })}.`;
  const encodingNote = checkedUnknownEncoding
    ? "; contains non-UTF-8 bytes (encoding could not be identified; editing will be refused)"
    : sawInvalidUtf8
      ? "; contains non-UTF-8 bytes"
      : "";
  const extra = hasMore ? {
    linesTruncated: true,
    bytesScanned,
    nextCursor,
    stopReason: outputLimitReached ? "output_limit" : "scan_limit",
  } : stoppedEarly ? { linesTruncated: true } : {};
  if (hasMore && selected.length === 0) {
    const location = offset > totalLines + (lineHasChars ? 1 : 0)
      ? ` before reaching line ${target}`
      : ` before displaying more of line ${offset}`;
    const canOutline =
      !stoppedEarly &&
      !sawInvalidUtf8 &&
      stat.size <= MAX_LINE_COUNT_FILE_BYTES &&
      languageForFile(filePath) !== null;
    const outlineHint = canOutline ? "; use outline: true to list declarations" : "";
    const output = `${headerPath} (${stat.size} bytes): ${reason}${location}${encodingNote}${outlineHint}.${continuation}`;
    return {
      output,
      isError: false,
      rawOutput: {
        path: filePath,
        bytes: stat.size,
        lines: null,
        offset,
        ...extra,
        ...(sawInvalidUtf8 ? { encoding: "unknown" } : {}),
        type: "text",
        text: output,
      },
    };
  }
  if (totalLines === 0 && selected.length === 0) {
    return {
      output: `${display}: empty file (0 lines, ${stat.size} bytes)`,
      isError: false,
      rawOutput: {
        path: filePath,
        bytes: stat.size,
        lines: 0,
        type: "text",
        file: { filePath, content: "", startLine: 1, numLines: 0, totalLines: 0 },
      },
    };
  }
  if (offset > totalLines && selected.length === 0) {
    const output = `${display} has ${totalLines} lines (${stat.size} bytes${encodingNote}); offset ${target} is past the end.`;
    return {
      output,
      isError: false,
      rawOutput: {
        path: filePath,
        bytes: stat.size,
        lines: totalLines,
        ...(sawInvalidUtf8 ? { encoding: "unknown" } : {}),
        type: "text",
        text: output,
      },
    };
  }
  const lastShown = selected.at(-1)?.lineNumber ?? offset - 1;
  const width = String(lastShown).length;
  const continuationLabel = scanLimitReached
    ? "line may continue; use the cursor to read more"
    : "line continues; use the cursor to read more";
  const chunks = selected.map((line) =>
    `${String(line.lineNumber).padStart(width, " ")} | ${line.text}${line.clipped ? ` … (${continuationLabel})` : ""}`);
  const resume = continuedLine && offset === completeLines + 1 ? `; resumed line ${offset}` : "";
  const showOutlineHint =
    !stoppedEarly &&
    !sawInvalidUtf8 &&
    stat.size <= MAX_LINE_COUNT_FILE_BYTES &&
    languageForFile(filePath) !== null &&
    (hasMore || (selected.length < totalLines && totalLines >= 300));
  const outlineHint = showOutlineHint ? "; use outline: true to list declarations" : "";
  const header = hasMore
    ? `${headerPath} (lines ${offset}-${lastShown}+, ${stat.size} bytes${resume}${encodingNote}; ${reason}${outlineHint}).${continuation}`
    : stoppedEarly
      ? `${display} (lines ${offset}-${lastShown}+, ${stat.size} bytes${resume}${encodingNote}; file exceeds ${Math.round(MAX_LINE_COUNT_FILE_BYTES / (1024 * 1024))} MB, stopped early)`
      : `${display} (lines ${offset}-${lastShown} of ${totalLines}, ${stat.size} bytes${resume}${encodingNote}${outlineHint})`;
  const anyClipped = selected.some((line) => line.clipped);
  const isTruncatedRead = hasMore || stoppedEarly || anyClipped || continuedLine;
  const excerptLines = selected.map((line) => (line.clipped ? `${line.text} …` : line.text));
  const truncatedNote = hasMore
    ? `lines ${offset}-${lastShown}+${resume}; ${reason}`
    : stoppedEarly
      ? `lines ${offset}-${lastShown}+${resume}; file exceeds ${Math.round(MAX_LINE_COUNT_FILE_BYTES / (1024 * 1024))} MB, stopped early`
      : anyClipped
        ? `lines ${offset}-${lastShown} of ${totalLines}${resume}; long line clipped`
        : `lines ${offset}-${lastShown} of ${totalLines}${resume || `; resumed line ${offset}`}`;
  const t3FileField = isTruncatedRead
    ? { text: formatT3FileExcerptText(filePath, offset, excerptLines, truncatedNote) }
    : {
        file: {
          filePath,
          content: excerptLines.join("\n"),
          startLine: offset,
          numLines: selected.length,
          totalLines,
        },
      };
  return {
    output: `${header}\n${chunks.join("\n")}`,
    isError: false,
    rawOutput: {
      path: filePath,
      bytes: stat.size,
      lines: hasMore || stoppedEarly ? null : totalLines,
      ...extra,
      ...(sawInvalidUtf8 ? { encoding: "unknown" } : {}),
      offset,
      endLine: lastShown,
      type: "text",
      ...t3FileField,
    },
  };
}
