import * as path from "node:path";

export interface GitIgnoreWalkState {
  truncated: boolean;
  timedOut?: boolean;
  visitedFiles?: number;
  unreadableDirs?: number;
  lastRelativePath?: string;
  startIgnored?: boolean;
  ignoredRootPath?: string;
}

export interface GitIgnoreWalkOptions {
  root: string;
  maxFiles?: number;
  deadlineMs?: number;
  startAfter?: string;
  startInclusive?: boolean;
  entryTypes?: "files" | "dirs" | "all";
  includeIgnored?: boolean;
  fileFilter?: (entry: WorkspaceFileEntry) => boolean;
  shouldDescend?: (relativePath: string) => boolean;
  signal?: AbortSignal;
  state?: GitIgnoreWalkState;
}

export interface WorkspaceFileEntry {
  absolutePath: string;
  relativePath: string;
  kind?: "file" | "dir";
}

export interface IgnoreRule {
  base: string;
  regex: GlobMatcher;
  dirOnly: boolean;
  negated: boolean;
}

export function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}

export interface GlobMatcher { test(value: string): boolean }

type GlobToken = { kind: "literal"; value: string } | { kind: "class"; regex: RegExp } |
  { kind: "star" } | { kind: "globstar" } | { kind: "globstarSlash" } | { kind: "any" };

const MAX_GLOB_PATTERN_CHARS = 4096;

const MAX_GLOB_MATCH_WORK = 2_000_000;

export const DIR_PREFETCH_WINDOW = 12;

const NAME_COLLATOR = new Intl.Collator();

export function compareEntryNames(left: string, right: string): number {
  const cmp = NAME_COLLATOR.compare(left, right);
  if (cmp !== 0) return cmp;
  return left < right ? -1 : left > right ? 1 : 0;
}

const GLOB_META_CHARS = /[*?[\]{}\\]/u;

export class GlobLimitError extends Error {}

export function extractExactGlobPath(pattern: string): string | undefined {
  if (pattern.length === 0 || pattern.length > MAX_GLOB_PATTERN_CHARS) return undefined;
  const normalized = pattern.replace(/\\/gu, "/").replace(/^\.\//u, "").replace(/\/+$/u, "");
  if (GLOB_META_CHARS.test(normalized)) return undefined;
  if (normalized.length === 0 || normalized.startsWith("/")) return undefined;
  const segments = normalized.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    return undefined;
  }
  return normalized;
}

