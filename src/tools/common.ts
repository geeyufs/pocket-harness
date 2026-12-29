import * as fs from "node:fs";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { MAX_TIMER_DELAY_MS } from "../config/types.js";
import type { ToolContext, ToolContent, ToolResult } from "../types.js";
import type { SearchFileMatches } from "./search/format.js";

export const MAX_MODEL_OUTPUT_CHARS = 48_000;

export const MAX_ACP_TEXT_CHARS = 24_000;

export const MAX_READ_LINES = 1000;

export const DEFAULT_READ_LINES = 200;

export const MAX_READ_SLICES = 20;

export const MAX_SEARCH_MATCHES = 300;

export const DEFAULT_SEARCH_MATCHES = 100;

export const MAX_SEARCH_MATCHES_PER_FILE = 15;

export const DEFAULT_SEARCH_CONTEXT_LINES = 5;

export const MAX_SEARCH_CONTEXT_LINES = 10;

export const DEFAULT_SEARCH_CONTEXT_BUDGET_CHARS = 8_000;

export const DEFAULT_SEARCH_CONTEXT_LADDER = [5, 2, 1, 0] as const;

export const MAX_SEARCH_LINE_CHARS = 260;

export const MAX_SEARCH_OUTPUT_CHARS = Math.min(MAX_MODEL_OUTPUT_CHARS, MAX_ACP_TEXT_CHARS);

export const MAX_SEARCH_FILE_BYTES = 1_000_000;

export const MAX_SEARCH_VISITED_FILES = 100_000;

export const DEFAULT_SEARCH_TIME_BUDGET_MS = 16_000;

export const NOISY_MINIFIED_MIN_BYTES = 4_096;

export const NOISY_MINIFIED_AVG_LINE_CHARS = 500;

export const SEARCH_FILE_TIMEOUT_MS = 500;

export const MAX_LINE_COUNT_FILE_BYTES = 5 * 1024 * 1024;

export const MAX_READ_SCAN_BYTES = 8 * 1024 * 1024;

export const MAX_READ_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_READ_RAW_IMAGE_BYTES = 256 * 1024 * 1024;

const MAX_DIFF_CHARS = 2_000_000;

export const MAX_EDIT_FILE_BYTES = 20_000_000;

export const MAX_SCRIPT_CONTENT_CHARS = 512_000;

export const MAX_FOREGROUND_TIMEOUT_MS = 1_800_000;

export const MAX_SUBAGENT_WAIT_TIMEOUT_MS = 600_000;

export function effectiveToolTimeoutMax(
  baseMaxMs: number,
  configuredDefaultMs?: number,
): number {
  if (
    typeof configuredDefaultMs === "number" &&
    Number.isFinite(configuredDefaultMs) &&
    configuredDefaultMs > baseMaxMs
  ) {
    return Math.min(Math.floor(configuredDefaultMs), MAX_TIMER_DELAY_MS);
  }
  return baseMaxMs;
}

export const INSPECT_GIT_ACTIONS = ["show", "diff", "conflicts", "status", "log"] as const;

export type InspectGitAction = (typeof INSPECT_GIT_ACTIONS)[number];

export const DEFAULT_GIT_LOG_LIMIT = 20;

export const MAX_GIT_LOG_LIMIT = 100;

export const MAX_GIT_INSPECT_BYTES = 20_000_000;

export const MAX_GIT_DIFF_BYTES = 2_000_000;

export function decodeChunk(decoder: StringDecoder, chunk: Buffer | string): string {
  return typeof chunk === "string" ? chunk : decoder.write(chunk);
}

export class AbortedToolResultError extends Error {
  override readonly name = "AbortError";

  constructor(
    readonly result: ToolResult,
    message = "Aborted",
  ) {
    super(message);
  }
}

export class ToolInputError extends Error {
  override readonly name = "ToolInputError";
}

export interface AskUserArgs {
  question: string;
  choices?: string[];
}

