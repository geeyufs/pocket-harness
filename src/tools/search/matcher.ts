import * as fs from "node:fs";
import * as path from "node:path";
import * as vm from "node:vm";
import { throwIfAborted } from "../../abort.js";
import { extractGlobDirectoryPrefix } from "../../gitignore.js";
import { errorMessage, MAX_SEARCH_LINE_CHARS, SEARCH_FILE_TIMEOUT_MS } from "../common.js";
import type { CappedFileResume, SearchFileVersion } from "./args.js";
import { normalizeSearchNewlines, type SearchFileMatches } from "./format.js";

export const SEARCH_READ_CONCURRENCY = 24;

export async function narrowWalkStartPath(
  baseDir: string,
  globPattern: string | undefined,
): Promise<{ walkPath: string; missing: boolean; attemptedPath: string }> {
  if (globPattern === undefined) return { walkPath: baseDir, missing: false, attemptedPath: baseDir };
  const prefix = extractGlobDirectoryPrefix(globPattern);
  if (prefix === undefined) return { walkPath: baseDir, missing: false, attemptedPath: baseDir };
  const isCaseInsensitiveFs = process.platform === "win32" || process.platform === "darwin";
  const prefixSegments = prefix.split("/");
  const fullAttemptedPath = path.join(baseDir, ...prefixSegments);
  let current = baseDir;
  for (const segment of prefixSegments) {
    if (segment === ".git") {
      return { walkPath: baseDir, missing: true, attemptedPath: fullAttemptedPath };
    }
    current = path.join(current, segment);
    try {
      const segmentStat = await fs.promises.lstat(current);
      if (!segmentStat.isDirectory()) {
        // Symlinks and non-directories are skipped by walkGitIgnoredFiles.
        return { walkPath: baseDir, missing: true, attemptedPath: fullAttemptedPath };
      }
      if (isCaseInsensitiveFs) {
        const actualName = path.basename(await fs.promises.realpath(current));
        if (actualName === ".git" || actualName !== segment) {
          return { walkPath: baseDir, missing: true, attemptedPath: fullAttemptedPath };
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return { walkPath: baseDir, missing: true, attemptedPath: fullAttemptedPath };
      }
      return { walkPath: baseDir, missing: false, attemptedPath: fullAttemptedPath };
    }
  }
  return { walkPath: current, missing: false, attemptedPath: current };
}

function isGuaranteedLinearRegex(pattern: string): boolean {
  if (pattern.length === 0 || pattern.length > 256) return false;
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      const next = pattern[i + 1];
      if (next === undefined) return false;
      if ((next >= "1" && next <= "9") || next === "k") return false;
      i += 1;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      continue;
    }
    if (ch === "(" || ch === ")" || ch === "*" || ch === "+" || ch === "?" || ch === "{") {
      return false;
    }
  }
  return !inClass;
}

export function isPathAtOrAbove(ancestor: string, target: string): boolean {
  const rel = path.relative(ancestor, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function canUseWholeFileRegexPrecheck(pattern: string): boolean {
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      continue;
    }
    if (ch === "(" && pattern[i + 1] === "?") {
      const next = pattern[i + 2];
      if (next === "!") return false;
      if (next === "<" && pattern[i + 3] === "!") return false;
      // Inline flag modifiers like (?-m:...) can disable the /m flag.
      let j = i + 2;
      while (j < pattern.length && /[ims]/u.test(pattern[j]!)) j += 1;
      if (pattern[j] === "-") return false;
    }
  }
  return true;
}

export const SEARCH_CHUNK_LINES = 500;

const SEARCH_MAX_CACHE_CHARS = 2 * 1024 * 1024;

const SEARCH_MAX_CACHED_LINE_CHARS = 4_096;

const SEARCH_WHOLE_FILE_PRECHECK_TIMEOUT_MS = 100;

const SEARCH_WHOLE_FILE_PRECHECK_MAX_TIMEOUTS = 2;

export interface SearchLineMatcher {
  readonly literalSingleLine: boolean;
  readonly literalNeedleBuffer: Buffer | undefined;
  wholeFileMayMatch(
    text: string,
    remainingSearchMs: number,
    signal: AbortSignal,
  ): { matched: boolean; lowerText?: string };
  matchChunk(
    lines: readonly string[],
    lowerLines: readonly string[] | undefined,
    start: number,
    limitHits: number,
    isProbing: boolean,
    remainingBudgetMs: number,
    relative: string,
    outHits: number[],
    signal: AbortSignal,
  ): Promise<{ remainingBudgetMs: number; probeTimedOut: boolean }>;
}

