import * as fs from "node:fs";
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

function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}

interface GlobMatcher { test(value: string): boolean }
type GlobToken = { kind: "literal"; value: string } | { kind: "class"; regex: RegExp } |
  { kind: "star" } | { kind: "globstar" } | { kind: "globstarSlash" } | { kind: "any" };
const MAX_GLOB_PATTERN_CHARS = 4096;
const MAX_GLOB_MATCH_WORK = 2_000_000;
const DIR_PREFETCH_WINDOW = 12;
const NAME_COLLATOR = new Intl.Collator();
function compareEntryNames(left: string, right: string): number {
  const cmp = NAME_COLLATOR.compare(left, right);
  if (cmp !== 0) return cmp;
  return left < right ? -1 : left > right ? 1 : 0;
}
const GLOB_META_CHARS = /[*?[\]{}\\]/u;
class GlobLimitError extends Error {}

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

function compileGlobPatterns(patterns: readonly string[]): GlobMatcher {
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

function parseIgnoreFile(text: string, base: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const rawLine of text.replace(/\r\n/gu, "\n").split("\n")) {
    if (rawLine.length === 0 || rawLine.startsWith("#")) continue;
    let end = rawLine.length;
    while (end > 0 && (rawLine[end - 1] === " " || rawLine[end - 1] === "\t")) {
      let backslashes = 0;
      for (let index = end - 2; index >= 0 && rawLine[index] === "\\"; index--) backslashes++;
      if (backslashes % 2 === 1) break;
      end--;
    }
    let line = rawLine.slice(0, end);
    if (line.length === 0) continue;
    let negated = false;
    if (line.startsWith("!")) {
      negated = true;
      line = line.slice(1);
    } else if (line.startsWith("\\!") || line.startsWith("\\#")) {
      line = line.slice(1);
    }
    if (line.length === 0) continue;
    let dirOnly = false;
    if (line.endsWith("/")) {
      dirOnly = true;
      line = line.slice(0, -1);
    }
    let anchored = false;
    if (line.startsWith("/")) {
      anchored = true;
      line = line.slice(1);
    }
    if (line.length === 0) continue;
    const hasSlash = line.includes("/");
    let regex: GlobMatcher;
    try {
      regex = compileGlobPatterns([anchored || hasSlash ? line : `**/${line}`]);
    } catch (error) {
      if (error instanceof GlobLimitError) throw error;
      continue;
    }
    rules.push({ base, regex, dirOnly, negated });
  }
  return rules;
}

function isMissingIgnoreFileError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function readIgnoreFile(
  filePath: string,
  base: string,
): Promise<{ rules: IgnoreRule[]; unreadable: boolean }> {
  try {
    const text = await fs.promises.readFile(filePath, "utf8");
    return { rules: parseIgnoreFile(text, base), unreadable: false };
  } catch (error) {
    if (error instanceof GlobLimitError) throw error;
    if (isMissingIgnoreFileError(error)) return { rules: [], unreadable: false };
    return { rules: [], unreadable: true };
  }
}

async function readRulesForDirectory(
  directory: string,
  base: string,
): Promise<{ rules: IgnoreRule[]; unreadable: boolean }> {
  // .gitignore in the directory has precedence over .git/info/exclude.
  return await readIgnoreFile(path.join(directory, ".gitignore"), base);
}

export function readIgnoreFileSync(filePath: string, base: string): IgnoreRule[] {
  try {
    const text = fs.readFileSync(filePath, "utf8");
    return parseIgnoreFile(text, base);
  } catch (error) {
    if (error instanceof GlobLimitError) throw error;
    return [];
  }
}

export function readRulesForDirectorySync(directory: string, base: string): IgnoreRule[] {
  // .gitignore in the directory has precedence over .git/info/exclude.
  return readIgnoreFileSync(path.join(directory, ".gitignore"), base);
}