export function parseAskUserArgs(args: Record<string, unknown>): AskUserArgs {
  const question = requiredString(args, "question");
  if (question.trim().length === 0) {
    throw new ToolInputError('Argument "question" cannot be empty.');
  }
  const rawChoices = args.choices;
  let choices: string[] | undefined;
  if (rawChoices !== undefined) {
    if (!Array.isArray(rawChoices)) {
      throw new ToolInputError('Argument "choices" must be an array of non-empty strings.');
    }
    if (rawChoices.length > 50) {
      throw new ToolInputError('Argument "choices" accepts at most 50 entries.');
    }
    const parsed: string[] = [];
    for (const entry of rawChoices) {
      if (typeof entry !== "string" || entry.trim().length === 0) {
        throw new ToolInputError('Argument "choices" must be an array of non-empty strings.');
      }
      const trimmed = entry.trim();
      if (!parsed.includes(trimmed)) parsed.push(trimmed);
    }
    if (parsed.length > 0) choices = parsed;
  }
  return {
    question: question.trim(),
    ...(choices === undefined ? {} : { choices }),
  };
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = (omitted: number) => `\n... (${omitted} chars omitted) ...\n`;
  const headChars = Math.max(0, Math.floor(maxChars * 0.6));
  const tailChars = Math.max(0, maxChars - headChars);
  const omitted = text.length - headChars - tailChars;
  return `${text.slice(0, headChars)}${marker(omitted)}${tailChars === 0 ? "" : text.slice(-tailChars)}`;
}

export function textContent(text: string): ToolContent[] {
  return [{ type: "content", content: { type: "text", text: truncateMiddle(text, MAX_ACP_TEXT_CHARS) } }];
}

export function makeDiffContent(filePath: string, oldText: string | null, newText: string, unavailable = false): ToolContent[] {
  // ACP diff blocks represent whole files. Excerpts would silently shift line
  // numbers and could hide changes when the client computes its own patch.
  if (unavailable) {
    return textContent("Overwrite without diff: " + filePath +
      " already exists but its original contents are binary, unreadable or too large to preview.\nNew content:\n" +
      truncateMiddle(newText, 24_000));
  }
  if ((oldText?.length ?? 0) + newText.length > MAX_DIFF_CHARS) {
    const before = oldText ?? "";
    let start = 0;
    while (start < Math.min(before.length, newText.length) && before[start] === newText[start]) start++;
    const offset = Math.max(0, start - 500);
    const line = before.slice(0, start).split("\n").length;
    return textContent("Partial preview: " + filePath + " exceeds the full diff limit. First change at line " + line +
      ". Other changes may be omitted.\nBefore:\n" + before.slice(offset, start + 8000) +
      "\nAfter:\n" + newText.slice(offset, start + 8000));
  }
  return [{ type: "diff", path: filePath, oldText, newText }];
}

function asRecord(value: unknown, label = "arguments"): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ToolInputError(`${label} must be a JSON object.`);
  }
  return value as Record<string, unknown>;
}

export function stringArg(
  args: Record<string, unknown>,
  name: string,
  options: { optional?: boolean } = {},
): string | undefined {
  const value = args[name];
  if (value === undefined) {
    if (options.optional) return undefined;
    throw new ToolInputError(`Missing required string argument "${name}".`);
  }
  if (typeof value !== "string") {
    throw new ToolInputError(`Argument "${name}" must be a string.`);
  }
  return value;
}

export function requiredString(args: Record<string, unknown>, name: string): string {
  return stringArg(args, name)!;
}

export function integerArg(
  args: Record<string, unknown>,
  name: string,
  options: { optional?: boolean; min?: number; max?: number } = {},
): number | undefined {
  const value = args[name];
  if (value === undefined) {
    if (options.optional) return undefined;
    throw new ToolInputError(`Missing required integer argument "${name}".`);
  }
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new ToolInputError(`Argument "${name}" must be an integer.`);
  }
  if (options.min !== undefined && value < options.min) {
    throw new ToolInputError(`Argument "${name}" must be at least ${options.min}.`);
  }
  if (options.max !== undefined && value > options.max) {
    throw new ToolInputError(`Argument "${name}" must be at most ${options.max}.`);
  }
  return value;
}

export function booleanArg(args: Record<string, unknown>, name: string): boolean | undefined {
  const value = args[name];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new ToolInputError(`Argument "${name}" must be a boolean.`);
  }
  return value;
}

export function parseArguments(raw: string | undefined): Record<string, unknown> {
  if (raw === undefined || raw.trim().length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new ToolInputError(`Arguments are not valid JSON: ${errorMessage(error)}`);
  }
  return asRecord(parsed);
}

export function quotedPreview(text: string, maxChars = 80): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= maxChars ? oneLine : `${oneLine.slice(0, maxChars - 3)}...`;
}

export function locationsFor(filePath: string): { path: string }[] {
  return [{ path: filePath }];
}

const MAX_T3_RAW_OUTPUT_TEXT_CHARS = 8_000;

const MAX_T3_FILE_EXCERPT_CHARS = 32_000;

