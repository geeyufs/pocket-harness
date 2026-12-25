import * as fs from "node:fs";
import * as path from "node:path";
import { abortError, throwIfAborted } from "../../abort.js";
import { writeDebugLog } from "../../debugLog.js";
import { compilePathGlob, extractGlobDirectoryPrefix, walkGitIgnoredFiles, type GitIgnoreWalkState } from "../../gitignore.js";
import type { ToolContext, ToolContent, ToolDescriptor, ToolResult } from "../../types.js";
import type { Workspace } from "../../workspace.js";
import { readTurnFileState, sameTurnFileState, validateTurnFilePath, type TurnFileCheckpoint, type TurnFileState } from "../../turnFiles.js";
import { applyStringReplacements, booleanArg, decodeTextBuffer, DEFAULT_SEARCH_TIME_BUDGET_MS, errorMessage, findEditPositions, integerArg, locationsFor, makeConversionAcpNote, makeDiffContent, MAX_ACP_TEXT_CHARS, MAX_EDIT_FILE_BYTES, normalizeReplacementLineEndings, requiredString, stringArg, textContent, ToolInputError, truncateMiddle } from "../common.js";
import { readExistingSnapshotIfPresent } from "../read/common.js";
import { createGitRevisionRepoResolver, readGitRevisionTextFile } from "../git/exec.js";
import { buildBatchResult, commitPendingWrites, type PendingFileWrite, readExistingTextFile, renameWithWindowsRetry, writeTextFileAtomic } from "./atomic.js";
import { formatEditNotFoundHint } from "./hint.js";

export interface PreparedEdit {
  result: ToolResult;
  commit: () => Promise<void>;
  descriptor?: ToolDescriptor;
  preview?: ToolContent[];
  paths?: readonly string[];
}

const TURN_FILE_SCOPE = "Covers this session's built-in file mutations within workspace roots, including restores. Checkpoints hold up to 200 paths, 8 MiB per file, and 32 MiB per turn.";

