import * as NodeCrypto from "node:crypto";
import * as path from "node:path";
import { booleanArg, DEFAULT_SEARCH_CONTEXT_LINES, DEFAULT_SEARCH_MATCHES, integerArg, MAX_SEARCH_CONTEXT_LINES, MAX_SEARCH_MATCHES, NOISY_MINIFIED_AVG_LINE_CHARS, NOISY_MINIFIED_MIN_BYTES, requiredString, stringArg, ToolInputError } from "../common.js";

export type SearchOutputMode = "content" | "matches" | "files" | "counts";

interface ParsedSearchFilesArgs {
  pattern: string;
  inputPaths: string[];
  multiPath: boolean;
  caseSensitive: boolean;
  maxResults: number;
  contextLines: number;
  explicitContextLines: boolean;
  literal: boolean;
  multiline: boolean;
  include?: string;
  exclude?: string;
  includeNoisy: boolean;
  includeIgnored: boolean;
  cursor?: string;
  outputMode: SearchOutputMode;
}

export function parseSearchFilesArgs(args: Record<string, unknown>): ParsedSearchFilesArgs {
  const pattern = requiredString(args, "pattern");
  if (pattern.length === 0) throw new ToolInputError('Argument "pattern" cannot be empty.');
  const multiline = booleanArg(args, "multiline") ?? false;
  if (!multiline && /[\r\n]/.test(pattern)) {
    throw new ToolInputError('Argument "pattern" cannot contain line breaks unless "multiline" is true; search_files matches within individual lines by default.');
  }
  const rawPath = stringArg(args, "path", { optional: true });
  const rawPaths = args.paths;
  if (rawPath !== undefined && rawPaths !== undefined) {
    throw new ToolInputError('Provide either "path" or "paths", not both.');
  }
  let inputPaths: string[];
  let multiPath = false;
  if (rawPaths !== undefined) {
    if (!Array.isArray(rawPaths) || rawPaths.length === 0 || rawPaths.length > 20) {
      throw new ToolInputError('Argument "paths" must be an array of 1 to 20 non-empty path strings.');
    }
    inputPaths = [];
    for (const item of rawPaths) {
      if (typeof item !== "string" || item.trim().length === 0) {
        throw new ToolInputError('Argument "paths" must be an array of 1 to 20 non-empty path strings.');
      }
      inputPaths.push(item);
    }
    multiPath = true;
  } else {
    inputPaths = [rawPath ?? "."];
  }
  const caseSensitive = booleanArg(args, "case_sensitive") ?? false;
  const maxResults = integerArg(args, "max_results", {
    optional: true,
    min: 1,
    max: MAX_SEARCH_MATCHES,
  }) ?? DEFAULT_SEARCH_MATCHES;
  const rawOutputMode = stringArg(args, "output_mode", { optional: true }) ?? (multiline ? "matches" : "content");
  if (rawOutputMode !== "content" && rawOutputMode !== "files" && rawOutputMode !== "matches" && rawOutputMode !== "counts") {
    throw new ToolInputError('Argument "output_mode" must be "content", "matches", "files", or "counts".');
  }
  if (multiline && rawOutputMode === "content") {
    throw new ToolInputError('Argument "multiline" requires output_mode "matches", "files", or "counts".');
  }
  const rawContextLines = integerArg(args, "context_lines", {
    optional: true,
    min: 0,
    max: MAX_SEARCH_CONTEXT_LINES,
  });
  if (rawOutputMode !== "content" && rawContextLines !== undefined && rawContextLines > 0) {
    throw new ToolInputError(`Argument "context_lines" must be omitted or 0 when output_mode is "${rawOutputMode}".`);
  }
  const contextLines = rawOutputMode === "content" ? (rawContextLines ?? DEFAULT_SEARCH_CONTEXT_LINES) : 0;
  const explicitContextLines = rawContextLines !== undefined;
  const literal = booleanArg(args, "literal") ?? false;
  const rawInclude = stringArg(args, "include", { optional: true });
  let include: string | undefined;
  if (rawInclude !== undefined) {
    const trimmed = rawInclude.trim();
    if (trimmed.length === 0) {
      throw new ToolInputError('Argument "include" cannot be empty.');
    }
    include = trimmed;
  }
  const rawExclude = stringArg(args, "exclude", { optional: true });
  let exclude: string | undefined;
  if (rawExclude !== undefined) {
    const trimmed = rawExclude.trim();
    if (trimmed.length === 0) {
      throw new ToolInputError('Argument "exclude" cannot be empty.');
    }
    exclude = trimmed;
  }
  const includeNoisy = booleanArg(args, "include_noisy") ?? false;
  const includeIgnored = booleanArg(args, "include_ignored") ?? false;
  const rawCursor = stringArg(args, "cursor", { optional: true });
  let cursor: string | undefined;
  if (rawCursor !== undefined) {
    const trimmed = rawCursor.trim();
    if (trimmed.length === 0) {
      throw new ToolInputError('Argument "cursor" cannot be empty.');
    }
    cursor = trimmed;
  }
  if (cursor !== undefined && rawOutputMode === "counts") {
    throw new ToolInputError('Argument "cursor" cannot be combined with output_mode: "counts".');
  }
  return {
    pattern,
    inputPaths,
    multiPath,
    caseSensitive,
    maxResults,
    contextLines,
    explicitContextLines,
    literal,
    multiline,
    ...(include === undefined ? {} : { include }),
    ...(exclude === undefined ? {} : { exclude }),
    includeNoisy,
    includeIgnored,
    ...(cursor === undefined ? {} : { cursor }),
    outputMode: rawOutputMode,
  };
}