const MAX_T3_SEARCH_LINE_CHARS = 1_000;

export function formatT3FileExcerptText(
  filePath: string,
  startLine: number,
  lines: readonly string[],
  showingNote: string,
  maxChars = MAX_T3_FILE_EXCERPT_CHARS,
): string {
  const safeNote = showingNote.replace(/[\r\n]+/gu, " ").trim();
  if (/[\r\n]/u.test(filePath) || lines.length === 0) {
    return boundRawOutputText(
      `${filePath} (${safeNote})\n${lines.join("\n")}`,
      maxChars,
    );
  }
  const prefix = `<path>${filePath}</path>\n<content>\n`;
  const closing = "\n</content>";
  const fullFooter = (truncated: boolean): string =>
    `\n... [showing ${safeNote}${truncated ? "; output truncated" : ""}]${closing}`;
  const worstFooterLen = fullFooter(true).length;
  const maxBodyChars = Math.max(0, maxChars - prefix.length - worstFooterLen);
  const bodyLines: string[] = [];
  let used = 0;
  let truncated = false;
  for (let i = 0; i < lines.length; i++) {
    const linePrefix = `${startLine + i}\t`;
    const rawLine = lines[i]!.replace(/[\r\n]+/gu, " ");
    const sepLen = bodyLines.length > 0 ? 1 : 0;
    const needed = sepLen + linePrefix.length + rawLine.length;
    if (used + needed <= maxBodyChars) {
      bodyLines.push(`${linePrefix}${rawLine}`);
      used += needed;
      continue;
    }
    truncated = true;
    if (bodyLines.length === 0) {
      const avail = Math.max(0, maxBodyChars - linePrefix.length - 1);
      bodyLines.push(`${linePrefix}${rawLine.slice(0, avail).replace(/[\uD800-\uDBFF]$/u, "")}…`);
    }
    break;
  }
  return `${prefix}${bodyLines.join("\n")}${fullFooter(truncated)}`;
}

export function boundRawOutputText(
  text: string,
  maxChars = MAX_T3_RAW_OUTPUT_TEXT_CHARS,
  note = "(output truncated)",
): string {
  if (text.length <= maxChars) return text;
  const suffix = `\n${note}`;
  const budget = Math.max(0, maxChars - suffix.length);
  if (budget === 0) return note.slice(0, maxChars);
  let slice = text.slice(0, budget).replace(/[\uD800-\uDBFF]$/u, "");
  const lastNewline = slice.lastIndexOf("\n");
  if (lastNewline > budget * 0.5) {
    slice = slice.slice(0, lastNewline);
  }
  return `${slice}${suffix}`;
}

export function formatSearchRawOutputText(
  entries: readonly SearchFileMatches[],
  notes: readonly string[],
  maxChars = MAX_T3_RAW_OUTPUT_TEXT_CHARS,
): string {
  const outLines: string[] = [];
  let used = 0;
  let omittedByBudget = false;
  const baseNotes = [...notes];
  const reserveFooter = (extra?: string): number => {
    const all = extra === undefined ? baseNotes : [...baseNotes, extra];
    return all.length > 0 ? 1 + `(${all.join("; ")})`.length : 0;
  };
  const worstFooter = reserveFooter("more matches omitted");

  outer: for (const entry of entries) {
    if (entry.selectedIndices.length === 0) continue;
    const heading = `File: ${entry.relative}`;
    const firstIdx = entry.selectedIndices[0]!;
    const firstRaw = entry.lineMap.get(firstIdx) ?? "";
    const firstLine = `L${firstIdx + 1}: ${
      firstRaw.length > MAX_T3_SEARCH_LINE_CHARS
        ? `${firstRaw.slice(0, MAX_T3_SEARCH_LINE_CHARS - 1)}…`
        : firstRaw
    }`;
    const pairCost = (outLines.length > 0 ? 1 : 0) + heading.length + 1 + firstLine.length;
    if (outLines.length > 0 && used + pairCost + worstFooter > maxChars) {
      omittedByBudget = true;
      break;
    }
    if (outLines.length === 0 && pairCost + worstFooter > maxChars) {
      // Ensure at least the first match fits even on a very long path/line.
      const avail = Math.max(16, maxChars - heading.length - 1 - worstFooter - `L${firstIdx + 1}: `.length - 1);
      outLines.push(heading, `L${firstIdx + 1}: ${firstRaw.slice(0, avail)}…`);
      used = heading.length + 1 + outLines[1]!.length;
      if (entry.selectedIndices.length > 1 || entries.length > 1) omittedByBudget = true;
      break;
    }
    outLines.push(heading, firstLine);
    used += pairCost;

    for (let i = 1; i < entry.selectedIndices.length; i++) {
      const idx = entry.selectedIndices[i]!;
      const raw = entry.lineMap.get(idx) ?? "";
      const matchLine = `L${idx + 1}: ${
        raw.length > MAX_T3_SEARCH_LINE_CHARS
          ? `${raw.slice(0, MAX_T3_SEARCH_LINE_CHARS - 1)}…`
          : raw
      }`;
      const lineCost = 1 + matchLine.length;
      if (used + lineCost + worstFooter > maxChars) {
        omittedByBudget = true;
        break outer;
      }
      outLines.push(matchLine);
      used += lineCost;
    }
  }

  const finalNotes = omittedByBudget ? [...baseNotes, "more matches omitted"] : baseNotes;
  if (finalNotes.length > 0) {
    outLines.push(`(${finalNotes.join("; ")})`);
  }
  return outLines.join("\n");
}