function turnFileText(state: TurnFileState): string | null {
  if (state === null) return "";
  const bytes = Buffer.from(state.bytes, "base64");
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

export async function prepareTurnFileTool(
  name: "diff_turn" | "restore_turn",
  args: Record<string, unknown>,
  context: ToolContext,
  load: (id: string | undefined) => Promise<TurnFileCheckpoint | undefined>,
): Promise<PreparedEdit> {
  const { workspace, signal } = context;
  const turnId = stringArg(args, "turn_id", { optional: true });
  const inputPath = stringArg(args, "path", { optional: true });
  const offset = name === "diff_turn" ? integerArg(args, "offset", { optional: true, min: 0, max: Number.MAX_SAFE_INTEGER }) : undefined;
  if (offset !== undefined && inputPath === undefined) throw new ToolInputError("offset requires path.");
  const selectedPath = inputPath === undefined ? undefined : workspace.resolve(inputPath, name === "restore_turn" ? "write" : "read");
  const checkpoint = await load(turnId);
  throwIfAborted(signal);
  if (checkpoint !== undefined && path.relative(checkpoint.cwd, workspace.cwd) !== "") {
    throw new ToolInputError("This checkpoint belongs to a different working directory.");
  }
  if (checkpoint === undefined && turnId !== undefined) throw new ToolInputError("Turn file checkpoint not found.");
  const restore = name === "restore_turn";
  const descriptor: ToolDescriptor = {
    name,
    kind: restore ? "edit" : "read",
    title: restore ? "Restore turn files" : "Compare turn files",
    rawInput: { turn_id: checkpoint?.id, ...(selectedPath === undefined ? {} : { path: selectedPath }), ...(offset === undefined ? {} : { offset }) },
    requiresPermission: false,
  };
  const noMutation = (output: string, acpContent?: ToolContent[]): PreparedEdit => ({
    descriptor,
    result: { output, isError: false, ...(acpContent === undefined ? {} : { acpContent }) },
    async commit() {},
  });
  if (checkpoint === undefined) return noMutation(`No previous turn file checkpoint. ${TURN_FILE_SCOPE}`);

  const files = checkpoint.files.filter((file) => selectedPath === undefined || path.relative(selectedPath, file.path) === "");
  const incomplete = checkpoint.incomplete || checkpoint.files.some((file) =>
    file.issue !== undefined || file.before === undefined || file.after === undefined);
  const header = [`Turn ${checkpoint.id}`, TURN_FILE_SCOPE];
  if (incomplete) header.push("This checkpoint is incomplete and cannot be restored.");
  if (!restore) {
    const lines = [...header];
    const diffs: ToolContent[] = [];
    let previewChars = 0;
    for (const file of files) {
      const display = JSON.stringify(workspace.display(file.path));
      if (file.issue !== undefined || file.before === undefined || file.after === undefined) {
        lines.push(`- ${display}: unavailable (${file.issue ?? "capture did not complete"})`);
        continue;
      }
      try {
        validateTurnFilePath(workspace, file.path);
      } catch {
        lines.push(`- ${display}: unavailable (path is outside checkpoint scope or now resolves elsewhere)`);
        continue;
      }
      lines.push(`- ${display}: ${file.before === null ? "created" : file.after === null ? "deleted" : "modified"}`);
      const before = turnFileText(file.before);
      const after = turnFileText(file.after);
      if (before === null || after === null) {
        lines.push("  Binary or non-UTF-8 content.");
        continue;
      }
      if (offset === undefined && previewChars + before.length + after.length <= 120_000) {
        diffs.push(...makeDiffContent(file.path, file.before === null ? null : before, after));
        previewChars += before.length + after.length;
      }
      if (selectedPath !== undefined || files.length === 1) {
        let start = 0;
        if (offset === undefined) {
          while (start < Math.min(before.length, after.length) && before[start] === after[start]) start++;
          start = start === 0 ? 0 : before.lastIndexOf("\n", start - 1) + 1;
        } else {
          start = offset;
        }
        if (before !== after && start < Math.max(before.length, after.length)) {
          const end = start + 4_000;
          lines.push(
            `  Before (offset ${start}):\n${before.slice(start, end)}`,
            `  After (offset ${start}):\n${after.slice(start, end)}`,
          );
          if (end < Math.max(before.length, after.length)) {
            lines.push(`  next_offset: ${end}. Pass path and offset to continue.`);
          }
        } else if (offset !== undefined) {
          lines.push("  No changed text at this offset.");
        }
      }
    }
    if (files.length === 0) lines.push("No recorded file changes match.");
    if (selectedPath === undefined && files.length > 1) lines.push("Pass path to see the before and after text for one file.");
    const output = truncateMiddle(lines.join("\n"), MAX_ACP_TEXT_CHARS);
    return noMutation(output, [...textContent(output), ...diffs]);
  }

  if (incomplete) throw new ToolInputError(`Turn ${checkpoint.id} is incomplete. Use diff_turn to inspect it.`);
  const pending: PendingFileWrite[] = [];
  const expected = new Map<string, TurnFileState>();
  for (const file of files) {
    throwIfAborted(signal);
    const before = file.before!;
    const after = file.after!;
    const current = await readTurnFileState(workspace, file.path);
    if (sameTurnFileState(current, before)) continue;
    if (!sameTurnFileState(current, after)) {
      throw new ToolInputError(`Restore conflict: ${JSON.stringify(workspace.display(file.path))} changed after this turn.`);
    }
    expected.set(file.path, current);
    pending.push({
      filePath: file.path,
      original: "",
      originalBytes: after === null ? undefined : Buffer.from(after.bytes, "base64"),
      existed: after !== null,
      deleted: before === null,
      text: "",
      bytes: before === null ? undefined : Buffer.from(before.bytes, "base64"),
      mode: before !== null && process.platform !== "win32" ? before.mode : undefined,
      replacements: 0,
    });
  }
  if (pending.length === 0) return noMutation(`Turn ${checkpoint.id} has no recorded changes left to restore.`);
  const paths = pending.map((file) => file.filePath);
  const list = pending.map((file) =>
    `- ${file.deleted ? "Delete" : file.existed ? "Replace" : "Recreate"} ${JSON.stringify(workspace.display(file.filePath))}`);
  const preview = [...header, "", "Apply these changes?", ...list].join("\n");
  if (preview.length > MAX_DELETE_PREVIEW_CHARS) throw new ToolInputError("The restore list is too long to confirm. Pass path to restore one file.");
  descriptor.title = `Restore ${paths.length} file(s) from turn ${checkpoint.id}`;
  descriptor.locations = paths.flatMap(locationsFor);
  descriptor.rawInput = { turn_id: checkpoint.id, paths };
  descriptor.requiresPermission = true;
  descriptor.explicitApproval = true;
  return {
    descriptor,
    paths,
    preview: textContent(preview),
    result: { output: `Restored ${paths.length} file(s) from turn ${checkpoint.id}.`, isError: false, rawOutput: { paths } },
    async commit() {
      for (const [filePath, state] of expected) {
        throwIfAborted(signal);
        if (!sameTurnFileState(await readTurnFileState(workspace, filePath), state)) {
          throw new Error(`Restore conflict: ${JSON.stringify(workspace.display(filePath))} changed while awaiting confirmation.`);
        }
      }
      await commitPendingWrites(pending, signal, (filePath) => validateTurnFilePath(workspace, filePath));
    },
  };
}

export function preparedEdit(context: ToolContext, paths: string[], write: () => Promise<void>, result: ToolResult): PreparedEdit {
  return {
    result,
    paths,
    async commit() {
      throwIfAborted(context.signal);
      for (const target of paths) {
        if (context.workspace.resolve(target, "write") !== target) {
          throw new Error(`Edit target changed after preview: ${target}`);
        }
      }
      await write();
    },
  };
}

export async function toolWriteFile(args: Record<string, unknown>, context: ToolContext): Promise<PreparedEdit> {
  const inputPath = requiredString(args, "path");
  const content = requiredString(args, "content");
  const filePath = context.workspace.resolve(inputPath, "write");
  const display = context.workspace.display(filePath);
  throwIfAborted(context.signal);
  const existingStat = await fs.promises.stat(filePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (existingStat?.isDirectory()) throw new Error(`${display} is a directory.`);
  const snapshot = existingStat === null ? null : await readExistingSnapshotIfPresent(filePath);
  const oldText = snapshot?.text ?? null;
  const expectedOriginal = existingStat === null ? null : snapshot?.bytes;
  const expectedStat =
    existingStat !== null && snapshot === null
      ? { size: existingStat.size, mtimeMs: existingStat.mtimeMs }
      : undefined;
  const bytes = Buffer.byteLength(content, "utf8");
  const diffContent = makeDiffContent(filePath, oldText, content, existingStat !== null && oldText === null);
  const result: ToolResult = {
    output: `Wrote ${bytes} bytes to ${display}.`,
    isError: false,
    rawOutput: { path: filePath, bytes },
    acpContent: diffContent,
  };
  return preparedEdit(context, [filePath], () => writeTextFileAtomic(
    filePath,
    content,
    existingStat !== null,
    context.signal,
    expectedOriginal,
    expectedStat,
  ), result);
}

const MAX_DELETE_MATCHES = 100;

const MAX_DELETE_PREVIEW_CHARS = 12_000;

function resolveOperationPath(workspace: Workspace, input: string, mode: "read" | "write"): string {
  const literal = path.resolve(workspace.cwd, input);
  if (process.platform === "win32" && literal.slice(path.parse(literal).root.length).includes(":")) {
    throw new ToolInputError("Alternate data streams are unsupported by file operations.");
  }
  const resolved = workspace.resolve(input, mode);
  if (fs.lstatSync(literal, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new ToolInputError(`Expected a regular file, found a symbolic link: ${input}`);
  }
  return resolved;
}

export function describeFileOperation(
  name: "delete_file" | "move_file" | "copy_file",
  args: Record<string, unknown>,
  workspace: Workspace,
): ToolDescriptor {
  if (name === "delete_file") {
    const input = stringArg(args, "path", { optional: true });
    const pattern = stringArg(args, "pattern", { optional: true });
    if ((input === undefined) === (pattern === undefined)) {
      throw new ToolInputError('Supply exactly one of "path" or "pattern".');
    }
    if (pattern !== undefined) {
      const normalized = pattern.replace(/\\/gu, "/");
      if (!pattern.trim() || pattern.includes("\0") || normalized.startsWith("/") ||
          /^[a-z]:/iu.test(normalized) || normalized.split("/").includes("..")) {
        throw new ToolInputError("Delete pattern must be a non-empty workspace-relative glob without parent traversal.");
      }
      return {
        name, kind: "edit", title: "Delete files matching glob",
        rawInput: { pattern }, requiresPermission: true, explicitApproval: true,
      };
    }
    const target = resolveOperationPath(workspace, input!, "write");
    return {
      name, kind: "edit", title: `Delete ${JSON.stringify(workspace.display(target))}`,
      rawInput: { path: target }, locations: locationsFor(target), requiresPermission: true,
    };
  }

  const source = resolveOperationPath(workspace, requiredString(args, "source"), name === "move_file" ? "write" : "read");
  const destination = resolveOperationPath(workspace, requiredString(args, "destination"), "write");
  const overwrite = booleanArg(args, "overwrite") ?? false;
  const verb = name === "move_file" ? "Move" : "Copy";
  return {
    name, kind: "edit",
    title: `${verb} ${JSON.stringify(workspace.display(source))} to ${JSON.stringify(workspace.display(destination))}${overwrite ? " (replace if present)" : ""}`,
    rawInput: { source, destination, overwrite },
    locations: [...locationsFor(source), ...locationsFor(destination)],
    requiresPermission: true,
  };
}

function regularFileStat(filePath: string): fs.BigIntStats | undefined {
  const stat = fs.lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
  if (stat !== undefined && !stat.isFile()) {
    throw new ToolInputError(`Expected a regular file: ${filePath}`);
  }
  return stat;
}

function requireRegularFile(filePath: string): fs.BigIntStats {
  const stat = regularFileStat(filePath);
  if (stat === undefined) throw new ToolInputError(`File does not exist: ${filePath}`);
  return stat;
}

function sameFileIdentity(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function verifyFileOperationTarget(
  workspace: Workspace,
  filePath: string,
  expected: fs.BigIntStats | undefined,
  mode: "read" | "write" = "write",
): void {
  const resolved = resolveOperationPath(workspace, filePath, mode);
  const current = regularFileStat(resolved);
  if (path.relative(filePath, resolved) !== "" || (expected === undefined ? current !== undefined :
    current === undefined || !sameFileIdentity(expected, current) || expected.size !== current.size ||
    expected.mtimeNs !== current.mtimeNs || expected.mode !== current.mode)) {
    throw new Error(`File changed after preview: ${filePath}`);
  }
}

function deleteGlobStart(workspace: Workspace, pattern: string): string | undefined {
  const prefix = extractGlobDirectoryPrefix(pattern);
  let candidate = workspace.cwd;
  for (const part of prefix?.split("/") ?? []) {
    if (part.toLowerCase() === ".git") return undefined;
    candidate = path.join(candidate, part);
    // Match the walker, which skips symbolic-link directories.
    if (!fs.lstatSync(candidate, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  }
  const resolved = workspace.resolve(candidate, "write");
  return path.relative(candidate, resolved) === "" ? resolved : undefined;
}

export async function prepareFileDeletion(args: Record<string, unknown>, context: ToolContext): Promise<PreparedEdit> {
  const { workspace, signal } = context;
  const descriptor = describeFileOperation("delete_file", args, workspace);
  const { path: literal, pattern } = descriptor.rawInput as { path?: string; pattern?: string };
  const files: Array<{ path: string; stat: fs.BigIntStats }> = [];
  const start = pattern === undefined ? undefined : deleteGlobStart(workspace, pattern);
  if (literal !== undefined) {
    files.push({ path: literal, stat: requireRegularFile(literal) });
  } else if (pattern !== undefined && start !== undefined) {
    const matcher = compilePathGlob(pattern);
    const state: GitIgnoreWalkState = { truncated: false };
    for await (const entry of walkGitIgnoredFiles(start, {
      root: workspace.cwd,
      fileFilter: (entry) => !entry.relativePath.split("/").some((part) => part.toLowerCase() === ".git") &&
        matcher.test(entry.relativePath),
      maxFiles: MAX_DELETE_MATCHES,
      deadlineMs: performance.now() + DEFAULT_SEARCH_TIME_BUDGET_MS,
      signal,
      state,
    })) {
      const resolved = resolveOperationPath(workspace, entry.absolutePath, "write");
      if (path.relative(resolved, entry.absolutePath) !== "" || !workspace.contains(resolved)) {
        throw new Error(`Glob target changed during traversal: ${entry.absolutePath}`);
      }
      files.push({ path: resolved, stat: requireRegularFile(resolved) });
    }
    throwIfAborted(signal);
    if (state.unreadableDirs) {
      throw new ToolInputError("Could not enumerate a complete delete list because directories or ignore rules could not be read.");
    }
    if (state.timedOut) {
      throw new ToolInputError("Timed out while enumerating the delete list. Use a narrower pattern or a literal path.");
    }
    if (state.truncated) {
      throw new ToolInputError(`Could not enumerate a complete delete list (maximum ${MAX_DELETE_MATCHES} files). Use a narrower pattern or a literal path.`);
    }
  }

  const paths = files.map((file) => file.path);
  const list = paths.map((filePath) => JSON.stringify(workspace.display(filePath))).join("\n");
  const preview = pattern === undefined ? undefined : `Permanently delete these ${paths.length} files?\n\n${list}`;
  if (preview !== undefined && preview.length > MAX_DELETE_PREVIEW_CHARS) {
    throw new ToolInputError("Delete list is too long to preview. Use a narrower pattern.");
  }
  if (pattern !== undefined) {
    descriptor.title = `Delete ${paths.length} file(s) matching ${JSON.stringify(pattern)}`;
    descriptor.rawInput = { pattern, paths };
    descriptor.locations = paths.flatMap(locationsFor);
    descriptor.requiresPermission = paths.length > 0;
    descriptor.explicitApproval = paths.length > 0;
  }
  return {
    descriptor,
    paths,
    ...(descriptor.explicitApproval && preview !== undefined ? { preview: textContent(preview) } : {}),
    result: {
      output: paths.length === 0 ? "No files matched. Nothing deleted." : `Deleted ${paths.length} file(s).\n${list}`,
      isError: false,
      rawOutput: { paths },
    },
    async commit() {
      throwIfAborted(signal);
      for (const file of files) verifyFileOperationTarget(workspace, file.path, file.stat);
      let deleted = 0;
      for (const file of files) {
        try {
          throwIfAborted(signal);
          verifyFileOperationTarget(workspace, file.path, file.stat);
          await fs.promises.unlink(file.path);
          deleted++;
        } catch (error) {
          if (deleted === 0) throw error;
          const message = `Deleted ${deleted} of ${paths.length} approved files. Stopped at ${JSON.stringify(file.path)}: ${errorMessage(error)}`;
          if (signal.aborted) throw abortError(message);
          throw new Error(message);
        }
      }
    },
  };
}

function hardLinkUnavailable(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EXDEV" || code === "EPERM" || code === "ENOTSUP" ||
    code === "EOPNOTSUPP" || code === "ENOSYS" || code === "EINVAL";
}

export async function prepareFileTransfer(
  name: "move_file" | "copy_file",
  args: Record<string, unknown>,
  context: ToolContext,
): Promise<PreparedEdit> {
  const { workspace, signal } = context;
  const descriptor = describeFileOperation(name, args, workspace);
  const { source, destination, overwrite } = descriptor.rawInput as {
    source: string; destination: string; overwrite: boolean;
  };
  const move = name === "move_file";
  const sourceMode = move ? "write" : "read";
  const originalSource = requireRegularFile(source);
  const originalDestination = regularFileStat(destination);
  if (path.relative(source, destination) === "" ||
      (originalDestination !== undefined && sameFileIdentity(originalSource, originalDestination))) {
    throw new ToolInputError("Source and destination refer to the same file.");
  }
  if (originalDestination !== undefined && !overwrite) {
    throw new ToolInputError("Destination already exists. Supply overwrite: true to replace it.");
  }

  const verifySource = (): void => verifyFileOperationTarget(workspace, source, originalSource, sourceMode);
  const verifyTransfer = async (): Promise<void> => {
    throwIfAborted(signal);
    verifySource();
    verifyFileOperationTarget(workspace, destination, originalDestination);
  };
  const removeSource = async (): Promise<void> => {
    try {
      verifySource();
      await fs.promises.unlink(source);
    } catch (error) {
      throw new Error(`Placed file at ${destination}, but could not remove the source ${source}: ${errorMessage(error)}`);
    }
  };
  const publish = async (from: string, staged: boolean): Promise<void> => {
    if (overwrite) {
      await renameWithWindowsRetry(from, destination, { verifyBeforeFirstAttempt: true, verifyUnchanged: verifyTransfer, signal });
      return;
    }
    await verifyTransfer();
    try {
      await fs.promises.link(from, destination);
    } catch (error) {
      if (!staged || !hardLinkUnavailable(error)) throw error;
      await verifyTransfer();
      await fs.promises.copyFile(from, destination, fs.constants.COPYFILE_EXCL);
    }
  };
  const result: ToolResult = {
    output: `${move ? "Moved" : "Copied"} ${JSON.stringify(workspace.display(source))} to ${JSON.stringify(workspace.display(destination))}.`,
    isError: false,
    rawOutput: { source, destination, replaced: originalDestination !== undefined },
  };
  return {
    descriptor,
    paths: move ? [source, destination] : [destination],
    result,
    async commit() {
      await verifyTransfer();
      const directory = path.dirname(destination);
      await fs.promises.mkdir(directory, { recursive: true });
      if (move) {
        try {
          await publish(source, false);
          if (!overwrite) await removeSource();
          return;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EXDEV" && (overwrite || !hardLinkUnavailable(error))) throw error;
        }
      }

      const stagingDir = await fs.promises.mkdtemp(path.join(directory, ".pocket-harness-"));
      const staged = path.join(stagingDir, "file");
      try {
        await verifyTransfer();
        await fs.promises.copyFile(source, staged, fs.constants.COPYFILE_EXCL);
        await publish(staged, true);
        if (move) await removeSource();
      } finally {
        await fs.promises.unlink(staged).catch(() => {});
        await fs.promises.rmdir(stagingDir).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return;
          const warning = `Could not remove staging directory ${JSON.stringify(stagingDir)} (${error.code ?? "unknown error"}).`;
          result.output += `\n${warning}`;
          if (context.config.debug) writeDebugLog(context.config.dataDir, warning, name);
        });
      }
    },
  };
}

export async function toolEditFile(args: Record<string, unknown>, context: ToolContext): Promise<PreparedEdit> {
  const inputPath = requiredString(args, "path");
  const oldString = requiredString(args, "old_string");
  const newString = requiredString(args, "new_string");
  const replaceAll = booleanArg(args, "replace_all") ?? false;
  if (oldString.length === 0) throw new Error("Argument \"old_string\" cannot be empty.");
  if (oldString === newString) throw new Error("old_string and new_string are identical; nothing to change.");
  const filePath = context.workspace.resolve(inputPath, "write");
  const display = context.workspace.display(filePath);
  throwIfAborted(context.signal);
  const fileStat = await fs.promises.stat(filePath);
  if (fileStat.size > MAX_EDIT_FILE_BYTES) {
    throw new Error(
      `${display} is too large to edit (${fileStat.size} bytes, limit ${MAX_EDIT_FILE_BYTES}).`,
    );
  }
  const buffer = await fs.promises.readFile(filePath);
  const { text: oldText, convertedFrom } = decodeTextBuffer(buffer, display);
  const { matchedOldString, positions } = findEditPositions(oldText, oldString);
  const effectiveNewString = normalizeReplacementLineEndings(oldText, matchedOldString, newString);
  if (positions.length === 0) {
    const hint = formatEditNotFoundHint(oldText, oldString);
    throw new Error(
      hint === undefined
        ? `old_string was not found in ${display}.`
        : `old_string was not found in ${display}. ${hint}`,
    );
  }
  if (positions.length > 1 && !replaceAll) {
    throw new Error(
      `old_string matched ${positions.length} times in ${display}. Include more context or set replace_all to true.`,
    );
  }
  const newText = applyStringReplacements(oldText, matchedOldString, newString, effectiveNewString, positions, replaceAll);
  const replacements = replaceAll ? positions.length : 1;
  const diffContent = makeDiffContent(filePath, oldText, newText);
  const acpContent: ToolContent[] = [
    ...diffContent,
    ...(convertedFrom === undefined ? [] : [makeConversionAcpNote(display, convertedFrom)]),
  ];
  const conversionNote = convertedFrom === undefined ? "" : ` (converted from ${convertedFrom} to UTF-8)`;
  const result: ToolResult = {
    output: `Replaced ${replacements} occurrence${replacements === 1 ? "" : "s"} in ${display}${conversionNote}.`,
    isError: false,
    rawOutput: {
      path: filePath,
      replacements,
      ...(convertedFrom === undefined ? {} : { convertedFrom }),
    },
    ...(acpContent.length === 0 ? {} : { acpContent }),
  };
  return preparedEdit(context, [filePath], () => writeTextFileAtomic(filePath, newText, true, context.signal, buffer), result);
}

interface EditSpec {
  path: string;
  oldString: string;
  newString: string;
  replaceAll: boolean;
}

export function parseEditSpecs(raw: unknown): EditSpec[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 100) {
    throw new ToolInputError('Argument "edits" must contain 1 to 100 edit objects.');
  }
  return raw.map((entry, index) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw new ToolInputError(`edits[${index}] must be an object.`);
    }
    const record = entry as Record<string, unknown>;
    const filePath = requiredString(record, "path");
    if (filePath.trim().length === 0) throw new ToolInputError(`edits[${index}].path cannot be empty.`);
    const oldString = requiredString(record, "old_string");
    const newString = requiredString(record, "new_string");
    if (oldString.length === 0) throw new ToolInputError(`edits[${index}].old_string cannot be empty.`);
    if (oldString === newString) {
      throw new ToolInputError(`edits[${index}] old_string and new_string are identical.`);
    }
    const replaceAll = booleanArg(record, "replace_all") ?? false;
    return { path: filePath, oldString, newString, replaceAll };
  });
}

export async function toolEditBatch(
  args: Record<string, unknown>,
  context: ToolContext,
  options: { dryRun?: boolean; rev?: string } = {},
): Promise<PreparedEdit> {
  const dryRun = options.dryRun === true;
  const rev = options.rev;
  const edits = parseEditSpecs(args.edits);
  const resolveMode = dryRun ? "read" : "write";
  const resolvedEdits = edits.map((edit) => {
    const filePath =
      dryRun && rev !== undefined
        ? context.workspace.resolveLexical(edit.path, "read")
        : context.workspace.resolve(edit.path, resolveMode);
    return { edit, filePath, displayPath: context.workspace.display(filePath) };
  });

  const timeoutMs = Math.min(context.config.shellTimeoutMs, 60_000);
  const resolveRepoForFile =
    dryRun && rev !== undefined
      ? createGitRevisionRepoResolver(context.workspace, rev, context.signal, timeoutMs)
      : undefined;

  const pending = new Map<string, PendingFileWrite>();
  let totalReplacements = 0;
  for (let index = 0; index < resolvedEdits.length; index++) {
    const { edit, filePath, displayPath } = resolvedEdits[index]!;
    const displayTarget = rev === undefined ? displayPath : `${displayPath} @ ${rev}`;
    let file = pending.get(filePath);
    if (file === undefined) {
      const { text: original, bytes: originalBytes, convertedFrom } =
        dryRun && rev !== undefined
          ? await readGitRevisionTextFile(await resolveRepoForFile!(filePath), rev, filePath, displayPath, context.signal, timeoutMs)
          : await readExistingTextFile(filePath, displayPath);
      file = {
        filePath,
        original,
        originalBytes,
        ...(convertedFrom === undefined ? {} : { convertedFrom }),
        existed: true,
        text: original,
        deleted: false,
        replacements: 0,
      };
      pending.set(filePath, file);
    }
    const { matchedOldString, positions } = findEditPositions(file.text, edit.oldString);
    const effectiveNewString = normalizeReplacementLineEndings(file.text, matchedOldString, edit.newString);
    if (positions.length === 0) {
      const hint = formatEditNotFoundHint(file.text, edit.oldString);
      throw new Error(
        hint === undefined
          ? `Edit ${index + 1} failed: old_string was not found in ${displayTarget}.`
          : `Edit ${index + 1} failed: old_string was not found in ${displayTarget}. ${hint}`,
      );
    }
    if (positions.length > 1 && !edit.replaceAll) {
      throw new Error(
        `Edit ${index + 1} failed: old_string matched ${positions.length} times in ${displayTarget}. Include more context or set replace_all to true.`,
      );
    }
    const replacements = edit.replaceAll ? positions.length : 1;
    file.text = applyStringReplacements(
      file.text,
      matchedOldString,
      edit.newString,
      effectiveNewString,
      positions,
      edit.replaceAll,
    );
    file.replacements += replacements;
    totalReplacements += replacements;
  }
  const files = [...pending.values()];
  if (dryRun) {
    const targetLabel = rev === undefined ? "working tree" : rev;
    const result = buildBatchResult(
      context,
      files,
      [
        `Dry run passed (no files written; target: ${targetLabel}): ${totalReplacements} edit(s) across ${files.length} file(s):`,
        ...files.map(
          (file) =>
            `- ${context.workspace.display(file.filePath)}: ${file.replacements} replacement(s)${file.convertedFrom === undefined ? "" : ` (would convert from ${file.convertedFrom} to UTF-8)`}`,
        ),
      ],
      {
        dryRun: true,
        appliesCleanly: true,
        ...(rev === undefined ? {} : { rev }),
        edits: edits.length,
        replacements: totalReplacements,
        files: files.map((file) => ({
          path: file.filePath,
          replacements: file.replacements,
          ...(file.convertedFrom === undefined ? {} : { convertedFrom: file.convertedFrom }),
        })),
      },
    );
    return {
      result: {
        ...result,
        acpContent: [...textContent(result.output), ...(result.acpContent ?? [])],
      },
      async commit() {},
    };
  }
  const result = buildBatchResult(
    context,
    files,
    [
      `Applied ${totalReplacements} edit(s) across ${files.length} file(s):`,
      ...files.map(
        (file) =>
          `- ${context.workspace.display(file.filePath)}: ${file.replacements} replacement(s)${file.convertedFrom === undefined ? "" : ` (converted from ${file.convertedFrom} to UTF-8)`}`,
      ),
    ],
    {
      edits: edits.length,
      replacements: totalReplacements,
      files: files.map((file) => ({
        path: file.filePath,
        replacements: file.replacements,
        ...(file.convertedFrom === undefined ? {} : { convertedFrom: file.convertedFrom }),
      })),
    },
  );
  return preparedEdit(context, files.map((file) => file.filePath), () => commitPendingWrites(files, context.signal), result);
}