export function isIgnored(rules: readonly IgnoreRule[], relativePath: string, isDirectory: boolean): boolean {
  let ignored = false;
  for (const rule of rules) {
    let scopedPath = relativePath;
    if (rule.base.length > 0) {
      if (!relativePath.startsWith(`${rule.base}/`)) continue;
      scopedPath = relativePath.slice(rule.base.length + 1);
    }
    if (scopedPath.length === 0) continue;
    if (rule.dirOnly && !isDirectory) continue;
    if (rule.regex.test(scopedPath)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

export async function findIgnoredAncestorPath(
  targetPath: string,
  rootPath: string,
): Promise<string | undefined> {
  const root = path.resolve(rootPath);
  const target = path.resolve(targetPath);
  const relativeTarget = path.relative(root, target);
  if (
    relativeTarget === "" ||
    relativeTarget === ".." ||
    relativeTarget.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativeTarget)
  ) {
    return undefined;
  }
  let targetIsDirectory = true;
  try {
    const stats = await fs.promises.stat(target);
    targetIsDirectory = stats.isDirectory();
  } catch {
    // Target itself may not exist (e.g. a missing prefix under an ignored directory);
    // still walk its ancestor segments to see whether an ancestor is ignored.
    targetIsDirectory = true;
  }
  const targetDirectory = targetIsDirectory ? target : path.dirname(target);
  const relativeTargetDirectory = path.relative(root, targetDirectory);
  const segments =
    relativeTargetDirectory.length === 0 ? [] : relativeTargetDirectory.split(path.sep).filter(Boolean);

  const [gitExclude, rootIgnore] = await Promise.all([
    readIgnoreFile(path.join(root, ".git", "info", "exclude"), ""),
    readRulesForDirectory(root, ""),
  ]);
  if (gitExclude.unreadable || rootIgnore.unreadable) return undefined;

  let rules: IgnoreRule[] = [...gitExclude.rules, ...rootIgnore.rules];
  let currentDirectory = root;
  for (const segment of segments) {
    const nextDirectory = path.join(currentDirectory, segment);
    const relativeDirectory =
      currentDirectory === root
        ? segment
        : toPosix(path.relative(root, nextDirectory));
    if (isIgnored(rules, relativeDirectory, true)) return nextDirectory;
    currentDirectory = nextDirectory;
    const segmentIgnore = await readRulesForDirectory(currentDirectory, relativeDirectory);
    if (segmentIgnore.unreadable) return undefined;
    rules = [...rules, ...segmentIgnore.rules];
  }
  if (targetIsDirectory) return undefined;
  return isIgnored(rules, toPosix(relativeTarget), false) ? target : undefined;
}

export async function* walkGitIgnoredFiles(
  startPath: string,
  options: GitIgnoreWalkOptions,
): AsyncGenerator<WorkspaceFileEntry> {
  const root = path.resolve(options.root);
  const start = path.resolve(startPath);
  const relativeStart = path.relative(root, start);
  if (relativeStart === ".." || relativeStart.startsWith(`..${path.sep}`) || path.isAbsolute(relativeStart)) return;
  const startPathSegments = relativeStart.length === 0 ? [] : relativeStart.split(path.sep).filter(Boolean);
  if (startPathSegments.includes(".git")) return;
  const stats = await fs.promises.stat(start);
  const startIsDirectory = stats.isDirectory();
  const startDirectory = startIsDirectory ? start : path.dirname(start);
  const relativeStartDirectory = path.relative(root, startDirectory);
  const segments =
    relativeStartDirectory.length === 0 ? [] : relativeStartDirectory.split(path.sep).filter(Boolean);

  if (options.state !== undefined) {
    options.state.visitedFiles = 0;
    options.state.unreadableDirs = 0;
    options.state.startIgnored = false;
    options.state.ignoredRootPath = undefined;
  }

  const recordUnreadable = (): void => {
    if (options.state !== undefined) {
      options.state.unreadableDirs = (options.state.unreadableDirs ?? 0) + 1;
    }
  };

  const includeIgnored = options.includeIgnored === true;
  let rules: IgnoreRule[] = [];
  if (!includeIgnored) {
    const [gitExclude, rootIgnore] = await Promise.all([
      readIgnoreFile(path.join(root, ".git", "info", "exclude"), ""),
      readRulesForDirectory(root, ""),
    ]);
    if (gitExclude.unreadable || rootIgnore.unreadable) {
      recordUnreadable();
      return;
    }

    rules = [...gitExclude.rules, ...rootIgnore.rules];
    let currentDirectory = root;
    for (const segment of segments) {
      const nextDirectory = path.join(currentDirectory, segment);
      const relativeDirectory =
        currentDirectory === root
          ? segment
          : toPosix(path.relative(root, nextDirectory));
      if (isIgnored(rules, relativeDirectory, true)) {
        if (options.state !== undefined) {
          options.state.startIgnored = true;
          options.state.ignoredRootPath = nextDirectory;
        }
        return;
      }
      currentDirectory = nextDirectory;
      const segmentIgnore = await readRulesForDirectory(currentDirectory, relativeDirectory);
      if (segmentIgnore.unreadable) {
        recordUnreadable();
        return;
      }
      rules = [...rules, ...segmentIgnore.rules];
    }
  }

  const maxFiles = options.maxFiles ?? Number.POSITIVE_INFINITY;
  const deadlineMs = options.deadlineMs;
  const fileFilter = options.fileFilter;
  const entryTypes = options.entryTypes ?? "files";
  const includeFiles = entryTypes === "files" || entryTypes === "all";
  const includeDirs = entryTypes === "dirs" || entryTypes === "all";
  const startAfterSegments =
    options.startAfter !== undefined && options.startAfter.length > 0
      ? options.startAfter.split("/").filter((segment) => segment.length > 0)
      : undefined;
  const startInclusive = options.startInclusive === true;
  let yielded = 0;
  let scanned = 0;
  let stopped = false;
  const signal = options.signal;
  const isCaseInsensitiveFs = process.platform === "win32" || process.platform === "darwin";

  const checkDeadline = (): boolean => {
    if (deadlineMs !== undefined && performance.now() >= deadlineMs) {
      if (options.state !== undefined) {
        options.state.timedOut = true;
        options.state.truncated = true;
      }
      stopped = true;
      return true;
    }
    return false;
  };

  type DirSnapshot =
    | { kind: "aborted" }
    | { kind: "unreadable" }
    | { kind: "error"; error: unknown }
    | { kind: "ok"; entries: fs.Dirent[]; addedRules: IgnoreRule[] };

  const readDirectorySnapshot = async (
    directory: string,
    relativeDirectory: string,
    loadDirIgnore: boolean,
  ): Promise<DirSnapshot> => {
    if (signal?.aborted || stopped) return { kind: "aborted" };
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(directory, { withFileTypes: true });
    } catch {
      return { kind: "unreadable" };
    }
    if (signal?.aborted || stopped) return { kind: "aborted" };
    let addedRules: IgnoreRule[] = [];
    const hasDirIgnore = !includeIgnored && loadDirIgnore && entries.some((entry) =>
      isCaseInsensitiveFs ? entry.name.toLowerCase() === ".gitignore" : entry.name === ".gitignore",
    );
    if (hasDirIgnore) {
      try {
        const dirIgnore = await readRulesForDirectory(directory, relativeDirectory);
        if (dirIgnore.unreadable) return { kind: "unreadable" };
        addedRules = dirIgnore.rules;
      } catch (error) {
        return { kind: "error", error };
      }
    }
    entries.sort((left, right) => compareEntryNames(left.name, right.name));
    return { kind: "ok", entries, addedRules };
  };

  async function* visit(
    directory: string,
    relativeDirectory: string,
    activeRules: readonly IgnoreRule[],
    loadDirIgnore: boolean,
    prefetched?: Promise<DirSnapshot>,
    onResumePath = false,
  ): AsyncGenerator<WorkspaceFileEntry> {
    if (signal?.aborted || stopped || checkDeadline()) return;
    const snapshot = prefetched !== undefined
      ? await prefetched
      : await readDirectorySnapshot(directory, relativeDirectory, loadDirIgnore);
    if (snapshot.kind === "aborted" || signal?.aborted || stopped || checkDeadline()) return;
    if (snapshot.kind === "error") throw snapshot.error;
    if (snapshot.kind === "unreadable") {
      recordUnreadable();
      return;
    }
    const dirRules = snapshot.addedRules.length > 0
      ? [...activeRules, ...snapshot.addedRules]
      : activeRules;

    const resumeDepth =
      onResumePath && startAfterSegments !== undefined
        ? (relativeDirectory.length === 0 ? 0 : relativeDirectory.split("/").length)
        : -1;
    const resumeTarget =
      resumeDepth >= 0 && startAfterSegments !== undefined
        ? startAfterSegments[resumeDepth]
        : undefined;

    // Pre-identify non-ignored child directories so we can prefetch a bounded window
    // of sibling readdir + .gitignore reads while still yielding in exact sorted order.
    const pendingChildDirs: Array<{
      entryIndex: number;
      fullPath: string;
      relativePath: string;
      childOnResumePath: boolean;
    }> = [];
    const childDirPosByEntryIndex = new Map<number, number>();
    for (let i = 0; i < snapshot.entries.length; i++) {
      const entry = snapshot.entries[i]!;
      if (!entry.isDirectory() || entry.name === ".git") continue;
      let childOnResumePath = false;
      if (resumeTarget !== undefined) {
        const cmp = compareEntryNames(entry.name, resumeTarget);
        if (cmp < 0) continue;
        if (cmp === 0 && resumeDepth < startAfterSegments!.length - 1) {
          childOnResumePath = true;
        }
      }
      const relativePath = relativeDirectory.length === 0 ? entry.name : `${relativeDirectory}/${entry.name}`;
      if (!includeIgnored && isIgnored(dirRules, relativePath, true)) continue;
      childDirPosByEntryIndex.set(i, pendingChildDirs.length);
      pendingChildDirs.push({
        entryIndex: i,
        fullPath: path.join(directory, entry.name),
        relativePath,
        childOnResumePath,
      });
    }

    const prefetchedDirs = new Map<number, Promise<DirSnapshot>>();
    let nextPrefetchPos = 0;
    const refillDirPrefetch = (): void => {
      if (signal?.aborted || stopped) return;
      while (
        nextPrefetchPos < pendingChildDirs.length &&
        prefetchedDirs.size < DIR_PREFETCH_WINDOW
      ) {
        const pos = nextPrefetchPos++;
        const child = pendingChildDirs[pos]!;
        prefetchedDirs.set(
          pos,
          readDirectorySnapshot(child.fullPath, child.relativePath, true),
        );
      }
    };
    refillDirPrefetch();

    for (let i = 0; i < snapshot.entries.length; i++) {
      if (signal?.aborted || stopped) return;
      const entry = snapshot.entries[i]!;
      let resumeCmp = 1;
      if (resumeTarget !== undefined) {
        resumeCmp = compareEntryNames(entry.name, resumeTarget);
        if (resumeCmp < 0) continue;
        if (
          resumeCmp === 0 &&
          entry.isFile() &&
          resumeDepth === startAfterSegments!.length - 1 &&
          !startInclusive
        ) {
          continue;
        }
      }
      if (entry.isDirectory()) {
        const childPos = childDirPosByEntryIndex.get(i);
        if (childPos === undefined) continue;
        const child = pendingChildDirs[childPos]!;
        const childPrefetch = prefetchedDirs.get(childPos);
        prefetchedDirs.delete(childPos);
        refillDirPrefetch();
        if (includeDirs) {
          const skipDirYield =
            resumeTarget !== undefined &&
            resumeCmp === 0 &&
            (resumeDepth < startAfterSegments!.length - 1 || !startInclusive);
          if (!skipDirYield) {
            scanned += 1;
            if ((scanned & 63) === 0 && checkDeadline()) return;
            const dirEntry: WorkspaceFileEntry = {
              absolutePath: child.fullPath,
              relativePath: child.relativePath,
              kind: "dir",
            };
            if (fileFilter !== undefined && !fileFilter(dirEntry)) {
              if (options.state !== undefined) options.state.lastRelativePath = child.relativePath;
            } else {
              if (checkDeadline()) return;
              if (yielded >= maxFiles) {
                if (options.state !== undefined) options.state.truncated = true;
                stopped = true;
                return;
              }
              yielded += 1;
              if (options.state !== undefined) {
                options.state.visitedFiles = yielded;
                options.state.lastRelativePath = child.relativePath;
              }
              yield dirEntry;
              if (signal?.aborted || stopped) return;
            }
          }
        }
        yield* visit(
          child.fullPath,
          child.relativePath,
          dirRules,
          true,
          childPrefetch,
          child.childOnResumePath,
        );
      } else if (entry.isFile()) {
        if (entry.name === ".git") continue;
        scanned += 1;
        if ((scanned & 63) === 0 && checkDeadline()) return;
        const relativePath = relativeDirectory.length === 0 ? entry.name : `${relativeDirectory}/${entry.name}`;
        if (!includeFiles) {
          if (options.state !== undefined) options.state.lastRelativePath = relativePath;
          continue;
        }
        if (!includeIgnored && isIgnored(dirRules, relativePath, false)) continue;
        const absolutePath = path.join(directory, entry.name);
        const fileEntry: WorkspaceFileEntry = { absolutePath, relativePath, kind: "file" };
        if (fileFilter !== undefined && !fileFilter(fileEntry)) {
          if (options.state !== undefined) options.state.lastRelativePath = relativePath;
          continue;
        }
        if (checkDeadline()) return;
        if (yielded >= maxFiles) {
          if (options.state !== undefined) options.state.truncated = true;
          stopped = true;
          return;
        }
        yielded += 1;
        if (options.state !== undefined) {
          options.state.visitedFiles = yielded;
          options.state.lastRelativePath = relativePath;
        }
        yield fileEntry;
      }
    }
  }

  if (startIsDirectory) {
    const startRelative = toPosix(path.relative(root, start));
    let onResumePath = false;
    if (startAfterSegments !== undefined) {
      const startSegments = startRelative.length === 0 ? [] : startRelative.split("/");
      let cmpResult = 0;
      const shared = Math.min(startSegments.length, startAfterSegments.length);
      for (let i = 0; i < shared; i++) {
        cmpResult = compareEntryNames(startSegments[i]!, startAfterSegments[i]!);
        if (cmpResult !== 0) break;
      }
      if (cmpResult < 0) return;
      if (cmpResult === 0 && startSegments.length < startAfterSegments.length) {
        onResumePath = true;
      }
    }
    yield* visit(start, startRelative, rules, false, undefined, onResumePath);
    return;
  }
  if (!includeFiles) return;
  const relativeFile = toPosix(path.relative(root, start));
  if (startAfterSegments !== undefined) {
    const fileSegments = relativeFile.split("/");
    const shared = Math.min(fileSegments.length, startAfterSegments.length);
    let cmp = 0;
    for (let i = 0; i < shared; i++) {
      cmp = compareEntryNames(fileSegments[i]!, startAfterSegments[i]!);
      if (cmp !== 0) break;
    }
    if (cmp === 0) cmp = fileSegments.length - startAfterSegments.length;
    if (startInclusive ? cmp < 0 : cmp <= 0) return;
  }
  if (!includeIgnored && isIgnored(rules, relativeFile, false)) {
    if (options.state !== undefined) {
      options.state.startIgnored = true;
      options.state.ignoredRootPath = start;
    }
    return;
  }
  {
    scanned += 1;
    if (fileFilter !== undefined && !fileFilter({ absolutePath: start, relativePath: relativeFile })) {
      if (options.state !== undefined) options.state.lastRelativePath = relativeFile;
      return;
    }
    if (checkDeadline()) return;
    if (yielded >= maxFiles) {
      if (options.state !== undefined) options.state.truncated = true;
      return;
    }
    yielded += 1;
    if (options.state !== undefined) {
      options.state.visitedFiles = yielded;
      options.state.lastRelativePath = relativeFile;
    }
    yield { absolutePath: start, relativePath: relativeFile, kind: "file" };
  }
}
