import * as NodeCrypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { acquireBakeryLock } from "../fileLock.js";
import { LOCK_POLL_MS, type StoredSession } from "./types.js";

export async function acquireLockAsync(
  lockPath: string,
  options: { lockTimeoutMs: number; lockStaleMs: number },
): Promise<() => void> {
  return await acquireBakeryLock(lockPath, {
    lockTimeoutMs: options.lockTimeoutMs,
    lockStaleMs: options.lockStaleMs,
    pollMs: LOCK_POLL_MS,
    timeoutMessage: `Timed out waiting for session lock ${lockPath}.`,
  });
}

const LOCK_RETRY_DELAYS_MS = [20, 40, 80, 160, 320] as const;

const TRANSIENT_LOCK_CODES = new Set(["EBUSY", "EPERM", "EACCES", "UNKNOWN"]);
const WINDOWS_USER_MAPPED_SECTION_ERRNO = -4094;

function isTransientLockError(error: unknown): boolean {
  const err = error as NodeJS.ErrnoException | undefined;
  const code = err?.code ?? "";
  return TRANSIENT_LOCK_CODES.has(code) || err?.errno === WINDOWS_USER_MAPPED_SECTION_ERRNO;
}

export async function retryWhileLockedAsync<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      const delay = LOCK_RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !isTransientLockError(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

const UNSUPPORTED_DIR_FSYNC_CODES = new Set(["EINVAL", "EBADF", "EPERM", "EROFS", "ENOTSUP", "EOPNOTSUPP"]);

export async function syncParentDirAsync(filePath: string): Promise<void> {
  if (process.platform === "win32") return;
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(path.dirname(filePath), "r");
    await handle.sync();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "";
    if (!UNSUPPORTED_DIR_FSYNC_CODES.has(code)) throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

const pendingDirParentSyncsAsync = new Set<string>();

export async function ensureDirDurableAsync(dirPath: string, fsync: boolean): Promise<void> {
  const resolved = path.resolve(dirPath);
  const firstCreated = await fs.promises.mkdir(resolved, { recursive: true });
  if (!fsync) return;
  if (firstCreated !== undefined) {
    let current = resolved;
    const topCreated = path.resolve(firstCreated);
    while (true) {
      pendingDirParentSyncsAsync.add(current);
      if (current === topCreated) break;
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  if (pendingDirParentSyncsAsync.size === 0) return;
  let current = resolved;
  while (true) {
    if (pendingDirParentSyncsAsync.has(current)) {
      await syncParentDirAsync(current);
      pendingDirParentSyncsAsync.delete(current);
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

export async function writeSnapshotAtomicAsync(
  filePath: string,
  text: string,
  fsync: boolean,
  ensureDir = true,
  mode?: number,
): Promise<void> {
  if (ensureDir) await ensureDirDurableAsync(path.dirname(filePath), fsync);
  const tempPath = `${filePath}.${process.pid}.${Date.now().toString(36)}.${NodeCrypto.randomUUID().slice(0, 8)}.tmp`;
  let renamed = false;
  try {
    if (fsync) {
      const handle = await fs.promises.open(tempPath, "w", mode);
      try {
        await handle.writeFile(text, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
    } else {
      await fs.promises.writeFile(tempPath, text, { encoding: "utf8", mode });
    }
    await retryWhileLockedAsync(() => fs.promises.rename(tempPath, filePath));
    renamed = true;
  } finally {
    if (!renamed) {
      try {
        await fs.promises.unlink(tempPath);
      } catch {
        // The temp file may already have been renamed or never created.
      }
    }
  }
}

export async function rewriteJournalAtomicAsync(
  journalPath: string,
  text: string,
  fsync = true,
): Promise<void> {
  await writeSnapshotAtomicAsync(journalPath, text, fsync, false);
  if (fsync) await syncParentDirAsync(journalPath);
}

export async function truncateFileAsync(
  filePath: string,
  byteLength: number,
  fsync = true,
): Promise<void> {
  await retryWhileLockedAsync(async () => {
    if (fsync) {
      const handle = await fs.promises.open(filePath, "r+");
      try {
        await handle.truncate(byteLength);
        await handle.sync();
      } finally {
        await handle.close();
      }
    } else {
      await fs.promises.truncate(filePath, byteLength);
    }
  });
}

export function snapshotSessionForSave(session: StoredSession): StoredSession {
  return {
    ...session,
    additionalDirectories: [...(session.additionalDirectories ?? [])],
    ...(session.clientSystemPrompt === undefined
      ? {}
      : { clientSystemPrompt: structuredClone(session.clientSystemPrompt) }),
    ...(session.lastCompaction === undefined
      ? {}
      : { lastCompaction: structuredClone(session.lastCompaction) }),
    ...(session.lastCacheUsage === undefined
      ? {}
      : { lastCacheUsage: { ...session.lastCacheUsage } }),
    ...(session.tokenUsage === undefined
      ? {}
      : { tokenUsage: { ...session.tokenUsage } }),
    ...(session.todos === undefined
      ? {}
      : { todos: structuredClone(session.todos) }),
    ...(session.loadedSkills === undefined
      ? {}
      : { loadedSkills: structuredClone(session.loadedSkills) }),
    ...(session.childSessionIds === undefined
      ? {}
      : { childSessionIds: [...session.childSessionIds] }),
    ...(session.cursors === undefined
      ? {}
      : { cursors: structuredClone(session.cursors) }),
    messages: [...session.messages],
    ...(session.archivedMessages === undefined
      ? {}
      : { archivedMessages: [...session.archivedMessages] }),
    transcript: [...session.transcript],
  };
}

async function syncFileAsync(filePath: string): Promise<void> {
  const handle = await fs.promises.open(filePath, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function appendJournalRecordAsync(
  journalPath: string,
  line: string,
  fsync = true,
): Promise<{ error: unknown; restored: boolean } | undefined> {
  let originalSize = 0;
  let existed = false;
  try {
    const stat = await retryWhileLockedAsync(() => fs.promises.stat(journalPath));
    existed = true;
    originalSize = stat.size;
    if (stat.size > 0) {
      const lastByteValue = await retryWhileLockedAsync(async () => {
        const handle = await fs.promises.open(journalPath, "r");
        try {
          const lastByte = Buffer.alloc(1);
          await handle.read(lastByte, 0, 1, stat.size - 1);
          return lastByte[0];
        } finally {
          await handle.close();
        }
      });
      if (lastByteValue !== 0x0a) {
        throw new Error("Session journal has an incomplete record; reload the session before saving.");
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  let wroteAll = false;
  for (let attempt = 0; ; attempt++) {
    try {
      if (!wroteAll) {
        if (fsync) {
          const handle = await fs.promises.open(journalPath, "a");
          try {
            await handle.writeFile(line, "utf8");
            wroteAll = true;
            await handle.sync();
          } finally {
            await handle.close();
          }
        } else {
          await fs.promises.appendFile(journalPath, line, "utf8");
          wroteAll = true;
        }
      } else if (fsync) {
        await syncFileAsync(journalPath);
      }
      if (fsync && !existed) await syncParentDirAsync(journalPath);
      return undefined;
    } catch (error) {
      if (wroteAll) {
        const delay = LOCK_RETRY_DELAYS_MS[attempt];
        if (delay !== undefined && isTransientLockError(error)) {
          await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }
        return { error, restored: false };
      }
      let restored = false;
      try {
        const bytes = Buffer.from(line, "utf8");
        const size = (await retryWhileLockedAsync(() => fs.promises.stat(journalPath))).size;
        const appended = size - originalSize;
        if (appended >= 0 && appended <= bytes.length) {
          const actual = await retryWhileLockedAsync(async () => {
            const handle = await fs.promises.open(journalPath, "r");
            const buf = Buffer.alloc(appended);
            let offset = 0;
            try {
              while (offset < appended) {
                const { bytesRead } = await handle.read(buf, offset, appended - offset, originalSize + offset);
                if (bytesRead === 0) break;
                offset += bytesRead;
              }
            } finally {
              await handle.close();
            }
            return { buf, offset };
          });
          if (actual.offset === appended && actual.buf.equals(bytes.subarray(0, appended))) {
            if (appended === bytes.length) {
              wroteAll = true;
              if (fsync) {
                await retryWhileLockedAsync(() => syncFileAsync(journalPath));
                if (!existed) await syncParentDirAsync(journalPath);
              }
              return undefined;
            }
            if (appended > 0) await truncateFileAsync(journalPath, originalSize, fsync);
            restored = true;
          }
        }
      } catch (inspectionError) {
        if (!existed && (inspectionError as NodeJS.ErrnoException).code === "ENOENT") {
          restored = true;
        }
      }
      const delay = LOCK_RETRY_DELAYS_MS[attempt];
      if (restored && delay !== undefined && isTransientLockError(error)) {
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }
      return { error, restored };
    }
  }
}