const NOISY_LOCK_FILENAMES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "cargo.lock",
  "gemfile.lock",
  "poetry.lock",
  "composer.lock",
  "pipfile.lock",
  "uv.lock",
  "go.sum",
  "flake.lock",
  "podfile.lock",
  "pubspec.lock",
  "packages.lock.json",
  "shrinkwrap.yaml",
  "npm-shrinkwrap.json",
  "deno.lock",
  "gradle.lockfile",
]);

export function isNoisyFileName(filePath: string): boolean {
  const lower = path.basename(filePath).toLowerCase();
  if (NOISY_LOCK_FILENAMES.has(lower)) return true;
  if (/\.(?:min|bundle)\.(?:js|mjs|cjs|css)$/u.test(lower)) return true;
  if (/\.(?:js|mjs|cjs|jsx|ts|tsx|css|wasm)\.map$/u.test(lower)) return true;
  return false;
}

const EXPLICIT_NOISY_INCLUDE_RE =
  /(?:^|[\\/,{])(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|cargo\.lock|gemfile\.lock|poetry\.lock|composer\.lock|pipfile\.lock|uv\.lock|go\.sum|flake\.lock|podfile\.lock|pubspec\.lock|packages\.lock\.json|shrinkwrap\.yaml|npm-shrinkwrap\.json|deno\.lock|gradle\.lockfile)(?:$|[\\/,}*])|(?:^|[\\/.!*?{},])lockb?(?:\b|\.|file)|\.min\.|\.bundle\.|(?:[.,{])map(?:$|[}*])(?![^/\\]*[/\\])/iu;

export function includeExplicitlyTargetsNoisy(include: string | undefined): boolean {
  if (include === undefined) return false;
  return EXPLICIT_NOISY_INCLUDE_RE.test(include);
}

const NOISY_MINIFIED_MAX_LINE_CHARS = 2_000;

