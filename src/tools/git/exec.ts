import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { abortError, throwIfAborted } from "../../abort.js";
import { buildChildEnv } from "../../config.js";
import { findExecutableOnPath } from "../../shell.js";
import type { Workspace } from "../../workspace.js";
import { booleanArg, decodeChunk, decodeTextBuffer, DEFAULT_GIT_LOG_LIMIT, DEFAULT_READ_LINES, INSPECT_GIT_ACTIONS, type InspectGitAction, integerArg, MAX_EDIT_FILE_BYTES, MAX_GIT_DIFF_BYTES, MAX_GIT_LOG_LIMIT, MAX_READ_LINES, requiredString, STRICT_UTF8_DECODER, stringArg, ToolInputError } from "../common.js";
import { mergeChildEnv, terminateProcessTree } from "../shell/process.js";
import { getEnvCaseInsensitive, resolveRealPathOrNearestAncestor } from "../shell/script.js";

interface ParsedInspectGitArgs {
  action: InspectGitAction;
  resolvedPath?: string;
  rev?: string;
  revB?: string;
  staged: boolean;
  statOnly: boolean;
  offset: number;
  limit: number;
}

export function parseGitRevisionArg(value: string | undefined, name: string, required: boolean): string | undefined {
  if (value === undefined) {
    if (required) throw new ToolInputError(`Argument "${name}" is required for this action.`);
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new ToolInputError(`Argument "${name}" cannot be empty.`);
  }
  if (trimmed.startsWith("-")) {
    throw new ToolInputError(`Argument "${name}" must not start with "-".`);
  }
  if (/[\0\r\n:]/u.test(trimmed)) {
    throw new ToolInputError(`Argument "${name}" contains invalid characters (control characters or ":").`);
  }
  return trimmed;
}

export function parseInspectGitArgs(args: Record<string, unknown>, workspace: Workspace): ParsedInspectGitArgs {
  const rawAction = requiredString(args, "action").trim().toLowerCase();
  if (!(INSPECT_GIT_ACTIONS as readonly string[]).includes(rawAction)) {
    throw new ToolInputError(`Argument "action" must be one of: ${INSPECT_GIT_ACTIONS.join(", ")}.`);
  }
  const action = rawAction as InspectGitAction;
  const rawPath = stringArg(args, "path", { optional: true });
  const rawRev = stringArg(args, "rev", { optional: true });
  const rawRevB = stringArg(args, "rev_b", { optional: true });
  const staged = booleanArg(args, "staged") ?? false;
  const statOnly = booleanArg(args, "stat_only") ?? false;
  const offsetArg = integerArg(args, "offset", { optional: true, min: 1 });
  const limitMax = action === "log" ? MAX_GIT_LOG_LIMIT : MAX_READ_LINES;
  const limitArg = integerArg(args, "limit", { optional: true, min: 1, max: limitMax });

  let resolvedPath: string | undefined;
  if (rawPath !== undefined) {
    if (rawPath.trim().length === 0) {
      throw new ToolInputError('Argument "path" cannot be empty.');
    }
    resolvedPath = workspace.resolve(rawPath, "read");
  }

  if (action === "show") {
    if (resolvedPath === undefined) {
      throw new ToolInputError('Argument "path" is required when action is "show".');
    }
    if (rawRevB !== undefined || args.staged !== undefined || args.stat_only !== undefined) {
      throw new ToolInputError('Arguments "rev_b", "staged", and "stat_only" are only valid for action "diff".');
    }
    const rev = parseGitRevisionArg(rawRev, "rev", true)!;
    return {
      action,
      resolvedPath,
      rev,
      staged: false,
      statOnly: false,
      offset: offsetArg ?? 1,
      limit: limitArg ?? DEFAULT_READ_LINES,
    };
  }

  if (action === "diff") {
    if (offsetArg !== undefined || limitArg !== undefined) {
      throw new ToolInputError('Arguments "offset" and "limit" are not valid for action "diff".');
    }
    const rev = parseGitRevisionArg(rawRev, "rev", false);
    const revB = parseGitRevisionArg(rawRevB, "rev_b", false);
    if (staged && revB !== undefined) {
      throw new ToolInputError('Cannot combine "staged: true" with "rev_b".');
    }
    return {
      action,
      ...(resolvedPath === undefined ? {} : { resolvedPath }),
      ...(rev === undefined ? {} : { rev }),
      ...(revB === undefined ? {} : { revB }),
      staged,
      statOnly,
      offset: 1,
      limit: DEFAULT_READ_LINES,
    };
  }

  if (action === "log") {
    if (
      rawRevB !== undefined ||
      args.staged !== undefined ||
      args.stat_only !== undefined ||
      offsetArg !== undefined
    ) {
      throw new ToolInputError('Arguments "rev_b", "staged", "stat_only", and "offset" are not valid for action "log".');
    }
    const rev = parseGitRevisionArg(rawRev, "rev", false);
    return {
      action,
      ...(resolvedPath === undefined ? {} : { resolvedPath }),
      ...(rev === undefined ? {} : { rev }),
      staged: false,
      statOnly: false,
      offset: 1,
      limit: limitArg ?? DEFAULT_GIT_LOG_LIMIT,
    };
  }

  // action === "conflicts" or "status"
  if (
    rawRev !== undefined ||
    rawRevB !== undefined ||
    args.staged !== undefined ||
    args.stat_only !== undefined ||
    offsetArg !== undefined ||
    limitArg !== undefined
  ) {
    throw new ToolInputError(`Action "${action}" only accepts an optional "path" argument.`);
  }
  return {
    action,
    ...(resolvedPath === undefined ? {} : { resolvedPath }),
    staged: false,
    statOnly: false,
    offset: 1,
    limit: DEFAULT_READ_LINES,
  };
}