export function createSearchLineMatcher(
  pattern: string,
  literal: boolean,
  caseSensitive: boolean,
  maxResults: number,
): SearchLineMatcher {
  const literalNeedle = literal ? (caseSensitive ? pattern : pattern.toLowerCase()) : "";
  const literalSingleLine = literal && !pattern.includes("\n") && !pattern.includes("\r");
  const literalNeedleBuffer =
    literal && caseSensitive && !pattern.includes("\uFFFD") ? Buffer.from(pattern, "utf8") : undefined;
  const flags = caseSensitive ? "" : "i";
  let safeLineRegex: RegExp | undefined;
  let safeWholeFileRegex: RegExp | undefined;
  let searchContext: vm.Context | undefined;
  let searchOrderedScript: vm.Script | undefined;
  let searchWholeFileScript: vm.Script | undefined;

  if (!literal) {
    if (isGuaranteedLinearRegex(pattern)) {
      try {
        safeLineRegex = new RegExp(pattern, flags);
        safeWholeFileRegex = new RegExp(pattern, `${flags}m`);
      } catch (error) {
        throw new Error(`Invalid regular expression: ${errorMessage(error)}`);
      }
    } else {
      const useWholeFilePrecheck = canUseWholeFileRegexPrecheck(pattern);
      searchContext = vm.createContext({
        pattern,
        flags,
        wholeFlags: `${flags}m`,
        wholeText: "",
        unique: [] as string[],
        lineIds: [] as number[],
        cached: [] as Array<boolean | undefined>,
        remaining: maxResults,
      });
      const initSource = useWholeFilePrecheck
        ? "var __re = new RegExp(pattern, flags); var __wholeRe = new RegExp(pattern, wholeFlags);"
        : "var __re = new RegExp(pattern, flags);";
      const searchInit = new vm.Script(initSource);
      try {
        searchInit.runInContext(searchContext, { timeout: SEARCH_FILE_TIMEOUT_MS });
      } catch (error) {
        throw new Error(`Invalid regular expression: ${errorMessage(error)}`);
      }
      searchOrderedScript = new vm.Script(
        "var __res = cached.slice(); var __hits = 0; for (var __i = 0; __i < lineIds.length; __i++) { var __id = lineIds[__i]; var __m = __res[__id]; if (__m === undefined) { __m = __re.test(unique[__id]); __res[__id] = __m; } if (__m) { __hits++; if (__hits >= remaining) break; } } __res;",
      );
      if (useWholeFilePrecheck) {
        searchWholeFileScript = new vm.Script("__wholeRe.test(wholeText);");
      }
    }
  }

  const lineMatchCache = new Map<string, boolean>();
  let lineMatchCacheChars = 0;
  const rememberLineMatch = (line: string, matched: boolean): void => {
    if (line.length > SEARCH_MAX_CACHED_LINE_CHARS) return;
    if (lineMatchCacheChars + line.length > SEARCH_MAX_CACHE_CHARS) return;
    if (lineMatchCache.has(line)) return;
    lineMatchCache.set(line, matched);
    lineMatchCacheChars += line.length;
  };

  let wholeFilePrecheckTimeouts = 0;

  return {
    literalSingleLine,
    literalNeedleBuffer,
    wholeFileMayMatch(
      text: string,
      remainingSearchMs: number,
      signal: AbortSignal,
    ): { matched: boolean; lowerText?: string } {
      throwIfAborted(signal);
      if (literal) {
        if (caseSensitive) {
          if (literalNeedleBuffer === undefined && !text.includes(literalNeedle)) {
            return { matched: false };
          }
          return { matched: true };
        }
        const lowerText = text.toLowerCase();
        if (!lowerText.includes(literalNeedle)) {
          return { matched: false };
        }
        return { matched: true, lowerText };
      }
      if (safeWholeFileRegex !== undefined) {
        return { matched: safeWholeFileRegex.test(text) };
      }
      if (
        wholeFilePrecheckTimeouts < SEARCH_WHOLE_FILE_PRECHECK_MAX_TIMEOUTS &&
        searchWholeFileScript !== undefined &&
        searchContext !== undefined &&
        remainingSearchMs >= 1
      ) {
        searchContext.wholeText = text;
        const precheckTimeout = Math.min(SEARCH_WHOLE_FILE_PRECHECK_TIMEOUT_MS, Math.floor(remainingSearchMs));
        try {
          const matched = Boolean(
            searchWholeFileScript.runInContext(searchContext, { timeout: precheckTimeout }),
          );
          return { matched };
        } catch (error) {
          if ((error as { code?: unknown } | undefined)?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
            // Bound the cost of repeated cross-line backtracking within one search.
            wholeFilePrecheckTimeouts += 1;
            return { matched: true };
          }
          throw error;
        } finally {
          searchContext.wholeText = "";
        }
      }
      return { matched: true };
    },
    async matchChunk(
      lines: readonly string[],
      lowerLines: readonly string[] | undefined,
      start: number,
      limitHits: number,
      isProbing: boolean,
      remainingBudgetMs: number,
      relative: string,
      outHits: number[],
      signal: AbortSignal,
    ): Promise<{ remainingBudgetMs: number; probeTimedOut: boolean }> {
      throwIfAborted(signal);
      if (start > 0) await new Promise<void>((resolve) => setImmediate(resolve));
      const end = Math.min(lines.length, start + SEARCH_CHUNK_LINES);
      if (literal) {
        let addedInChunk = 0;
        for (let i = start; i < end; i++) {
          const haystack = caseSensitive
            ? lines[i]!
            : lowerLines !== undefined
              ? lowerLines[i]!
              : lines[i]!.toLowerCase();
          if (haystack.includes(literalNeedle)) {
            outHits.push(i);
            addedInChunk += 1;
            if (addedInChunk >= limitHits) break;
          }
        }
        return { remainingBudgetMs, probeTimedOut: false };
      }
      if (safeLineRegex !== undefined) {
        let addedInChunk = 0;
        for (let i = start; i < end; i++) {
          if (safeLineRegex.test(lines[i]!)) {
            outHits.push(i);
            addedInChunk += 1;
            if (addedInChunk >= limitHits) break;
          }
        }
        return { remainingBudgetMs, probeTimedOut: false };
      }

      const unique: string[] = [];
      const cached: Array<boolean | undefined> = [];
      const idByLine = new Map<string, number>();
      const lineIds: number[] = [];
      let needsVm = false;
      for (let i = start; i < end; i++) {
        const line = lines[i]!;
        let id = idByLine.get(line);
        if (id === undefined) {
          id = unique.length;
          idByLine.set(line, id);
          unique.push(line);
          const known = lineMatchCache.get(line);
          cached.push(known);
          if (known === undefined) needsVm = true;
        }
        lineIds.push(id);
      }

      let resolved = cached;
      let nextBudgetMs = remainingBudgetMs;
      if (needsVm) {
        if (nextBudgetMs <= 0) {
          if (isProbing) return { remainingBudgetMs: nextBudgetMs, probeTimedOut: true };
          throw new Error(
            `Search pattern /${pattern}/ timed out while scanning ${relative}. Simplify the regular expression and try again.`,
          );
        }
        searchContext!.unique = unique;
        searchContext!.lineIds = lineIds;
        searchContext!.cached = cached;
        searchContext!.remaining = limitHits;
        const started = Date.now();
        try {
          resolved = searchOrderedScript!.runInContext(searchContext!, {
            timeout: Math.max(1, Math.ceil(nextBudgetMs)),
          }) as Array<boolean | undefined>;
        } catch (error) {
          if ((error as { code?: unknown } | undefined)?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
            if (isProbing) return { remainingBudgetMs: 0, probeTimedOut: true };
            throw new Error(
              `Search pattern /${pattern}/ timed out while scanning ${relative}. Simplify the regular expression and try again.`,
            );
          }
          throw error;
        } finally {
          searchContext!.unique = [];
          searchContext!.lineIds = [];
          searchContext!.cached = [];
        }
        nextBudgetMs -= Date.now() - started;
        for (let id = 0; id < unique.length; id++) {
          const matched = resolved[id];
          if (matched !== undefined) rememberLineMatch(unique[id]!, matched);
        }
      }

      let addedInChunk = 0;
      for (let offset = 0; offset < lineIds.length; offset++) {
        const matched = resolved[lineIds[offset]!];
        if (matched === undefined) break;
        if (matched) {
          outHits.push(start + offset);
          addedInChunk += 1;
          if (addedInChunk >= limitHits) break;
        }
      }
      return { remainingBudgetMs: nextBudgetMs, probeTimedOut: false };
    },
  };
}

