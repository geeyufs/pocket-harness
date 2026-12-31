import * as fs from "node:fs";
import * as path from "node:path";
import * as vm from "node:vm";
import { throwIfAborted } from "../../abort.js";
import { compilePathGlob, findIgnoredAncestorPath, walkGitIgnoredFiles, type GitIgnoreWalkState } from "../../gitignore.js";
import type { ToolContext, ToolContent, ToolDescriptor, ToolResult } from "../../types.js";
import { hasWindowsAlternateDataStream, type Workspace } from "../../workspace.js";
import {
  applyStringReplacements,
  booleanArg,
  boundRawOutputText,
  decodeTextBuffer,
  DEFAULT_SEARCH_TIME_BUDGET_MS,
  detectUtf16Bom,
  errorMessage,
  findEditPositions,
  hasDisallowedBinaryControlByte,
  integerArg,
  locationsFor,
  MAX_ACP_TEXT_CHARS,
  MAX_EDIT_FILE_BYTES,
  MAX_MODEL_OUTPUT_CHARS,
  MAX_SEARCH_VISITED_FILES,
  normalizeReplacementLineEndings,
  quotedPreview,
  requiredString,
  SEARCH_FILE_TIMEOUT_MS,
  stringArg,
  textContent,
  ToolInputError,
  truncateMiddle,
  workspaceRootForPath,
} from "../common.js";
import { readRegularFileBuffer } from "../read/common.js";
import {
  includeExplicitlyTargetsNoisy,
  isMinifiedContent,
  isNoisyFileName,
} from "../search/args.js";
import { narrowWalkStartPath } from "../search/matcher.js";
import { commitPendingWrites, type PendingFileWrite } from "./atomic.js";
import { preparedEdit, type PreparedEdit } from "./ops.js";

export const DEFAULT_REPLACE_MAX_FILES = 1_000;
export const MAX_REPLACE_FILES_LIMIT = 2_000;
const MAX_REPLACE_BATCH_BYTES = 128 * 1024 * 1024;
const MAX_REPLACE_INPUT_PATHS = 50;
const MAX_PREVIEW_LISTED_FILES = 40;
const MAX_PREVIEW_SAMPLE_FILES = 5;
const MAX_PREVIEW_SAMPLE_LINE_CHARS = 160;
const TURN_CHECKPOINT_MAX_PATHS = 200;

export interface ParsedReplaceInFilesArgs {
  pattern: string;
  replacement: string;
  inputPaths: string[];
  multiPath: boolean;
  include?: string;
  exclude?: string;
  regex: boolean;
  caseSensitive: boolean;
  includeNoisy: boolean;
  includeIgnored: boolean;
  dryRun: boolean;
  maxFiles: number;
}

function findGitIgnoreRoot(startPath: string, fallbackRoot: string): string {
  let dir = startPath;
  while (true) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return fallbackRoot;
    dir = parent;
  }
}