export function isMinifiedContent(buffer: Buffer): boolean {
  if (buffer.length < NOISY_MINIFIED_MIN_BYTES) return false;
  const sampleLen = Math.min(buffer.length, 8_192);
  let newlines = 0;
  let currentLineLen = 0;
  let maxLineLen = 0;
  for (let i = 0; i < sampleLen; i++) {
    const byte = buffer[i]!;
    if (byte === 0x0a) {
      newlines += 1;
      if (currentLineLen > maxLineLen) maxLineLen = currentLineLen;
      currentLineLen = 0;
    } else if (byte === 0x0d && (i + 1 >= sampleLen || buffer[i + 1] !== 0x0a)) {
      newlines += 1;
      if (currentLineLen > maxLineLen) maxLineLen = currentLineLen;
      currentLineLen = 0;
    } else if (byte !== 0x0d) {
      currentLineLen += 1;
    }
  }
  if (currentLineLen > maxLineLen) maxLineLen = currentLineLen;
  return (
    maxLineLen >= NOISY_MINIFIED_MAX_LINE_CHARS &&
    sampleLen / (newlines + 1) > NOISY_MINIFIED_AVG_LINE_CHARS
  );
}

export function formatTimeBudgetLabel(ms: number): string {
  return ms >= 1000 ? `${Math.round(ms / 1000)}s` : `${ms}ms`;
}

