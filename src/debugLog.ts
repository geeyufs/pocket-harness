import * as fs from "node:fs";
import * as path from "node:path";

export const DEBUG_LOG_FILE = "debug.log";
export const SESSIONS_LOG_FILE = "sessions.log";
export const DEFAULT_MAX_LOG_BYTES = 10 * 1024 * 1024;
const MAX_TRACKED_DIRS = 256;
const ROTATE_LOCK_STALE_MS = 10_000;

const ensuredDirs = new Set<string>();

function ensureDirOnce(dataDir: string): void {
  if (ensuredDirs.has(dataDir)) return;
  fs.mkdirSync(dataDir, { recursive: true });
  if (ensuredDirs.size >= MAX_TRACKED_DIRS) ensuredDirs.clear();
  ensuredDirs.add(dataDir);
}

function fileSizeOrZero(filePath: string): number {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

function tryReapStaleLock(lockPath: string): boolean {
  const reapPath = `${lockPath}.reap`;
  try {
    const fd = fs.openSync(reapPath, "wx", 0o600);
    fs.closeSync(fd);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") return false;
    try {
      if (Date.now() - fs.statSync(reapPath).mtimeMs >= ROTATE_LOCK_STALE_MS) {
        fs.rmSync(reapPath, { force: true });
      }
    } catch {
      // Ignore cleanup race on stale reap marker.
    }
    return false;
  }
  try {
    const ageMs = Date.now() - fs.statSync(lockPath).mtimeMs;
    if (ageMs >= ROTATE_LOCK_STALE_MS) {
      fs.rmSync(lockPath, { force: true });
      return true;
    }
    return false;
  } catch {
    return true;
  } finally {
    try {
      fs.rmSync(reapPath, { force: true });
    } catch {
      // Ignore best-effort reap marker cleanup.
    }
  }
}

function tryAcquireRotateLock(lockPath: string): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      fs.closeSync(fd);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") return false;
      try {
        const ageMs = Date.now() - fs.statSync(lockPath).mtimeMs;
        if (ageMs >= ROTATE_LOCK_STALE_MS && tryReapStaleLock(lockPath)) {
          continue;
        }
      } catch {
        continue;
      }
      return false;
    }
  }
  return false;
}

function rotateLogFileIfNeeded(filePath: string, lineBytes: number, maxBytes: number): void {
  if (maxBytes <= 0) return;
  const currentSize = fileSizeOrZero(filePath);
  if (currentSize <= 0 || currentSize + lineBytes <= maxBytes) return;
  const lockPath = `${filePath}.rotate.lock`;
  if (!tryAcquireRotateLock(lockPath)) return;
  try {
    // Re-check size inside the lock so two processes cannot double-rotate and discard .1.
    const lockedSize = fileSizeOrZero(filePath);
    if (lockedSize <= 0 || lockedSize + lineBytes <= maxBytes) return;
    // Never delete .1 before rename; renameSync replaces .1 atomically when possible and
    // preserves the existing backup untouched if the source or destination is locked.
    fs.renameSync(filePath, `${filePath}.1`);
  } catch {
    // If another process holds the file open, keep appending rather than losing logs or .1.
  } finally {
    try {
      fs.rmSync(lockPath, { force: true });
    } catch {
      // Ignore best-effort lock cleanup errors.
    }
  }
}

function appendLogFile(
  dataDir: string,
  fileName: string,
  message: string,
  prefix: string,
  errorLabel: string,
  mirrorToStderr: boolean,
  maxBytes = DEFAULT_MAX_LOG_BYTES,
): void {
  if (mirrorToStderr) {
    process.stderr.write(`[${prefix}] ${message}\n`);
  }
  const line = `${new Date().toISOString()} [${prefix}] ${message}\n`;
  const lineBytes = Buffer.byteLength(line, "utf8");
  const filePath = path.join(dataDir, fileName);
  try {
    ensureDirOnce(dataDir);
    rotateLogFileIfNeeded(filePath, lineBytes, maxBytes);
    try {
      fs.appendFileSync(filePath, line, { encoding: "utf8", mode: 0o600 });
    } catch (appendError) {
      if ((appendError as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw appendError;
      ensuredDirs.delete(dataDir);
      ensureDirOnce(dataDir);
      fs.appendFileSync(filePath, line, { encoding: "utf8", mode: 0o600 });
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[${prefix}] Could not write ${errorLabel}: ${detail}\n`);
  }
}

export function writeDebugLog(dataDir: string, message: string, prefix: string, maxBytes?: number): void {
  appendLogFile(dataDir, DEBUG_LOG_FILE, message, prefix, "debug log", true, maxBytes);
}

export function writeSessionsLog(dataDir: string, message: string, prefix = "session", maxBytes?: number): void {
  appendLogFile(dataDir, SESSIONS_LOG_FILE, message, prefix, "sessions log", false, maxBytes);
}

export function writeTokenLog(dataDir: string, message: string, maxBytes?: number): void {
  writeSessionsLog(dataDir, message, "TOKENS", maxBytes);
}