export function extractGlobDirectoryPrefix(pattern: string): string | undefined {
  if (pattern.length === 0 || pattern.length > MAX_GLOB_PATTERN_CHARS) return undefined;
  const normalized = pattern.replace(/\\/gu, "/").replace(/^\.\//u, "");
  if (normalized.startsWith("/")) return undefined;
  const segments = normalized.split("/");
  if (segments.length <= 1) return undefined;
  const prefix: string[] = [];
  for (let i = 0; i < segments.length - 1; i++) {
    const segment = segments[i]!;
    if (
      segment.length === 0 ||
      segment === "." ||
      segment === ".." ||
      GLOB_META_CHARS.test(segment)
    ) {
      break;
    }
    prefix.push(segment);
  }
  return prefix.length > 0 ? prefix.join("/") : undefined;
}

function tokenizeGlob(pattern: string): GlobToken[] {
  if (pattern.length > MAX_GLOB_PATTERN_CHARS) throw new GlobLimitError("Glob pattern is too long.");
  const tokens: GlobToken[] = [];
  const characters = Array.from(pattern);
  let index = 0;
  while (index < characters.length) {
    const character = characters[index]!;
    if (character === "\\" && index + 1 < characters.length) {
      tokens.push({ kind: "literal", value: characters[index + 1]! });
      index += 2;
      continue;
    }
    if (character === "*") {
      if (characters[index + 1] === "*") {
        while (characters[index + 1] === "*") index += 1;
        if (characters[index + 1] === "/") {
          tokens.push({ kind: "globstarSlash" });
          index += 1;
        } else {
          tokens.push({ kind: "globstar" });
        }
      } else {
        tokens.push({ kind: "star" });
      }
      index += 1;
      continue;
    }
    if (character === "?") {
      tokens.push({ kind: "any" });
      index += 1;
      continue;
    }
    if (character === "[") {
      const close = characters.indexOf("]", index + 1);
      if (close >= 0) {
        let content = characters.slice(index + 1, close).join("");
        if (content.startsWith("!")) content = `^${content.slice(1)}`;
        content = content.replace(/\\/gu, "\\\\");
        tokens.push({ kind: "class", regex: new RegExp(`^[${content}]$`, "u") });
        index = close + 1;
        continue;
      }
    }
    tokens.push({ kind: "literal", value: character });
    index += 1;
  }
  return tokens;
}

const LINE_BREAK_PATTERN = /[\n\r\u2028\u2029]/u;

function compileFastGlobVariant(tokens: readonly GlobToken[]): ((value: string) => boolean) | undefined {
  // Collapse adjacent literal tokens into string segments for fast-path analysis.
  type Segment = { kind: "lit"; value: string } | { kind: "star" } | { kind: "globstarSlash" };
  const segments: Segment[] = [];
  for (const token of tokens) {
    if (token.kind === "literal") {
      const prev = segments.at(-1);
      if (prev?.kind === "lit") prev.value += token.value;
      else segments.push({ kind: "lit", value: token.value });
    } else if (token.kind === "star" || token.kind === "globstarSlash") {
      segments.push({ kind: token.kind });
    } else {
      return undefined;
    }
  }
  // 1. Exact literal path (e.g. "dist", "foo/bar.txt")
  if (segments.length === 0) return (value) => value.length === 0;
  if (segments.length === 1 && segments[0]!.kind === "lit") {
    const lit = segments[0]!.value;
    return (value) => value === lit;
  }
  // 2. Single "*" with optional literal prefix/suffix (e.g. "*.log", "src/*.ts", "foo*bar")
  const starCount = segments.filter((seg) => seg.kind === "star").length;
  const gsCount = segments.filter((seg) => seg.kind === "globstarSlash").length;
  if (gsCount === 0 && starCount === 1) {
    const starIdx = segments.findIndex((seg) => seg.kind === "star");
    const prefix = starIdx === 1 && segments[0]!.kind === "lit" ? segments[0]!.value : "";
    const lastSeg = segments[segments.length - 1];
    const suffix = starIdx === segments.length - 2 && lastSeg?.kind === "lit" ? lastSeg.value : "";
    if (starIdx <= 1 && starIdx >= segments.length - 2) {
      const minLen = prefix.length + suffix.length;
      return (value) =>
        value.length >= minLen &&
        value.startsWith(prefix) &&
        value.endsWith(suffix) &&
        !value.slice(prefix.length, value.length - suffix.length).includes("/");
    }
  }
  // 3. Single "**/" with optional dir prefix and basename literal/star/literal
  //    (e.g. "**/node_modules", "**/*.ts", "src/**/*.tsx", "**/test_*.ts")
  if (gsCount === 1 && starCount <= 1) {
    const gsIdx = segments.findIndex((seg) => seg.kind === "globstarSlash");
    if (gsIdx === 0 || (gsIdx === 1 && segments[0]!.kind === "lit")) {
      const dirPrefix = gsIdx === 1 ? (segments[0]! as { kind: "lit"; value: string }).value : "";
      const tail = segments.slice(gsIdx + 1);
      if (tail.length === 1 && tail[0]!.kind === "lit") {
        const lit = tail[0]!.value;
        const slashLit = `/${lit}`;
        if (dirPrefix.length === 0) {
          return (value) =>
            value === lit ||
            (value.endsWith(slashLit) &&
              !LINE_BREAK_PATTERN.test(value.slice(0, value.length - slashLit.length)));
        }
        return (value) => {
          if (!value.startsWith(dirPrefix)) return false;
          const rest = value.slice(dirPrefix.length);
          return (
            rest === lit ||
            (rest.endsWith(slashLit) &&
              !LINE_BREAK_PATTERN.test(rest.slice(0, rest.length - slashLit.length)))
          );
        };
      }
      if (starCount === 1) {
        const tailStarIdx = tail.findIndex((seg) => seg.kind === "star");
        const basePrefix = tailStarIdx === 1 && tail[0]!.kind === "lit" ? tail[0]!.value : "";
        const tailLast = tail[tail.length - 1];
        const baseSuffix = tailStarIdx === tail.length - 2 && tailLast?.kind === "lit" ? tailLast.value : "";
        if (
          tailStarIdx >= 0 &&
          tailStarIdx <= 1 &&
          tailStarIdx >= tail.length - 2 &&
          !basePrefix.includes("/") &&
          !baseSuffix.includes("/")
        ) {
          const minBase = basePrefix.length + baseSuffix.length;
          return (value) => {
            if (dirPrefix.length > 0 && !value.startsWith(dirPrefix)) return false;
            const rest = dirPrefix.length > 0 ? value.slice(dirPrefix.length) : value;
            const lastSlash = rest.lastIndexOf("/");
            if (lastSlash >= 0 && LINE_BREAK_PATTERN.test(rest.slice(0, lastSlash))) return false;
            const base = lastSlash < 0 ? rest : rest.slice(lastSlash + 1);
            return base.length >= minBase && base.startsWith(basePrefix) && base.endsWith(baseSuffix);
          };
        }
      }
    }
  }
  return undefined;
}

export function compileGlobPatterns(patterns: readonly string[]): GlobMatcher {
  const variants = patterns.map((pattern) => {
    const tokens = tokenizeGlob(pattern);
    return { tokens, fast: compileFastGlobVariant(tokens) };
  });
  const totalTokenCount = variants.reduce((total, variant) => total + variant.tokens.length, 0);
  const allFast = variants.every((variant) => variant.fast !== undefined);
  return { test(value: string): boolean {
    if (totalTokenCount * (value.length + 1) > MAX_GLOB_MATCH_WORK) {
      const charCount = Array.from(value).length;
      if (totalTokenCount * (charCount + 1) > MAX_GLOB_MATCH_WORK) {
        throw new GlobLimitError("Glob pattern is too complex for this path.");
      }
    }
    if (allFast) {
      for (const variant of variants) {
        if (variant.fast!(value)) return true;
      }
      return false;
    }
    let chars: string[] | undefined;
    let previous: Uint8Array | undefined;
    let next: Uint8Array | undefined;
    for (const variant of variants) {
      if (variant.fast !== undefined) {
        if (variant.fast(value)) return true;
        continue;
      }
      if (chars === undefined) {
        chars = Array.from(value);
        previous = new Uint8Array(chars.length + 1);
        next = new Uint8Array(chars.length + 1);
      }
      previous!.fill(0);
      previous![0] = 1;
      for (const token of variant.tokens) {
        next!.fill(0);
        if (token.kind === "star" || token.kind === "globstar") {
          next![0] = previous![0]!;
          for (let i = 0; i < chars.length; i++) {
            const matches = token.kind === "star" ? chars[i] !== "/" : !LINE_BREAK_PATTERN.test(chars[i]!);
            next![i + 1] = previous![i + 1]! || (matches && next![i] !== 0) ? 1 : 0;
          }
        } else if (token.kind === "globstarSlash") {
          next!.set(previous!);
          let active = false;
          for (let i = 0; i < chars.length; i++) {
            active ||= previous![i] !== 0;
            if (LINE_BREAK_PATTERN.test(chars[i]!)) active = false;
            else if (chars[i] === "/" && active) next![i + 1] = 1;
          }
        } else {
          for (let i = 0; i < chars.length; i++) {
            const matches = token.kind === "literal" ? token.value === chars[i] :
              token.kind === "any" ? chars[i] !== "/" : token.regex.test(chars[i]!);
            if (previous![i] !== 0 && matches) next![i + 1] = 1;
          }
        }
        const swap = previous;
        previous = next;
        next = swap;
      }
      if (previous![chars.length] !== 0) return true;
    }
    return false;
  } };
}

export function compilePathGlob(pattern: string): GlobMatcher {
  if (pattern.length > MAX_GLOB_PATTERN_CHARS) throw new GlobLimitError("Glob pattern is too long.");
  const normalized = pattern.replace(/\\/gu, "/").replace(/^\.\//u, "");
  const expand = (value: string, depth: number): string[] => {
    if (depth > 4) return [value];
    const open = value.indexOf("{");
    if (open < 0) return [value];
    const close = value.indexOf("}", open + 1);
    if (close < 0) return [value];
    const prefix = value.slice(0, open);
    const content = value.slice(open + 1, close);
    const suffix = value.slice(close + 1);
    const parts: string[] = [];
    let current = "";
    let depthCount = 0;
    for (const character of content) {
      if (character === "{") depthCount += 1;
      if (character === "}") depthCount -= 1;
      if (character === "," && depthCount === 0) {
        parts.push(current);
        current = "";
      } else {
        current += character;
      }
    }
    parts.push(current);
    if (parts.length <= 1) return [value];
    const expanded: string[] = [];
    for (const part of parts) {
      expanded.push(...expand(`${prefix}${part}${suffix}`, depth + 1));
      if (expanded.length >= 100) break;
    }
    return expanded.slice(0, 100);
  };
  const variants = expand(normalized, 0);
  return compileGlobPatterns(variants);
}