export function readError(message: string): ToolResult {
  const output = `Error: ${message}`;
  return { output, isError: true, rawOutput: { error: message, type: "text", text: output } };
}

export const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const UTF16LE_DECODER = new TextDecoder("utf-16le", { fatal: true, ignoreBOM: false });

const UTF16BE_DECODER = new TextDecoder("utf-16be", { fatal: true, ignoreBOM: false });

interface DecodedTextBuffer {
  text: string;
  convertedFrom?: string;
}

export function isBinary(buffer: Buffer): boolean {
  return buffer.includes(0);
}

export function hasDisallowedBinaryControlByte(buffer: Buffer): boolean {
  for (let i = 0; i < buffer.length; i++) {
    const b = buffer[i]!;
    // Reject NUL, C0 controls other than \t, \n, \v, \f, \r, ESC, and DEL.
    if (b <= 0x08 || (b >= 0x0e && b <= 0x1a) || (b >= 0x1c && b <= 0x1f) || b === 0x7f) {
      return true;
    }
  }
  return false;
}

export function detectUtf16Bom(buffer: Buffer): "utf-16le" | "utf-16be" | undefined {
  if (buffer.length < 2) return undefined;
  if (buffer[0] === 0xff && buffer[1] === 0xfe) {
    // Do not misclassify UTF-32 LE BOM (FF FE 00 00) as UTF-16 LE.
    if (buffer.length >= 4 && buffer[2] === 0x00 && buffer[3] === 0x00) return undefined;
    return "utf-16le";
  }
  if (buffer[0] === 0xfe && buffer[1] === 0xff) return "utf-16be";
  return undefined;
}

export function hasDisallowedTextControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x08 || (code >= 0x0e && code <= 0x1a) || (code >= 0x1c && code <= 0x1f) || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function decodeTextBuffer(
  buffer: Buffer,
  display: string,
  mode: "read" | "edit" = "edit",
): DecodedTextBuffer {
  const utf16 = detectUtf16Bom(buffer);
  if (utf16 !== undefined) {
    if (buffer.length % 2 !== 0) {
      throw new Error(`${display} looks like a binary file.`);
    }
    try {
      const decoder = utf16 === "utf-16le" ? UTF16LE_DECODER : UTF16BE_DECODER;
      const text = decoder.decode(buffer);
      if (hasDisallowedTextControlChar(text)) {
        throw new Error(`${display} looks like a binary file.`);
      }
      return { text, convertedFrom: utf16 };
    } catch (error) {
      if (error instanceof Error && error.message.endsWith("looks like a binary file.")) throw error;
      throw new Error(`${display} looks like a binary file.`);
    }
  }
  if (isBinary(buffer)) throw new Error(`${display} looks like a binary file.`);
  try {
    return { text: STRICT_UTF8_DECODER.decode(buffer) };
  } catch {
    // Not valid UTF-8; refuse without guessing when no BOM proves the encoding.
  }
  if (hasDisallowedBinaryControlByte(buffer)) {
    throw new Error(`${display} looks like a binary file.`);
  }
  throw new Error(
    mode === "edit"
      ? `${display} is not valid UTF-8 and its text encoding could not be safely identified, so nothing was changed.`
      : `${display} is not valid UTF-8 and its text encoding could not be safely identified.`,
  );
}

export function tryDecodeTextBuffer(buffer: Buffer): DecodedTextBuffer | null {
  try {
    return decodeTextBuffer(buffer, "file");
  } catch {
    return null;
  }
}

