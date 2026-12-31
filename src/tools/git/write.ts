import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { throwIfAborted } from "../../abort.js";
import { registerProjectWork } from "../../recycleBin/activity.js";
import type { ToolContent, ToolContext, ToolResult } from "../../types.js";
import type { Workspace } from "../../workspace.js";
import {
  booleanArg,
  boundRawOutputText,
  errorMessage,
  MAX_GIT_DIFF_BYTES,
  MAX_MODEL_OUTPUT_CHARS,
  requiredString,
  stringArg,
  textContent,
  ToolInputError,
  truncateMiddle,
} from "../common.js";
import {
  describeUnmergedConflictKind,
  detectGitInProgressOperations,
  nearestExistingDir,
  parseUnmergedStageMap,
  resolveGitRepoInfo,
  runGitCommand,
  toGitRepoRelativePath,
  toGitRepoRelativePathLexical,
  workspaceScopePathsForRepo,
} from "./exec.js";

export const GIT_WRITE_ACTIONS = [
  "stage",
  "unstage",
  "commit",
  "continue",
  "abort",
  "skip",
  "resolve_conflict",
] as const;
export type GitWriteAction = (typeof GIT_WRITE_ACTIONS)[number];

export const NON_TEXT_CONFLICT_CHOICES = ["ours", "theirs", "delete"] as const;
export type NonTextConflictChoice = (typeof NON_TEXT_CONFLICT_CHOICES)[number];

const MAX_GIT_WRITE_PATHS = 500;

export interface ParsedGitWriteArgs {
  action: GitWriteAction;
  paths?: string[];
  all: boolean;
  trackedOnly: boolean;
  message?: string;
  amend: boolean;
  allowEmpty: boolean;
  choice?: NonTextConflictChoice;
  resolvedPath?: string;
}

function isGitMetadataPath(filePath: string): boolean {
  return filePath.split(path.sep).some((part) => part.toLowerCase() === ".git");
}

function resolveGitWriteTargetPath(workspace: Workspace, inputPath: string): string {
  const lexical = workspace.resolveLexical(inputPath, "write");
  if (isGitMetadataPath(lexical)) {
    throw new ToolInputError("Path cannot target .git metadata.");
  }
  const stat = fs.lstatSync(lexical, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) {
    // Validate the symlink's parent directory is genuinely inside the workspace,
    // while preserving the lexical symlink path itself for Git.
    workspace.resolve(path.dirname(lexical), "write");
    return lexical;
  }
  const resolved = workspace.resolve(inputPath, "write");
  if (isGitMetadataPath(resolved)) {
    throw new ToolInputError("Path cannot target .git metadata.");
  }
  return resolved;
}

export function parseGitWriteArgs(
  args: Record<string, unknown>,
  workspace: Workspace,
): ParsedGitWriteArgs {
  const rawAction = requiredString(args, "action").trim().toLowerCase();
  if (!(GIT_WRITE_ACTIONS as readonly string[]).includes(rawAction)) {
    throw new ToolInputError(
      `Argument "action" must be one of: ${GIT_WRITE_ACTIONS.join(", ")}.`,
    );
  }
  const action = rawAction as GitWriteAction;
  const all = booleanArg(args, "all") ?? false;
  const trackedOnly = booleanArg(args, "tracked_only") ?? false;
  const amend = booleanArg(args, "amend") ?? false;
  const allowEmpty = booleanArg(args, "allow_empty") ?? false;
  const rawMessage = stringArg(args, "message", { optional: true });
  const rawChoice = stringArg(args, "choice", { optional: true });
  const rawPath = stringArg(args, "path", { optional: true });
  const rawPaths = args.paths;

  let resolvedPath: string | undefined;
  if (rawPath !== undefined) {
    if (rawPath.trim().length === 0) {
      throw new ToolInputError('Argument "path" cannot be empty.');
    }
    resolvedPath = resolveGitWriteTargetPath(workspace, rawPath);
  }

  if (action === "continue" || action === "abort" || action === "skip") {
    if (
      rawPaths !== undefined ||
      args.all !== undefined ||
      args.tracked_only !== undefined ||
      rawMessage !== undefined ||
      args.amend !== undefined ||
      args.allow_empty !== undefined ||
      rawChoice !== undefined
    ) {
      throw new ToolInputError(
        `Action "${action}" only accepts an optional "path" argument.`,
      );
    }
    return {
      action,
      all: false,
      trackedOnly: false,
      amend: false,
      allowEmpty: false,
      ...(resolvedPath === undefined ? {} : { resolvedPath }),
    };
  }

  if (action === "resolve_conflict") {
    if (
      rawPaths !== undefined ||
      args.all !== undefined ||
      args.tracked_only !== undefined ||
      rawMessage !== undefined ||
      args.amend !== undefined ||
      args.allow_empty !== undefined
    ) {
      throw new ToolInputError(
        'Action "resolve_conflict" only accepts "path" and "choice".',
      );
    }
    if (resolvedPath === undefined) {
      throw new ToolInputError('Argument "path" is required for action "resolve_conflict".');
    }
    if (rawChoice === undefined) {
      throw new ToolInputError(
        `Argument "choice" is required for action "resolve_conflict" (${NON_TEXT_CONFLICT_CHOICES.join(", ")}).`,
      );
    }
    const normalizedChoice = rawChoice.trim().toLowerCase();
    if (!(NON_TEXT_CONFLICT_CHOICES as readonly string[]).includes(normalizedChoice)) {
      throw new ToolInputError(
        `Argument "choice" must be one of: ${NON_TEXT_CONFLICT_CHOICES.join(", ")}.`,
      );
    }
    return {
      action,
      all: false,
      trackedOnly: false,
      amend: false,
      allowEmpty: false,
      choice: normalizedChoice as NonTextConflictChoice,
      resolvedPath,
    };
  }

  if (action === "commit") {
    if (
      rawPaths !== undefined ||
      args.all !== undefined ||
      args.tracked_only !== undefined ||
      rawChoice !== undefined
    ) {
      throw new ToolInputError(
        'Arguments "paths", "all", "tracked_only", and "choice" are not valid for action "commit".',
      );
    }
    if (rawMessage === undefined || rawMessage.trim().length === 0) {
      throw new ToolInputError('Argument "message" must be a non-empty string for action "commit".');
    }
    if (rawMessage.includes("\0")) {
      throw new ToolInputError('Argument "message" cannot contain NUL characters.');
    }
    return {
      action,
      all: false,
      trackedOnly: false,
      message: rawMessage,
      amend,
      allowEmpty,
      ...(resolvedPath === undefined ? {} : { resolvedPath }),
    };
  }

  // action === "stage" or "unstage"
  if (
    rawMessage !== undefined ||
    args.amend !== undefined ||
    args.allow_empty !== undefined ||
    rawChoice !== undefined
  ) {
    throw new ToolInputError(
      `Arguments "message", "amend", "allow_empty", and "choice" are not valid for action "${action}".`,
    );
  }
  if (action === "unstage" && args.tracked_only !== undefined) {
    throw new ToolInputError('Argument "tracked_only" is only valid for action "stage".');
  }
  if (rawPaths !== undefined && all) {
    throw new ToolInputError('Provide either "paths" or "all: true", not both.');
  }
  if (rawPaths === undefined && !all) {
    throw new ToolInputError(`Provide either "paths" or "all: true" for action "${action}".`);
  }
  if (rawPaths !== undefined && resolvedPath !== undefined) {
    throw new ToolInputError('Argument "path" cannot be combined with "paths".');
  }

  let paths: string[] | undefined;
  if (rawPaths !== undefined) {
    if (!Array.isArray(rawPaths) || rawPaths.length === 0 || rawPaths.length > MAX_GIT_WRITE_PATHS) {
      throw new ToolInputError(
        `Argument "paths" must be an array of 1 to ${MAX_GIT_WRITE_PATHS} non-empty path strings.`,
      );
    }
    const seen = new Set<string>();
    const resolved: string[] = [];
    for (let i = 0; i < rawPaths.length; i++) {
      const entry = rawPaths[i];
      if (typeof entry !== "string" || entry.trim().length === 0) {
        throw new ToolInputError(`paths[${i}] must be a non-empty string.`);
      }
      const target = resolveGitWriteTargetPath(workspace, entry);
      const key = process.platform === "win32" ? target.toLowerCase() : target;
      if (!seen.has(key)) {
        seen.add(key);
        resolved.push(target);
      }
    }
    paths = resolved;
  }

  return {
    action,
    ...(paths === undefined ? {} : { paths }),
    all,
    trackedOnly: action === "stage" && trackedOnly,
    amend: false,
    allowEmpty: false,
    ...(resolvedPath === undefined ? {} : { resolvedPath }),
  };
}

function combineGitFailure(stdout: Buffer, stderr: string, fallback: string): string {
  const out = stdout.toString("utf8").trim();
  const err = stderr.trim();
  if (err.length > 0 && out.length > 0) return `${err}\n${out}`;
  if (err.length > 0) return err;
  if (out.length > 0) return out;
  return fallback;
}

function toRepoRelativeForGitWrite(repoRoot: string, target: string): string {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) {
    return toGitRepoRelativePathLexical(repoRoot, target);
  }
  return toGitRepoRelativePath(repoRoot, target);
}

