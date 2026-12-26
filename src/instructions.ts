import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  compilePathGlob,
  isIgnored,
  readIgnoreFileSync,
  readRulesForDirectorySync,
  type IgnoreRule,
} from "./gitignore.js";
import { fetchInstructionUrl } from "./tools/web/fetch.js";
import type { Workspace } from "./workspace.js";

export const INSTRUCTION_FILENAMES = ["AGENTS.md", "CLAUDE.md"] as const;
export const MAX_INSTRUCTION_FILE_BYTES = 512 * 1024;
/** Generous combined expansion guard (4 MiB) so multi-file <=512 KiB imports work while fan-out bombs stay bounded. */
export const MAX_EXPANDED_INSTRUCTION_BYTES = 4 * 1024 * 1024;
export const MAX_AT_IMPORT_DEPTH = 5;
export const MAX_AT_IMPORT_EXPANSIONS = 256;
export const MAX_SUBFOLDER_INSTRUCTION_PATHS = 200;
export const REMOTE_INSTRUCTION_TIMEOUT_MS = 5_000;

const MAX_SUBFOLDER_SCAN_DEPTH = 6;
const MAX_SUBFOLDER_SCAN_DIRS = 500;
const MAX_CONFIG_GLOB_DIRS = 500;
const MAX_CONFIG_GLOB_DEPTH = 8;
const REMOTE_FETCH_CONCURRENCY = 4;

const SUBFOLDER_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  "coverage",
]);

export interface InstructionFile {
  /** Logical absolute file path or remote HTTP(S) URL. */
  path: string;
  /** Expanded UTF-8 text content. */
  content: string;
  /** Optional display label (e.g. "AGENTS.md" for cwd root). */
  label?: string;
}

export interface AmbientInstructionsResult {
  files: InstructionFile[];
  available: boolean;
  directoriesScanned: number;
}

export interface SubfolderInstructionIndex {
  paths: string[];
  truncated: boolean;
}

export interface NestedInstructionItem {
  /** Logical absolute path of the discovered instruction file. */
  path: string;
  /** Directory where the instruction file lives. */
  directory: string;
  /** Expanded UTF-8 text content. */
  text: string;
}

export interface InstructionDiscoveryOptions {
  dataDir?: string;
  instructions?: readonly string[];
  remoteInstructions?: readonly InstructionFile[];
  homeDir?: string;
  debug?: (message: string) => void;
}

