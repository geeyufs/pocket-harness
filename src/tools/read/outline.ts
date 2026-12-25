import * as path from "node:path";
import { detectOutlineCached, findOutlineSymbols, languageForFile, type OutlineEntry } from "../../outline.js";
import type { ToolResult } from "../../types.js";
import { boundRawOutputText, decodeTextBuffer, formatT3FileExcerptText, MAX_LINE_COUNT_FILE_BYTES, MAX_MODEL_OUTPUT_CHARS, MAX_READ_LINES, MAX_SEARCH_OUTPUT_CHARS, ToolInputError, truncateMiddle } from "../common.js";
import { readBoundedFileBuffer, sliceWithinChars } from "./common.js";
import { splitSearchLines } from "../search/format.js";

interface OutlineCursorPayload {
  v: 1;
  tool: "read_file_outline";
  file: string;
  startIndex: number;
  offset?: number;
  limit?: number;
  topLevelOnly?: boolean;
}

function encodeOutlineCursor(payload: OutlineCursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeOutlineCursor(
  raw: string,
  fileKey: string,
  requestedOffset: number | undefined,
  requestedTopLevelOnly: boolean | undefined,
): OutlineCursorPayload {
  const invalid = () =>
    new ToolInputError(
      "Invalid read_file outline cursor. Copy the complete cursor from the previous result and try again, or restart without a cursor.",
    );
  let value: unknown;
  try {
    if (!/^[a-zA-Z0-9_-]{1,4096}$/u.test(raw)) throw new Error();
    value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
  } catch {
    throw invalid();
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const obj = value as Record<string, unknown>;
  if (
    obj.v !== 1 ||
    obj.tool !== "read_file_outline" ||
    typeof obj.file !== "string" ||
    !/^[a-f0-9]{64}$/u.test(obj.file) ||
    !Number.isSafeInteger(obj.startIndex) ||
    (obj.startIndex as number) < 1 ||
    (obj.offset !== undefined && (!Number.isSafeInteger(obj.offset) || (obj.offset as number) < 1)) ||
    (obj.limit !== undefined &&
      (!Number.isSafeInteger(obj.limit) || (obj.limit as number) < 1 || (obj.limit as number) > MAX_READ_LINES)) ||
    (obj.topLevelOnly !== undefined && typeof obj.topLevelOnly !== "boolean")
  ) {
    throw invalid();
  }
  if (obj.file !== fileKey) {
    throw new ToolInputError(
      "The read_file outline cursor does not match this file, or the file changed since the previous outline. Restart without a cursor if the file changed.",
    );
  }
  const cursorTopLevel = obj.topLevelOnly === true;
  if (requestedTopLevelOnly !== undefined && requestedTopLevelOnly !== cursorTopLevel) {
    throw new ToolInputError(
      "The read_file outline cursor does not match top_level_only. Omit top_level_only when continuing with a cursor, or restart without a cursor.",
    );
  }
  if (requestedOffset !== undefined && requestedOffset !== obj.offset) {
    throw new ToolInputError(
      "The read_file outline cursor does not match offset. Omit offset when continuing with a cursor, or restart without a cursor.",
    );
  }
  return obj as unknown as OutlineCursorPayload;
}

function filterTopLevelOutlineEntries(entries: readonly OutlineEntry[]): OutlineEntry[] {
  const topLevel: OutlineEntry[] = [];
  let currentStartLine = 0;
  let currentEndLine = 0;
  for (const entry of entries) {
    if (entry.line > currentStartLine && entry.line <= currentEndLine) continue;
    topLevel.push(entry);
    if (entry.endLine > currentEndLine) {
      currentStartLine = entry.line;
      currentEndLine = entry.endLine;
    }
  }
  return topLevel;
}

export async function buildFileOutlineResult(
  filePath: string,
  display: string,
  fileSize: number,
  signal: AbortSignal,
  options?: {
    fileKey?: string;
    offset?: number;
    limit?: number;
    cursor?: string;
    topLevelOnly?: boolean;
  },
): Promise<ToolResult> {
  let topLevelOnly = options?.topLevelOnly === true;
  let startIndex = 0;
  let effectiveOffset = options?.offset;
  let effectiveLimit = options?.limit;
  if (options?.cursor !== undefined) {
    if (options.fileKey === undefined) {
      throw new ToolInputError("Outline cursor is not supported in this context.");
    }
    const decoded = decodeOutlineCursor(options.cursor, options.fileKey, options.offset, options.topLevelOnly);
    startIndex = decoded.startIndex;
    effectiveOffset = decoded.offset;
    effectiveLimit = options.limit ?? decoded.limit;
    topLevelOnly = decoded.topLevelOnly === true;
  }

  const boundedDisplay = display.length > 400 ? `${display.slice(0, 397)}...` : display;
  const language = languageForFile(filePath);
  if (language === null) {
    const ext = path.extname(filePath).toLowerCase() || "(no extension)";
    const output = `Outline is not supported for ${ext} (${boundedDisplay}). Use search_files or read_file instead.`;
    return {
      output,
      isError: false,
      instructionTargets: [display],
      rawOutput: { path: filePath, bytes: fileSize, outline: true, supported: false, language: null, symbols: 0, type: "text", text: output },
    };
  }
  const makeTooLargeResult = (sizeBytes: number): ToolResult => {
    const output = `${boundedDisplay} is too large for outline (${sizeBytes} bytes; limit ${MAX_LINE_COUNT_FILE_BYTES} bytes). Use search_files or read_file with offset/limit.`;
    return {
      output,
      isError: false,
      instructionTargets: [display],
      rawOutput: {
        path: filePath,
        bytes: sizeBytes,
        outline: true,
        supported: true,
        language,
        reason: "file_too_large",
        symbols: 0,
        type: "text",
        text: output,
      },
    };
  };
  if (fileSize > MAX_LINE_COUNT_FILE_BYTES) {
    return makeTooLargeResult(fileSize);
  }
  const readRes = await readBoundedFileBuffer(filePath, MAX_LINE_COUNT_FILE_BYTES, signal);
  if (readRes.kind === "too_large") {
    return makeTooLargeResult(readRes.bytesRead);
  }
  const buffer = readRes.buffer;
  const { text: decodedText, convertedFrom } = decodeTextBuffer(buffer, display, "read");
  const lines = splitSearchLines(decodedText);
  const outlineResult = detectOutlineCached(filePath, lines, {
    filePath,
    size: decodedText.length,
    mtimeMs: readRes.mtimeMs,
    content: decodedText,
    encoding: convertedFrom ?? "utf8",
  });
  const encodingNote = convertedFrom === undefined
    ? ""
    : `; decoded as ${convertedFrom} (not UTF-8; editing will convert to UTF-8)`;
  const modeNotes = [
    ...(topLevelOnly ? ["top-level only"] : []),
    ...(effectiveOffset !== undefined ? [`from line ${effectiveOffset}`] : []),
  ];
  const modeSuffix = modeNotes.length > 0 ? `; ${modeNotes.join(", ")}` : "";
  const header = `${boundedDisplay} (${lines.length} ${lines.length === 1 ? "line" : "lines"}, ${outlineResult.language}${encodingNote}${modeSuffix}):`;

  const baseEntries =
    topLevelOnly && outlineResult.language !== "json"
      ? filterTopLevelOutlineEntries(outlineResult.entries)
      : outlineResult.entries;
  const filteredEntries =
    effectiveOffset === undefined
      ? baseEntries
      : baseEntries.filter((entry) => entry.line >= effectiveOffset);
  if (filteredEntries.length === 0 || startIndex >= filteredEntries.length) {
    const emptyMsg =
      outlineResult.entries.length === 0
        ? "(no structural declarations found; use read_file or search_files)"
        : filteredEntries.length === 0
          ? "(no matching structural declarations in this range)"
          : "(no more structural declarations)";
    const output = `${header}\n${emptyMsg}`;
    return {
      output,
      isError: false,
      instructionTargets: [display],
      rawOutput: {
        path: filePath,
        bytes: fileSize,
        outline: true,
        supported: true,
        ...(topLevelOnly ? { topLevelOnly: true } : {}),
        language: outlineResult.language,
        ...(convertedFrom === undefined ? {} : { encoding: convertedFrom }),
        totalLines: lines.length,
        symbols: 0,
        totalSymbols: filteredEntries.length,
        truncated: false,
        type: "text",
        text: boundRawOutputText(output),
      },
    };
  }

  const formattedEntries = filteredEntries.map((entry) => {
    const indentPad = entry.indent > 0 ? "  ".repeat(Math.min(4, Math.floor(entry.indent / 2))) : "";
    return `L${entry.line}: ${indentPad}${entry.signature}`;
  });
  const remainingEntries = formattedEntries.slice(startIndex);
  const cappedEntries = effectiveLimit !== undefined ? remainingEntries.slice(0, effectiveLimit) : remainingEntries;
  const maxChars = MAX_SEARCH_OUTPUT_CHARS;

  const makeNextCursor = (nextIndex: number): string | undefined => {
    if (options?.fileKey === undefined || nextIndex >= filteredEntries.length) return undefined;
    return encodeOutlineCursor({
      v: 1,
      tool: "read_file_outline",
      file: options.fileKey,
      startIndex: nextIndex,
      ...(effectiveOffset === undefined ? {} : { offset: effectiveOffset }),
      ...(effectiveLimit === undefined ? {} : { limit: effectiveLimit }),
      ...(topLevelOnly ? { topLevelOnly: true } : {}),
    });
  };

  const buildFooter = (shown: number, outputLimitHit: boolean, nextCursor: string | undefined): string => {
    const reason = outputLimitHit ? "; output limit reached" : "";
    const cont =
      nextCursor !== undefined
        ? `; pass cursor: ${JSON.stringify(nextCursor)} to continue`
        : " — use search_files or read_file with offset/limit";
    return `... (showing ${shown} of ${filteredEntries.length} declarations${reason}${cont})`;
  };

  const fullSliceBody = `${header}\n${cappedEntries.join("\n")}`;
  const sliceNextIndex = startIndex + cappedEntries.length;
  const sliceTruncatedByLimit = sliceNextIndex < filteredEntries.length;

  if (!sliceTruncatedByLimit && fullSliceBody.length <= maxChars) {
    return {
      output: fullSliceBody,
      isError: false,
      instructionTargets: [display],
      rawOutput: {
        path: filePath,
        bytes: fileSize,
        outline: true,
        supported: true,
        ...(topLevelOnly ? { topLevelOnly: true } : {}),
        language: outlineResult.language,
        ...(convertedFrom === undefined ? {} : { encoding: convertedFrom }),
        totalLines: lines.length,
        symbols: cappedEntries.length,
        totalSymbols: filteredEntries.length,
        truncated: false,
        type: "text",
        text: boundRawOutputText(fullSliceBody),
      },
    };
  }

  // Reserve space for the worst-case footer (including continuation cursor).
  const worstCaseCursor = makeNextCursor(filteredEntries.length - 1);
  const reservedFooterLen = 1 + buildFooter(filteredEntries.length, true, worstCaseCursor).length;
  const budget = Math.max(header.length, maxChars - reservedFooterLen);
  const emitted: string[] = [];
  let used = header.length;
  let outputLimitHit = false;
  for (const line of cappedEntries) {
    if (used + 1 + line.length > budget) {
      outputLimitHit = true;
      break;
    }
    emitted.push(line);
    used += 1 + line.length;
  }
  const nextIndex = startIndex + emitted.length;
  const nextCursor = nextIndex < filteredEntries.length && emitted.length > 0 ? makeNextCursor(nextIndex) : undefined;
  const footer = buildFooter(emitted.length, outputLimitHit, nextCursor);
  const output = emitted.length > 0 ? `${header}\n${emitted.join("\n")}\n${footer}` : `${header}\n${footer}`;
  return {
    output,
    isError: false,
    instructionTargets: [display],
    rawOutput: {
      path: filePath,
      bytes: fileSize,
      outline: true,
      supported: true,
      ...(topLevelOnly ? { topLevelOnly: true } : {}),
      language: outlineResult.language,
      ...(convertedFrom === undefined ? {} : { encoding: convertedFrom }),
      totalLines: lines.length,
      symbols: emitted.length,
      totalSymbols: filteredEntries.length,
      truncated: true,
      ...(nextCursor === undefined ? {} : { cursor: nextCursor, nextCursor }),
      type: "text",
      text: boundRawOutputText(output),
    },
  };
}

export async function buildFileSymbolResult(
  filePath: string,
  display: string,
  fileSize: number,
  symbolQuery: string,
  signal: AbortSignal,
): Promise<ToolResult> {
  const boundedDisplay = display.length > 400 ? `${display.slice(0, 397)}...` : display;
  const language = languageForFile(filePath);
  if (language === null) {
    const ext = path.extname(filePath).toLowerCase() || "(no extension)";
    const output = `Symbol lookup is not supported for ${ext} (${boundedDisplay}). Use search_files or read_file with offset/limit instead.`;
    return {
      output,
      isError: false,
      instructionTargets: [display],
      rawOutput: {
        path: filePath,
        bytes: fileSize,
        symbol: symbolQuery,
        supported: false,
        matched: false,
        language: null,
        type: "text",
        text: output,
      },
    };
  }
  const makeTooLargeResult = (sizeBytes: number): ToolResult => {
    const output = `${boundedDisplay} is too large for symbol lookup (${sizeBytes} bytes; limit ${MAX_LINE_COUNT_FILE_BYTES} bytes). Use search_files or read_file with offset/limit.`;
    return {
      output,
      isError: false,
      instructionTargets: [display],
      rawOutput: {
        path: filePath,
        bytes: sizeBytes,
        symbol: symbolQuery,
        supported: true,
        matched: false,
        language,
        reason: "file_too_large",
        type: "text",
        text: output,
      },
    };
  };
  if (fileSize > MAX_LINE_COUNT_FILE_BYTES) {
    return makeTooLargeResult(fileSize);
  }
  const readRes = await readBoundedFileBuffer(filePath, MAX_LINE_COUNT_FILE_BYTES, signal);
  if (readRes.kind === "too_large") {
    return makeTooLargeResult(readRes.bytesRead);
  }
  const { text: decodedText, convertedFrom } = decodeTextBuffer(readRes.buffer, display, "read");
  const lines = splitSearchLines(decodedText);
  const outlineResult = detectOutlineCached(filePath, lines, {
    filePath,
    size: decodedText.length,
    mtimeMs: readRes.mtimeMs,
    content: decodedText,
    encoding: convertedFrom ?? "utf8",
  });
  const lookup = findOutlineSymbols(outlineResult, symbolQuery);

  if (lookup.matches.length === 0) {
    const suggestionLines = lookup.suggestions.map((item) => {
      const qualPrefix = item.qualifiedName !== item.name ? `${item.qualifiedName} — ` : "";
      return `- L${item.entry.line}-${item.entry.endLine} [${item.entry.kind}] ${qualPrefix}${item.entry.signature}`;
    });
    const output =
      suggestionLines.length > 0
        ? `Symbol ${JSON.stringify(symbolQuery)} not found in ${boundedDisplay} (${lines.length} ${lines.length === 1 ? "line" : "lines"}, ${outlineResult.language}). Close matches:\n${suggestionLines.join("\n")}`
        : `Symbol ${JSON.stringify(symbolQuery)} not found in ${boundedDisplay} (${lines.length} ${lines.length === 1 ? "line" : "lines"}, ${outlineResult.language}). Use outline: true to list available declarations.`;
    return {
      output,
      isError: false,
      instructionTargets: [display],
      rawOutput: {
        path: filePath,
        bytes: fileSize,
        lines: lines.length,
        symbol: symbolQuery,
        supported: true,
        matched: false,
        language: outlineResult.language,
        ...(convertedFrom === undefined ? {} : { encoding: convertedFrom }),
        suggestions: lookup.suggestions.map((item) => ({
          name: item.name,
          qualifiedName: item.qualifiedName,
          kind: item.entry.kind,
          line: item.entry.line,
          endLine: item.entry.endLine,
          signature: item.entry.signature,
        })),
        type: "text",
        text: boundRawOutputText(output),
      },
    };
  }

  if (lookup.matches.length > 1) {
    const matchLines = lookup.matches.map((item) => {
      const qualPrefix = item.qualifiedName !== item.name ? `${item.qualifiedName} — ` : "";
      return `- L${item.entry.line}-${item.entry.endLine} [${item.entry.kind}] ${qualPrefix}${item.entry.signature}`;
    });
    const output =
      `Multiple declarations matched symbol ${JSON.stringify(symbolQuery)} in ${boundedDisplay} (${lookup.matches.length} matches):\n` +
      `${matchLines.join("\n")}\n` +
      `Disambiguate with a qualified name (e.g. "ClassName.methodName") or call read_file with offset and limit.`;
    const bounded = output.length > MAX_MODEL_OUTPUT_CHARS ? truncateMiddle(output, MAX_MODEL_OUTPUT_CHARS) : output;
    return {
      output: bounded,
      isError: false,
      instructionTargets: [display],
      rawOutput: {
        path: filePath,
        bytes: fileSize,
        lines: lines.length,
        symbol: symbolQuery,
        supported: true,
        matched: false,
        ambiguous: true,
        language: outlineResult.language,
        ...(convertedFrom === undefined ? {} : { encoding: convertedFrom }),
        matches: lookup.matches.map((item) => ({
          name: item.name,
          qualifiedName: item.qualifiedName,
          kind: item.entry.kind,
          line: item.entry.line,
          endLine: item.entry.endLine,
          signature: item.entry.signature,
        })),
        type: "text",
        text: boundRawOutputText(bounded),
      },
    };
  }

  const matched = lookup.matches[0]!;
  const startLine = Math.max(1, Math.min(lines.length, matched.entry.line));
  const endLine = Math.max(startLine, Math.min(lines.length, matched.entry.endLine));
  const encodingNote =
    convertedFrom === undefined
      ? ""
      : `; decoded as ${convertedFrom} (not UTF-8; editing will convert to UTF-8)`;
  const width = String(endLine).length;
  const contentBudget = Math.max(256, MAX_MODEL_OUTPUT_CHARS - boundedDisplay.length - matched.entry.signature.length - 512);
  const selected: Array<{ lineNumber: number; text: string; clipped: boolean }> = [];
  let usedChars = 0;
  let truncated = false;
  for (let lineNum = startLine; lineNum <= endLine; lineNum++) {
    const rawLine = lines[lineNum - 1] ?? "";
    const prefixLen = width + 3 + (selected.length > 0 ? 1 : 0);
    if (usedChars + prefixLen >= contentBudget) {
      truncated = true;
      break;
    }
    const remaining = contentBudget - usedChars - prefixLen;
    if (rawLine.length <= remaining) {
      selected.push({ lineNumber: lineNum, text: rawLine, clipped: false });
      usedChars += prefixLen + rawLine.length;
    } else {
      selected.push({ lineNumber: lineNum, text: sliceWithinChars(rawLine, remaining), clipped: true });
      usedChars += prefixLen + remaining;
      truncated = true;
      break;
    }
  }
  const lastShown = selected.at(-1)?.lineNumber ?? startLine;
  const chunks = selected.map(
    (line) => `${String(line.lineNumber).padStart(width, " ")} | ${line.text}${line.clipped ? " … (line clipped; use read_file with offset/limit)" : ""}`,
  );
  const header = truncated
    ? `${boundedDisplay} (symbol ${matched.entry.signature}, lines ${startLine}-${lastShown}+ of ${lines.length}, ${fileSize} bytes${encodingNote}; output limit reached; use read_file with offset and limit to read the rest)`
    : `${boundedDisplay} (symbol ${matched.entry.signature}, lines ${startLine}-${endLine} of ${lines.length}, ${fileSize} bytes${encodingNote})`;
  const output = `${header}\n${chunks.join("\n")}`;
  const excerptLines = selected.map((line) => (line.clipped ? `${line.text} …` : line.text));
  const t3FileField = truncated
    ? {
        text: formatT3FileExcerptText(
          filePath,
          startLine,
          excerptLines,
          `symbol ${matched.entry.signature}, lines ${startLine}-${lastShown}+ of ${lines.length}; output limit reached`,
        ),
      }
    : {
        file: {
          filePath,
          content: excerptLines.join("\n"),
          startLine,
          numLines: selected.length,
          totalLines: lines.length,
        },
      };
  return {
    output,
    isError: false,
    instructionTargets: [display],
    rawOutput: {
      path: filePath,
      bytes: fileSize,
      lines: lines.length,
      symbol: symbolQuery,
      supported: true,
      matched: true,
      name: matched.name,
      qualifiedName: matched.qualifiedName,
      kind: matched.entry.kind,
      signature: matched.entry.signature,
      language: outlineResult.language,
      ...(convertedFrom === undefined ? {} : { encoding: convertedFrom }),
      offset: startLine,
      endLine: lastShown,
      symbolEndLine: endLine,
      truncated,
      type: "text",
      ...t3FileField,
    },
  };
}