function repoRelMatchesScope(repoRel: string, scopePaths: readonly string[]): boolean {
  const norm = process.platform === "win32" ? repoRel.toLowerCase() : repoRel;
  for (const scope of scopePaths) {
    if (scope === ".") return true;
    const normScope = process.platform === "win32" ? scope.toLowerCase() : scope;
    if (norm === normScope || norm.startsWith(`${normScope}/`)) {
      return true;
    }
  }
  return false;
}

function parsePorcelainZWorktreePaths(stdout: Buffer): string[] {
  const raw = stdout.toString("utf8");
  const tokens = raw.split("\0");
  const paths = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i]!;
    if (entry.length < 4) continue;
    const x = entry[0]!;
    const y = entry[1]!;
    const filePath = entry.slice(3);
    const hasRenamePair = x === "R" || x === "C" || y === "R" || y === "C";
    // Skip index-only entries (such as an already-staged deletion `D `) that have no
    // working-tree change left to stage; passing them back to `git add` can fail.
    const hasWorktreeChange = y !== " " || x === "?" || x === "U";
    if (hasWorktreeChange && filePath.length > 0) {
      paths.add(filePath);
    }
    if (hasRenamePair) {
      const origPath = tokens[i + 1];
      if ((y === "R" || y === "C") && origPath !== undefined && origPath.length > 0) {
        paths.add(origPath);
      }
      i += 1;
    }
  }
  return [...paths];
}