export interface SearchSpan {
  path: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  text: string;
  textTruncated?: true;
}

export interface SearchSpanOffset {
  start: number;
  end: number;
  next: number;
}

export function createSearchSpanMatcher(pattern: string, literal: boolean, caseSensitive: boolean, multiline: boolean) {
  const normalized = normalizeSearchNewlines(pattern);
  const needle = literal && !caseSensitive ? normalized.toLowerCase() : normalized;
  const source = literal ? needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : needle;
  const flags = `g${caseSensitive || literal ? "" : "i"}${multiline ? "m" : ""}`;
  let regex: RegExp;
  try {
    regex = new RegExp(source, flags);
  } catch (error) {
    throw new Error(`Invalid regular expression: ${errorMessage(error)}`);
  }
  const sandbox = vm.createContext({
    regex,
    multiline,
    text: "",
    offset: 0,
    limit: 0,
  });
  const scan = new vm.Script(`
    (() => {
      const hits = [];
      function scanSegment(segment, base, start) {
        regex.lastIndex = start;
        while (hits.length < limit) {
          const match = regex.exec(segment);
          if (match === null) break;
          const end = regex.lastIndex;
          if (match[0].length === 0) regex.lastIndex++;
          hits.push({ start: base + match.index, end: base + end, next: base + regex.lastIndex });
        }
      }
      if (multiline) {
        scanSegment(text, 0, offset);
      } else if (offset <= text.length) {
        let start = offset === 0 ? 0 : text.lastIndexOf("\\n", offset - 1) + 1;
        while (start < text.length && hits.length < limit) {
          const newline = text.indexOf("\\n", start);
          const end = newline < 0 ? text.length : newline;
          scanSegment(text.slice(start, end), start, Math.max(0, offset - start));
          start = end + 1;
        }
      }
      return hits;
    })()
  `);
  return (text: string, offset: number, limit: number, timeout: number): SearchSpanOffset[] => {
    sandbox.text = text;
    sandbox.offset = offset;
    sandbox.limit = limit;
    try {
      return scan.runInContext(sandbox, { timeout }) as SearchSpanOffset[];
    } finally {
      sandbox.text = "";
    }
  };
}