export function gitConfigEnv(
  entries: ReadonlyArray<readonly [string, string]>,
  baseEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  if (entries.length === 0) return {};
  const rawStart = Number.parseInt(getEnvCaseInsensitive(baseEnv, "GIT_CONFIG_COUNT") ?? "0", 10);
  const start = Number.isFinite(rawStart) && rawStart > 0 ? rawStart : 0;
  const env: NodeJS.ProcessEnv = {
    GIT_CONFIG_COUNT: String(start + entries.length),
  };
  entries.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${start + index}`] = key;
    env[`GIT_CONFIG_VALUE_${start + index}`] = value;
  });
  return env;
}

export async function runGitCommand(
  gitArgs: readonly string[],
  cwd: string,
  signal: AbortSignal,
  options: { timeoutMs?: number; maxStdoutBytes?: number; extraEnv?: NodeJS.ProcessEnv } = {},
): Promise<{ exitCode: number | null; stdout: Buffer; stderr: string; stdoutTruncated: boolean }> {
  throwIfAborted(signal);
  const timeoutMs = Math.min(Math.max(1000, options.timeoutMs ?? 30_000), 60_000);
  const maxStdoutBytes = options.maxStdoutBytes ?? MAX_GIT_DIFF_BYTES;
  let gitExecutable = "git";
  if (process.platform === "win32") {
    const resolvedGit = findExecutableOnPath("git");
    if (resolvedGit === undefined) {
      throw new Error("git was not found on PATH.");
    }
    gitExecutable = resolvedGit;
  }

  return await new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let stoppedAtLimit = false;
    let stdoutTruncated = false;
    let stdoutBytes = 0;
    const stdoutChunks: Buffer[] = [];
    let stderr = "";
    const stderrDecoder = new StringDecoder("utf8");
    let spawnError: Error | undefined;

    const child = spawn(
      gitExecutable,
      [
        "--no-optional-locks",
        "-c",
        "safe.bareRepository=explicit",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.untrackedCache=false",
        ...gitArgs,
      ],
      {
        cwd,
        env: mergeChildEnv(buildChildEnv(process.env), {
          GIT_CONFIG_PARAMETERS: undefined,
          ...options.extraEnv,
          GIT_TERMINAL_PROMPT: "0",
          GIT_PAGER: "cat",
          GIT_NO_LAZY_FETCH: "1",
        }),
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      terminateProcessTree(child.pid);
      reject(abortError());
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminateProcessTree(child.pid);
    }, timeoutMs);
    timer.unref?.();

    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stoppedAtLimit) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      const remaining = maxStdoutBytes - stdoutBytes;
      if (buf.byteLength > remaining) {
        if (remaining > 0) {
          stdoutChunks.push(buf.subarray(0, remaining));
          stdoutBytes += remaining;
        }
        stdoutTruncated = true;
        stoppedAtLimit = true;
        terminateProcessTree(child.pid);
      } else {
        stdoutChunks.push(buf);
        stdoutBytes += buf.byteLength;
      }
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += decodeChunk(stderrDecoder, chunk);
      if (stderr.length > 32_000) stderr = stderr.slice(-32_000);
    });

    child.on("error", (error) => {
      spawnError = error;
    });

    child.on("close", (code, closeSignal) => {
      if (settled) return;
      settled = true;
      cleanup();
      stderr += stderrDecoder.end();
      if (spawnError !== undefined) {
        reject(new Error(`Could not run git: ${spawnError.message}`));
        return;
      }
      if (timedOut && !stoppedAtLimit) {
        reject(new Error(`git command timed out after ${timeoutMs} ms.`));
        return;
      }
      resolve({
        exitCode: stoppedAtLimit ? 0 : (code ?? (closeSignal ? 128 : null)),
        stdout: Buffer.concat(stdoutChunks),
        stderr: stderr.trim(),
        stdoutTruncated,
      });
    });
  });
}

export function toGitRepoRelativePath(repoRoot: string, resolvedTarget: string): string {
  const realRoot = resolveRealPathOrNearestAncestor(repoRoot);
  const realTarget = resolveRealPathOrNearestAncestor(resolvedTarget);
  const normRoot = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
  const normTarget = process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
  const rel = path.relative(normRoot, normTarget);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Path ${resolvedTarget} is outside the git repository root (${realRoot}).`);
  }
  if (rel === "") return ".";
  const exactRel = path.relative(realRoot, realTarget);
  return exactRel.split(path.sep).join("/");
}

