import * as fs from "node:fs";
import * as path from "node:path";

const WINDOWS_LOCK_CODES = new Set(["EBUSY", "EPERM", "EACCES", "UNKNOWN"]);
const WINDOWS_USER_MAPPED_SECTION_ERRNO = -4094;
const DEFAULT_RETRY_DELAYS_MS = [20, 40, 80, 160, 320] as const;

export function isTransientWindowsLockError(error: unknown): boolean {
  if (process.platform !== "win32") return false;
  const err = error as NodeJS.ErrnoException | undefined;
  return WINDOWS_LOCK_CODES.has(err?.code ?? "") || err?.errno === WINDOWS_USER_MAPPED_SECTION_ERRNO;
}

export function isNoSpaceError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOSPC" || code === "EDQUOT";
}

function isPermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EACCES" || code === "EPERM";
}

export async function makeDirectoriesWritableForRemoval(target: string): Promise<void> {
  let stat;
  try {
    stat = await fs.promises.lstat(target, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    const mode = Number(stat.mode & 0o7777n);
    if ((mode & 0o700) !== 0o700) {
      try {
        await fs.promises.chmod(target, mode | 0o700);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      }
    }
    let entries: string[];
    try {
      entries = await fs.promises.readdir(target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return;
      throw error;
    }
    for (const name of entries) {
      await makeDirectoriesWritableForRemoval(path.join(target, name));
    }
  } else if (process.platform === "win32" && stat.isFile() && stat.nlink <= 1n) {
    const mode = Number(stat.mode & 0o7777n);
    if ((mode & 0o200) === 0) {
      try {
        await fs.promises.chmod(target, mode | 0o600);
      } catch {
        // Ignore if file disappeared or cannot be chmodded.
      }
    }
  }
}

export async function removeTree(
  target: string,
  options?: { retryDelaysMs?: readonly number[] },
): Promise<void> {
  const retryDelays = options?.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  let fixedPermissions = false;
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.promises.rm(target, { recursive: true, force: true });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
      if (!fixedPermissions && isPermissionError(error)) {
        fixedPermissions = true;
        await makeDirectoriesWritableForRemoval(target).catch(() => {});
        try {
          await fs.promises.rm(target, { recursive: true, force: true });
          return;
        } catch (retryError) {
          if ((retryError as NodeJS.ErrnoException)?.code === "ENOENT") return;
          error = retryError;
        }
      }
      const delayMs = isTransientWindowsLockError(error) ? retryDelays[attempt] : undefined;
      if (delayMs === undefined) throw error;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

export async function unlinkWithRetry(
  target: string,
  options?: { retryDelaysMs?: readonly number[] },
): Promise<boolean> {
  const retryDelays = options?.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.promises.unlink(target);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false;
      const delayMs = isTransientWindowsLockError(error) ? retryDelays[attempt] : undefined;
      if (delayMs === undefined) throw error;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

export async function rmdirIfEmpty(
  target: string,
  options?: { retryDelaysMs?: readonly number[] },
): Promise<void> {
  const retryDelays = options?.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.promises.rmdir(target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTEMPTY" || code === "EEXIST" || code === "ENOTDIR") return;
      const delayMs = isTransientWindowsLockError(error) ? retryDelays[attempt] : undefined;
      if (delayMs === undefined) throw error;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}