export function locateSearchSpans(
  text: string,
  scanText: string,
  relative: string,
  offsets: readonly SearchSpanOffset[],
): SearchSpan[] {
  // Lowercasing can expand a character (for example, İ becomes i plus a combining dot).
  let starts: Uint32Array | undefined;
  let ends: Uint32Array | undefined;
  if (scanText.length !== text.length) {
    starts = new Uint32Array(scanText.length);
    ends = new Uint32Array(scanText.length);
    let original = 0;
    let folded = 0;
    for (const char of text) {
      const width = char.toLowerCase().length;
      for (let i = 0; i < width; i++) {
        starts[folded + i] = original + (width === char.length ? i : 0);
        ends[folded + i] = original + (width === char.length ? i + 1 : char.length);
      }
      original += char.length;
      folded += width;
    }
  }
  let line = 1;
  let lineStart = 0;
  let newline = text.indexOf("\n");
  const locate = (offset: number): [line: number, column: number] => {
    while (newline >= 0 && newline < offset) {
      line += 1;
      lineStart = newline + 1;
      newline = text.indexOf("\n", lineStart);
    }
    return [line, offset - lineStart + 1];
  };
  return offsets.map((offset) => {
    const start = starts?.[offset.start] ?? offset.start;
    const end = ends?.[offset.end - 1] ?? offset.end;
    const [line, column] = locate(start);
    const [endLine, endColumn] = locate(end);
    const textTruncated = end - start > MAX_SEARCH_LINE_CHARS;
    return {
      path: relative,
      line,
      column,
      endLine,
      endColumn,
      text: text.slice(start, Math.min(end, start + MAX_SEARCH_LINE_CHARS)),
      ...(textTruncated ? { textTruncated } : {}),
    };
  });
}

export type SearchResultEntry = (SearchFileMatches | {
  relative: string;
  spans: SearchSpan[];
  nextOffsets: number[];
  omittedInFile: number;
  omittedInFileInconclusive: boolean;
}) & {
  walkRelativePath: string;
  rootIndex: number;
  initialResume?: CappedFileResume;
  cappedAfterLine?: number;
  fileVersion: SearchFileVersion;
};

export type PrefetchedSearchFile = (
  | { kind: "ok"; filePath: string; buffer: Buffer; fileVersion: SearchFileVersion }
  | { kind: "skip" }
  | { kind: "oversized" }
  | { kind: "unreadable" }
  | { kind: "binary" }
  | { kind: "noisy" }
) & {
  walkRelativePath: string;
  rootIndex: number;
  rootIsDirectory: boolean;
  visitedFilesAtEntry: number;
  unreadableDirsAtEntry: number;
};