export function isInstructionUrl(source: string): boolean {
  try {
    const parsed = new URL(source);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function isInstructionFilename(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  return base === "agents.md" || base === "agents.override.md" || base === "claude.md";
}

export interface InstructionReadCallInfo {
  allInstruction: boolean;
  hasInstruction: boolean;
  metadataOnly: boolean;
  /** Ordered requested paths from `path`, `paths`, or `slices` (1:1 with emitted blocks). */
  requestedPaths: string[];
}

export function classifyReadFileInstructionCall(rawArguments: string): InstructionReadCallInfo {
  try {
    const parsed = JSON.parse(rawArguments) as Record<string, unknown>;
    const paths: string[] = [];
    if (typeof parsed.path === "string") paths.push(parsed.path);
    if (Array.isArray(parsed.paths)) {
      for (const entry of parsed.paths) {
        if (typeof entry === "string") paths.push(entry);
      }
    }
    if (Array.isArray(parsed.slices)) {
      for (const slice of parsed.slices) {
        if (
          slice !== null &&
          typeof slice === "object" &&
          typeof (slice as Record<string, unknown>).path === "string"
        ) {
          paths.push((slice as Record<string, unknown>).path as string);
        }
      }
    }
    if (paths.length === 0) {
      return {
        allInstruction: false,
        hasInstruction: false,
        metadataOnly: parsed.metadata_only === true,
        requestedPaths: [],
      };
    }
    const instructionCount = paths.filter(isInstructionFilename).length;
    return {
      allInstruction: instructionCount === paths.length,
      hasInstruction: instructionCount > 0,
      metadataOnly: parsed.metadata_only === true,
      requestedPaths: paths,
    };
  } catch {
    return { allInstruction: false, hasInstruction: false, metadataOnly: false, requestedPaths: [] };
  }
}

function headerPathFromBlock(line: string): string | undefined {
  if (/^\s*\d+ \| /u.test(line)) return undefined;
  const match = /^([^\r\n]+)(?: \((?:lines |outline|\d+ (?:bytes?|lines?)|binary)|\s*:\s*Error:)/u.exec(line);
  return match?.[1]?.trim();
}

const TRUNCATE_MIDDLE_MARKER_RE = /\n\.\.\. \(\d+ chars omitted\) \.\.\.\n/u;
const OMITTED_SLICES_FOOTER_RE = /^\.\.\. \(output limit reached; omitted (\d+) of (\d+) requested slices?\)$/u;

function redactBatchBlock(
  block: string,
  requested: string | undefined,
  metadataOnly: boolean,
): string {
  if (metadataOnly && block.startsWith("Total: ")) return block;
  if (!metadataOnly && OMITTED_SLICES_FOOTER_RE.test(block)) return block;
  if (requested !== undefined && isInstructionFilename(requested)) {
    return `${requested}: [instruction file output omitted]`;
  }
  const firstLine = metadataOnly ? block : (block.split("\n", 1)[0] ?? "");
  const headerPath = headerPathFromBlock(firstLine);
  return headerPath !== undefined && isInstructionFilename(headerPath)
    ? `${headerPath}: [instruction file output omitted]`
    : block;
}

export function redactInstructionReadOutput(
  content: string,
  info: InstructionReadCallInfo,
  placeholder = "[Instruction file output omitted from compaction summary; active rules are reloaded from disk.]",
): string {
  if (!info.hasInstruction) return content;
  if (info.allInstruction) return placeholder;

  const sep = info.metadataOnly ? "\n" : "\n\n";
  const markerMatch = TRUNCATE_MIDDLE_MARKER_RE.exec(content);
  if (markerMatch === null) {
    return content
      .split(sep)
      .map((block, index) => redactBatchBlock(block, info.requestedPaths[index], info.metadataOnly))
      .join(sep);
  }

  const head = content.slice(0, markerMatch.index);
  const marker = markerMatch[0];
  const tail = content.slice(markerMatch.index + marker.length);

  const headTrailingMatch = /\n+$/u.exec(head);
  const headTrailing = headTrailingMatch?.[0] ?? "";
  const headBody = headTrailing.length > 0 ? head.slice(0, -headTrailing.length) : head;
  const redactedHead =
    headBody.length === 0
      ? headTrailing
      : `${headBody
          .split(sep)
          .map((block, index) => redactBatchBlock(block, info.requestedPaths[index], info.metadataOnly))
          .join(sep)}${headTrailing}`;

  const tailLeadingMatch = /^\n+/u.exec(tail);
  const tailLeading = tailLeadingMatch?.[0] ?? "";
  const tailBody = tailLeading.length > 0 ? tail.slice(tailLeading.length) : tail;
  if (tailBody.length === 0) {
    return `${redactedHead}${marker}${tailLeading}`;
  }

  const tailBlocks = tailBody.split(sep);
  let footerBlock: string | undefined;
  let lastRequestedIndex = info.requestedPaths.length - 1;
  const lastBlock = tailBlocks.at(-1);
  if (lastBlock !== undefined) {
    if (info.metadataOnly && lastBlock.startsWith("Total: ")) {
      footerBlock = tailBlocks.pop();
    } else if (!info.metadataOnly) {
      const omittedMatch = OMITTED_SLICES_FOOTER_RE.exec(lastBlock);
      if (omittedMatch !== null) {
        footerBlock = tailBlocks.pop();
        const omitted = Number(omittedMatch[1]);
        const total = Number(omittedMatch[2]);
        if (Number.isSafeInteger(omitted) && Number.isSafeInteger(total)) {
          lastRequestedIndex = total - omitted - 1;
        }
      }
    }
  }

  const redactedTailBlocks = tailBlocks.map((block, index) => {
    const reqIndex = lastRequestedIndex - (tailBlocks.length - 1 - index);
    const requested = reqIndex >= 0 && reqIndex < info.requestedPaths.length ? info.requestedPaths[reqIndex] : undefined;
    return redactBatchBlock(block, requested, info.metadataOnly);
  });
  if (footerBlock !== undefined) redactedTailBlocks.push(footerBlock);

  return `${redactedHead}${marker}${tailLeading}${redactedTailBlocks.join(sep)}`;
}

function normalizeKey(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function canonicalExistingPath(target: string): string | undefined {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return undefined;
  }
}

function canonicalPath(target: string): string {
  return canonicalExistingPath(target) ?? path.resolve(target);
}

export function logicalPathKey(target: string): string {
  if (isInstructionUrl(target)) return target;
  return normalizeKey(path.resolve(target));
}

export function instructionPathKey(target: string): string {
  if (isInstructionUrl(target)) return target;
  return normalizeKey(canonicalPath(target));
}

function samePath(a: string, b: string): boolean {
  return instructionPathKey(a) === instructionPathKey(b);
}

function pathWithin(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function toPosixPath(value: string): string {
  return value.split(path.sep).join("/");
}

function forbiddenClaudeHomeKeys(homeDir: string): Set<string> {
  const candidate = path.join(homeDir, ".claude", "CLAUDE.md");
  const keys = new Set<string>([logicalPathKey(candidate)]);
  const canonical = canonicalExistingPath(candidate);
  if (canonical !== undefined) keys.add(normalizeKey(canonical));
  return keys;
}

type ReadFileOutcome =
  | { kind: "ok"; canonical: string; content: string }
  | { kind: "missing" }
  | { kind: "oversized" }
  | { kind: "error" };

function isMissingOrDeniedCode(code: string | undefined): boolean {
  return (
    code === "ENOENT" ||
    code === "ENOTDIR" ||
    code === "EISDIR" ||
    code === "EACCES" ||
    code === "EPERM" ||
    code === "ELOOP"
  );
}

function readBoundedInstructionFile(filePath: string): ReadFileOutcome {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return isMissingOrDeniedCode(code) ? { kind: "missing" } : { kind: "error" };
  }
  if (!stat.isFile()) return { kind: "missing" };
  if (stat.size > MAX_INSTRUCTION_FILE_BYTES) return { kind: "oversized" };
  let raw: Buffer;
  try {
    raw = fs.readFileSync(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return isMissingOrDeniedCode(code) ? { kind: "missing" } : { kind: "error" };
  }
  if (raw.byteLength > MAX_INSTRUCTION_FILE_BYTES) return { kind: "oversized" };
  const text = raw.toString("utf8").replace(/\r\n/gu, "\n").trim();
  if (text.length === 0) return { kind: "missing" };
  return {
    kind: "ok",
    canonical: canonicalPath(filePath),
    content: text,
  };
}

// ---------------------------------------------------------------------------
// @-import expansion (matches omp / Claude Code semantics)
// ---------------------------------------------------------------------------

const AT_IMPORT_REGEX = /(^|[ \t])@([./~A-Za-z0-9_-](?:\\ |[^\s])*)/gu;
const TRAILING_PUNCT = /[.,;:!?)\]}"']+$/u;

interface MarkdownSegment {
  kind: "code" | "text";
  text: string;
}

function splitMarkdownSegments(content: string): MarkdownSegment[] {
  const lines = content.split("\n");
  const segments: MarkdownSegment[] = [];
  let buffer: string[] = [];
  let fenceChar: string | undefined;
  let fenceLength = 0;

  const flush = (kind: "code" | "text") => {
    if (buffer.length === 0) return;
    segments.push({ kind, text: buffer.join("\n") });
    buffer = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const stripped = line.replace(/\r$/u, "");
    if (fenceChar === undefined) {
      const open = /^\s{0,3}(`{3,}|~{3,})/u.exec(stripped);
      if (open !== null) {
        flush("text");
        fenceChar = open[1]![0]!;
        fenceLength = open[1]!.length;
        buffer.push(line);
      } else {
        buffer.push(line);
      }
    } else {
      buffer.push(line);
      const close = /^\s{0,3}(`{3,}|~{3,})\s*$/u.exec(stripped);
      if (close !== null && close[1]![0] === fenceChar && close[1]!.length >= fenceLength) {
        flush("code");
        fenceChar = undefined;
        fenceLength = 0;
      }
    }
  }
  flush(fenceChar === undefined ? "text" : "code");
  return segments;
}

function isInsideInlineCode(line: string, position: number): boolean {
  let index = 0;
  while (index < position) {
    if (line[index] !== "`") {
      index += 1;
      continue;
    }
    let tickCount = 0;
    while (index + tickCount < line.length && line[index + tickCount] === "`") {
      tickCount += 1;
    }
    const contentStart = index + tickCount;
    let search = contentStart;
    let closeStart = -1;
    while (search < line.length) {
      if (line[search] !== "`") {
        search += 1;
        continue;
      }
      let run = 0;
      while (search + run < line.length && line[search + run] === "`") {
        run += 1;
      }
      if (run === tickCount) {
        closeStart = search;
        break;
      }
      search += run;
    }
    if (closeStart < 0) {
      index = contentStart;
      continue;
    }
    if (position >= contentStart && position < closeStart) {
      return true;
    }
    index = closeStart + tickCount;
  }
  return false;
}

export interface ExpandAtImportsOptions {
  maxDepth?: number;
  maxExpansions?: number;
  maxBytes?: number;
  homeDir?: string;
}

interface AtExpansionState {
  maxDepth: number;
  remainingExpansions: number;
  homeDir: string;
  forbiddenKeys: ReadonlySet<string>;
}

function expandHomePath(rawPath: string, homeDir: string): string {
  if (rawPath === "~") return homeDir;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

function expandAtImportsInner(
  content: string,
  baseDir: string,
  chain: readonly string[],
  state: AtExpansionState,
): string {
  if (chain.length - 1 >= state.maxDepth) return content;

  const segments = splitMarkdownSegments(content);
  const out: string[] = [];
  for (let s = 0; s < segments.length; s++) {
    const segment = segments[s]!;
    if (s > 0) out.push("\n");
    if (segment.kind === "code") {
      out.push(segment.text);
      continue;
    }
    const lines = segment.text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      lines[i] = expandAtImportsLine(lines[i]!, baseDir, chain, state);
    }
    out.push(lines.join("\n"));
  }
  return out.join("");
}

function expandAtImportsLine(
  line: string,
  baseDir: string,
  chain: readonly string[],
  state: AtExpansionState,
): string {
  if (!line.includes("@")) return line;
  const matches: Array<{ start: number; end: number; importPath: string }> = [];
  AT_IMPORT_REGEX.lastIndex = 0;
  for (const match of line.matchAll(AT_IMPORT_REGEX)) {
    const matchIndex = match.index ?? 0;
    const leading = match[1]!;
    const rawToken = match[2]!;
    const atPos = matchIndex + leading.length;
    if (isInsideInlineCode(line, atPos)) continue;
    const trimmed = rawToken.replace(TRAILING_PUNCT, "");
    if (trimmed.length === 0) continue;
    matches.push({
      start: atPos,
      end: atPos + 1 + trimmed.length,
      importPath: trimmed.replace(/\\ /gu, " "),
    });
  }
  if (matches.length === 0) return line;

  const parts: string[] = [];
  let cursor = 0;
  for (const item of matches) {
    parts.push(line.slice(cursor, item.start));
    const expanded = resolveAndExpandAtImport(item.importPath, baseDir, chain, state);
    parts.push(expanded ?? line.slice(item.start, item.end));
    cursor = item.end;
  }
  parts.push(line.slice(cursor));
  return parts.join("");
}

function resolveAndExpandAtImport(
  importPath: string,
  baseDir: string,
  chain: readonly string[],
  state: AtExpansionState,
): string | undefined {
  if (state.remainingExpansions <= 0) return undefined;
  const expandedHome = expandHomePath(importPath, state.homeDir);
  const resolved = path.isAbsolute(expandedHome)
    ? path.resolve(expandedHome)
    : path.resolve(baseDir, expandedHome);
  const logicalKey = logicalPathKey(resolved);
  if (state.forbiddenKeys.has(logicalKey)) return undefined;
  const canonical = canonicalPath(resolved);
  const key = normalizeKey(canonical);
  if (state.forbiddenKeys.has(key) || chain.includes(key)) return undefined;

  const outcome = readBoundedInstructionFile(resolved);
  if (outcome.kind !== "ok") return undefined;
  if (state.forbiddenKeys.has(normalizeKey(outcome.canonical))) return undefined;

  state.remainingExpansions -= 1;

  return expandAtImportsInner(
    outcome.content,
    path.dirname(outcome.canonical),
    [...chain, key],
    state,
  );
}

export function expandAtImports(
  content: string,
  filePath: string,
  options: ExpandAtImportsOptions = {},
): string {
  const canonical = canonicalPath(filePath);
  const homeDir = options.homeDir ?? os.homedir();
  const state: AtExpansionState = {
    maxDepth: options.maxDepth ?? MAX_AT_IMPORT_DEPTH,
    remainingExpansions: options.maxExpansions ?? MAX_AT_IMPORT_EXPANSIONS,
    homeDir,
    forbiddenKeys: forbiddenClaudeHomeKeys(homeDir),
  };
  return expandAtImportsInner(
    content,
    path.dirname(canonical),
    [normalizeKey(canonical)],
    state,
  );
}

// ---------------------------------------------------------------------------
// Ancestor & per-directory file discovery
// ---------------------------------------------------------------------------

export function instructionAncestors(root: string, homeDir: string = os.homedir()): string[] {
  const home = canonicalPath(homeDir);
  const resolvedRoot = canonicalPath(root);
  const withinHome = pathWithin(resolvedRoot, home);
  const directories: string[] = [];
  for (let current = resolvedRoot; ; current = path.dirname(current)) {
    directories.push(current);
    if (
      (withinHome && samePath(current, home)) ||
      fs.existsSync(path.join(current, ".git"))
    ) {
      break;
    }
    const parent = path.dirname(current);
    if (parent === current || (!withinHome && parent === path.parse(current).root)) break;
  }
  return directories.reverse();
}

function readFirstInstructionInDirectory(
  directory: string,
  options: {
    homeDir: string;
    excludeKeys?: ReadonlySet<string>;
    forbiddenKeys?: ReadonlySet<string>;
    isCandidateIgnored?: (candidate: string) => boolean;
  },
): { kind: "ok"; filePath: string; canonical: string; content: string } | { kind: "missing" } | { kind: "error" } {
  let sawError = false;
  for (const name of INSTRUCTION_FILENAMES) {
    const candidate = path.join(directory, name);
    if (options.isCandidateIgnored?.(candidate)) continue;
    const logicalKey = logicalPathKey(candidate);
    if (options.forbiddenKeys?.has(logicalKey)) continue;
    const existing = canonicalExistingPath(candidate);
    if (existing !== undefined) {
      const canonicalKey = normalizeKey(existing);
      if (options.forbiddenKeys?.has(canonicalKey)) continue;
      if (options.excludeKeys?.has(canonicalKey)) {
        // Highest-priority instruction file in this directory is already loaded; do not fall back.
        return { kind: "missing" };
      }
    }
    const outcome = readBoundedInstructionFile(candidate);
    if (outcome.kind === "ok") {
      const canonicalKey = normalizeKey(outcome.canonical);
      if (options.forbiddenKeys?.has(canonicalKey)) continue;
      if (options.excludeKeys?.has(canonicalKey)) {
        return { kind: "missing" };
      }
      const expanded = expandAtImports(outcome.content, candidate, { homeDir: options.homeDir });
      return {
        kind: "ok",
        filePath: candidate,
        canonical: outcome.canonical,
        content: expanded,
      };
    }
    if (outcome.kind === "error") {
      sawError = true;
    }
  }
  return sawError ? { kind: "error" } : { kind: "missing" };
}

/** Read the active instruction file for a single directory (used for live subfolder updates). */
export function readDirectoryInstruction(
  directory: string,
  options?: { homeDir?: string; workspace?: Workspace },
): { kind: "ok"; file: InstructionFile } | { kind: "missing" } | { kind: "error" } {
  const homeDir = options?.homeDir ?? os.homedir();
  const forbiddenKeys = forbiddenClaudeHomeKeys(homeDir);
  const workspace = options?.workspace;
  let ignoreCheck: ((candidate: string) => boolean) | undefined;
  if (workspace !== undefined) {
    const dirCanonical = canonicalPath(directory);
    const matchingRoot = workspace.roots
      .filter((root) => pathWithin(dirCanonical, canonicalPath(root)))
      .sort((a, b) => b.length - a.length)[0];
    if (matchingRoot !== undefined) {
      const rootCanonical = canonicalPath(matchingRoot);
      const isNestedSubfolder = normalizeKey(dirCanonical) !== normalizeKey(rootCanonical);
      if (isNestedSubfolder) {
        ignoreCheck = (candidate: string) =>
          isNestedSubfolderFileIgnored(rootCanonical, candidate, homeDir);
      }
    }
  }
  const outcome = readFirstInstructionInDirectory(directory, {
    homeDir,
    forbiddenKeys,
    ...(ignoreCheck === undefined ? {} : { isCandidateIgnored: ignoreCheck }),
  });
  if (outcome.kind === "ok") {
    return {
      kind: "ok",
      file: {
        path: outcome.filePath,
        content: outcome.content,
        label: toPosixPath(outcome.filePath),
      },
    };
  }
  return outcome;
}

// ---------------------------------------------------------------------------
// Configured local & remote instruction resolution (OpenCode-style)
// ---------------------------------------------------------------------------

function hasGlobMeta(pattern: string): boolean {
  return /[*?[\]{}]/u.test(pattern);
}

function splitAbsoluteGlob(pattern: string): { baseDir: string; globPattern: string } {
  const normalized = toPosixPath(pattern);
  const parts = normalized.split("/");
  const literalParts: string[] = [];
  let index = 0;
  if (parts[0] === "") {
    literalParts.push("");
    index = 1;
  } else if (/^[A-Za-z]:$/u.test(parts[0] ?? "")) {
    literalParts.push(parts[0]!);
    index = 1;
  }
  while (index < parts.length && !hasGlobMeta(parts[index]!)) {
    literalParts.push(parts[index]!);
    index += 1;
  }
  const baseJoined =
    literalParts.length === 0
      ? path.parse(pattern).root
      : literalParts.length === 1 && literalParts[0] === ""
        ? "/"
        : literalParts.length === 1 && /^[A-Za-z]:$/u.test(literalParts[0]!)
          ? `${literalParts[0]!}/`
          : literalParts.join("/");
  return {
    baseDir: path.resolve(baseJoined),
    globPattern: parts.slice(index).join("/"),
  };
}

function splitRelativeGlob(pattern: string): { prefix: string; globPattern: string } {
  const normalized = toPosixPath(pattern).replace(/^\.\//u, "");
  const parts = normalized.split("/");
  const literalParts: string[] = [];
  let index = 0;
  while (index < parts.length && !hasGlobMeta(parts[index]!)) {
    literalParts.push(parts[index]!);
    index += 1;
  }
  return {
    prefix: literalParts.join("/"),
    globPattern: parts.slice(index).join("/"),
  };
}

function matchGlobFilesSync(baseDir: string, globPattern: string): string[] {
  let matcher: ReturnType<typeof compilePathGlob>;
  try {
    matcher = compilePathGlob(globPattern);
  } catch {
    return [];
  }
  let baseStat: fs.Stats;
  try {
    baseStat = fs.statSync(baseDir);
  } catch {
    return [];
  }
  if (!baseStat.isDirectory()) return [];

  const matches: string[] = [];
  let dirsVisited = 0;
  const visit = (directory: string, relativePrefix: string, depth: number): void => {
    if (depth > MAX_CONFIG_GLOB_DEPTH || dirsVisited >= MAX_CONFIG_GLOB_DIRS) return;
    dirsVisited += 1;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const fullPath = path.join(directory, entry.name);
      const rel = relativePrefix.length === 0 ? entry.name : `${relativePrefix}/${entry.name}`;
      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        try {
          const targetStat = fs.statSync(fullPath);
          isDir = targetStat.isDirectory();
          isFile = targetStat.isFile();
        } catch {
          continue;
        }
      }
      if (isDir) {
        if (entry.name === ".git" || entry.name === "node_modules") continue;
        visit(fullPath, rel, depth + 1);
      } else if (isFile && matcher.test(rel)) {
        matches.push(fullPath);
      }
    }
  };
  visit(baseDir, "", 0);
  matches.sort((left, right) => toPosixPath(left).localeCompare(toPosixPath(right)));
  return matches;
}

function resolveConfiguredLocalPaths(
  entry: string,
  workspace: Workspace,
  dataDir: string | undefined,
  homeDir: string,
): string[] {
  const trimmed = entry.trim();
  if (trimmed.length === 0 || isInstructionUrl(trimmed)) return [];
  const expanded = expandHomePath(trimmed, homeDir);

  if (path.isAbsolute(expanded)) {
    if (!hasGlobMeta(expanded)) {
      return [path.resolve(expanded)];
    }
    const { baseDir, globPattern } = splitAbsoluteGlob(expanded);
    return globPattern.length === 0 ? [baseDir] : matchGlobFilesSync(baseDir, globPattern);
  }

  const searchDirs: string[] = [];
  const seenDirs = new Set<string>();
  for (const root of workspace.roots) {
    for (const dir of instructionAncestors(root, homeDir).reverse()) {
      const key = normalizeKey(dir);
      if (seenDirs.has(key)) continue;
      seenDirs.add(key);
      searchDirs.push(dir);
    }
  }

  const found: string[] = [];
  const collectFromDir = (dir: string) => {
    if (!hasGlobMeta(expanded)) {
      const candidate = path.resolve(dir, expanded);
      if (fs.existsSync(candidate)) found.push(candidate);
    } else {
      const { prefix, globPattern } = splitRelativeGlob(expanded);
      const baseDir = prefix.length > 0 ? path.resolve(dir, prefix) : dir;
      if (globPattern.length === 0) {
        if (fs.existsSync(baseDir)) found.push(baseDir);
      } else {
        found.push(...matchGlobFilesSync(baseDir, globPattern));
      }
    }
  };

  for (const dir of searchDirs) {
    collectFromDir(dir);
  }
  if (found.length === 0 && dataDir !== undefined && dataDir.trim().length > 0) {
    collectFromDir(path.resolve(dataDir));
  }
  return found;
}

export async function fetchConfiguredRemoteInstructions(
  entries: readonly string[] | undefined,
  options?: {
    allowLocalWebRequests?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
    previousCache?: ReadonlyMap<string, InstructionFile>;
    debug?: (message: string) => void;
  },
): Promise<Map<string, InstructionFile>> {
  const result = new Map<string, InstructionFile>();
  if (entries === undefined || entries.length === 0) return result;
  const urls: string[] = [];
  const seen = new Set<string>();
  for (const raw of entries) {
    const trimmed = raw.trim();
    if (!isInstructionUrl(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    urls.push(trimmed);
  }
  if (urls.length === 0) return result;

  const timeoutMs = options?.timeoutMs ?? REMOTE_INSTRUCTION_TIMEOUT_MS;
  const allowLocal = options?.allowLocalWebRequests === true;
  const signal = options?.signal ?? new AbortController().signal;

  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(REMOTE_FETCH_CONCURRENCY, urls.length) }, async () => {
    while (true) {
      const currentIndex = nextIndex++;
      if (currentIndex >= urls.length) return;
      const url = urls[currentIndex]!;
      const fetched = await fetchInstructionUrl(url, {
        timeoutMs,
        allowLocal,
        maxBytes: MAX_INSTRUCTION_FILE_BYTES,
        signal,
      });
      if (fetched.kind === "ok") {
        const trimmed = fetched.text.trim();
        if (trimmed.length > 0) {
          result.set(url, { path: url, content: trimmed, label: url });
        }
      } else if (fetched.kind === "error") {
        options?.debug?.(`Could not fetch configured instruction URL ${url}: ${fetched.message}`);
        const cached = options?.previousCache?.get(url);
        if (cached !== undefined) {
          result.set(url, cached);
        }
      }
      // "missing" (404/410) and "oversized" intentionally do not keep stale cache entries.
    }
  });
  await Promise.all(workers);
  return result;
}

// ---------------------------------------------------------------------------
// Ambient instruction collection (global + project ancestors + configured)
// ---------------------------------------------------------------------------

export function collectAmbientInstructions(
  workspace: Workspace,
  options?: InstructionDiscoveryOptions,
): AmbientInstructionsResult {
  const homeDir = options?.homeDir ?? os.homedir();
  const forbiddenKeys = forbiddenClaudeHomeKeys(homeDir);
  const seen = new Set<string>();
  const files: InstructionFile[] = [];
  let directoriesScanned = 0;
  let available = true;

  // 1. Personal global instructions from Pocket Harness's user folder (dataDir):
  //    AGENTS.md first, falling back to CLAUDE.md in the same folder.
  if (options?.dataDir !== undefined && options.dataDir.trim().length > 0) {
    const globalDir = path.resolve(options.dataDir);
    directoriesScanned += 1;
    const globalResult = readFirstInstructionInDirectory(globalDir, { homeDir, forbiddenKeys });
    if (globalResult.kind === "error") {
      available = false;
    } else if (globalResult.kind === "ok") {
      const key = normalizeKey(globalResult.canonical);
      seen.add(key);
      files.push({
        path: globalResult.filePath,
        content: globalResult.content,
        label: toPosixPath(globalResult.filePath),
      });
    }
  }

  // 2. Project upward hierarchy for each workspace root (farthest-first).
  for (const root of workspace.roots) {
    for (const directory of instructionAncestors(root, homeDir)) {
      directoriesScanned += 1;
      const outcome = readFirstInstructionInDirectory(directory, {
        homeDir,
        excludeKeys: seen,
        forbiddenKeys,
      });
      if (outcome.kind === "error") {
        available = false;
        continue;
      }
      if (outcome.kind !== "ok") continue;
      const key = normalizeKey(outcome.canonical);
      if (seen.has(key)) continue;
      seen.add(key);
      const isCwd = samePath(directory, workspace.cwd);
      const label = isCwd ? path.basename(outcome.filePath) : toPosixPath(outcome.filePath);
      files.push({
        path: outcome.filePath,
        content: outcome.content,
        label,
      });
    }
  }

  // 3. Configured extra instructions (local paths, globs, and pre-fetched remote URLs), in order.
  const remoteByUrl = new Map<string, InstructionFile>();
  for (const remote of options?.remoteInstructions ?? []) {
    remoteByUrl.set(remote.path, remote);
  }
  const configuredEntries = options?.instructions ?? [];
  for (const rawEntry of configuredEntries) {
    const entry = rawEntry.trim();
    if (entry.length === 0) continue;
    if (isInstructionUrl(entry)) {
      const fetched = remoteByUrl.get(entry);
      if (fetched !== undefined && !seen.has(fetched.path)) {
        seen.add(fetched.path);
        files.push(fetched);
      }
      continue;
    }
    const matchedPaths = resolveConfiguredLocalPaths(entry, workspace, options?.dataDir, homeDir);
    for (const candidate of matchedPaths) {
      if (forbiddenKeys.has(logicalPathKey(candidate))) continue;
      const outcome = readBoundedInstructionFile(candidate);
      if (outcome.kind === "error") {
        available = false;
        continue;
      }
      if (outcome.kind !== "ok") continue;
      const key = normalizeKey(outcome.canonical);
      if (forbiddenKeys.has(key) || seen.has(key)) continue;
      seen.add(key);
      const expanded = expandAtImports(outcome.content, candidate, { homeDir });
      files.push({
        path: candidate,
        content: expanded,
        label: toPosixPath(candidate),
      });
    }
  }

  for (const remote of options?.remoteInstructions ?? []) {
    if (!seen.has(remote.path)) {
      seen.add(remote.path);
      files.push(remote);
    }
  }

  return { files, available, directoriesScanned };
}

export function renderAmbientInstructions(files: readonly InstructionFile[]): string | undefined {
  if (files.length === 0) return undefined;
  return files
    .map((file) => {
      if (files.length === 1 && (file.label === "AGENTS.md" || file.label === "CLAUDE.md")) {
        return file.content;
      }
      const header = file.label ?? toPosixPath(file.path);
      return `### ${header}\n${file.content}`;
    })
    .join("\n\n");
}

// ---------------------------------------------------------------------------
// Upfront subfolder instruction path index (omp-style, consistent with nested)
// ---------------------------------------------------------------------------

function safeReadIgnoreFileSync(
  filePath: string,
  base: string,
  debug?: (message: string) => void,
): IgnoreRule[] {
  try {
    return readIgnoreFileSync(filePath, base, { skipInvalidPatterns: true });
  } catch (error) {
    debug?.(`Skipped invalid ignore rules in ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

function safeReadRulesForDirectorySync(
  directory: string,
  base: string,
  debug?: (message: string) => void,
): IgnoreRule[] {
  try {
    return readRulesForDirectorySync(directory, base, { skipInvalidPatterns: true });
  } catch (error) {
    debug?.(`Skipped invalid .gitignore in ${directory}: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

export function isDirectoryWithinWorkspace(directory: string, workspace: Workspace): boolean {
  if (workspace.allowOutsideRoots) return true;
  const canonicalDir = canonicalPath(directory);
  return workspace.roots.some((root) => pathWithin(canonicalDir, canonicalPath(root)));
}

export function isSubfolderPathIgnored(
  rootCanonical: string,
  candidatePath: string,
  isDir: boolean,
  homeDir: string = os.homedir(),
): boolean {
  const { ignoreRoot, rules } = seedIgnoreContextForRoot(rootCanonical, homeDir);
  const targetDir = isDir ? candidatePath : path.dirname(candidatePath);
  if (!pathWithin(targetDir, rootCanonical)) return false;
  const relFromRoot = path.relative(rootCanonical, targetDir);
  const segments = relFromRoot.length === 0 ? [] : relFromRoot.split(path.sep).filter(Boolean);
  let activeRules: IgnoreRule[] = [...rules];
  let current = rootCanonical;
  for (const segment of segments) {
    current = path.join(current, segment);
    const relDir = toPosixPath(path.relative(ignoreRoot, current));
    if (isIgnored(activeRules, relDir, true)) return true;
    activeRules = [...activeRules, ...safeReadRulesForDirectorySync(current, relDir)];
  }
  if (isDir) return false;
  const relFile = toPosixPath(path.relative(ignoreRoot, candidatePath));
  return isIgnored(activeRules, relFile, false);
}

function isNestedSubfolderFileIgnored(
  rootCanonical: string,
  candidateFile: string,
  homeDir: string,
): boolean {
  return isSubfolderPathIgnored(rootCanonical, candidateFile, false, homeDir);
}

function seedIgnoreContextForRoot(
  rootCanonical: string,
  homeDir: string,
  debug?: (message: string) => void,
): { ignoreRoot: string; rules: IgnoreRule[] } {
  const ancestors = instructionAncestors(rootCanonical, homeDir);
  // Find enclosing git root if one exists above or at rootCanonical.
  let gitRoot = rootCanonical;
  for (const ancestor of ancestors) {
    if (fs.existsSync(path.join(ancestor, ".git"))) {
      gitRoot = ancestor;
      break;
    }
  }
  const rules: IgnoreRule[] = [
    ...safeReadIgnoreFileSync(path.join(gitRoot, ".git", "info", "exclude"), "", debug),
  ];
  const chainStart = ancestors.findIndex((dir) => samePath(dir, gitRoot));
  const chain = chainStart >= 0 ? ancestors.slice(chainStart) : [rootCanonical];
  for (const dir of chain) {
    const rel = dir === gitRoot ? "" : toPosixPath(path.relative(gitRoot, dir));
    rules.push(...safeReadRulesForDirectorySync(dir, rel, debug));
  }
  return { ignoreRoot: gitRoot, rules };
}

function isCanonicalInsideWorkspace(canonical: string, workspace: Workspace): boolean {
  return workspace.roots.some((root) => pathWithin(canonical, canonicalPath(root)));
}

export function discoverSubfolderInstructionPaths(
  workspace: Workspace,
  options?: {
    skipLogicalKeys?: ReadonlySet<string>;
    skipCanonicalRootKeys?: ReadonlySet<string>;
    homeDir?: string;
    debug?: (message: string) => void;
  },
): SubfolderInstructionIndex {
  const homeDir = options?.homeDir ?? os.homedir();
  const forbiddenKeys = forbiddenClaudeHomeKeys(homeDir);
  const discovered: string[] = [];
  const seenLogical = new Set<string>(options?.skipLogicalKeys ?? []);
  const skipCanonicalRoots = options?.skipCanonicalRootKeys ?? new Set<string>();
  const seenDirs = new Set<string>();
  const cwdCanonical = canonicalPath(workspace.cwd);
  let dirsVisited = 0;
  let truncated = false;

  for (const root of workspace.roots) {
    if (discovered.length >= MAX_SUBFOLDER_INSTRUCTION_PATHS || dirsVisited >= MAX_SUBFOLDER_SCAN_DIRS) {
      truncated = true;
      break;
    }
    const rootCanonical = canonicalPath(root);
    const { ignoreRoot, rules: rootIgnoreRules } = seedIgnoreContextForRoot(
      rootCanonical,
      homeDir,
      options?.debug,
    );

    const visit = (
      directory: string,
      rules: readonly IgnoreRule[],
      depth: number,
    ): void => {
      if (dirsVisited >= MAX_SUBFOLDER_SCAN_DIRS || discovered.length >= MAX_SUBFOLDER_INSTRUCTION_PATHS) {
        truncated = true;
        return;
      }
      const dirKey = normalizeKey(canonicalPath(directory));
      if (seenDirs.has(dirKey)) return;
      seenDirs.add(dirKey);
      dirsVisited += 1;

      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(directory, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((left, right) => left.name.localeCompare(right.name));

      const relToIgnoreRoot =
        directory === ignoreRoot ? "" : toPosixPath(path.relative(ignoreRoot, directory));
      const activeRules =
        depth === 0
          ? rules
          : [...rules, ...safeReadRulesForDirectorySync(directory, relToIgnoreRoot, options?.debug)];

      // Only list instruction files in subdirectories (depth > 0); root instructions are already loaded.
      // Use the exact same eligibility and precedence rules as discoverNestedInstructions.
      if (depth > 0) {
        const entryMap = new Map<string, fs.Dirent>();
        for (const entry of entries) {
          entryMap.set(entry.name.toLowerCase(), entry);
        }
        for (const filename of INSTRUCTION_FILENAMES) {
          const match = entryMap.get(filename.toLowerCase());
          if (match === undefined) continue;
          const candidate = path.join(directory, match.name);
          const relFile = relToIgnoreRoot.length === 0 ? match.name : `${relToIgnoreRoot}/${match.name}`;
          if (isIgnored(activeRules, relFile, false)) continue;
          const logicalKey = logicalPathKey(candidate);
          if (forbiddenKeys.has(logicalKey)) continue;
          const outcome = readBoundedInstructionFile(candidate);
          if (outcome.kind !== "ok") continue;
          const canonicalKey = normalizeKey(outcome.canonical);
          if (forbiddenKeys.has(canonicalKey)) continue;
          if (seenLogical.has(logicalKey) || skipCanonicalRoots.has(canonicalKey)) {
            break;
          }
          seenLogical.add(logicalKey);
          const display = pathWithin(candidate, cwdCanonical)
            ? toPosixPath(path.relative(cwdCanonical, candidate))
            : toPosixPath(candidate);
          const needsAutoNote =
            !workspace.allowOutsideRoots && !isCanonicalInsideWorkspace(outcome.canonical, workspace);
          discovered.push(
            needsAutoNote
              ? `${display} (loaded automatically when reading files in this directory)`
              : display,
          );
          // AGENTS.md takes precedence over CLAUDE.md in the same directory.
          break;
        }
      }

      const childDirs: Array<{ fullPath: string; relDir: string }> = [];
      for (const entry of entries) {
        if (SUBFOLDER_SKIP_DIRS.has(entry.name)) continue;
        if (!entry.isDirectory()) continue;
        const fullPath = path.join(directory, entry.name);
        const relDir = relToIgnoreRoot.length === 0 ? entry.name : `${relToIgnoreRoot}/${entry.name}`;
        if (isIgnored(activeRules, relDir, true)) continue;
        childDirs.push({ fullPath, relDir });
      }

      if (childDirs.length === 0) return;
      if (depth >= MAX_SUBFOLDER_SCAN_DEPTH) {
        truncated = true;
        return;
      }

      for (const child of childDirs) {
        if (
          dirsVisited >= MAX_SUBFOLDER_SCAN_DIRS ||
          discovered.length >= MAX_SUBFOLDER_INSTRUCTION_PATHS
        ) {
          truncated = true;
          break;
        }
        visit(child.fullPath, activeRules, depth + 1);
      }
    };

    visit(rootCanonical, rootIgnoreRules, 0);
  }

  discovered.sort((left, right) => left.localeCompare(right));
  return { paths: discovered, truncated };
}

// ---------------------------------------------------------------------------
// Dynamic nested instruction discovery (OpenCode-style, logical scope preserved)
// ---------------------------------------------------------------------------

export function discoverNestedInstructions(
  workspace: Workspace,
  target: string,
  includeRoot = false,
  includeTarget = false,
  skipPaths?: ReadonlySet<string>,
  homeDir: string = os.homedir(),
  skipCanonicalRootKeys?: ReadonlySet<string>,
): NestedInstructionItem[] {
  const forbiddenKeys = forbiddenClaudeHomeKeys(homeDir);
  // Validate workspace read access first.
  const resolved = workspace.resolve(target, "read");
  // Preserve the logical in-workspace path when target is an in-workspace symlink
  // (e.g. pkg/AGENTS.md -> ../shared/rules.md) so discovery stays anchored in pkg/.
  const candidateLogical = path.isAbsolute(target)
    ? path.resolve(target)
    : path.resolve(workspace.cwd, target);
  const logicalRootMatch = workspace.roots.some((root) => pathWithin(candidateLogical, path.resolve(root)));
  const effectiveTarget = logicalRootMatch ? candidateLogical : resolved;
  const resolvedLogicalKey = logicalPathKey(effectiveTarget);
  const resolvedCanonicalKey = instructionPathKey(resolved);
  let directory = effectiveTarget;
  let targetIsDirectory = false;
  try {
    if (fs.statSync(effectiveTarget).isDirectory()) {
      targetIsDirectory = true;
    } else {
      directory = path.dirname(effectiveTarget);
    }
  } catch {
    directory = path.dirname(effectiveTarget);
    while (!fs.existsSync(directory)) {
      const parent = path.dirname(directory);
      if (parent === directory) return [];
      directory = parent;
    }
  }

  const roots = workspace.roots
    .filter((root) => pathWithin(directory, path.resolve(root)) || pathWithin(canonicalPath(directory), canonicalPath(root)))
    .sort((a, b) => b.length - a.length)
    .slice(0, 1);

  const seenLogical = new Set<string>();
  const files: NestedInstructionItem[] = [];

  for (const root of roots) {
    const rootCanonical = canonicalPath(root);
    const rootKey = normalizeKey(rootCanonical);
    const directories: Array<{ dir: string; isNestedSubfolder: boolean }> = [];
    for (
      let current = directory;
      pathWithin(current, path.resolve(root)) || pathWithin(canonicalPath(current), rootCanonical);
      current = path.dirname(current)
    ) {
      const atRoot = normalizeKey(canonicalPath(current)) === rootKey;
      if (atRoot && !includeRoot) break;
      directories.push({ dir: current, isNestedSubfolder: !atRoot });
      if (atRoot) break;
    }
    if (includeRoot) {
      for (const ancestor of instructionAncestors(root, homeDir).reverse().slice(1)) {
        directories.push({ dir: ancestor, isNestedSubfolder: false });
      }
    }

    for (const { dir: current, isNestedSubfolder } of directories) {
      for (const name of INSTRUCTION_FILENAMES) {
        const candidate = path.join(current, name);
        const logicalKey = logicalPathKey(candidate);
        if (forbiddenKeys.has(logicalKey)) continue;
        if (isNestedSubfolder && isNestedSubfolderFileIgnored(rootCanonical, candidate, homeDir)) {
          continue;
        }
        const existing = canonicalExistingPath(candidate);
        if (existing === undefined) continue;
        const canonicalKey = normalizeKey(existing);
        if (forbiddenKeys.has(canonicalKey)) continue;

        const outcome = readBoundedInstructionFile(candidate);
        if (outcome.kind !== "ok") continue;

        const expanded = expandAtImports(outcome.content, candidate, { homeDir });
        const isDirectTarget =
          !targetIsDirectory &&
          !includeTarget &&
          (logicalKey === resolvedLogicalKey || canonicalKey === resolvedCanonicalKey);

        if (isDirectTarget) {
          // If reading the instruction file itself and it has no expanded @-imports,
          // skip re-injecting it (and do not fall back to CLAUDE.md).
          // If it DOES expand @-imports, deliver the expanded guidance so imports aren't lost.
          if (expanded === outcome.content) {
            break;
          }
        }

        if (
          seenLogical.has(logicalKey) ||
          skipPaths?.has(logicalKey) ||
          skipCanonicalRootKeys?.has(canonicalKey)
        ) {
          break;
        }
        seenLogical.add(logicalKey);
        files.push({ path: candidate, directory: current, text: expanded });
        // First valid file in priority order (AGENTS.md > CLAUDE.md) wins for this directory.
        break;
      }
    }
  }

  // Nearest-first order (matching OpenCode).
  return files;
}

// ---------------------------------------------------------------------------
// Live instruction update diffing (OpenCode-style)
// ---------------------------------------------------------------------------

function renderInstructionBlock(file: InstructionFile): string {
  return `Instructions from: ${file.path}\n${file.content}`;
}

function createUnifiedDiff(beforeText: string, afterText: string, contextLines = 3): string | undefined {
  const before = beforeText.replace(/\r\n/gu, "\n").split("\n");
  const after = afterText.replace(/\r\n/gu, "\n").split("\n");
  if (before.length * after.length > 2_000_000) return undefined;

  const m = before.length;
  const n = after.length;
  const dp = new Int32Array((m + 1) * (n + 1));
  const width = n + 1;
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (before[i] === after[j]) {
        dp[i * width + j] = dp[(i + 1) * width + (j + 1)]! + 1;
      } else {
        const down = dp[(i + 1) * width + j]!;
        const right = dp[i * width + (j + 1)]!;
        dp[i * width + j] = down >= right ? down : right;
      }
    }
  }

  type Op = { type: "equal" | "delete" | "insert"; line: string; oldLine: number; newLine: number };
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (before[i] === after[j]) {
      ops.push({ type: "equal", line: before[i]!, oldLine: i + 1, newLine: j + 1 });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * width + j]! >= dp[i * width + (j + 1)]!) {
      ops.push({ type: "delete", line: before[i]!, oldLine: i + 1, newLine: j + 1 });
      i += 1;
    } else {
      ops.push({ type: "insert", line: after[j]!, oldLine: i + 1, newLine: j + 1 });
      j += 1;
    }
  }
  while (i < m) {
    ops.push({ type: "delete", line: before[i]!, oldLine: i + 1, newLine: j + 1 });
    i += 1;
  }
  while (j < n) {
    ops.push({ type: "insert", line: after[j]!, oldLine: i + 1, newLine: j + 1 });
    j += 1;
  }

  const changeIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx]!.type !== "equal") changeIndices.push(idx);
  }
  if (changeIndices.length === 0) return undefined;

  const hunks: string[] = [];
  let groupStart = 0;
  while (groupStart < changeIndices.length) {
    let groupEnd = groupStart;
    while (
      groupEnd + 1 < changeIndices.length &&
      changeIndices[groupEnd + 1]! - changeIndices[groupEnd]! <= contextLines * 2 + 1
    ) {
      groupEnd += 1;
    }
    const startIdx = Math.max(0, changeIndices[groupStart]! - contextLines);
    const endIdx = Math.min(ops.length - 1, changeIndices[groupEnd]! + contextLines);
    const slice = ops.slice(startIdx, endIdx + 1);
    const oldStart = slice[0]!.oldLine;
    const newStart = slice[0]!.newLine;
    let oldCount = 0;
    let newCount = 0;
    const lines: string[] = [];
    for (const op of slice) {
      if (op.type === "equal") {
        oldCount += 1;
        newCount += 1;
        lines.push(` ${op.line}`);
      } else if (op.type === "delete") {
        oldCount += 1;
        lines.push(`-${op.line}`);
      } else {
        newCount += 1;
        lines.push(`+${op.line}`);
      }
    }
    hunks.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@\n${lines.join("\n")}`);
    groupStart = groupEnd + 1;
  }
  return hunks.join("\n");
}

export function renderInstructionUpdate(
  previous: readonly InstructionFile[],
  current: readonly InstructionFile[],
  options?: { collapseAllRemoved?: boolean; forceFullReplacement?: boolean },
): string | undefined {
  if (options?.collapseAllRemoved !== false && previous.length > 0 && current.length === 0) {
    return "Previously loaded instructions no longer apply.";
  }
  const prevMap = new Map<string, InstructionFile>();
  for (const file of previous) {
    prevMap.set(logicalPathKey(file.path), file);
  }
  const currMap = new Map<string, InstructionFile>();
  for (const file of current) {
    currMap.set(logicalPathKey(file.path), file);
  }

  const parts: string[] = [];
  for (const [key, prev] of prevMap) {
    if (!currMap.has(key)) {
      parts.push(`The instructions from ${prev.path} no longer apply.`);
    }
  }
  for (const [key, curr] of currMap) {
    const prev = prevMap.get(key);
    if (prev === undefined) {
      parts.push(`New instructions apply from:\n${renderInstructionBlock(curr)}`);
    } else if (prev.content !== curr.content) {
      const replacement = `The instructions changed:\n${renderInstructionBlock(curr)}`;
      if (options?.forceFullReplacement === true) {
        parts.push(replacement);
        continue;
      }
      const patch = createUnifiedDiff(prev.content, curr.content, 3);
      if (patch !== undefined) {
        const diffBlock = [
          `The instructions from ${curr.path} changed. Here's the diff:`,
          "```diff",
          patch,
          "```",
        ].join("\n");
        parts.push(diffBlock.length < replacement.length ? diffBlock : replacement);
      } else {
        parts.push(replacement);
      }
    }
  }

  return parts.length === 0 ? undefined : parts.join("\n\n");
}