function isGitMetadataPath(filePath: string, separator: string = path.sep): boolean {
  return filePath.split(separator).some((part) => part.toLowerCase() === ".git");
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

export function parseReplaceInFilesArgs(args: Record<string, unknown>): ParsedReplaceInFilesArgs {
  const pattern = requiredString(args, "pattern");
  if (pattern.length === 0) {
    throw new ToolInputError('Argument "pattern" cannot be empty.');
  }
  const replacement = requiredString(args, "replacement");
  const regex = booleanArg(args, "regex") ?? false;
  const caseSensitive = booleanArg(args, "case_sensitive") ?? true;
  const includeNoisy = booleanArg(args, "include_noisy") ?? false;
  const includeIgnored = booleanArg(args, "include_ignored") ?? false;
  const dryRun = booleanArg(args, "dry_run") ?? false;
  const maxFiles =
    integerArg(args, "max_files", {
      optional: true,
      min: 1,
      max: MAX_REPLACE_FILES_LIMIT,
    }) ?? DEFAULT_REPLACE_MAX_FILES;

  if (!regex && caseSensitive && pattern === replacement) {
    throw new ToolInputError('"pattern" and "replacement" are identical; nothing to change.');
  }

  const rawPath = stringArg(args, "path", { optional: true });
  const rawPaths = args.paths;
  if (rawPath !== undefined && rawPaths !== undefined) {
    throw new ToolInputError('Provide either "path" or "paths", not both.');
  }

  let inputPaths: string[];
  let multiPath = false;
  if (rawPaths !== undefined) {
    if (
      !Array.isArray(rawPaths) ||
      rawPaths.length === 0 ||
      rawPaths.length > MAX_REPLACE_INPUT_PATHS
    ) {
      throw new ToolInputError(
        `Argument "paths" must be an array of 1 to ${MAX_REPLACE_INPUT_PATHS} non-empty path strings.`,
      );
    }
    inputPaths = rawPaths.map((entry, index) => {
      if (typeof entry !== "string" || entry.trim().length === 0) {
        throw new ToolInputError(`paths[${index}] must be a non-empty string.`);
      }
      return entry;
    });
    multiPath = true;
  } else if (rawPath !== undefined) {
    if (rawPath.trim().length === 0) {
      throw new ToolInputError('Argument "path" cannot be empty.');
    }
    inputPaths = [rawPath];
  } else {
    inputPaths = ["."];
  }

  const include = stringArg(args, "include", { optional: true });
  if (include !== undefined && include.trim().length === 0) {
    throw new ToolInputError('Argument "include" cannot be empty.');
  }
  const exclude = stringArg(args, "exclude", { optional: true });
  if (exclude !== undefined && exclude.trim().length === 0) {
    throw new ToolInputError('Argument "exclude" cannot be empty.');
  }

  if (regex) {
    try {
      // Validate regex syntax eagerly.
      new RegExp(pattern, caseSensitive ? "gu" : "giu");
    } catch (error) {
      throw new ToolInputError(`Invalid regex pattern: ${errorMessage(error)}`);
    }
  }
  if (include !== undefined) {
    try {
      compilePathGlob(include);
    } catch (error) {
      throw new ToolInputError(`Invalid include glob pattern: ${errorMessage(error)}`);
    }
  }
  if (exclude !== undefined) {
    try {
      compilePathGlob(exclude);
    } catch (error) {
      throw new ToolInputError(`Invalid exclude glob pattern: ${errorMessage(error)}`);
    }
  }

  return {
    pattern,
    replacement,
    inputPaths,
    multiPath,
    ...(include === undefined ? {} : { include }),
    ...(exclude === undefined ? {} : { exclude }),
    regex,
    caseSensitive,
    includeNoisy,
    includeIgnored,
    dryRun,
    maxFiles,
  };
}

export function describeReplaceInFiles(
  args: Record<string, unknown>,
  workspace: Workspace,
): ToolDescriptor {
  const parsed = parseReplaceInFilesArgs(args);
  const resolveMode = parsed.dryRun ? "read" : "write";
  const resolvedPaths = parsed.inputPaths.map((p) => workspace.resolve(p, resolveMode));
  const targetLabel =
    resolvedPaths.length === 1
      ? workspace.display(resolvedPaths[0]!)
      : `${resolvedPaths.length} paths`;
  const verb = parsed.dryRun ? "Dry-run replace" : "Replace";
  return {
    name: "replace_in_files",
    title: `${verb} "${quotedPreview(parsed.pattern, 40)}" in ${targetLabel}`,
    kind: parsed.dryRun ? "read" : "edit",
    rawInput: {
      pattern: parsed.pattern,
      replacement: parsed.replacement,
      ...(parsed.multiPath ? { paths: resolvedPaths } : { path: resolvedPaths[0]! }),
      ...(parsed.include === undefined ? {} : { include: parsed.include }),
      ...(parsed.exclude === undefined ? {} : { exclude: parsed.exclude }),
      ...(parsed.regex ? { regex: true } : {}),
      ...(!parsed.caseSensitive ? { case_sensitive: false } : {}),
      ...(parsed.includeNoisy ? { include_noisy: true } : {}),
      ...(parsed.includeIgnored ? { include_ignored: true } : {}),
      ...(parsed.dryRun ? { dry_run: true } : {}),
      ...(parsed.maxFiles !== DEFAULT_REPLACE_MAX_FILES ? { max_files: parsed.maxFiles } : {}),
    },
    locations: resolvedPaths.flatMap((p) => locationsFor(p)),
    requiresPermission: !parsed.dryRun,
  };
}

function escapeRegExpLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function hasSymlinkComponentInPath(targetPath: string, baseDir: string): boolean {
  const rel = path.relative(baseDir, targetPath);
  if (rel === "" || rel.startsWith(`..${path.sep}`) || rel === ".." || path.isAbsolute(rel)) {
    // Check from nearest workspace-relevant parent down to targetPath.
    const parsed = path.parse(targetPath);
    let cur = parsed.root;
    for (const part of targetPath.slice(parsed.root.length).split(path.sep)) {
      if (part.length === 0) continue;
      cur = path.join(cur, part);
      const st = fs.lstatSync(cur, { throwIfNoEntry: false });
      if (st === undefined) break;
      if (st.isSymbolicLink()) return true;
    }
    return false;
  }
  let cur = baseDir;
  for (const part of rel.split(path.sep)) {
    if (part.length === 0 || part === ".") continue;
    cur = path.join(cur, part);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (st === undefined) break;
    if (st.isSymbolicLink()) return true;
  }
  return false;
}

async function assertAncestorGitIgnoresReadable(
  targetPath: string,
  ignoreRoot: string,
  isDirectory: boolean,
): Promise<void> {
  const startDir = isDirectory ? targetPath : path.dirname(targetPath);
  const filesToCheck: string[] = [];
  let cur = startDir;
  while (true) {
    filesToCheck.push(path.join(cur, ".gitignore"));
    if (path.relative(ignoreRoot, cur) === "") break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const dotGit = path.join(ignoreRoot, ".git");
  const dotGitStat = fs.lstatSync(dotGit, { throwIfNoEntry: false });
  if (dotGitStat?.isDirectory()) {
    filesToCheck.push(path.join(dotGit, "info", "exclude"));
  } else if (dotGitStat?.isFile()) {
    try {
      const pointer = (await fs.promises.readFile(dotGit, "utf8")).trim();
      const match = /^gitdir:\s*(.+)$/iu.exec(pointer);
      if (match !== null) {
        const resolvedGitDir = path.resolve(ignoreRoot, match[1]!.trim());
        filesToCheck.push(path.join(resolvedGitDir, "info", "exclude"));
      }
    } catch {
      throw new ToolInputError(
        `Could not read .git pointer in ${ignoreRoot}; aborting replace_in_files so ignored files are not modified.`,
      );
    }
  }
  for (const ignoreFile of filesToCheck) {
    try {
      await fs.promises.readFile(ignoreFile, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      throw new ToolInputError(
        `Could not read ignore rules at ${ignoreFile}; aborting replace_in_files so ignored files are not modified.`,
      );
    }
  }
}

function replaceLiteralBounded(
  oldText: string,
  needle: string,
  originalReplacement: string,
  effectiveReplacement: string,
  caseSensitive: boolean,
  maxBytes: number,
  display: string,
): { newText: string; replacements: number } {
  const wasNormalized = effectiveReplacement !== originalReplacement;
  const replacementBytes = Buffer.byteLength(effectiveReplacement, "utf8");
  let projectedBytes = Buffer.byteLength(oldText, "utf8");

  const FLUSH_LIMIT = 4_096;
  const flushed: string[] = [];
  let buf: string[] = [];
  let cursor = 0;
  let replacements = 0;

  const appendMatch = (at: number, matchLen: number): void => {
    replacements += 1;
    const splitsCrlf =
      at > cursor &&
      oldText.charCodeAt(at - 1) === 13 &&
      needle.startsWith("\n") &&
      !effectiveReplacement.startsWith("\n");
    const sliceEnd = splitsCrlf ? at - 1 : at;
    const matchEnd = at + matchLen;
    let piece = effectiveReplacement;
    if (
      wasNormalized &&
      matchEnd < oldText.length &&
      oldText.charCodeAt(matchEnd) === 10 &&
      needle.endsWith("\r") &&
      piece.endsWith("\r\n")
    ) {
      piece = piece.slice(0, -1);
    }
    const removedBytes =
      (splitsCrlf ? 1 : 0) + Buffer.byteLength(oldText.slice(at, matchEnd), "utf8");
    const addedBytes = piece === effectiveReplacement ? replacementBytes : Buffer.byteLength(piece, "utf8");
    projectedBytes += addedBytes - removedBytes;
    if (projectedBytes > maxBytes) {
      throw new Error(
        `Replacement in ${display} would exceed the ${maxBytes}-byte per-file limit. No files were written.`,
      );
    }
    if (sliceEnd > cursor) buf.push(oldText.slice(cursor, sliceEnd));
    if (piece.length > 0) buf.push(piece);
    cursor = matchEnd;
    if (buf.length >= FLUSH_LIMIT) {
      flushed.push(buf.join(""));
      buf = [];
    }
  };

  if (caseSensitive) {
    let idx = oldText.indexOf(needle);
    if (idx < 0) return { newText: oldText, replacements: 0 };
    while (idx >= 0) {
      appendMatch(idx, needle.length);
      idx = oldText.indexOf(needle, cursor);
    }
  } else {
    const re = new RegExp(escapeRegExpLiteral(needle), "giu");
    for (let m = re.exec(oldText); m !== null; m = re.exec(oldText)) {
      appendMatch(m.index, m[0].length);
    }
    if (replacements === 0) return { newText: oldText, replacements: 0 };
  }

  if (cursor < oldText.length) buf.push(oldText.slice(cursor));
  if (buf.length > 0) flushed.push(buf.join(""));
  return { newText: flushed.length === 1 ? flushed[0]! : flushed.join(""), replacements };
}

function applyReplacementToText(
  oldText: string,
  parsed: ParsedReplaceInFilesArgs,
  regexRunner: vm.Script | undefined,
  display: string,
): { newText: string; replacements: number } {
  if (!parsed.regex) {
    const crlfOnly = usesOnlyCrlf(oldText);
    let needle = parsed.pattern;
    if (crlfOnly && needle.includes("\n")) {
      const crlfNeedle = needle.replace(/\r?\n/gu, "\r\n");
      if (crlfNeedle !== needle) {
        if (!parsed.caseSensitive || oldText.indexOf(needle) < 0) {
          needle = crlfNeedle;
        }
      }
    }
    const effectiveReplacement = normalizeReplacementLineEndings(
      oldText,
      needle,
      parsed.replacement,
    );
    return replaceLiteralBounded(
      oldText,
      needle,
      parsed.replacement,
      effectiveReplacement,
      parsed.caseSensitive,
      MAX_EDIT_FILE_BYTES,
      display,
    );
  }

  const crlfOnly = usesOnlyCrlf(oldText);
  const effectiveReplacement =
    crlfOnly && parsed.replacement.includes("\n")
      ? parsed.replacement.replace(/\r?\n/gu, "\r\n")
      : parsed.replacement;

  // Regex replacement with per-file timeout guard against catastrophic backtracking.
  const sandbox = {
    text: oldText,
    pattern: parsed.pattern,
    flags: parsed.caseSensitive ? "gu" : "giu",
    replacement: effectiveReplacement,
    count: 0,
    result: "",
  };
  vm.createContext(sandbox);
  regexRunner!.runInContext(sandbox, { timeout: SEARCH_FILE_TIMEOUT_MS });
  return { newText: sandbox.result, replacements: sandbox.count };
}

function firstChangedLineSample(oldText: string, newText: string): { line: number; before: string; after: string } | undefined {
  const oldLines = oldText.replace(/\r\n/gu, "\n").split("\n");
  const newLines = newText.replace(/\r\n/gu, "\n").split("\n");
  const limit = Math.max(oldLines.length, newLines.length);
  for (let i = 0; i < limit; i++) {
    const before = oldLines[i] ?? "";
    const after = newLines[i] ?? "";
    if (before !== after) {
      const clip = (s: string) =>
        s.length <= MAX_PREVIEW_SAMPLE_LINE_CHARS
          ? s
          : `${s.slice(0, MAX_PREVIEW_SAMPLE_LINE_CHARS - 3)}...`;
      return { line: i + 1, before: clip(before), after: clip(after) };
    }
  }
  return undefined;
}

export async function toolReplaceInFiles(
  args: Record<string, unknown>,
  context: ToolContext,
): Promise<PreparedEdit> {
  const parsed = parseReplaceInFilesArgs(args);
  const { workspace, signal } = context;
  const resolveMode = parsed.dryRun ? "read" : "write";

  const includeMatcher = parsed.include === undefined ? undefined : compilePathGlob(parsed.include);
  const excludeMatcher = parsed.exclude === undefined ? undefined : compilePathGlob(parsed.exclude);
  const allowNoisyByInclude =
    parsed.includeNoisy ||
    (parsed.include !== undefined && includeExplicitlyTargetsNoisy(parsed.include));

  const regexRunner = parsed.regex
    ? new vm.Script(
        `
        const re = new RegExp(pattern, flags);
        let c = 0;
        for (let m = re.exec(text); m !== null; m = re.exec(text)) {
          c += 1;
          if (m[0].length === 0) {
            if (re.lastIndex >= text.length) break;
            const cp = text.codePointAt(re.lastIndex);
            re.lastIndex += cp !== undefined && cp > 0xffff ? 2 : 1;
          }
        }
        count = c;
        result = c === 0 ? text : text.replace(new RegExp(pattern, flags), replacement);
        `,
      )
    : undefined;

  const resolvedTargets: string[] = [];
  const seenTargets = new Set<string>();
  for (const raw of parsed.inputPaths) {
    const literalTarget = path.resolve(workspace.cwd, raw);
    if (hasWindowsAlternateDataStream(literalTarget)) {
      throw new ToolInputError("Alternate data streams are unsupported by file operations.");
    }
    if (hasSymlinkComponentInPath(literalTarget, workspace.cwd)) {
      throw new ToolInputError(`Symbolic links and junctions are unsupported: ${raw}`);
    }
    const resolved = workspace.resolve(raw, resolveMode);
    if (isGitMetadataPath(resolved)) {
      throw new ToolInputError("Cannot run replace_in_files inside .git metadata.");
    }
    const key =
      process.platform === "win32" || process.platform === "darwin"
        ? resolved.toLowerCase()
        : resolved;
    if (!seenTargets.has(key)) {
      seenTargets.add(key);
      resolvedTargets.push(resolved);
    }
  }

  const deadlineMs = performance.now() + (context.searchTimeBudgetMs ?? DEFAULT_SEARCH_TIME_BUDGET_MS);
  const maxVisitedFiles = context.searchMaxVisitedFiles ?? MAX_SEARCH_VISITED_FILES;

  const pending: PendingFileWrite[] = [];
  const dryRunSummary: Array<{ filePath: string; replacements: number; convertedFrom?: string }> = [];
  const samples: Array<{ display: string; line: number; before: string; after: string }> = [];
  const seenFiles = new Set<string>();
  let visitedFiles = 0;
  let totalRetainedBytes = 0;
  let skippedBinaryOrUnreadable = 0;
  let skippedNoisy = 0;
  let skippedIgnored = 0;
  let totalReplacements = 0;

  const inspectFile = async (filePath: string, explicitFile: boolean): Promise<void> => {
    throwIfAborted(signal);
    const key =
      process.platform === "win32" || process.platform === "darwin"
        ? filePath.toLowerCase()
        : filePath;
    if (seenFiles.has(key)) return;
    seenFiles.add(key);

    if (workspace.isPrivatePath(filePath) || isGitMetadataPath(filePath)) return;
    const lstat = await fs.promises.lstat(filePath).catch(() => undefined);
    if (lstat === undefined) {
      if (explicitFile) throw new ToolInputError(`File does not exist: ${workspace.display(filePath)}`);
      return;
    }
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      if (explicitFile) {
        throw new ToolInputError(
          `Symbolic links and non-regular files are unsupported: ${workspace.display(filePath)}`,
        );
      }
      return;
    }
    if (lstat.size > MAX_EDIT_FILE_BYTES) {
      if (explicitFile) {
        throw new Error(
          `${workspace.display(filePath)} is too large to edit (${lstat.size} bytes, limit ${MAX_EDIT_FILE_BYTES}).`,
        );
      }
      skippedBinaryOrUnreadable += 1;
      return;
    }

    const display = workspace.display(filePath);
    if (!explicitFile && !allowNoisyByInclude && isNoisyFileName(filePath)) {
      skippedNoisy += 1;
      return;
    }

    let buffer: Buffer;
    let oldText: string;
    let convertedFrom: string | undefined;
    try {
      ({ buffer } = await readRegularFileBuffer(filePath, display, MAX_EDIT_FILE_BYTES));
      if (performance.now() >= deadlineMs) {
        throw new ToolInputError(
          "Timed out while scanning files for replace_in_files. Narrow the scope with path or include. No files were written.",
        );
      }
      if (detectUtf16Bom(buffer) === undefined && hasDisallowedBinaryControlByte(buffer)) {
        throw new Error(`${display} looks like a binary file.`);
      }
      ({ text: oldText, convertedFrom } = decodeTextBuffer(buffer, display, "edit"));
    } catch (error) {
      if (error instanceof ToolInputError) throw error;
      if (explicitFile) throw error;
      skippedBinaryOrUnreadable += 1;
      return;
    }

    if (!explicitFile && !allowNoisyByInclude && isMinifiedContent(buffer)) {
      skippedNoisy += 1;
      return;
    }

    let newText: string;
    let replacements: number;
    try {
      ({ newText, replacements } = applyReplacementToText(oldText, parsed, regexRunner, display));
    } catch (error) {
      if (error instanceof Error && error.message.includes("per-file limit")) throw error;
      throw new Error(`Replacement failed in ${display}: ${errorMessage(error)}`);
    }

    if (replacements === 0 || newText === oldText) return;
    if (performance.now() >= deadlineMs) {
      throw new ToolInputError(
        "Timed out while scanning files for replace_in_files. Narrow the scope with path or include. No files were written.",
      );
    }

    const newBytes = Buffer.byteLength(newText, "utf8");
    if (newBytes > MAX_EDIT_FILE_BYTES) {
      throw new Error(
        `Replacement in ${display} would produce ${newBytes} bytes, exceeding the ${MAX_EDIT_FILE_BYTES}-byte per-file limit. No files were written.`,
      );
    }

    const matchedCount = parsed.dryRun ? dryRunSummary.length : pending.length;
    if (matchedCount >= parsed.maxFiles) {
      throw new ToolInputError(
        `Matched more than max_files (${parsed.maxFiles}) files. Narrow the scope with path/include/exclude or raise max_files (up to ${MAX_REPLACE_FILES_LIMIT}). No files were written.`,
      );
    }

    if (parsed.dryRun) {
      dryRunSummary.push({
        filePath,
        replacements,
        ...(convertedFrom === undefined ? {} : { convertedFrom }),
      });
    } else {
      totalRetainedBytes += buffer.byteLength + newBytes;
      if (totalRetainedBytes > MAX_REPLACE_BATCH_BYTES) {
        throw new Error(
          `Batch replacement exceeded the ${Math.round(MAX_REPLACE_BATCH_BYTES / (1024 * 1024))} MiB memory budget. Narrow the scope with path or include. No files were written.`,
        );
      }
      pending.push({
        filePath,
        original: oldText,
        originalBytes: buffer,
        ...(convertedFrom === undefined ? {} : { convertedFrom }),
        existed: true,
        text: newText,
        deleted: false,
        replacements,
      });
    }
    totalReplacements += replacements;

    if (samples.length < MAX_PREVIEW_SAMPLE_FILES) {
      const sample = firstChangedLineSample(oldText, newText);
      if (sample !== undefined) {
        samples.push({ display, ...sample });
      }
    }
  };

  for (const target of resolvedTargets) {
    throwIfAborted(signal);
    if (performance.now() >= deadlineMs) {
      throw new ToolInputError(
        "Timed out while scanning files for replace_in_files. Narrow the scope with path or include. No files were written.",
      );
    }
    const stat = await fs.promises.lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        throw new ToolInputError(`Path does not exist: ${workspace.display(target)}`);
      }
      throw error;
    });
    if (stat.isSymbolicLink()) {
      throw new ToolInputError(`Symbolic links are unsupported: ${workspace.display(target)}`);
    }
    if (stat.isFile()) {
      if (visitedFiles >= maxVisitedFiles) {
        throw new ToolInputError(
          `Scanned maximum file limit (${maxVisitedFiles}) without completing the search. Narrow the scope with path or include. No files were written.`,
        );
      }
      if (!parsed.includeIgnored) {
        const wsRoot = workspaceRootForPath(context, target, false);
        const ignoreRoot = findGitIgnoreRoot(path.dirname(target), wsRoot);
        await assertAncestorGitIgnoresReadable(target, ignoreRoot, false);
        const ignored = await findIgnoredAncestorPath(target, ignoreRoot);
        if (ignored !== undefined) {
          skippedIgnored += 1;
          continue;
        }
      }
      visitedFiles += 1;
      await inspectFile(target, true);
      continue;
    }
    if (!stat.isDirectory()) {
      throw new ToolInputError(`Expected a regular file or directory: ${workspace.display(target)}`);
    }

    const wsRoot = workspaceRootForPath(context, target, true);
    const ignoreRoot = findGitIgnoreRoot(target, wsRoot);
    if (!parsed.includeIgnored) {
      await assertAncestorGitIgnoresReadable(target, ignoreRoot, true);
      const ignored = await findIgnoredAncestorPath(target, ignoreRoot);
      if (ignored !== undefined) {
        skippedIgnored += 1;
        continue;
      }
    }
    const narrowed = await narrowWalkStartPath(target, parsed.include);
    if (narrowed.missing) continue;
    if (visitedFiles >= maxVisitedFiles) {
      throw new ToolInputError(
        `Scanned maximum file limit (${maxVisitedFiles}) without completing the search. Narrow the scope with path or include. No files were written.`,
      );
    }

    const walkState: GitIgnoreWalkState = { truncated: false };
    for await (const entry of walkGitIgnoredFiles(narrowed.walkPath, {
      root: ignoreRoot,
      includeIgnored: parsed.includeIgnored,
      entryTypes: "files",
      fileFilter: (item) => {
        if (workspace.isPrivatePath(item.absolutePath)) return false;
        if (isGitMetadataPath(item.relativePath, "/")) return false;
        const targetRel = path.relative(target, item.absolutePath).split(path.sep).join("/");
        if (includeMatcher !== undefined && !includeMatcher.test(targetRel)) return false;
        if (excludeMatcher !== undefined && excludeMatcher.test(targetRel)) return false;
        return true;
      },
      shouldDescend: (relativePath) => {
        const abs = path.resolve(ignoreRoot, relativePath);
        if (workspace.isPrivatePath(abs)) return false;
        if (isGitMetadataPath(relativePath, "/")) return false;
        return true;
      },
      maxFiles: Math.max(1, maxVisitedFiles - visitedFiles),
      deadlineMs,
      signal,
      state: walkState,
    })) {
      visitedFiles += 1;
      await inspectFile(entry.absolutePath, false);
    }

    throwIfAborted(signal);
    if (walkState.unreadableDirs) {
      throw new ToolInputError(
        "Could not complete replace_in_files because one or more directories or ignore files could not be read. Narrow the scope with path or include. No files were written.",
      );
    }
    if (walkState.timedOut) {
      throw new ToolInputError(
        "Timed out while scanning files for replace_in_files. Narrow the scope with path or include. No files were written.",
      );
    }
    if (walkState.truncated) {
      throw new ToolInputError(
        `Scanned maximum file limit (${maxVisitedFiles}) without completing the search. Narrow the scope with path or include. No files were written.`,
      );
    }
  }

  const descriptor = describeReplaceInFiles(args, workspace);
  const matchedEntries = parsed.dryRun ? dryRunSummary : pending;

  if (matchedEntries.length === 0) {
    const notes: string[] = [];
    if (skippedIgnored > 0) notes.push(`skipped ${skippedIgnored} git-ignored path(s)`);
    if (skippedNoisy > 0) notes.push(`skipped ${skippedNoisy} noisy/generated file(s)`);
    if (skippedBinaryOrUnreadable > 0) notes.push(`skipped ${skippedBinaryOrUnreadable} binary/unreadable file(s)`);
    const suffix = notes.length > 0 ? ` (${notes.join("; ")})` : "";
    const output = `No matches found for "${quotedPreview(parsed.pattern, 60)}" across ${visitedFiles} scanned file(s)${suffix}. No files were modified.`;
    return {
      descriptor: { ...descriptor, requiresPermission: false },
      result: {
        output,
        isError: false,
        rawOutput: {
          dryRun: parsed.dryRun,
          matchedFiles: 0,
          replacements: 0,
          visitedFiles,
          type: "text",
          text: output,
        },
      },
      async commit() {},
    };
  }

  const buildSummaryLines = (heading: string): string[] => {
    const lines = [heading];
    const shownFiles = matchedEntries.slice(0, MAX_PREVIEW_LISTED_FILES);
    for (const file of shownFiles) {
      const conv = file.convertedFrom === undefined ? "" : ` (convert from ${file.convertedFrom} to UTF-8)`;
      lines.push(`- ${workspace.display(file.filePath)}: ${file.replacements} replacement(s)${conv}`);
    }
    if (matchedEntries.length > MAX_PREVIEW_LISTED_FILES) {
      lines.push(`... (+${matchedEntries.length - MAX_PREVIEW_LISTED_FILES} more file(s))`);
    }
    if (samples.length > 0) {
      lines.push("", "Sample changes:");
      for (const s of samples) {
        lines.push(`  ${s.display}:${s.line}`);
        lines.push(`    - ${s.before}`);
        lines.push(`    + ${s.after}`);
      }
    }
    if (!parsed.dryRun && matchedEntries.length > TURN_CHECKPOINT_MAX_PATHS) {
      lines.push(
        "",
        `Note: ${matchedEntries.length} files exceed the turn undo checkpoint limit (${TURN_CHECKPOINT_MAX_PATHS} files), so restore_turn will not be able to undo the entire batch.`,
      );
    }
    const notes: string[] = [];
    if (skippedIgnored > 0) notes.push(`skipped ${skippedIgnored} git-ignored path(s)`);
    if (skippedNoisy > 0) notes.push(`skipped ${skippedNoisy} noisy/generated file(s)`);
    if (skippedBinaryOrUnreadable > 0) notes.push(`skipped ${skippedBinaryOrUnreadable} binary/unreadable file(s)`);
    if (notes.length > 0) {
      lines.push("", `Notes: ${notes.join("; ")}.`);
    }
    return lines;
  };

  if (parsed.dryRun) {
    const lines = buildSummaryLines(
      `Dry run (no files written): ${totalReplacements} replacement(s) across ${dryRunSummary.length} file(s) (scanned ${visitedFiles}):`,
    );
    const output = truncateMiddle(lines.join("\n"), MAX_MODEL_OUTPUT_CHARS);
    return {
      descriptor,
      result: {
        output,
        isError: false,
        rawOutput: {
          dryRun: true,
          matchedFiles: dryRunSummary.length,
          replacements: totalReplacements,
          visitedFiles,
          files: dryRunSummary.map((f) => ({ path: f.filePath, replacements: f.replacements })),
          type: "text",
          text: boundRawOutputText(output),
        },
        acpContent: textContent(truncateMiddle(output, MAX_ACP_TEXT_CHARS)),
      },
      async commit() {},
    };
  }

  const previewLines = buildSummaryLines(
    `Apply ${totalReplacements} replacement(s) across ${pending.length} file(s)?`,
  );
  const resultLines = buildSummaryLines(
    `Applied ${totalReplacements} replacement(s) across ${pending.length} file(s) (scanned ${visitedFiles}):`,
  );
  const output = truncateMiddle(resultLines.join("\n"), MAX_MODEL_OUTPUT_CHARS);
  const previewText = truncateMiddle(previewLines.join("\n"), MAX_ACP_TEXT_CHARS);

  const editPaths = pending.map((f) => f.filePath);
  const result: ToolResult = {
    output,
    isError: false,
    rawOutput: {
      dryRun: false,
      matchedFiles: pending.length,
      replacements: totalReplacements,
      visitedFiles,
      files: pending.map((f) => ({ path: f.filePath, replacements: f.replacements })),
      type: "text",
      text: boundRawOutputText(output),
    },
    acpContent: textContent(output),
  };

  const basePrepared = preparedEdit(
    context,
    editPaths,
    () => commitPendingWrites(pending, signal),
    result,
  );
  return {
    ...basePrepared,
    descriptor: {
      ...descriptor,
      title: `Replace "${quotedPreview(parsed.pattern, 36)}" across ${pending.length} file(s) (${totalReplacements} replacement(s))`,
      locations: editPaths.slice(0, MAX_PREVIEW_LISTED_FILES).flatMap((p) => locationsFor(p)),
    },
    preview: textContent(previewText),
  };
}