export function isChunkValidUtf8(bytes: Buffer): boolean {
  try {
    STRICT_UTF8_DECODER.decode(bytes);
    return true;
  } catch {
    return false;
  }
}

function usesOnlyCrlf(text: string): boolean {
  let hasCrlf = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 13) {
      if (text.charCodeAt(i + 1) !== 10) return false;
      hasCrlf = true;
      i++;
    } else if (ch === 10) {
      return false;
    }
  }
  return hasCrlf;
}

export function findEditPositions(
  sourceText: string,
  oldString: string,
): { matchedOldString: string; positions: number[] } {
  const findAll = (needle: string): number[] => {
    const found: number[] = [];
    let fromIndex = 0;
    while (true) {
      const idx = sourceText.indexOf(needle, fromIndex);
      if (idx < 0) break;
      found.push(idx);
      fromIndex = idx + needle.length;
    }
    return found;
  };
  const exact = findAll(oldString);
  if (exact.length > 0) return { matchedOldString: oldString, positions: exact };
  if (usesOnlyCrlf(sourceText) && oldString.includes("\n")) {
    const crlfOld = oldString.replace(/\r?\n/gu, "\r\n");
    if (crlfOld !== oldString) {
      const crlfMatches = findAll(crlfOld);
      if (crlfMatches.length > 0) return { matchedOldString: crlfOld, positions: crlfMatches };
    }
  }
  return { matchedOldString: oldString, positions: [] };
}

export function normalizeReplacementLineEndings(
  originalText: string,
  oldString: string,
  newString: string,
): string {
  if (!usesOnlyCrlf(originalText) || !newString.includes("\n")) return newString;
  // Preserve explicit line-ending conversion edits (e.g. CRLF -> LF).
  if (oldString.replace(/\r\n/gu, "\n") === newString.replace(/\r\n/gu, "\n")) return newString;
  return newString.replace(/\r?\n/gu, "\r\n");
}

export function applyStringReplacements(
  sourceText: string,
  oldString: string,
  originalNewString: string,
  effectiveNewString: string,
  positions: readonly number[],
  replaceAll: boolean,
): string {
  const wasNormalized = effectiveNewString !== originalNewString;
  const targets = replaceAll ? positions : [positions[0]!];
  const parts: string[] = [];
  let cursor = 0;
  for (const at of targets) {
    // old_string starts inside a CRLF pair: replace the CR too, unless the new text starts with the LF.
    const splitsCrlf =
      at > cursor && sourceText.charCodeAt(at - 1) === 13 &&
      oldString.startsWith("\n") && !effectiveNewString.startsWith("\n");
    parts.push(sourceText.slice(cursor, splitsCrlf ? at - 1 : at));
    let replacement = effectiveNewString;
    const matchEnd = at + oldString.length;
    if (wasNormalized) {
      // Avoid doubling LF (\r\n\n) when oldString ends with \r right before an existing \n.
      if (
        matchEnd < sourceText.length &&
        sourceText.charCodeAt(matchEnd) === 10 &&
        oldString.endsWith("\r") &&
        replacement.endsWith("\r\n")
      ) {
        replacement = replacement.slice(0, -1);
      }
    }
    parts.push(replacement);
    cursor = matchEnd;
  }
  parts.push(sourceText.slice(cursor));
  return parts.join("");
}

export function makeConversionAcpNote(display: string, convertedFrom: string): ToolContent {
  return {
    type: "content",
    content: { type: "text", text: `Converted ${display} from ${convertedFrom} to UTF-8.` },
  };
}

export function workspaceRootForPath(
  context: ToolContext,
  targetPath: string,
  isDirectory: boolean,
): string {
  const root = [...context.workspace.roots]
    .sort((left, right) => right.length - left.length)
    .find((candidate) => {
      const relative = path.relative(candidate, targetPath);
      return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
    });
  if (root !== undefined) return root;
  if (context.workspace.allowOutsideRoots) {
    const start = isDirectory ? targetPath : path.dirname(targetPath);
    let directory = start;
    let ignoreRoot = start;
    while (true) {
      if (fs.existsSync(path.join(directory, ".gitignore"))) ignoreRoot = directory;
      if (fs.existsSync(path.join(directory, ".git"))) return directory;
      const parent = path.dirname(directory);
      if (parent === directory) return ignoreRoot;
      directory = parent;
    }
  }
  throw new Error("Path is outside the workspace roots.");
}
