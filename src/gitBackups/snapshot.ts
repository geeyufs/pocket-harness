import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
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

function isGitLock(relative: string): boolean {
  // A shared Git directory can also contain each linked checkout's private Git directory.
  const normalized = windows ? relative.replace(/\\/gu, "/").toLowerCase() : relative;
  const name = normalized.replace(/^worktrees\/[^/]+\//u, "");
  return gitRootLocks.has(name) || /^(?:refs\/|logs\/refs\/|objects\/(?:info|pack)\/|reftable\/).*\.lock$/u.test(name);
}

export async function inventory(
  paths: readonly (readonly [string, string])[],
  signal: AbortSignal,
  options: { content?: boolean; locks?: "ignore" | "track" } = {},
): Promise<{ bytes: number; state: string; digest: string; lockFiles: ReadonlyMap<string, string> }> {
  const { content, locks } = options;
  let bytes = 0;
  const state = createHash("sha256");
  const digest = createHash("sha256");
  const lockFiles = new Map<string, string>();
  const visit = async (name: string, file: string, relative = ""): Promise<void> => {
    throwIfAborted(signal);
    if (locks !== undefined && isGitLock(relative)) {
      if (locks === "track") {
        const stat = await statIfPresent(file);
        if (stat !== undefined) lockFiles.set(file, statKey(stat));
      }
      return;
    }
    const stat = relative === "" ? await statIfPresent(file) : await fs.lstat(file, { bigint: true });
    // Directory timestamps also change when an ignored lock is created or removed.
    const identity = stat === undefined ? null : locks !== undefined && stat.isDirectory()
      ? [stat.dev, stat.ino, stat.mode].join(":") : statKey(stat);
    state.update(JSON.stringify([name, identity]));
    if (stat === undefined) return;

    const type = stat.isDirectory() ? "directory" : stat.isFile() ? "file" : stat.isSymbolicLink() ? "link" : undefined;
    if (type === undefined) throw new Error(`Unsupported Git metadata entry: ${file}`);
    if (content) digest.update(JSON.stringify([name, type, Number(stat.mode & 0o777n)]));
    if (type === "directory") {
      for (const child of (await fs.readdir(file)).sort()) {
        await visit(`${name}/${child}`, path.join(file, child), relative === "" ? child : `${relative}/${child}`);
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
          digest.update(fileHash.digest());
        } finally {
          await handle.close();
        }
      }
    }
  };
  for (const [name, file] of paths) await visit(name, file);
  return { bytes, state: state.digest("hex"), digest: digest.digest("hex"), lockFiles };
}

export function copyGitMetadata(source: string, target: string): Promise<void> {
  return fs.cp(source, target, {
    recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true,
    filter: (file) => !isGitLock(path.relative(source, file)),
  });
}
