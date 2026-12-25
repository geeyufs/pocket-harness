import * as crypto from "node:crypto";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { BRACE_LANGUAGES, languageForFile, MAX_OUTLINE_CACHE_FILES, MAX_OUTLINE_CACHE_TOTAL_ENTRIES, measureIndent, type OutlineEntry, type OutlineLanguage, type OutlineResult } from "./types.js";
import { detectOutline } from "./detect.js";

export interface OutlineCacheKey {
  readonly filePath: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly content: Buffer | string;
  readonly encoding?: string;
}

interface CachedOutlineEntry {
  readonly size: number;
  readonly mtimeMs: number;
  readonly lineCount: number;
  readonly digest: string;
  readonly entryCount: number;
  readonly result: OutlineResult;
}

const outlineCache = new Map<string, CachedOutlineEntry>();

let totalCachedOutlineEntries = 0;

let outlineCacheHits = 0;

let outlineCacheMisses = 0;

function computeContentDigest(content: Buffer | string): string {
  if (typeof zlib.crc32 === "function") {
    return String(zlib.crc32(content));
  }
  return crypto.createHash("sha256").update(content).digest("base64");
}

function removeCachedOutline(key: string): void {
  const existing = outlineCache.get(key);
  if (existing === undefined) return;
  outlineCache.delete(key);
  totalCachedOutlineEntries -= existing.entryCount;
}

export function clearOutlineCache(): void {
  outlineCache.clear();
  totalCachedOutlineEntries = 0;
  outlineCacheHits = 0;
  outlineCacheMisses = 0;
}

export function getOutlineCacheStats(): {
  files: number;
  entries: number;
  hits: number;
  misses: number;
} {
  return {
    files: outlineCache.size,
    entries: totalCachedOutlineEntries,
    hits: outlineCacheHits,
    misses: outlineCacheMisses,
  };
}

function detachString(value: string): string {
  if (value.length === 0) return "";
  return Buffer.from(value, "utf8").toString("utf8");
}

function detachOutlineEntries(entries: readonly OutlineEntry[]): OutlineEntry[] {
  return entries.map((entry) =>
    Object.freeze({
      line: entry.line,
      endLine: entry.endLine,
      kind: detachString(entry.kind),
      ...(entry.name === undefined ? {} : { name: detachString(entry.name) }),
      signature: detachString(entry.signature),
      indent: entry.indent,
    }),
  );
}

/**
 * Bounded LRU-cached wrapper around `detectOutline` keyed by file path, language, encoding,
 * stat version, line count, and content digest so unchanged files avoid full re-scans while
 * same-size/same-mtime edits never return stale outlines.
 */
export function detectOutlineCached(
  fileName: string,
  lines: readonly string[],
  cacheKey: OutlineCacheKey,
): OutlineResult {
  const language = languageForFile(fileName);
  if (language === null) {
    return { supported: false, language: null, entries: [] };
  }

  const key = `${path.resolve(cacheKey.filePath)}\0${language}\0${cacheKey.encoding ?? "utf8"}`;
  const digest = computeContentDigest(cacheKey.content);
  const existing = outlineCache.get(key);
  if (
    existing !== undefined &&
    existing.size === cacheKey.size &&
    existing.mtimeMs === cacheKey.mtimeMs &&
    existing.lineCount === lines.length &&
    existing.digest === digest
  ) {
    outlineCache.delete(key);
    outlineCache.set(key, existing);
    outlineCacheHits += 1;
    return existing.result;
  }

  outlineCacheMisses += 1;
  const result = detectOutline(fileName, lines);
  const entryCount = result.entries.length;
  removeCachedOutline(key);

  if (entryCount <= MAX_OUTLINE_CACHE_TOTAL_ENTRIES) {
    // Detach signature/kind strings from V8 SlicedStrings so cached entries never retain full file text.
    const detachedEntries = Object.freeze(detachOutlineEntries(result.entries)) as OutlineEntry[];
    const cachedResult: OutlineResult = Object.freeze({
      supported: result.supported,
      language: result.language,
      entries: detachedEntries,
    });
    while (
      outlineCache.size >= MAX_OUTLINE_CACHE_FILES ||
      totalCachedOutlineEntries + entryCount > MAX_OUTLINE_CACHE_TOTAL_ENTRIES
    ) {
      const oldestKey = outlineCache.keys().next().value;
      if (oldestKey === undefined) break;
      removeCachedOutline(oldestKey);
    }
    outlineCache.set(key, {
      size: cacheKey.size,
      mtimeMs: cacheKey.mtimeMs,
      lineCount: lines.length,
      digest,
      entryCount,
      result: cachedResult,
    });
    totalCachedOutlineEntries += entryCount;
    return cachedResult;
  }

  return result;
}

/**
 * Find the nearest enclosing symbol for a 0-based line index using precomputed scope bounds.
 * Returns undefined if the language is unsupported or no confident enclosing symbol exists.
 */