function traversalCursorRootHash(targetPath: string): string {
  const normalized =
    process.platform === "win32" || process.platform === "darwin"
      ? targetPath.toLowerCase()
      : targetPath;
  return NodeCrypto.createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

function traversalCursorQueryHash(queryKey: string): string {
  return NodeCrypto.createHash("sha256").update(queryKey).digest("hex").slice(0, 16);
}

export type SearchFileVersion = [size: number, mtimeMs: number];

function isSearchFileVersion(value: unknown): value is SearchFileVersion {
  return Array.isArray(value) && value.length === 2 &&
    Number.isSafeInteger(value[0]) && value[0] >= 0 && Number.isFinite(value[1]);
}

export interface CappedFileResume {
  path: string;
  afterLine: number;
  fileVersion?: SearchFileVersion;
  rootIndex?: number;
}

interface DecodedTraversalCursor {
  after?: string;
  afterLine?: number;
  fileVersion?: SearchFileVersion;
  rootIndex?: number;
  cappedFiles?: CappedFileResume[];
}

export function encodeTraversalCursor(
  tool: "search_files" | "glob",
  rootPath: string,
  queryKey: string,
  after: string | undefined,
  afterLine?: number,
  cappedFiles?: readonly CappedFileResume[],
  rootIndex?: number,
  fileVersion?: SearchFileVersion,
): string | undefined {
  const hasCapped = cappedFiles !== undefined && cappedFiles.length > 0;
  const hasRootIndex = rootIndex !== undefined && rootIndex > 0;
  if (after !== undefined && (after.length === 0 || after.length > 4096)) return undefined;
  if (after === undefined && !hasCapped && !hasRootIndex) return undefined;
  const payload = {
    v: 1,
    tool,
    root: traversalCursorRootHash(rootPath),
    query: traversalCursorQueryHash(queryKey),
    ...(after === undefined ? {} : { after }),
    ...(afterLine === undefined ? {} : { afterLine }),
    ...(fileVersion === undefined ? {} : { fileVersion }),
    ...(hasRootIndex ? { rootIndex } : {}),
    ...(hasCapped ? { cappedFiles } : {}),
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return encoded.length <= traversalCursorMaxLength(tool) ? encoded : undefined;
}

function traversalCursorMaxLength(tool: "search_files" | "glob"): number {
  return tool === "search_files" ? 8192 : 4096;
}

export function decodeTraversalCursor(
  raw: string,
  tool: "search_files" | "glob",
  rootPath: string,
  queryKey: string,
  maxRoots?: number,
): DecodedTraversalCursor {
  const invalid = () =>
    new ToolInputError(
      `Invalid ${tool} cursor. Copy the complete cursor from the previous result and try again, or restart without a cursor.`,
    );
  let value: unknown;
  try {
    if (raw.length > traversalCursorMaxLength(tool) || !/^[a-zA-Z0-9_-]+$/u.test(raw)) throw new Error();
    value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
  } catch {
    throw invalid();
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid();
  const obj = value as Record<string, unknown>;
  const hasAfter = obj.after !== undefined;
  const hasRootIndex = obj.rootIndex !== undefined;
  let cappedFiles: CappedFileResume[] | undefined;
  if (obj.cappedFiles !== undefined) {
    if (!Array.isArray(obj.cappedFiles) || obj.cappedFiles.length === 0 || obj.cappedFiles.length > 50) {
      throw invalid();
    }
    cappedFiles = [];
    for (const entry of obj.cappedFiles) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw invalid();
      const rec = entry as Record<string, unknown>;
      if (
        typeof rec.path !== "string" ||
        rec.path.length === 0 ||
        rec.path.length > 4096 ||
        rec.path.startsWith("/") ||
        rec.path.includes("\\") ||
        rec.path.split("/").some((seg) => seg.length === 0 || seg === "." || seg === "..") ||
        !Number.isSafeInteger(rec.afterLine) ||
        (rec.afterLine as number) < 1 ||
        (rec.fileVersion !== undefined && !isSearchFileVersion(rec.fileVersion)) ||
        (rec.rootIndex !== undefined &&
          (!Number.isSafeInteger(rec.rootIndex) || (rec.rootIndex as number) < 0))
      ) {
        throw invalid();
      }
      cappedFiles.push({
        path: rec.path,
        afterLine: rec.afterLine as number,
        ...(rec.fileVersion === undefined ? {} : { fileVersion: rec.fileVersion }),
        ...(typeof rec.rootIndex === "number" && rec.rootIndex > 0 ? { rootIndex: rec.rootIndex } : {}),
      });
    }
  }
  if (
    obj.v !== 1 ||
    obj.tool !== tool ||
    typeof obj.root !== "string" ||
    !/^[a-f0-9]{16}$/u.test(obj.root) ||
    typeof obj.query !== "string" ||
    !/^[a-f0-9]{16}$/u.test(obj.query) ||
    (!hasAfter && cappedFiles === undefined && !hasRootIndex) ||
    (hasAfter && (typeof obj.after !== "string" || obj.after.length === 0 || obj.after.length > 4096)) ||
    (obj.afterLine !== undefined &&
      (!hasAfter || !Number.isSafeInteger(obj.afterLine) || (obj.afterLine as number) < 1)) ||
    (obj.fileVersion !== undefined &&
      (tool !== "search_files" || obj.afterLine === undefined || !isSearchFileVersion(obj.fileVersion))) ||
    (hasRootIndex &&
      (!Number.isSafeInteger(obj.rootIndex) ||
        (obj.rootIndex as number) < 0 ||
        (maxRoots !== undefined && (obj.rootIndex as number) >= maxRoots)))
  ) {
    throw invalid();
  }
  if (obj.root !== traversalCursorRootHash(rootPath)) {
    throw new ToolInputError(
      `The ${tool} cursor does not match this path. Reuse the same path argument, or restart without a cursor.`,
    );
  }
  if (obj.query !== traversalCursorQueryHash(queryKey)) {
    throw new ToolInputError(
      `The ${tool} cursor does not match these search arguments. Reuse the same pattern and filters, or restart without a cursor.`,
    );
  }
  return {
    ...(typeof obj.after === "string" ? { after: obj.after } : {}),
    ...(typeof obj.afterLine === "number" ? { afterLine: obj.afterLine } : {}),
    ...(obj.fileVersion === undefined ? {} : { fileVersion: obj.fileVersion }),
    ...(typeof obj.rootIndex === "number" ? { rootIndex: obj.rootIndex } : {}),
    ...(cappedFiles === undefined ? {} : { cappedFiles }),
  };
}

export function buildSearchOverflowSummary(
  entries: ReadonlyArray<{ relative: string; matchCount: number; hasMore: boolean }>,
  outputMode: SearchOutputMode,
  maxChars = 500,
): string | undefined {
  if (entries.length === 0) return undefined;
  if (entries.length === 1) {
    const only = entries[0]!;
    const header =
      outputMode === "files"
        ? `Summary (1 matched file: ${only.relative})`
        : `Summary (1 matched file: ${only.relative} (${only.matchCount}${only.hasMore ? "+" : ""} ${only.matchCount === 1 && !only.hasMore ? "match" : "matches"}))`;
    return header.length <= maxChars ? header : `${header.slice(0, Math.max(0, maxChars - 3))}...`;
  }
  const totalMatches = entries.reduce((sum, entry) => sum + entry.matchCount, 0);
  const anyMore = entries.some((entry) => entry.hasMore);
  const byDir = new Map<string, { files: number; matches: number }>();
  for (const entry of entries) {
    const normalized = entry.relative.replace(/\\/gu, "/");
    const slash = normalized.indexOf("/");
    const dir = slash < 0 ? "." : normalized.slice(0, slash);
    const existing = byDir.get(dir);
    if (existing === undefined) {
      byDir.set(dir, { files: 1, matches: entry.matchCount });
    } else {
      existing.files += 1;
      existing.matches += entry.matchCount;
    }
  }
  const sortedDirs = [...byDir.entries()].sort((a, b) => b[1].matches - a[1].matches || b[1].files - a[1].files);
  if (outputMode === "files") {
    const dirPart =
      sortedDirs.length > 1
        ? `; folders: ${sortedDirs
            .slice(0, 5)
            .map(([dir, stats]) => `${dir} (${stats.files}f)`)
            .join(", ")}${sortedDirs.length > 5 ? `, +${sortedDirs.length - 5} more` : ""}`
        : "";
    const header = `Summary (${entries.length} matched files${dirPart})`;
    return header.length <= maxChars ? header : `${header.slice(0, Math.max(0, maxChars - 3))}...`;
  }
  const topFiles = [...entries]
    .sort((a, b) => b.matchCount - a.matchCount || a.relative.localeCompare(b.relative))
    .slice(0, 5)
    .map((entry) => `${entry.relative} (${entry.matchCount}${entry.hasMore ? "+" : ""})`);
  const dirPart =
    sortedDirs.length > 1
      ? `; folders: ${sortedDirs
          .slice(0, 5)
          .map(([dir, stats]) => `${dir} (${stats.files}f/${stats.matches}m)`)
          .join(", ")}${sortedDirs.length > 5 ? `, +${sortedDirs.length - 5} more` : ""}`
      : "";
  const header = `Summary (${entries.length} matched files, ${totalMatches}${anyMore ? "+" : ""} matches${dirPart}; top files: ${topFiles.join(", ")})`;
  if (header.length <= maxChars) return header;
  return `${header.slice(0, Math.max(0, maxChars - 3))}...`;
}

export function suggestRelativeInclude(
  include: string,
  searchPath: string,
  displayRoot: string,
): string | undefined {
  const normalizedInclude = include.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  const normalizedDisplay = displayRoot.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  const isCaseInsensitiveFs = process.platform === "win32" || process.platform === "darwin";

  const prefixes: string[] = [];
  if (normalizedDisplay.length > 0 && normalizedDisplay !== ".") {
    prefixes.push(normalizedDisplay);
  }
  const baseName = path.basename(searchPath);
  if (baseName.length > 0 && baseName !== "." && baseName !== ".." && !prefixes.includes(baseName)) {
    prefixes.push(baseName);
  }

  for (const prefix of prefixes) {
    const prefixWithSlash = `${prefix}/`;
    const matches = isCaseInsensitiveFs
      ? normalizedInclude.toLowerCase().startsWith(prefixWithSlash.toLowerCase())
      : normalizedInclude.startsWith(prefixWithSlash);
    if (matches) {
      const stripped = normalizedInclude.slice(prefixWithSlash.length);
      if (stripped.length > 0) return stripped;
    }
  }
  return undefined;
}