async function listUnmergedRepoPaths(
  repoRoot: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<string[]> {
  const res = await runGitCommand(
    ["-c", "core.quotepath=false", "ls-files", "-u", "-z"],
    repoRoot,
    signal,
    {
      timeoutMs: Math.min(timeoutMs, 30_000),
      maxStdoutBytes: MAX_GIT_DIFF_BYTES,
      clearGitTargetingEnv: true,
    },
  );
  if (res.exitCode !== 0) {
    throw new Error(combineGitFailure(res.stdout, res.stderr, "Could not inspect unmerged files."));
  }
  if (res.stdoutTruncated) {
    throw new Error("Could not inspect all unmerged files because the list exceeded the safety limit.");
  }
  const seen = new Set<string>();
  for (const entry of res.stdout.toString("utf8").split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const rel = entry.slice(tab + 1);
    if (rel.length > 0) seen.add(rel);
  }
  return [...seen].sort((a, b) => a.localeCompare(b));
}

interface StagedDiffSnapshot {
  stagedPaths: string[];
  indexFingerprint: string;
}

async function readStagedDiffSnapshot(
  repoRoot: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<StagedDiffSnapshot> {
  const res = await runGitCommand(
    [
      "-c",
      "core.quotepath=false",
      "diff",
      "--cached",
      "--no-renames",
      "--ignore-submodules=none",
      "--raw",
      "-z",
    ],
    repoRoot,
    signal,
    {
      timeoutMs: Math.min(timeoutMs, 30_000),
      maxStdoutBytes: MAX_GIT_DIFF_BYTES,
      clearGitTargetingEnv: true,
    },
  );
  if (res.exitCode !== 0) {
    throw new Error(combineGitFailure(res.stdout, res.stderr, "Could not inspect staged files."));
  }
  if (res.stdoutTruncated) {
    throw new Error("Could not verify all staged files because the list exceeded the safety limit.");
  }
  // Format: :<oldmode> <newmode> <oldsha> <newsha> <status>\0<path>\0
  const tokens = res.stdout.toString("utf8").split("\0");
  const stagedPaths: string[] = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const meta = tokens[i]!;
    const filePath = tokens[i + 1]!;
    if (meta.length === 0 || filePath.length === 0) continue;
    stagedPaths.push(filePath);
  }
  const indexFingerprint = createHash("sha256").update(res.stdout).digest("hex");
  return { stagedPaths, indexFingerprint };
}

function readInProgressStateFingerprint(gitDir: string): string {
  const hash = createHash("sha256");
  const stateFiles = [
    "MERGE_HEAD",
    "MERGE_MSG",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "REBASE_HEAD",
    "SQUASH_MSG",
    path.join("rebase-merge", "git-rebase-todo"),
    path.join("rebase-merge", "done"),
    path.join("rebase-merge", "head-name"),
    path.join("rebase-merge", "orig-head"),
    path.join("rebase-merge", "onto"),
    path.join("rebase-merge", "msgnum"),
    path.join("rebase-merge", "end"),
    path.join("rebase-apply", "next"),
    path.join("rebase-apply", "last"),
    path.join("rebase-apply", "head-name"),
    path.join("rebase-apply", "orig-head"),
    path.join("rebase-apply", "onto"),
    path.join("sequencer", "todo"),
    path.join("sequencer", "head"),
    path.join("sequencer", "opts"),
  ];
  for (const name of stateFiles) {
    const full = path.join(gitDir, name);
    try {
      const content = fs.readFileSync(full);
      hash.update(`${name}:present:`);
      hash.update(content);
      hash.update("\0");
    } catch {
      hash.update(`${name}:absent\0`);
    }
  }
  return hash.digest("hex");
}

function readWorktreeFileFingerprint(targetPath: string): string {
  const stat = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (stat === undefined) return "missing";
  if (stat.isSymbolicLink()) {
    try {
      return `symlink:${fs.readlinkSync(targetPath)}`;
    } catch {
      return "symlink:unreadable";
    }
  }
  if (stat.isDirectory()) return "dir";
  if (!stat.isFile()) return "special";
  const bytes = fs.readFileSync(targetPath);
  return `file:${createHash("sha256").update(bytes).digest("hex")}`;
}

async function readWorktreeFileFingerprintAsync(targetPath: string): Promise<string> {
  const stat = await fs.promises.lstat(targetPath).catch(() => undefined);
  if (stat === undefined) return "missing";
  if (stat.isSymbolicLink()) {
    try {
      return `symlink:${await fs.promises.readlink(targetPath)}`;
    } catch {
      return "symlink:unreadable";
    }
  }
  if (stat.isDirectory()) return "dir";
  if (!stat.isFile()) return "special";
  return await new Promise<string>((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = fs.createReadStream(targetPath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(`file:${hash.digest("hex")}`));
  });
}

async function readWorktreeStateFingerprint(
  repoRoot: string,
  affectedPaths: readonly string[],
  statusStdout: Buffer,
  statusTruncated: boolean,
  signal: AbortSignal,
): Promise<string> {
  if (statusTruncated) {
    throw new Error(
      "Could not snapshot working-tree state because the changed-file list exceeded the safety limit.",
    );
  }
  const hash = createHash("sha256");
  hash.update(statusStdout);
  hash.update("\0---\0");
  const sorted = [...new Set(affectedPaths)].sort((a, b) => a.localeCompare(b));
  for (const repoRel of sorted) {
    throwIfAborted(signal);
    const absPath = path.join(repoRoot, ...repoRel.split("/"));
    const fp = await readWorktreeFileFingerprintAsync(absPath);
    hash.update(`${repoRel}\0${fp}\0`);
  }
  return hash.digest("hex");
}

function collectQueuedTodoCommits(gitDir: string): string[] {
  const commits: string[] = [];
  for (const rel of [path.join("rebase-merge", "git-rebase-todo"), path.join("sequencer", "todo")]) {
    const full = path.join(gitDir, rel);
    try {
      const text = fs.readFileSync(full, "utf8");
      for (const rawLine of text.split(/\r?\n/u)) {
        const line = rawLine.trim();
        if (line.length === 0 || line.startsWith("#")) continue;
        const parts = line.split(/\s+/u);
        const cmd = parts[0]!;
        if (
          parts.length >= 2 &&
          (cmd === "pick" ||
            cmd === "p" ||
            cmd === "reword" ||
            cmd === "r" ||
            cmd === "edit" ||
            cmd === "e" ||
            cmd === "squash" ||
            cmd === "s" ||
            cmd === "fixup" ||
            cmd === "f" ||
            cmd === "revert")
        ) {
          const sha = parts[1]!;
          if (/^[0-9a-f]{4,64}$/iu.test(sha)) commits.push(sha);
        }
      }
    } catch {
      // Todo file absent.
    }
  }
  return commits;
}

async function assertInProgressDoesNotTouchPrivateStorage(
  repoRoot: string,
  gitDir: string,
  op: string,
  action: "continue" | "abort" | "skip",
  workspace: Workspace,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<void> {
  if (!workspace.containsPrivatePath(repoRoot)) return;
  const checkPaths = (paths: readonly string[]) => {
    for (const repoRel of paths) {
      if (repoRel.length === 0) continue;
      const absPath = path.join(repoRoot, ...repoRel.split("/"));
      if (workspace.isPrivatePath(absPath)) {
        throw new Error(
          `Cannot ${action} ${op} because it would affect private application storage.`,
        );
      }
    }
  };

  if (action === "abort") {
    let origHead: string | undefined;
    for (const rel of [
      path.join("rebase-merge", "orig-head"),
      path.join("rebase-apply", "orig-head"),
      path.join("sequencer", "head"),
    ]) {
      try {
        const content = fs.readFileSync(path.join(gitDir, rel), "utf8").trim();
        if (content.length > 0) {
          origHead = content;
          break;
        }
      } catch {
        // Try next.
      }
    }
    if (origHead !== undefined) {
      const diffRes = await runGitCommand(
        ["-c", "core.quotepath=false", "diff", "--no-renames", "--ignore-submodules=none", "--name-only", "-z", "HEAD", origHead],
        repoRoot,
        signal,
        {
          timeoutMs: Math.min(timeoutMs, 30_000),
          maxStdoutBytes: MAX_GIT_DIFF_BYTES,
          clearGitTargetingEnv: true,
        },
      );
      if (diffRes.exitCode !== 0 || diffRes.stdoutTruncated) {
        throw new Error(
          `Cannot verify whether aborting ${op} affects private application storage.`,
        );
      }
      checkPaths(diffRes.stdout.toString("utf8").split("\0"));
    } else if (op === "rebase" || op === "am") {
      throw new Error(
        `Cannot verify restore target for aborting ${op} while private application storage is inside the repository.`,
      );
    }
  }

  if (action === "continue" || action === "skip") {
    const queued = collectQueuedTodoCommits(gitDir);
    if (queued.length > 0) {
      const logRes = await runGitCommand(
        ["-c", "core.quotepath=false", "log", "--no-walk", "--no-renames", "--name-only", "--format=", "-z", ...queued],
        repoRoot,
        signal,
        {
          timeoutMs: Math.min(timeoutMs, 30_000),
          maxStdoutBytes: MAX_GIT_DIFF_BYTES,
          clearGitTargetingEnv: true,
        },
      );
      if (logRes.exitCode !== 0 || logRes.stdoutTruncated) {
        throw new Error(
          `Cannot verify whether ${action} on ${op} affects private application storage.`,
        );
      }
      checkPaths(logRes.stdout.toString("utf8").split("\0"));
    }

    const rebaseApplyDir = path.join(gitDir, "rebase-apply");
    if (fs.existsSync(rebaseApplyDir)) {
      let nextNum: number;
      let lastNum: number;
      try {
        nextNum = Number.parseInt(fs.readFileSync(path.join(rebaseApplyDir, "next"), "utf8").trim(), 10);
        lastNum = Number.parseInt(fs.readFileSync(path.join(rebaseApplyDir, "last"), "utf8").trim(), 10);
      } catch {
        throw new Error(
          `Cannot verify queued ${op} patches against private application storage.`,
        );
      }
      if (!Number.isInteger(nextNum) || !Number.isInteger(lastNum) || nextNum < 1 || lastNum < nextNum) {
        throw new Error(
          `Cannot verify queued ${op} patches against private application storage.`,
        );
      }
      const startPatch = action === "skip" ? nextNum + 1 : nextNum;
      for (let k = startPatch; k <= lastNum; k++) {
        throwIfAborted(signal);
        const patchFile = path.join(rebaseApplyDir, String(k).padStart(4, "0"));
        if (!fs.existsSync(patchFile)) {
          throw new Error(
            `Cannot verify queued ${op} patch ${k} against private application storage.`,
          );
        }
        const statRes = await runGitCommand(
          ["-c", "core.quotepath=false", "apply", "--numstat", "-z", patchFile],
          repoRoot,
          signal,
          {
            timeoutMs: Math.min(timeoutMs, 30_000),
            maxStdoutBytes: MAX_GIT_DIFF_BYTES,
            clearGitTargetingEnv: true,
          },
        );
        if (statRes.exitCode !== 0 || statRes.stdoutTruncated) {
          throw new Error(
            `Cannot verify queued ${op} patch ${k} against private application storage.`,
          );
        }
        const tokens = statRes.stdout.toString("utf8").split("\0");
        const touched: string[] = [];
        for (let t = 0; t < tokens.length; t++) {
          const entry = tokens[t]!;
          if (entry.length === 0) continue;
          const parts = entry.split("\t");
          if (parts.length < 3) continue;
          const p = parts.slice(2).join("\t");
          if (p.length > 0) {
            touched.push(p);
          } else {
            // Rename format in `git apply --numstat -z`: "<add>\t<del>\t\0<old>\0<new>\0"
            const oldP = tokens[t + 1];
            const newP = tokens[t + 2];
            if (oldP) touched.push(oldP);
            if (newP) touched.push(newP);
            t += 2;
          }
        }
        checkPaths(touched);
      }
    }
  }
}

async function readHeadSha(
  repoRoot: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<string | undefined> {
  const res = await runGitCommand(
    ["rev-parse", "--verify", "--quiet", "HEAD"],
    repoRoot,
    signal,
    {
      timeoutMs: Math.min(timeoutMs, 30_000),
      maxStdoutBytes: 1024,
      clearGitTargetingEnv: true,
    },
  );
  if (res.exitCode !== 0) return undefined;
  const sha = res.stdout.toString("utf8").trim();
  return sha.length > 0 ? sha : undefined;
}

async function readStagedStat(
  repoRoot: string,
  workspace: Workspace,
  scopePaths: readonly string[] | undefined,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<{ ok: true; stat: string } | { ok: false }> {
  if (workspace.containsPrivatePath(repoRoot)) {
    const numstat = await runGitCommand(
      [
        "-c",
        "core.quotepath=false",
        "--literal-pathspecs",
        "diff",
        "--cached",
        "--no-renames",
        "--numstat",
        "-z",
        ...(scopePaths !== undefined && scopePaths.length > 0 ? ["--", ...scopePaths] : []),
      ],
      repoRoot,
      signal,
      {
        timeoutMs: Math.min(timeoutMs, 30_000),
        maxStdoutBytes: MAX_GIT_DIFF_BYTES,
        clearGitTargetingEnv: true,
      },
    );
    if (numstat.exitCode !== 0 || numstat.stdoutTruncated) return { ok: false };
    const lines: string[] = [];
    for (const entry of numstat.stdout.toString("utf8").split("\0")) {
      if (entry.length === 0) continue;
      const parts = entry.split("\t");
      if (parts.length < 3) continue;
      const [added, deleted, repoRel] = [parts[0]!, parts[1]!, parts.slice(2).join("\t")];
      const absPath = path.join(repoRoot, ...repoRel.split("/"));
      if (workspace.isPrivatePath(absPath)) continue;
      if (!workspace.allowOutsideRoots && !workspace.contains(absPath)) continue;
      lines.push(` ${repoRel} | +${added} -${deleted}`);
    }
    return { ok: true, stat: lines.join("\n") };
  }
  const gitArgs = [
    "-c",
    "core.quotepath=false",
    "--literal-pathspecs",
    "diff",
    "--cached",
    "--no-color",
    "--stat",
    ...(scopePaths !== undefined && scopePaths.length > 0 ? ["--", ...scopePaths] : []),
  ];
  const stat = await runGitCommand(gitArgs, repoRoot, signal, {
    timeoutMs: Math.min(timeoutMs, 30_000),
    maxStdoutBytes: MAX_GIT_DIFF_BYTES,
    clearGitTargetingEnv: true,
  });
  if (stat.exitCode !== 0) return { ok: false };
  return { ok: true, stat: stat.stdout.toString("utf8").trimEnd() };
}

function assertAuthorizedRepoScope(workspace: Workspace, repoRoot: string): string[] | undefined {
  const scopePaths = workspaceScopePathsForRepo(workspace, repoRoot);
  if (workspace.allowOutsideRoots) return scopePaths;
  if ((scopePaths === undefined || scopePaths.length === 0) && !workspace.contains(repoRoot)) {
    throw new Error("Resolved git repository is outside the authorized workspace roots.");
  }
  return scopePaths;
}

function lookupCwdForGitWritePath(target: string): string {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) {
    return path.dirname(target);
  }
  return nearestExistingDir(target);
}

export interface GitCommitApprovalSnapshot {
  action?: "commit" | "continue" | "abort" | "skip" | "resolve_conflict";
  repoRoot: string;
  branch: string;
  symbolicRef: string;
  head: string | undefined;
  headSubject?: string;
  inProgressFingerprint: string;
  stagedPaths: string[];
  indexFingerprint: string;
  amend: boolean;
  operation?: string;
  conflictPath?: string;
  conflictStageFingerprint?: string;
  worktreeFingerprint?: string;
}

export interface PreparedGitCommitApproval {
  snapshot: GitCommitApprovalSnapshot;
  preview: ToolContent[];
}

export const GIT_WRITE_PREVIEW_ACTIONS = new Set<string>([
  "commit",
  "continue",
  "abort",
  "skip",
  "resolve_conflict",
]);

const MAX_COMMIT_PREVIEW_PATHS = 30;

async function readBranchAndHeadSummary(
  repoRoot: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<{ branch: string; symbolicRef: string; head: string | undefined; headSubject?: string }> {
  const head = await readHeadSha(repoRoot, signal, timeoutMs);
  const fullRefRes = await runGitCommand(
    ["symbolic-ref", "-q", "HEAD"],
    repoRoot,
    signal,
    {
      timeoutMs: Math.min(timeoutMs, 30_000),
      maxStdoutBytes: 1024,
      clearGitTargetingEnv: true,
    },
  );
  const symbolicRef = fullRefRes.exitCode === 0 ? fullRefRes.stdout.toString("utf8").trim() : "";
  const shortBranch = symbolicRef.startsWith("refs/heads/")
    ? symbolicRef.slice("refs/heads/".length)
    : symbolicRef;
  const branch =
    shortBranch.length > 0
      ? head === undefined
        ? `${shortBranch} (unborn)`
        : shortBranch
      : head === undefined
        ? "(unborn)"
        : "HEAD (detached)";
  let headSubject: string | undefined;
  if (head !== undefined) {
    const subjRes = await runGitCommand(
      ["log", "-1", "--format=%s", "HEAD"],
      repoRoot,
      signal,
      {
        timeoutMs: Math.min(timeoutMs, 30_000),
        maxStdoutBytes: 4096,
        clearGitTargetingEnv: true,
      },
    );
    if (subjRes.exitCode === 0) {
      const text = subjRes.stdout.toString("utf8").trim();
      if (text.length > 0) headSubject = text;
    }
  }
  return { branch, symbolicRef, head, ...(headSubject === undefined ? {} : { headSubject }) };
}

function validateStagedPathsForCommit(
  workspace: Workspace,
  repoRoot: string,
  stagedPaths: readonly string[],
): void {
  for (const repoRel of stagedPaths) {
    const absPath = path.join(repoRoot, ...repoRel.split("/"));
    if (workspace.isPrivatePath(absPath)) {
      throw new Error(
        "Cannot commit because staged changes include private application storage.",
      );
    }
    if (!workspace.allowOutsideRoots && !workspace.contains(absPath)) {
      throw new Error(
        "Cannot commit because there are staged changes outside the workspace scope.",
      );
    }
  }
}

async function readCommitIdentityAndSigning(
  repoRoot: string,
  amend: boolean,
  hasHead: boolean,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<{ author?: string; gpgSign?: boolean }> {
  const authorPromise =
    amend && hasHead
      ? runGitCommand(["log", "-1", "--format=%an <%ae>", "HEAD"], repoRoot, signal, {
          timeoutMs: Math.min(timeoutMs, 10_000),
          maxStdoutBytes: 1024,
          clearGitTargetingEnv: true,
        }).then((res) => (res.exitCode === 0 ? res.stdout.toString("utf8").trim() : ""))
      : runGitCommand(["var", "GIT_AUTHOR_IDENT"], repoRoot, signal, {
          timeoutMs: Math.min(timeoutMs, 10_000),
          maxStdoutBytes: 1024,
          clearGitTargetingEnv: true,
        }).then((res) => {
          if (res.exitCode !== 0) return "";
          // Format: "Name <email> 1700000000 +0000"
          const raw = res.stdout.toString("utf8").trim();
          const closeBracket = raw.lastIndexOf(">");
          return closeBracket >= 0 ? raw.slice(0, closeBracket + 1).trim() : raw;
        });
  const [authorRaw, signRes] = await Promise.all([
    authorPromise,
    runGitCommand(["config", "--bool", "--get", "commit.gpgsign"], repoRoot, signal, {
      timeoutMs: Math.min(timeoutMs, 10_000),
      maxStdoutBytes: 256,
      clearGitTargetingEnv: true,
    }),
  ]);
  const author = authorRaw.length > 0 ? authorRaw : undefined;
  const gpgSign =
    signRes.exitCode === 0 && signRes.stdout.toString("utf8").trim().toLowerCase() === "true"
      ? true
      : undefined;
  return {
    ...(author === undefined ? {} : { author }),
    ...(gpgSign === undefined ? {} : { gpgSign }),
  };
}

export async function prepareGitCommitApproval(
  args: Record<string, unknown>,
  context: ToolContext,
): Promise<PreparedGitCommitApproval> {
  const parsed = parseGitWriteArgs(args, context.workspace);
  if (parsed.action !== "commit") {
    throw new ToolInputError('prepareGitCommitApproval only applies to action "commit".');
  }
  const timeoutMs = context.config.shellTimeoutMs;
  const repoLookupCwd =
    parsed.resolvedPath !== undefined
      ? lookupCwdForGitWritePath(parsed.resolvedPath)
      : context.workspace.cwd;
  throwIfAborted(context.signal);
  const { repoRoot, gitDir } = await resolveGitRepoInfo(
    repoLookupCwd,
    context.signal,
    Math.min(timeoutMs, 60_000),
    { clearGitTargetingEnv: true },
  );
  assertAuthorizedRepoScope(context.workspace, repoRoot);

  const { stagedPaths, indexFingerprint } = await readStagedDiffSnapshot(
    repoRoot,
    context.signal,
    timeoutMs,
  );
  validateStagedPathsForCommit(context.workspace, repoRoot, stagedPaths);

  const { branch, symbolicRef, head, headSubject } = await readBranchAndHeadSummary(
    repoRoot,
    context.signal,
    timeoutMs,
  );
  const { author, gpgSign } = await readCommitIdentityAndSigning(
    repoRoot,
    parsed.amend,
    head !== undefined,
    context.signal,
    timeoutMs,
  );
  const inProgressFingerprint = readInProgressStateFingerprint(gitDir);

  const headLabel =
    head === undefined
      ? "(no commits yet)"
      : headSubject === undefined
        ? head.slice(0, 7)
        : `${head.slice(0, 7)} ${headSubject}`;
  const previewLines = [
    `Action: ${parsed.amend ? "Amend HEAD commit" : "Create commit"}${parsed.allowEmpty ? " (allow empty)" : ""}`,
    `Repository: ${repoRoot}`,
    `Branch: ${branch}`,
    `HEAD: ${headLabel}`,
    ...(author === undefined ? [] : [`Author: ${author}`]),
    ...(gpgSign ? ["Signing: enabled (commit.gpgsign=true)"] : []),
    `Staged paths (${stagedPaths.length}):`,
  ];
  if (stagedPaths.length === 0) {
    previewLines.push("  (none)");
  } else {
    for (const rel of stagedPaths.slice(0, MAX_COMMIT_PREVIEW_PATHS)) {
      previewLines.push(`  - ${rel}`);
    }
    if (stagedPaths.length > MAX_COMMIT_PREVIEW_PATHS) {
      previewLines.push(`  ... (+${stagedPaths.length - MAX_COMMIT_PREVIEW_PATHS} more)`);
    }
  }
  previewLines.push("", "Message:", parsed.message!);

  return {
    snapshot: {
      repoRoot,
      branch,
      symbolicRef,
      head,
      ...(headSubject === undefined ? {} : { headSubject }),
      inProgressFingerprint,
      stagedPaths,
      indexFingerprint,
      amend: parsed.amend,
    },
    preview: textContent(previewLines.join("\n")),
  };
}

export async function prepareGitWriteApproval(
  args: Record<string, unknown>,
  context: ToolContext,
): Promise<PreparedGitCommitApproval> {
  const parsed = parseGitWriteArgs(args, context.workspace);
  if (parsed.action === "commit") {
    return await prepareGitCommitApproval(args, context);
  }
  if (
    parsed.action !== "continue" &&
    parsed.action !== "abort" &&
    parsed.action !== "skip" &&
    parsed.action !== "resolve_conflict"
  ) {
    throw new ToolInputError(`prepareGitWriteApproval does not apply to action "${parsed.action}".`);
  }

  const timeoutMs = context.config.shellTimeoutMs;
  const repoLookupCwd =
    parsed.resolvedPath !== undefined
      ? parsed.action === "resolve_conflict" &&
        fs.existsSync(path.join(parsed.resolvedPath, ".git")) &&
        path.dirname(parsed.resolvedPath) !== parsed.resolvedPath
        ? path.dirname(parsed.resolvedPath)
        : lookupCwdForGitWritePath(parsed.resolvedPath)
      : context.workspace.cwd;
  throwIfAborted(context.signal);
  const { repoRoot, gitDir } = await resolveGitRepoInfo(
    repoLookupCwd,
    context.signal,
    Math.min(timeoutMs, 60_000),
    { clearGitTargetingEnv: true },
  );
  assertAuthorizedRepoScope(context.workspace, repoRoot);

  const { branch, symbolicRef, head, headSubject } = await readBranchAndHeadSummary(
    repoRoot,
    context.signal,
    timeoutMs,
  );
  const inProgressFingerprint = readInProgressStateFingerprint(gitDir);
  const headLabel =
    head === undefined
      ? "(no commits yet)"
      : headSubject === undefined
        ? head.slice(0, 7)
        : `${head.slice(0, 7)} ${headSubject}`;

  if (parsed.action === "resolve_conflict") {
    const targetPath = parsed.resolvedPath!;
    const repoRel = toRepoRelativeForGitWrite(repoRoot, targetPath);
    if (repoRel === ".") {
      throw new ToolInputError('Argument "path" must refer to a conflicted entry, not the repository root.');
    }
    const unmergedRes = await runGitCommand(
      ["-c", "core.quotepath=false", "--literal-pathspecs", "ls-files", "-u", "-z", "--", repoRel],
      repoRoot,
      context.signal,
      {
        timeoutMs: Math.min(timeoutMs, 30_000),
        maxStdoutBytes: 64_000,
        clearGitTargetingEnv: true,
      },
    );
    if (unmergedRes.exitCode !== 0) {
      throw new Error(combineGitFailure(unmergedRes.stdout, unmergedRes.stderr, "Could not inspect conflict state."));
    }
    const stageInfo = parseUnmergedStageMap(unmergedRes.stdout, unmergedRes.stdoutTruncated).get(repoRel);
    if (stageInfo === undefined) {
      throw new ToolInputError(`${context.workspace.display(targetPath)} is not currently conflicted/unmerged.`);
    }
    const conflictKind = describeUnmergedConflictKind(stageInfo);
    const choice = parsed.choice!;
    const display = context.workspace.display(targetPath);
    const shouldDelete =
      choice === "delete" ||
      (choice === "ours" && !stageInfo.stages.has(2)) ||
      (choice === "theirs" && !stageInfo.stages.has(3));
    const chosenStage = choice === "ours" ? 2 : 3;
    const chosenMode = shouldDelete ? undefined : stageInfo.stageModes.get(chosenStage);

    if (shouldDelete) {
      if (context.workspace.containsPrivatePath(targetPath)) {
        throw new Error(
          "Cannot delete a conflicted path that contains private application storage.",
        );
      }
      if (
        stageInfo.isSubmodule &&
        !context.workspace.allowOutsideRoots &&
        !context.workspace.contains(repoRoot)
      ) {
        throw new Error(
          "Deleting a conflicted submodule modifies parent repository metadata (.gitmodules) and requires the parent repository root to be inside the workspace.",
        );
      }
    } else if (chosenMode !== "160000" && context.workspace.containsPrivatePath(targetPath)) {
      throw new Error(
        "Cannot overwrite a conflicted path that contains private application storage.",
      );
    }

    let effect: string;
    if (shouldDelete) {
      effect = stageInfo.isSubmodule
        ? `Removes ${display} from the working tree, updates parent .gitmodules, and stages the deletion.`
        : `Removes ${display} from the working tree and stages the deletion.`;
    } else if (chosenMode === "160000") {
      const sha = stageInfo.stageShas.get(chosenStage)?.slice(0, 7) ?? "unknown";
      effect = `Stages submodule commit ${sha} for ${display} without modifying the working tree.`;
    } else {
      effect = `Overwrites ${display} on disk with "${choice}" and stages the result.`;
    }

    const conflictStageFingerprint = createHash("sha256").update(unmergedRes.stdout).digest("hex");
    const worktreeFingerprint = readWorktreeFileFingerprint(targetPath);
    const previewLines = [
      `Action: Resolve conflict (${choice})`,
      `Repository: ${repoRoot}`,
      `Branch: ${branch}`,
      `Path: ${display}`,
      `Conflict: ${conflictKind}`,
      `Effect: ${effect}`,
    ];
    return {
      snapshot: {
        action: "resolve_conflict",
        repoRoot,
        branch,
        symbolicRef,
        head,
        ...(headSubject === undefined ? {} : { headSubject }),
        inProgressFingerprint,
        stagedPaths: [],
        indexFingerprint: "",
        amend: false,
        conflictPath: repoRel,
        conflictStageFingerprint,
        worktreeFingerprint,
      },
      preview: textContent(previewLines.join("\n")),
    };
  }

  // action === "continue" | "abort" | "skip"
  if (!context.workspace.allowOutsideRoots && !context.workspace.contains(repoRoot)) {
    throw new Error(
      `Action "${parsed.action}" affects the entire repository and requires the repository root to be inside the workspace.`,
    );
  }
  const inProgress = detectGitInProgressOperations(gitDir);
  if (inProgress.length === 0) {
    throw new Error("No merge, rebase, cherry-pick, revert, or am operation is in progress.");
  }
  if (inProgress.length > 1) {
    throw new Error(
      `Multiple Git operations appear to be in progress (${inProgress.join(", ")}); resolve via shell to avoid ambiguity.`,
    );
  }
  const op = inProgress[0]!;
  if (parsed.action === "skip" && op === "merge") {
    throw new Error('Action "skip" is not supported for a merge operation.');
  }

  const { stagedPaths, indexFingerprint } = await readStagedDiffSnapshot(
    repoRoot,
    context.signal,
    timeoutMs,
  );
  if (parsed.action === "continue") {
    validateStagedPathsForCommit(context.workspace, repoRoot, stagedPaths);
    await assertInProgressDoesNotTouchPrivateStorage(
      repoRoot,
      gitDir,
      op,
      "continue",
      context.workspace,
      context.signal,
      timeoutMs,
    );
    const unmerged = await listUnmergedRepoPaths(repoRoot, context.signal, timeoutMs);
    const previewLines = [
      `Action: Continue ${op}`,
      `Repository: ${repoRoot}`,
      `Branch: ${branch}`,
      `HEAD: ${headLabel}`,
      `Staged paths (${stagedPaths.length}):`,
    ];
    if (stagedPaths.length === 0) {
      previewLines.push("  (none)");
    } else {
      for (const rel of stagedPaths.slice(0, MAX_COMMIT_PREVIEW_PATHS)) {
        previewLines.push(`  - ${rel}`);
      }
      if (stagedPaths.length > MAX_COMMIT_PREVIEW_PATHS) {
        previewLines.push(`  ... (+${stagedPaths.length - MAX_COMMIT_PREVIEW_PATHS} more)`);
      }
    }
    if (unmerged.length > 0) {
      previewLines.push(`Unresolved conflicts (${unmerged.length}):`);
      for (const rel of unmerged.slice(0, MAX_COMMIT_PREVIEW_PATHS)) {
        previewLines.push(`  - ${rel}`);
      }
    }
    return {
      snapshot: {
        action: "continue",
        repoRoot,
        branch,
        symbolicRef,
        head,
        ...(headSubject === undefined ? {} : { headSubject }),
        inProgressFingerprint,
        stagedPaths,
        indexFingerprint,
        amend: false,
        operation: op,
      },
      preview: textContent(previewLines.join("\n")),
    };
  }

  // action === "abort" | "skip"
  const [statusRes, unmergedPaths] = await Promise.all([
    runGitCommand(
      [
        "-c",
        "core.quotepath=false",
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=no",
      ],
      repoRoot,
      context.signal,
      {
        timeoutMs: Math.min(timeoutMs, 30_000),
        maxStdoutBytes: MAX_GIT_DIFF_BYTES,
        clearGitTargetingEnv: true,
      },
    ),
    listUnmergedRepoPaths(repoRoot, context.signal, timeoutMs),
  ]);
  if (statusRes.exitCode !== 0) {
    throw new Error(combineGitFailure(statusRes.stdout, statusRes.stderr, "git status failed."));
  }
  const affectedPaths = parsePorcelainZWorktreePaths(statusRes.stdout);
  const allAffected = [...new Set([...stagedPaths, ...affectedPaths, ...unmergedPaths])].sort((a, b) =>
    a.localeCompare(b),
  );
  for (const repoRel of allAffected) {
    const absPath = path.join(repoRoot, ...repoRel.split("/"));
    if (context.workspace.isPrivatePath(absPath)) {
      throw new Error(
        `Cannot ${parsed.action} ${op} because it would affect private application storage.`,
      );
    }
  }
  await assertInProgressDoesNotTouchPrivateStorage(
    repoRoot,
    gitDir,
    op,
    parsed.action,
    context.workspace,
    context.signal,
    timeoutMs,
  );
  const worktreeFingerprint = await readWorktreeStateFingerprint(
    repoRoot,
    allAffected,
    statusRes.stdout,
    statusRes.stdoutTruncated,
    context.signal,
  );
  const verb = parsed.action === "abort" ? `Abort ${op}` : `Skip current ${op} step`;
  const effect =
    parsed.action === "abort"
      ? op === "rebase"
        ? `Discards the in-progress rebase, restores the original branch, and may add, modify, or remove tracked files to match the pre-rebase commit.`
        : `Discards the in-progress ${op} state and resets tracked/conflicted files to pre-${op} state.`
      : `Skips the current ${op} step and discards its conflicting changes.`;
  const previewLines = [
    `Action: ${verb}`,
    `Repository: ${repoRoot}`,
    `Branch: ${branch}`,
    `HEAD: ${headLabel}`,
    `Effect: ${effect}`,
    `Current staged/working-tree changes (${allAffected.length}):`,
  ];
  if (allAffected.length === 0) {
    previewLines.push("  (none)");
  } else {
    for (const rel of allAffected.slice(0, MAX_COMMIT_PREVIEW_PATHS)) {
      previewLines.push(`  - ${rel}`);
    }
    if (allAffected.length > MAX_COMMIT_PREVIEW_PATHS) {
      previewLines.push(`  ... (+${allAffected.length - MAX_COMMIT_PREVIEW_PATHS} more)`);
    }
  }
  return {
    snapshot: {
      action: parsed.action,
      repoRoot,
      branch,
      symbolicRef,
      head,
      ...(headSubject === undefined ? {} : { headSubject }),
      inProgressFingerprint,
      stagedPaths,
      indexFingerprint,
      amend: false,
      operation: op,
      worktreeFingerprint,
    },
    preview: textContent(previewLines.join("\n")),
  };
}

export async function toolGitWrite(
  args: Record<string, unknown>,
  context: ToolContext,
): Promise<ToolResult> {
  const parsed = parseGitWriteArgs(args, context.workspace);
  const timeoutMs = context.config.shellTimeoutMs;
  const repoLookupCwd =
    parsed.paths !== undefined && parsed.paths.length > 0
      ? lookupCwdForGitWritePath(parsed.paths[0]!)
      : parsed.resolvedPath !== undefined
        ? parsed.action === "resolve_conflict" &&
          fs.existsSync(path.join(parsed.resolvedPath, ".git")) &&
          path.dirname(parsed.resolvedPath) !== parsed.resolvedPath
          ? path.dirname(parsed.resolvedPath)
          : lookupCwdForGitWritePath(parsed.resolvedPath)
        : context.workspace.cwd;

  const release = await registerProjectWork(context.workspace.roots, context.signal);
  try {
    throwIfAborted(context.signal);
    const { repoRoot, gitDir } = await resolveGitRepoInfo(
      repoLookupCwd,
      context.signal,
      Math.min(timeoutMs, 60_000),
      { clearGitTargetingEnv: true },
    );
    const workspaceScope = assertAuthorizedRepoScope(context.workspace, repoRoot);

    if (parsed.action === "continue" || parsed.action === "abort" || parsed.action === "skip") {
      if (!context.workspace.allowOutsideRoots && !context.workspace.contains(repoRoot)) {
        throw new Error(
          `Action "${parsed.action}" affects the entire repository and requires the repository root to be inside the workspace.`,
        );
      }
      const inProgress = detectGitInProgressOperations(gitDir);
      if (inProgress.length === 0) {
        throw new Error(
          `No merge, rebase, cherry-pick, revert, or am operation is in progress.`,
        );
      }
      if (inProgress.length > 1) {
        throw new Error(
          `Multiple Git operations appear to be in progress (${inProgress.join(", ")}); resolve via shell to avoid ambiguity.`,
        );
      }
      const op = inProgress[0]!;
      if (parsed.action === "skip" && op === "merge") {
        throw new Error('Action "skip" is not supported for a merge operation.');
      }
      const expected = context.expectedGitCommitSnapshot;
      const { stagedPaths: currentStagedPaths, indexFingerprint } = await readStagedDiffSnapshot(
        repoRoot,
        context.signal,
        timeoutMs,
      );
      let currentStatusRes:
        | Awaited<ReturnType<typeof runGitCommand>>
        | undefined;
      let currentUnmergedPaths: string[] | undefined;
      let currentAffectedPaths: string[] | undefined;
      if (parsed.action !== "continue" || expected?.worktreeFingerprint !== undefined) {
        [currentStatusRes, currentUnmergedPaths] = await Promise.all([
          runGitCommand(
            ["-c", "core.quotepath=false", "status", "--porcelain=v1", "-z", "--untracked-files=no"],
            repoRoot,
            context.signal,
            {
              timeoutMs: Math.min(timeoutMs, 30_000),
              maxStdoutBytes: MAX_GIT_DIFF_BYTES,
              clearGitTargetingEnv: true,
            },
          ),
          listUnmergedRepoPaths(repoRoot, context.signal, timeoutMs),
        ]);
        if (currentStatusRes.exitCode !== 0) {
          throw new Error(
            combineGitFailure(currentStatusRes.stdout, currentStatusRes.stderr, "git status failed."),
          );
        }
        currentAffectedPaths = [
          ...new Set([
            ...currentStagedPaths,
            ...currentUnmergedPaths,
            ...parsePorcelainZWorktreePaths(currentStatusRes.stdout),
          ]),
        ];
      }
      if (expected !== undefined) {
        const sameRepo =
          process.platform === "win32"
            ? repoRoot.toLowerCase() === expected.repoRoot.toLowerCase()
            : repoRoot === expected.repoRoot;
        const { symbolicRef, head: headBefore } = await readBranchAndHeadSummary(
          repoRoot,
          context.signal,
          timeoutMs,
        );
        const inProgressBefore = readInProgressStateFingerprint(gitDir);
        const currentWorktreeFp =
          expected.worktreeFingerprint === undefined
            ? undefined
            : await readWorktreeStateFingerprint(
                repoRoot,
                currentAffectedPaths!,
                currentStatusRes!.stdout,
                currentStatusRes!.stdoutTruncated,
                context.signal,
              );
        if (
          !sameRepo ||
          symbolicRef !== expected.symbolicRef ||
          headBefore !== expected.head ||
          inProgressBefore !== expected.inProgressFingerprint ||
          indexFingerprint !== expected.indexFingerprint ||
          currentWorktreeFp !== expected.worktreeFingerprint
        ) {
          throw new Error(
            `Git ${parsed.action} aborted: repository branch, HEAD, in-progress state, staged index, or working tree changed while awaiting approval. Review the current Git status and retry.`,
          );
        }
      }
      if (parsed.action === "continue") {
        validateStagedPathsForCommit(context.workspace, repoRoot, currentStagedPaths);
      } else {
        for (const repoRel of currentAffectedPaths ?? []) {
          const absPath = path.join(repoRoot, ...repoRel.split("/"));
          if (context.workspace.isPrivatePath(absPath)) {
            throw new Error(
              `Cannot ${parsed.action} ${op} because it would affect private application storage.`,
            );
          }
        }
      }
      await assertInProgressDoesNotTouchPrivateStorage(
        repoRoot,
        gitDir,
        op,
        parsed.action,
        context.workspace,
        context.signal,
        timeoutMs,
      );
      const res = await runGitCommand(
        ["-c", "core.quotepath=false", op, `--${parsed.action}`],
        repoRoot,
        context.signal,
        {
          timeoutMs,
          allowLocks: true,
          clearGitTargetingEnv: true,
          extraEnv: {
            GIT_EDITOR: "true",
            GIT_SEQUENCE_EDITOR: "true",
          },
        },
      );
      if (res.exitCode !== 0) {
        throw new Error(
          combineGitFailure(res.stdout, res.stderr, `git ${op} --${parsed.action} failed.`),
        );
      }
      const stdoutText = res.stdout.toString("utf8").trim();
      const stderrText = res.stderr.trim();
      const parts = [
        stdoutText,
        stderrText,
      ].filter((part) => part.length > 0);
      const summary =
        parts.length > 0
          ? parts.join("\n")
          : `Completed git ${op} --${parsed.action}.`;
      const output = truncateMiddle(summary, MAX_MODEL_OUTPUT_CHARS);
      return {
        output,
        isError: false,
        rawOutput: {
          action: parsed.action,
          operation: op,
          type: "text",
          text: boundRawOutputText(output),
        },
      };
    }

    if (parsed.action === "resolve_conflict") {
      const targetPath = parsed.resolvedPath!;
      const repoRel = toRepoRelativeForGitWrite(repoRoot, targetPath);
      if (repoRel === ".") {
        throw new ToolInputError('Argument "path" must refer to a conflicted entry, not the repository root.');
      }
      const unmergedRes = await runGitCommand(
        ["-c", "core.quotepath=false", "--literal-pathspecs", "ls-files", "-u", "-z", "--", repoRel],
        repoRoot,
        context.signal,
        {
          timeoutMs: Math.min(timeoutMs, 30_000),
          maxStdoutBytes: 64_000,
          clearGitTargetingEnv: true,
        },
      );
      if (unmergedRes.exitCode !== 0) {
        throw new Error(combineGitFailure(unmergedRes.stdout, unmergedRes.stderr, "Could not inspect conflict state."));
      }
      const stageInfo = parseUnmergedStageMap(unmergedRes.stdout, unmergedRes.stdoutTruncated).get(repoRel);
      if (stageInfo === undefined) {
        throw new ToolInputError(`${context.workspace.display(targetPath)} is not currently conflicted/unmerged.`);
      }
      const expected = context.expectedGitCommitSnapshot;
      if (expected !== undefined) {
        const sameRepo =
          process.platform === "win32"
            ? repoRoot.toLowerCase() === expected.repoRoot.toLowerCase()
            : repoRoot === expected.repoRoot;
        const currentStageFp = createHash("sha256").update(unmergedRes.stdout).digest("hex");
        const currentWorktreeFp =
          expected.worktreeFingerprint === undefined
            ? undefined
            : readWorktreeFileFingerprint(targetPath);
        if (
          !sameRepo ||
          expected.conflictPath !== repoRel ||
          expected.conflictStageFingerprint !== currentStageFp ||
          currentWorktreeFp !== expected.worktreeFingerprint
        ) {
          throw new Error(
            "Conflict resolution aborted: conflict or working-tree file state changed while awaiting approval. Re-inspect conflicts and retry.",
          );
        }
      }
      const conflictKind = describeUnmergedConflictKind(stageInfo);
      const choice = parsed.choice!;
      const display = context.workspace.display(targetPath);

      const shouldDelete =
        choice === "delete" ||
        (choice === "ours" && !stageInfo.stages.has(2)) ||
        (choice === "theirs" && !stageInfo.stages.has(3));

      if (shouldDelete) {
        if (context.workspace.containsPrivatePath(targetPath)) {
          throw new Error(
            "Cannot delete a conflicted path that contains private application storage.",
          );
        }
        if (
          stageInfo.isSubmodule &&
          !context.workspace.allowOutsideRoots &&
          !context.workspace.contains(repoRoot)
        ) {
          throw new Error(
            "Deleting a conflicted submodule modifies parent repository metadata (.gitmodules) and requires the parent repository root to be inside the workspace.",
          );
        }
        const rmRes = await runGitCommand(
          ["-c", "core.quotepath=false", "--literal-pathspecs", "rm", "-f", "-q", "--", repoRel],
          repoRoot,
          context.signal,
          {
            timeoutMs,
            allowLocks: true,
            clearGitTargetingEnv: true,
          },
        );
        if (rmRes.exitCode !== 0) {
          throw new Error(combineGitFailure(rmRes.stdout, rmRes.stderr, `Could not remove conflicted path ${display}.`));
        }
        const output = `Resolved conflict on ${display} (${conflictKind}) by removing it (choice: ${choice}) and staged the deletion.`;
        return {
          output,
          isError: false,
          rawOutput: {
            action: "resolve_conflict",
            path: targetPath,
            choice,
            conflictKind,
            removed: true,
            type: "text",
            text: output,
          },
        };
      }

      const chosenStage = choice === "ours" ? 2 : 3;
      const chosenMode = stageInfo.stageModes.get(chosenStage);
      if (chosenMode === "160000") {
        const stageSha = stageInfo.stageShas.get(chosenStage);
        if (stageSha === undefined) {
          throw new Error(`Could not determine submodule commit SHA for "${choice}" on ${display}.`);
        }
        const updateRes = await runGitCommand(
          [
            "-c",
            "core.quotepath=false",
            "update-index",
            "--cacheinfo",
            `160000,${stageSha},${repoRel}`,
          ],
          repoRoot,
          context.signal,
          {
            timeoutMs,
            allowLocks: true,
            clearGitTargetingEnv: true,
          },
        );
        if (updateRes.exitCode !== 0) {
          throw new Error(
            combineGitFailure(
              updateRes.stdout,
              updateRes.stderr,
              `git update-index failed for submodule ${display}.`,
            ),
          );
        }
        const output = `Resolved submodule conflict on ${display} (${conflictKind}) using "${choice}" (${stageSha.slice(0, 7)}) and staged the gitlink.`;
        return {
          output,
          isError: false,
          rawOutput: {
            action: "resolve_conflict",
            path: targetPath,
            choice,
            conflictKind,
            isSubmodule: true,
            commit: stageSha.slice(0, 7),
            staged: true,
            type: "text",
            text: output,
          },
        };
      }

      if (context.workspace.containsPrivatePath(targetPath)) {
        throw new Error(
          "Cannot overwrite a conflicted path that contains private application storage.",
        );
      }

      const checkoutRes = await runGitCommand(
        ["-c", "core.quotepath=false", "--literal-pathspecs", "checkout", `--${choice}`, "--", repoRel],
        repoRoot,
        context.signal,
        {
          timeoutMs,
          allowLocks: true,
          clearGitTargetingEnv: true,
        },
      );
      if (checkoutRes.exitCode !== 0) {
        throw new Error(
          combineGitFailure(checkoutRes.stdout, checkoutRes.stderr, `git checkout --${choice} failed for ${display}.`),
        );
      }
      const addRes = await runGitCommand(
        ["-c", "core.quotepath=false", "--literal-pathspecs", "add", "--", repoRel],
        repoRoot,
        context.signal,
        {
          timeoutMs,
          allowLocks: true,
          clearGitTargetingEnv: true,
        },
      );
      if (addRes.exitCode !== 0) {
        throw new Error(
          combineGitFailure(addRes.stdout, addRes.stderr, `git add failed after checking out --${choice} for ${display}.`),
        );
      }
      const output = `Resolved conflict on ${display} (${conflictKind}) using "${choice}" and staged the result.`;
      return {
        output,
        isError: false,
        rawOutput: {
          action: "resolve_conflict",
          path: targetPath,
          choice,
          conflictKind,
          staged: true,
          type: "text",
          text: output,
        },
      };
    }

    if (parsed.action === "stage") {
      let targetLabel: string;
      let candidatePaths: string[] = [];
      const trackedReplacedByPrivateDir: string[] = [];
      let excludedPrivateCount = 0;

      const privateContainingExplicit = parsed.all
        ? []
        : parsed.paths!.filter((target) => context.workspace.containsPrivatePath(target));
      const directExplicit = parsed.all
        ? []
        : parsed.paths!.filter((target) => !context.workspace.containsPrivatePath(target));

      if (parsed.all || privateContainingExplicit.length > 0) {
        let statusScope: string[];
        if (parsed.all) {
          if (parsed.resolvedPath !== undefined) {
            statusScope = [toRepoRelativeForGitWrite(repoRoot, parsed.resolvedPath)];
            targetLabel = `all changes in ${context.workspace.display(parsed.resolvedPath)}`;
          } else if (workspaceScope !== undefined && workspaceScope.length > 0) {
            statusScope = workspaceScope;
            targetLabel = "all changes in workspace scope";
          } else {
            statusScope = ["."];
            targetLabel = "all changes";
          }
        } else {
          // Only query status for the specific directories that contain private storage,
          // so large explicit path lists never overflow Windows command-line limits.
          statusScope = privateContainingExplicit.map((target) =>
            toRepoRelativeForGitWrite(repoRoot, target),
          );
          targetLabel = `${parsed.paths!.length} path(s)`;
        }

        const statusRes = await runGitCommand(
          [
            "-c",
            "core.quotepath=false",
            "--literal-pathspecs",
            "status",
            "--porcelain=v1",
            "-z",
            parsed.trackedOnly ? "--untracked-files=no" : "--untracked-files=all",
            "--",
            ...statusScope,
          ],
          repoRoot,
          context.signal,
          {
            timeoutMs: Math.min(timeoutMs, 60_000),
            maxStdoutBytes: MAX_GIT_DIFF_BYTES,
            clearGitTargetingEnv: true,
          },
        );
        if (statusRes.exitCode !== 0) {
          throw new Error(combineGitFailure(statusRes.stdout, statusRes.stderr, "git status failed."));
        }
        if (statusRes.stdoutTruncated) {
          throw new Error("Too many changed files to stage safely with all: true; stage narrower paths instead.");
        }
        const discovered = parsePorcelainZWorktreePaths(statusRes.stdout);
        const allowed: string[] = directExplicit.map((target) =>
          toRepoRelativeForGitWrite(repoRoot, target),
        );
        for (const repoRel of discovered) {
          const absPath = path.join(repoRoot, ...repoRel.split("/"));
          if (context.workspace.isPrivatePath(absPath)) {
            excludedPrivateCount += 1;
            continue;
          }
          if (
            fs.lstatSync(absPath, { throwIfNoEntry: false })?.isDirectory() &&
            context.workspace.containsPrivatePath(absPath)
          ) {
            // Never pass a directory containing private storage to `git add`; if it replaced
            // a tracked file, remove that tracked file from the index separately.
            trackedReplacedByPrivateDir.push(repoRel);
            continue;
          }
          if (!context.workspace.allowOutsideRoots && !context.workspace.contains(absPath)) {
            continue;
          }
          allowed.push(repoRel);
        }
        candidatePaths = allowed;
      } else {
        candidatePaths = parsed.paths!.map((target) => toRepoRelativeForGitWrite(repoRoot, target));
        targetLabel = `${parsed.paths!.length} path(s)`;
      }

      if (candidatePaths.length > 0) {
        const res = await runGitCommand(
          [
            "-c",
            "core.quotepath=false",
            "--literal-pathspecs",
            "add",
            parsed.trackedOnly ? "-u" : "-A",
            "--pathspec-from-file=-",
            "--pathspec-file-nul",
          ],
          repoRoot,
          context.signal,
          {
            timeoutMs,
            allowLocks: true,
            clearGitTargetingEnv: true,
            stdin: candidatePaths.join("\0"),
          },
        );
        if (res.exitCode !== 0) {
          throw new Error(combineGitFailure(res.stdout, res.stderr, "git add failed."));
        }
      }

      const remainingTrackedToRemove = trackedReplacedByPrivateDir.filter((dirRel) => {
        const prefix = `${dirRel}/`;
        return !candidatePaths.some((p) =>
          process.platform === "win32"
            ? p.toLowerCase().startsWith(prefix.toLowerCase())
            : p.startsWith(prefix),
        );
      });

      if (remainingTrackedToRemove.length > 0) {
        const rmRes = await runGitCommand(
          [
            "-c",
            "core.quotepath=false",
            "--literal-pathspecs",
            "rm",
            "--cached",
            "-q",
            "--ignore-unmatch",
            "--pathspec-from-file=-",
            "--pathspec-file-nul",
          ],
          repoRoot,
          context.signal,
          {
            timeoutMs,
            allowLocks: true,
            clearGitTargetingEnv: true,
            stdin: remainingTrackedToRemove.join("\0"),
          },
        );
        if (rmRes.exitCode !== 0) {
          const baseErr = combineGitFailure(rmRes.stdout, rmRes.stderr, "git rm --cached failed.");
          throw new Error(
            candidatePaths.length > 0
              ? `${baseErr} (Note: other paths were already staged before this removal failed.)`
              : baseErr,
          );
        }
      }

      const stagedAny = candidatePaths.length > 0 || trackedReplacedByPrivateDir.length > 0;
      const statResult = await readStagedStat(
        repoRoot,
        context.workspace,
        workspaceScope,
        context.signal,
        timeoutMs,
      );
      const lines = [
        !stagedAny ? `No eligible changes to stage (${targetLabel}).` : `Staged ${targetLabel}.`,
      ];
      if (excludedPrivateCount > 0) {
        lines.push(`Excluded ${excludedPrivateCount} private application path(s).`);
      }
      if (!statResult.ok) {
        lines.push("Staged changes summary unavailable.");
      } else if (statResult.stat.length > 0) {
        lines.push("", "Staged changes:", statResult.stat);
      } else {
        lines.push("No staged changes.");
      }
      const output = truncateMiddle(lines.join("\n"), MAX_MODEL_OUTPUT_CHARS);
      return {
        output,
        isError: false,
        rawOutput: {
          action: "stage",
          ...(parsed.all ? { all: true } : { paths: parsed.paths }),
          ...(excludedPrivateCount > 0 ? { excludedPrivateCount } : {}),
          type: "text",
          text: boundRawOutputText(output),
        },
      };
    }

    if (parsed.action === "unstage") {
      let scopeArgs: string[];
      let targetLabel: string;
      if (parsed.all) {
        if (parsed.resolvedPath !== undefined) {
          scopeArgs = [toRepoRelativeForGitWrite(repoRoot, parsed.resolvedPath)];
          targetLabel = `all staged changes in ${context.workspace.display(parsed.resolvedPath)}`;
        } else if (workspaceScope !== undefined && workspaceScope.length > 0) {
          scopeArgs = workspaceScope;
          targetLabel = "all staged changes in workspace scope";
        } else {
          scopeArgs = ["."];
          targetLabel = "all staged changes";
        }
      } else {
        scopeArgs = parsed.paths!.map((target) => toRepoRelativeForGitWrite(repoRoot, target));
        targetLabel = `${parsed.paths!.length} path(s)`;
      }

      // Refuse to unstage unresolved/conflicted index entries so merge conflict state is preserved.
      const unmerged = await listUnmergedRepoPaths(repoRoot, context.signal, timeoutMs);
      const conflictingTargets = unmerged.filter((rel) => repoRelMatchesScope(rel, scopeArgs));
      if (conflictingTargets.length > 0) {
        const shown =
          conflictingTargets.length <= 5
            ? conflictingTargets.join(", ")
            : `${conflictingTargets.slice(0, 5).join(", ")} (+${conflictingTargets.length - 5} more)`;
        throw new Error(
          `Cannot unstage conflicted/unmerged path(s): ${shown}. Resolve conflicts and stage them instead.`,
        );
      }

      const hasHead = (await readHeadSha(repoRoot, context.signal, timeoutMs)) !== undefined;

      // Always pass pathspecs via stdin (--pathspec-from-file=- --pathspec-file-nul) so:
      // 1) `git reset HEAD` is strictly index-only and never clears MERGE_HEAD,
      // 2) large path lists never hit Windows command-line length limits,
      // 3) unborn HEAD uses `git rm --cached -f` to safely unstage edited files without touching the working tree.
      const gitArgs = hasHead
        ? [
            "-c",
            "core.quotepath=false",
            "--literal-pathspecs",
            "reset",
            "-q",
            "HEAD",
            "--pathspec-from-file=-",
            "--pathspec-file-nul",
          ]
        : [
            "-c",
            "core.quotepath=false",
            "--literal-pathspecs",
            "rm",
            "--cached",
            "-f",
            "-r",
            "-q",
            "--ignore-unmatch",
            "--pathspec-from-file=-",
            "--pathspec-file-nul",
          ];

      const res = await runGitCommand(gitArgs, repoRoot, context.signal, {
        timeoutMs,
        allowLocks: true,
        clearGitTargetingEnv: true,
        stdin: scopeArgs.join("\0"),
      });
      if (res.exitCode !== 0) {
        throw new Error(combineGitFailure(res.stdout, res.stderr, "git unstage failed."));
      }
      const statResult = await readStagedStat(
        repoRoot,
        context.workspace,
        workspaceScope,
        context.signal,
        timeoutMs,
      );
      const lines = [`Unstaged ${targetLabel}.`];
      if (!statResult.ok) {
        lines.push("Remaining staged changes summary unavailable.");
      } else if (statResult.stat.length > 0) {
        lines.push("", "Remaining staged changes:", statResult.stat);
      } else {
        lines.push("No staged changes remaining.");
      }
      const output = truncateMiddle(lines.join("\n"), MAX_MODEL_OUTPUT_CHARS);
      return {
        output,
        isError: false,
        rawOutput: {
          action: "unstage",
          ...(parsed.all ? { all: true } : { paths: parsed.paths }),
          type: "text",
          text: boundRawOutputText(output),
        },
      };
    }

    // action === "commit"
    const { stagedPaths, indexFingerprint } = await readStagedDiffSnapshot(
      repoRoot,
      context.signal,
      timeoutMs,
    );
    validateStagedPathsForCommit(context.workspace, repoRoot, stagedPaths);

    const { symbolicRef, head: headBefore } = await readBranchAndHeadSummary(
      repoRoot,
      context.signal,
      timeoutMs,
    );
    const inProgressBefore = readInProgressStateFingerprint(gitDir);
    const expected = context.expectedGitCommitSnapshot;
    if (expected !== undefined) {
      const sameRepo =
        process.platform === "win32"
          ? repoRoot.toLowerCase() === expected.repoRoot.toLowerCase()
          : repoRoot === expected.repoRoot;
      if (
        !sameRepo ||
        symbolicRef !== expected.symbolicRef ||
        headBefore !== expected.head ||
        inProgressBefore !== expected.inProgressFingerprint ||
        indexFingerprint !== expected.indexFingerprint
      ) {
        throw new Error(
          "Commit aborted: repository branch, HEAD, merge state, or staged index changed while awaiting approval. Review the current Git status and retry.",
        );
      }
    }

    const gitArgs = [
      "-c",
      "core.quotepath=false",
      "commit",
      ...(parsed.amend ? ["--amend"] : []),
      ...(parsed.allowEmpty ? ["--allow-empty"] : []),
      "-F",
      "-",
    ];
    let res: Awaited<ReturnType<typeof runGitCommand>>;
    try {
      res = await runGitCommand(gitArgs, repoRoot, context.signal, {
        timeoutMs,
        allowLocks: true,
        clearGitTargetingEnv: true,
        stdin: parsed.message!,
      });
    } catch (error) {
      if (!context.signal.aborted) {
        const headAfter = await readHeadSha(repoRoot, new AbortController().signal, 5_000).catch(
          () => undefined,
        );
        if (headAfter !== undefined && headAfter !== headBefore) {
          const shortSha = headAfter.slice(0, 7);
          const output = `Error: ${errorMessage(error)}\nHEAD changed to ${shortSha} while this command ran (for example, during a post-commit hook or concurrent Git operation); verify git log before retrying.`;
          return {
            output,
            isError: true,
            rawOutput: {
              action: "commit",
              amend: parsed.amend,
              committed: "uncertain",
              headChanged: true,
              commit: shortSha,
              type: "text",
              text: boundRawOutputText(output),
            },
          };
        }
      }
      throw error;
    }
    if (res.exitCode !== 0) {
      const headAfter = await readHeadSha(repoRoot, context.signal, timeoutMs).catch(() => undefined);
      const baseError = combineGitFailure(res.stdout, res.stderr, "git commit failed.");
      if (headAfter !== undefined && headAfter !== headBefore) {
        const shortSha = headAfter.slice(0, 7);
        const output = `Error: ${baseError}\nHEAD changed to ${shortSha} while this command ran (for example, during a post-commit hook or concurrent Git operation); verify git log before retrying.`;
        return {
          output,
          isError: true,
          rawOutput: {
            action: "commit",
            amend: parsed.amend,
            committed: "uncertain",
            headChanged: true,
            commit: shortSha,
            type: "text",
            text: boundRawOutputText(output),
          },
        };
      }
      throw new Error(baseError);
    }
    const headAfter = await readHeadSha(repoRoot, context.signal, timeoutMs);
    const commitSha = headAfter?.slice(0, 7);
    const stdoutText = res.stdout.toString("utf8").trim();
    const stderrText = res.stderr.trim();
    const parts: string[] = [];
    if (stdoutText.length > 0) parts.push(stdoutText);
    if (stderrText.length > 0) parts.push(stderrText);
    if (parts.length === 0) {
      parts.push(
        parsed.amend
          ? `Amended commit${commitSha ? ` ${commitSha}` : ""}.`
          : `Created commit${commitSha ? ` ${commitSha}` : ""}.`,
      );
    }
    const output = truncateMiddle(parts.join("\n"), MAX_MODEL_OUTPUT_CHARS);
    return {
      output,
      isError: false,
      rawOutput: {
        action: "commit",
        amend: parsed.amend,
        ...(commitSha === undefined ? {} : { commit: commitSha }),
        type: "text",
        text: boundRawOutputText(output),
      },
    };
  } finally {
    release();
  }
}