export function toGitRepoRelativePathLexical(repoRoot: string, lexicalTarget: string): string {
  const realRoot = resolveRealPathOrNearestAncestor(repoRoot);
  const resolvedTarget = path.resolve(lexicalTarget);
  const normRoot = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
  const normTarget = process.platform === "win32" ? resolvedTarget.toLowerCase() : resolvedTarget;
  const rel = path.relative(normRoot, normTarget);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Path ${lexicalTarget} is outside the git repository root (${realRoot}).`);
  }
  if (rel === "") return ".";
  const exactRel = path.relative(realRoot, resolvedTarget);
  return exactRel.split(path.sep).join("/");
}

export async function resolveGitRepoInfo(
  cwd: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<{ repoRoot: string; gitDir: string }> {
  const top = await runGitCommand(
    ["rev-parse", "--show-toplevel", "--git-dir"],
    cwd,
    signal,
    { timeoutMs },
  );
  if (top.exitCode !== 0) {
    throw new Error(top.stderr || "Current workspace is not inside a git repository.");
  }
  const parts = top.stdout
    .toString("utf8")
    .split(/\r?\n/u)
    .filter((line) => line.length > 0);
  if (parts.length < 2) {
    throw new Error("Could not determine git repository root.");
  }
  const repoRoot = path.resolve(parts[0]!);
  const gitDir = path.isAbsolute(parts[1]!) ? parts[1]! : path.resolve(cwd, parts[1]!);
  return { repoRoot, gitDir };
}

export async function verifyGitRevisionTree(
  repoRoot: string,
  rev: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<void> {
  const verified = await runGitCommand(
    ["rev-parse", "--verify", "--quiet", `${rev}^{tree}`],
    repoRoot,
    signal,
    { timeoutMs, maxStdoutBytes: 1024 },
  );
  if (verified.exitCode !== 0) {
    throw new Error(verified.stderr || `Git revision "${rev}" was not found.`);
  }
}

export interface GitTreeEntry {
  mode: string;
  type: string;
  objectId: string;
  path: string;
}

export async function lookupGitTreeEntry(
  repoRoot: string,
  rev: string,
  repoRelPath: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<GitTreeEntry | undefined> {
  const listed = await runGitCommand(
    ["--literal-pathspecs", "ls-tree", "-z", rev, "--", repoRelPath],
    repoRoot,
    signal,
    { timeoutMs, maxStdoutBytes: 64 * 1024 },
  );
  if (listed.exitCode !== 0) {
    throw new Error(listed.stderr || `Could not inspect ${repoRelPath} at revision ${rev}.`);
  }
  for (const rawEntry of splitBufferOnNul(listed.stdout)) {
    if (rawEntry.byteLength === 0) continue;
    const entryText = rawEntry.toString("utf8");
    const tabIndex = entryText.indexOf("\t");
    if (tabIndex < 0) continue;
    const entryPath = entryText.slice(tabIndex + 1);
    if (entryPath !== repoRelPath) continue;
    const meta = entryText.slice(0, tabIndex).split(" ");
    if (meta.length < 3) continue;
    return {
      mode: meta[0]!,
      type: meta[1]!,
      objectId: meta[2]!,
      path: entryPath,
    };
  }
  return undefined;
}

export async function readGitBlob(
  repoRoot: string,
  objectId: string,
  signal: AbortSignal,
  timeoutMs: number,
  maxBytes: number,
): Promise<{ bytes: Buffer; truncated: boolean }> {
  const shown = await runGitCommand(
    ["cat-file", "blob", objectId],
    repoRoot,
    signal,
    { timeoutMs, maxStdoutBytes: maxBytes + 1 },
  );
  if (shown.exitCode !== 0) {
    throw new Error(shown.stderr || `Could not read git blob ${objectId}.`);
  }
  return {
    bytes: shown.stdout,
    truncated: shown.stdoutTruncated || shown.stdout.byteLength > maxBytes,
  };
}

export async function readGitRevisionTextFile(
  repoRoot: string,
  rev: string,
  filePath: string,
  displayPath: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<{ text: string; bytes: Buffer; convertedFrom?: string }> {
  const repoRel = toGitRepoRelativePathLexical(repoRoot, filePath);
  if (repoRel === ".") {
    throw new Error("Patch target must refer to a file, not the repository root.");
  }
  const entry = await lookupGitTreeEntry(repoRoot, rev, repoRel, signal, timeoutMs);
  if (entry === undefined) {
    throw new Error(`File not found at ${rev}: ${displayPath}.`);
  }
  if (entry.type === "tree") {
    throw new Error(`${displayPath} at ${rev} is a directory, not a file.`);
  }
  if (entry.mode === "120000") {
    throw new Error(`${displayPath} at ${rev} is a symbolic link, not a regular file.`);
  }
  if (entry.type !== "blob") {
    throw new Error(`${displayPath} at ${rev} is a git ${entry.type}, not a file.`);
  }
  const { bytes, truncated } = await readGitBlob(repoRoot, entry.objectId, signal, timeoutMs, MAX_EDIT_FILE_BYTES);
  if (truncated) {
    throw new Error(
      `${displayPath} at ${rev} is too large to read for editing (limit ${MAX_EDIT_FILE_BYTES} bytes).`,
    );
  }
  const { text, convertedFrom } = decodeTextBuffer(bytes, `${displayPath} @ ${rev}`);
  return { text, bytes, ...(convertedFrom === undefined ? {} : { convertedFrom }) };
}

export function workspaceScopePathsForRepo(workspace: Workspace, repoRoot: string): string[] | undefined {
  if (workspace.allowOutsideRoots) return undefined;
  const realRepoRoot = resolveRealPathOrNearestAncestor(repoRoot);
  const normRepoRoot = process.platform === "win32" ? realRepoRoot.toLowerCase() : realRepoRoot;
  const scopePaths: string[] = [];
  for (const root of workspace.roots) {
    const realRoot = resolveRealPathOrNearestAncestor(root);
    const normRoot = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
    // If an authorized workspace root contains (or equals) the repo root, the whole repo is in scope.
    const repoFromRoot = path.relative(normRoot, normRepoRoot);
    if (
      repoFromRoot === "" ||
      (repoFromRoot !== ".." && !repoFromRoot.startsWith(`..${path.sep}`) && !path.isAbsolute(repoFromRoot))
    ) {
      return undefined;
    }
    const rootFromRepo = path.relative(normRepoRoot, normRoot);
    if (
      rootFromRepo !== ".." &&
      !rootFromRepo.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(rootFromRepo)
    ) {
      const exactRel = path.relative(realRepoRoot, realRoot).split(path.sep).join("/");
      if (!scopePaths.includes(exactRel)) scopePaths.push(exactRel);
    }
  }
  return scopePaths;
}

function splitBufferOnNul(buffer: Buffer): Buffer[] {
  const parts: Buffer[] = [];
  let start = 0;
  while (start < buffer.length) {
    const nul = buffer.indexOf(0, start);
    if (nul < 0) {
      parts.push(buffer.subarray(start));
      break;
    }
    parts.push(buffer.subarray(start, nul));
    start = nul + 1;
  }
  return parts;
}

function bufferStartsWithAsciiFilterPrefix(chunk: Buffer): boolean {
  if (chunk.length < 7) return false;
  // ASCII "filter." case-insensitively
  return (
    (chunk[0] === 0x66 || chunk[0] === 0x46) &&
    (chunk[1] === 0x69 || chunk[1] === 0x49) &&
    (chunk[2] === 0x6c || chunk[2] === 0x4c) &&
    (chunk[3] === 0x74 || chunk[3] === 0x54) &&
    (chunk[4] === 0x65 || chunk[4] === 0x45) &&
    (chunk[5] === 0x72 || chunk[5] === 0x52) &&
    chunk[6] === 0x2e
  );
}

export async function disableGitFilterOverrides(
  repoRoot: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<Array<readonly [string, string]>> {
  const res = await runGitCommand(
    ["config", "--null", "--list", "--name-only"],
    repoRoot,
    signal,
    { timeoutMs, maxStdoutBytes: 512_000 },
  );
  if (res.stdoutTruncated) {
    throw new Error("Git filter configuration is too large to safely disable for a read-only diff.");
  }
  if (res.exitCode !== 0) {
    throw new Error(res.stderr || "Could not read Git configuration to disable filters for a read-only diff.");
  }
  const keys = new Set<string>();
  for (const rawKey of splitBufferOnNul(res.stdout)) {
    if (!bufferStartsWithAsciiFilterPrefix(rawKey)) continue;
    let key: string;
    try {
      key = STRICT_UTF8_DECODER.decode(rawKey);
    } catch {
      throw new Error(
        "Git filter configuration contains non-UTF-8 bytes and cannot be safely disabled for a read-only diff.",
      );
    }
    if (/^filter\.[\s\S]*\.(clean|process|required)$/iu.test(key)) {
      keys.add(key);
    }
  }
  const overrides: Array<readonly [string, string]> = [];
  for (const key of keys) {
    if (key.toLowerCase().endsWith(".required")) {
      overrides.push([key, "false"]);
    } else {
      overrides.push([key, ""]);
    }
  }
  return overrides;
}

export function detectGitInProgressOperations(gitDir: string): string[] {
  const ops: string[] = [];
  if (fs.existsSync(path.join(gitDir, "MERGE_HEAD"))) ops.push("merge");
  if (fs.existsSync(path.join(gitDir, "rebase-merge"))) {
    ops.push("rebase");
  } else if (fs.existsSync(path.join(gitDir, "rebase-apply"))) {
    if (fs.existsSync(path.join(gitDir, "rebase-apply", "applying"))) {
      ops.push("am");
    } else {
      ops.push("rebase");
    }
  }
  if (fs.existsSync(path.join(gitDir, "CHERRY_PICK_HEAD"))) ops.push("cherry-pick");
  if (fs.existsSync(path.join(gitDir, "REVERT_HEAD"))) ops.push("revert");
  return ops;
}

export function nearestExistingDir(target: string): string {
  let current = path.resolve(target);
  while (true) {
    try {
      const stat = fs.statSync(current);
      return stat.isDirectory() ? current : path.dirname(current);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return current;
      current = parent;
    }
  }
}

export function nearestNonSymlinkExistingDir(workspace: Workspace, target: string): string {
  const resolved = path.resolve(target);
  const normTarget = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  let bestRoot: string | undefined;
  for (const root of workspace.roots) {
    const normRoot = process.platform === "win32" ? root.toLowerCase() : root;
    const rel = path.relative(normRoot, normTarget);
    if (rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))) {
      if (bestRoot === undefined || root.length > bestRoot.length) {
        bestRoot = root;
      }
    }
  }
  if (bestRoot === undefined) {
    return nearestExistingDir(resolved);
  }
  const targetDir = path.dirname(resolved);
  const relDir = path.relative(bestRoot, targetDir);
  if (relDir === "" || relDir === ".." || relDir.startsWith(`..${path.sep}`) || path.isAbsolute(relDir)) {
    return bestRoot;
  }
  let current = bestRoot;
  for (const part of relDir.split(path.sep)) {
    if (part.length === 0 || part === ".") continue;
    const next = path.join(current, part);
    const stat = fs.lstatSync(next, { throwIfNoEntry: false });
    if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) {
      break;
    }
    current = next;
  }
  return current;
}

export function createGitRevisionRepoResolver(
  workspace: Workspace,
  rev: string,
  signal: AbortSignal,
  timeoutMs: number,
): (filePath: string) => Promise<string> {
  const repoByLookupDir = new Map<string, string>();
  const verifiedRepos = new Set<string>();
  return async (filePath: string): Promise<string> => {
    const lookupDir = nearestNonSymlinkExistingDir(workspace, filePath);
    let repoRoot = repoByLookupDir.get(lookupDir);
    if (repoRoot === undefined) {
      const repoInfo = await resolveGitRepoInfo(lookupDir, signal, timeoutMs);
      repoRoot = repoInfo.repoRoot;
      repoByLookupDir.set(lookupDir, repoRoot);
    }
    if (!verifiedRepos.has(repoRoot)) {
      await verifyGitRevisionTree(repoRoot, rev, signal, timeoutMs);
      verifiedRepos.add(repoRoot);
    }
    return repoRoot;
  };
}

interface ConflictHunk {
  index: number;
  startLine: number;
  endLine: number;
  lines: string[];
}

export function extractConflictHunks(text: string): ConflictHunk[] {
  const lines = text.replace(/\r\n/gu, "\n").split("\n");
  const hunks: ConflictHunk[] = [];
  let startIndex = -1;
  let markerLen = 0;
  let sawSeparator = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (startIndex < 0) {
      const openMatch = /^(<{2,})(?:\s|$)/u.exec(line);
      if (openMatch !== null) {
        startIndex = i;
        markerLen = openMatch[1]!.length;
        sawSeparator = false;
      }
    } else if (!sawSeparator && line === "=".repeat(markerLen)) {
      sawSeparator = true;
    } else if (
      sawSeparator &&
      line.startsWith(">".repeat(markerLen)) &&
      (line.length === markerLen || /\s/u.test(line[markerLen]!))
    ) {
      hunks.push({
        index: hunks.length + 1,
        startLine: startIndex + 1,
        endLine: i + 1,
        lines: lines.slice(startIndex, i + 1),
      });
      startIndex = -1;
      markerLen = 0;
      sawSeparator = false;
    }
  }
  return hunks;
}

export function sliceBufferLines(
  buffer: Buffer,
  offset: number,
  limit: number,
): { totalLines: number; slice: string[] } {
  const len = buffer.byteLength;
  if (len === 0) return { totalLines: 0, slice: [] };
  const slice: string[] = [];
  let lineNum = 0;
  let start = 0;
  const endLineTarget = offset + limit - 1;
  while (start < len) {
    const nl = buffer.indexOf(0x0a, start);
    const lineEnd = nl === -1 ? len : nl;
    lineNum += 1;
    if (lineNum >= offset && lineNum <= endLineTarget) {
      const stripCr = nl !== -1 && lineEnd > start && buffer[lineEnd - 1] === 0x0d ? lineEnd - 1 : lineEnd;
      slice.push(buffer.toString("utf8", start, stripCr));
    }
    if (nl === -1) break;
    start = nl + 1;
  }
  return { totalLines: lineNum, slice };
}
