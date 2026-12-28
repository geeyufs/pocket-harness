import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { throwIfAborted } from "../abort.js";

export async function statIfPresent(file: string) {
  try {
    return await fs.lstat(file, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function readSmallGitFile(file: string): Promise<string | undefined> {
  const stat = await statIfPresent(file);
  if (!stat?.isFile() || stat.size > 16_384n) return undefined;
  const handle = await fs.open(file, "r");
  try {
    if (statKey(await handle.stat({ bigint: true })) !== statKey(stat)) return undefined;
    const buffer = Buffer.alloc(16_385);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== Number(stat.size)) return undefined;
    return buffer.toString("utf8", 0, bytesRead).replace(/\r?\n$/u, "");
  } finally {
    await handle.close();
  }
}

function statKey(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mode, stat.mtimeNs, stat.ctimeNs].join(":");
}

const windows = process.platform === "win32";
const gitRootLocks = new Set([
  "HEAD.lock", "index.lock", "config.lock", "config.worktree.lock", "packed-refs.lock",
  "shallow.lock", "commondir.lock", "gitdir.lock", "ORIG_HEAD.lock", "FETCH_HEAD.lock",
  "MERGE_HEAD.lock", "CHERRY_PICK_HEAD.lock", "REVERT_HEAD.lock", "AUTO_MERGE.lock",
  "logs/HEAD.lock", "gc.pid.lock", "gc.log.lock",
].map((name) => windows ? name.toLowerCase() : name));

function normalizeGitRelative(name: string): string {
  return windows ? name.replace(/\\/gu, "/").toLowerCase() : name;
}

function isGitLockInRoot(name: string): boolean {
  const normalized = normalizeGitRelative(name);
  return gitRootLocks.has(normalized) ||
    /^t3-checkpoint-index-[^/]+\.lock$/u.test(normalized) ||
    /^(?:refs\/|logs\/refs\/|objects\/(?:info|pack)\/|reftable\/).*\.lock$/u.test(normalized);
}

const lockScanSubdirs = ["refs", "logs/refs", "objects/info", "objects/pack", "reftable"] as const;

async function isRealDirectory(target: string): Promise<boolean> {
  return (await statIfPresent(target))?.isDirectory() === true;
}

async function isGitMetadataRoot(directory: string): Promise<boolean> {
  return (await statIfPresent(path.join(directory, "HEAD")))?.isFile() === true;
}

async function hasLockInSubtree(
  directory: string,
  relativePrefix: string,
  signal: AbortSignal,
  deadline: number,
): Promise<boolean> {
  throwIfAborted(signal);
  if (Date.now() >= deadline) return false;
  if (!(await isRealDirectory(directory))) return false;
  if (Date.now() >= deadline) return false;
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
  for (const entry of entries) {
    throwIfAborted(signal);
    if (Date.now() >= deadline) return false;
    if (entry.isSymbolicLink()) continue;
    const relative = `${relativePrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      if (await hasLockInSubtree(path.join(directory, entry.name), relative, signal, deadline)) return true;
    } else if (isGitLockInRoot(relative)) {
      return true;
    }
  }
  return false;
}

async function hasLockInRealSubpath(
  root: string,
  segments: readonly string[],
  relativePrefix: string,
  signal: AbortSignal,
  deadline: number,
): Promise<boolean> {
  let current = root;
  for (const segment of segments) {
    throwIfAborted(signal);
    if (Date.now() >= deadline) return false;
    current = path.join(current, segment);
    if (!(await isRealDirectory(current))) return false;
  }
  if (Date.now() >= deadline) return false;
  return hasLockInSubtree(current, relativePrefix, signal, deadline);
}

async function hasLockInModules(
  directory: string,
  signal: AbortSignal,
  deadline: number,
): Promise<boolean> {
  throwIfAborted(signal);
  if (Date.now() >= deadline) return false;
  if (!(await isRealDirectory(directory))) return false;
  if (Date.now() >= deadline) return false;
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
  for (const entry of entries) {
    throwIfAborted(signal);
    if (Date.now() >= deadline) return false;
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const childDir = path.join(directory, entry.name);
    const hasHead = await isGitMetadataRoot(childDir);
    if (Date.now() >= deadline) return false;
    if (hasHead) {
      if (await hasLockInGitRoot(childDir, true, signal, deadline)) return true;
    } else {
      if (await hasLockInModules(childDir, signal, deadline)) return true;
    }
  }
  return false;
}

async function hasLockInGitRoot(
  root: string,
  scanWorktrees: boolean,
  signal: AbortSignal,
  deadline: number,
): Promise<boolean> {
  throwIfAborted(signal);
  if (Date.now() >= deadline) return false;
  if (!(await isRealDirectory(root))) return false;
  if (Date.now() >= deadline) return false;
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
  for (const entry of entries) {
    throwIfAborted(signal);
    if (Date.now() >= deadline) return false;
    if (entry.isSymbolicLink()) continue;
    const normalized = windows ? entry.name.toLowerCase() : entry.name;
    if (!entry.isDirectory() && isGitLockInRoot(normalized)) return true;
  }
  const logsDir = path.join(root, "logs");
  if (Date.now() < deadline && await isRealDirectory(logsDir)) {
    if (Date.now() >= deadline) return false;
    if ((await statIfPresent(path.join(logsDir, "HEAD.lock"))) !== undefined) return true;
  }
  for (const subdir of lockScanSubdirs) {
    if (Date.now() >= deadline) return false;
    if (await hasLockInRealSubpath(root, subdir.split("/"), subdir, signal, deadline)) return true;
  }
  if (scanWorktrees) {
    const worktreesDir = path.join(root, "worktrees");
    if (Date.now() < deadline && await isRealDirectory(worktreesDir)) {
      if (Date.now() >= deadline) return false;
      let worktrees;
      try {
        worktrees = await fs.readdir(worktreesDir, { withFileTypes: true });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      }
      if (worktrees !== undefined) {
        for (const wt of worktrees) {
          if (Date.now() >= deadline) return false;
          if (wt.isSymbolicLink() || !wt.isDirectory()) continue;
          if (await hasLockInGitRoot(path.join(worktreesDir, wt.name), false, signal, deadline)) return true;
        }
      }
    }
  }
  const modulesDir = path.join(root, "modules");
  if (Date.now() < deadline && await hasLockInModules(modulesDir, signal, deadline)) return true;
  return false;
}

export async function waitForGitLocksToClear(
  paths: readonly (readonly [string, string])[],
  signal: AbortSignal,
  options: { timeoutMs?: number; pollMs?: number } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 1_500;
  const pollMs = options.pollMs ?? 50;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    let locked = false;
    for (const [, target] of paths) {
      if (Date.now() >= deadline) return;
      if (await hasLockInGitRoot(target, true, signal, deadline)) {
        locked = true;
        break;
      }
    }
    if (!locked) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    await delay(Math.min(pollMs, remaining), undefined, { signal });
  }
}

function isTemporaryObjectDirectory(name: string, prefix = "tmp_objdir-"): boolean {
  const normalized = normalizeGitRelative(name);
  if (path.posix.dirname(normalized) !== "objects") return false;
  const base = path.posix.basename(normalized);
  return base.startsWith(prefix) && base.length > prefix.length;
}

export const MIN_REUSE_FILE_BYTES = 4_096n;

function isDisposableGitCacheInRoot(name: string): boolean {
  const normalized = normalizeGitRelative(name);
  return normalized === "t3-checkpoint-indexes" ||
    normalized.startsWith("t3-checkpoint-indexes/") ||
    normalized.startsWith("t3-checkpoint-index-") ||
    normalized === "index.t3-refresh" ||
    normalized === "index.t3-refresh.lock" ||
    normalized.startsWith("index.t3-refresh-");
}

async function childGitContext(
  parentGitRelative: string,
  parentInModules: boolean,
  childName: string,
  childPath: string,
): Promise<{ gitRelative: string; inModules: boolean }> {
  if (parentInModules) {
    if ((await statIfPresent(childPath))?.isDirectory() === true && await isGitMetadataRoot(childPath)) {
      return { gitRelative: "", inModules: false };
    }
    return { gitRelative: "", inModules: true };
  }
  const normalizedParent = normalizeGitRelative(parentGitRelative);
  const normalizedChild = normalizeGitRelative(childName);
  if (normalizedParent === "worktrees" && (await statIfPresent(childPath))?.isDirectory() === true) {
    return { gitRelative: "", inModules: false };
  }
  if (normalizedParent === "" && normalizedChild === "modules" && (await statIfPresent(childPath))?.isDirectory() === true) {
    return { gitRelative: "", inModules: true };
  }
  return {
    gitRelative: parentGitRelative === "" ? childName : `${parentGitRelative}/${childName}`,
    inModules: false,
  };
}

export interface ReuseBackupFiles {
  prefix: string;
  previousDir: string;
  currentFiles: ReadonlyMap<string, string>;
  previousFiles: ReadonlyMap<string, string>;
}

export async function inventory(
  paths: readonly (readonly [string, string])[],
  signal: AbortSignal,
  options: { content?: boolean; locks?: "ignore" | "track" } = {},
): Promise<{ bytes: number; state: string; digest: string; lockFiles: ReadonlyMap<string, string>; files: ReadonlyMap<string, string> }> {
  const { content, locks } = options;
  let bytes = 0;
  const state = createHash("sha256");
  const digest = createHash("sha256");
  const lockFiles = new Map<string, string>();
  const files = new Map<string, string>();
  const visit = async (
    name: string,
    file: string,
    relative = "",
    gitRelative = "",
    inModules = false,
  ): Promise<void> => {
    throwIfAborted(signal);
    if (!inModules && gitRelative !== "") {
      if (locks !== undefined && isDisposableGitCacheInRoot(gitRelative)) return;
      if (locks === "ignore" && isTemporaryObjectDirectory(gitRelative)) return;
      // During restore, only ignore T3's status scans. Other temporary object directories may hold in-flight Git writes.
      if (locks === "track" && isTemporaryObjectDirectory(gitRelative, "tmp_objdir-t3-status-")) return;
      if (locks !== undefined && isGitLockInRoot(gitRelative)) {
        if (locks === "track") {
          const stat = await statIfPresent(file);
          if (stat !== undefined) lockFiles.set(file, statKey(stat));
        }
        return;
      }
    }
    const stat = relative === "" ? await statIfPresent(file) : await fs.lstat(file, { bigint: true });
    // Directory timestamps also change when ignored transient entries are created or removed.
    const identity = stat === undefined ? null : locks !== undefined && stat.isDirectory()
      ? [stat.dev, stat.ino, stat.mode].join(":") : statKey(stat);
    state.update(JSON.stringify([name, identity]));
    if (stat === undefined) return;

    const type = stat.isDirectory() ? "directory" : stat.isFile() ? "file" : stat.isSymbolicLink() ? "link" : undefined;
    if (type === undefined) throw new Error(`Unsupported Git metadata entry: ${file}`);
    if (content) digest.update(JSON.stringify([name, type, Number(stat.mode & 0o7777n)]));
    if (type === "directory") {
      for (const child of (await fs.readdir(file)).sort()) {
        const childPath = path.join(file, child);
        const next = await childGitContext(gitRelative, inModules, child, childPath);
        await visit(`${name}/${child}`, childPath, relative === "" ? child : `${relative}/${child}`, next.gitRelative, next.inModules);
      }
    } else if (type === "link") {
      if (content) digest.update(JSON.stringify(await fs.readlink(file)));
    } else {
      bytes += Number(stat.size);
      if (content) {
        const handle = await fs.open(file, "r");
        try {
          if (statKey(await handle.stat({ bigint: true })) !== statKey(stat)) {
            throw new Error(`Git metadata changed while reading ${file}.`);
          }
          const fileHash = createHash("sha256");
          let read = 0;
          for await (const chunk of handle.createReadStream({ autoClose: false, signal })) {
            read += chunk.length;
            if (read > stat.size) throw new Error(`Git metadata grew while reading ${file}.`);
            fileHash.update(chunk);
          }
          if (read !== Number(stat.size) || statKey(await handle.stat({ bigint: true })) !== statKey(stat)) {
            throw new Error(`Git metadata changed while reading ${file}.`);
          }
          const fileDigest = fileHash.digest();
          digest.update(fileDigest);
          if (stat.size >= MIN_REUSE_FILE_BYTES) {
            files.set(name, `${stat.size}:${Number(stat.mode & 0o7777n)}:${fileDigest.toString("hex")}`);
          }
        } finally {
          await handle.close();
        }
      }
    }
  };
  for (const [name, file] of paths) await visit(name, file);
  return { bytes, state: state.digest("hex"), digest: digest.digest("hex"), lockFiles, files };
}

function shouldCopyGitRelative(gitRelative: string, inModules: boolean): boolean {
  if (inModules || gitRelative === "") return true;
  return !isGitLockInRoot(gitRelative) && !isTemporaryObjectDirectory(gitRelative) && !isDisposableGitCacheInRoot(gitRelative);
}

async function tryReuseFile(
  fileKey: string,
  prevPath: string,
  dstPath: string,
  size: bigint,
  mode: number,
  reuse: ReuseBackupFiles,
): Promise<boolean> {
  const currentSig = reuse.currentFiles.get(fileKey);
  if (currentSig === undefined || reuse.previousFiles.get(fileKey) !== currentSig) return false;
  try {
    const prevStat = await statIfPresent(prevPath);
    if (!prevStat?.isFile() || prevStat.size !== size || Number(prevStat.mode & 0o7777n) !== mode) return false;
    await fs.link(prevPath, dstPath);
    return true;
  } catch {
    return false;
  }
}

export async function copyGitMetadata(
  source: string,
  target: string,
  options: { reuse?: ReuseBackupFiles; signal?: AbortSignal } = {},
): Promise<void> {
  const { reuse, signal } = options;
  const copyEntry = async (
    src: string,
    dst: string,
    relative: string,
    gitRelative: string,
    inModules: boolean,
  ): Promise<void> => {
    if (signal !== undefined) throwIfAborted(signal);
    if (relative !== "" && !shouldCopyGitRelative(gitRelative, inModules)) return;
    const stat = await fs.lstat(src, { bigint: true });
    const mode = Number(stat.mode & 0o7777n);
    if (stat.isDirectory()) {
      await fs.mkdir(dst, { recursive: true });
      for (const child of await fs.readdir(src)) {
        const childSrc = path.join(src, child);
        const nextRel = relative === "" ? child : `${relative}/${child}`;
        const next = await childGitContext(gitRelative, inModules, child, childSrc);
        await copyEntry(childSrc, path.join(dst, child), nextRel, next.gitRelative, next.inModules);
      }
      await fs.chmod(dst, mode);
    } else if (stat.isSymbolicLink()) {
      await fs.symlink(await fs.readlink(src), dst);
    } else if (stat.isFile()) {
      const fileKey = reuse === undefined ? "" : relative === "" ? reuse.prefix : `${reuse.prefix}/${relative}`;
      const prevPath = reuse === undefined ? "" : relative === "" ? reuse.previousDir : path.join(reuse.previousDir, relative);
      if (reuse === undefined || !(await tryReuseFile(fileKey, prevPath, dst, stat.size, mode, reuse))) {
        await fs.copyFile(src, dst, fs.constants.COPYFILE_EXCL);
        await fs.chmod(dst, mode);
      }
    } else {
      throw new Error(`Unsupported Git metadata entry: ${src}`);
    }
  };
  await copyEntry(source, target, "", "", false);
}
