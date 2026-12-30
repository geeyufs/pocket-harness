import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import fs from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { buildChildEnv } from "./config.js";
import { windowsSystem32Path } from "./shell.js";

export interface LockMetadata {
  pid?: number;
  pidIdentity?: string;
  createdAt?: number;
  token?: string;
  ticket?: number;
  heartbeat?: boolean;
}

export interface LockSnapshot {
  mtimeMs: number;
  meta: LockMetadata | undefined;
}

export interface AcquireLockOptions {
  lockTimeoutMs: number;
  lockStaleMs: number;
  pollMs?: number;
  timeoutMessage?: string;
}

const DEFAULT_POLL_MS = 15;
const REMOTE_IDENTITY_CACHE_MS = 2_000;
const TICKET_PATTERN = /^ticket-(\d+)-([0-9a-f-]+)$/iu;
const CHOOSING_PREFIX = "choosing-";
const TRANSIENT_UNLINK_CODES = new Set(["EBUSY", "EPERM", "EACCES", "UNKNOWN"]);
const SYNC_UNLINK_RETRY_DELAYS_MS = [5, 15] as const;
const ASYNC_UNLINK_RETRY_DELAYS_MS = [25, 50, 100, 200, 400, 800, 1_500, 3_000, 5_000] as const;
const MAX_RELEASED_TOKENS = 1_000;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
let cachedCurrentProcessIdentity: string | null = null;
let warmCurrentProcessIdentityPromise: Promise<string | undefined> | undefined;
const remoteIdentityCache = new Map<number, { identity: string | undefined; checkedAt: number }>();
const inFlightRemoteIdentity = new Map<number, Promise<string | undefined>>();
const releasedLocalTokens = new Set<string>();
const pendingUnlinksByToken = new Map<string, number>();

function darwinPsEnv(): NodeJS.ProcessEnv {
  return { ...buildChildEnv(process.env), LC_ALL: "C", TZ: "UTC" };
}

function parseDarwinStartOutput(raw: string): string | undefined {
  const normalized = raw.trim().replace(/\s+/gu, " ");
  return normalized.length > 0 ? `darwin:${normalized}` : undefined;
}

function parseWindowsTicksOutput(raw: string): string | undefined {
  const trimmed = raw.trim();
  return /^\d+$/u.test(trimmed) ? `win32:${trimmed}` : undefined;
}

function readProcessIdentity(pid: number): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  if (pid === process.pid && cachedCurrentProcessIdentity !== null) {
    return cachedCurrentProcessIdentity;
  }
  try {
    if (process.platform === "win32") {
      const out = NodeChildProcess.execFileSync(
        windowsSystem32Path("WindowsPowerShell", "v1.0", "powershell.exe"),
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `$p = Get-Process -Id ${pid} -ErrorAction Stop; $p.StartTime.ToUniversalTime().Ticks`,
        ],
        { encoding: "utf8", timeout: 2_000, windowsHide: true, env: buildChildEnv(process.env), stdio: ["ignore", "pipe", "ignore"] },
      );
      return parseWindowsTicksOutput(out);
    }
    if (process.platform === "linux") {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = stat.lastIndexOf(")");
      if (closeParen < 0) return undefined;
      const fields = stat.slice(closeParen + 2).trim().split(/\s+/u);
      // Field 22 (index 19 after comm + state) is monotonic kernel start ticks since boot.
      const startTicks = fields[19] ?? "";
      return /^\d+$/u.test(startTicks) ? `linux:${startTicks}` : undefined;
    }
    if (process.platform === "darwin") {
      const out = NodeChildProcess.execFileSync(
        "/bin/ps",
        ["-o", "lstart=", "-p", String(pid)],
        { encoding: "utf8", timeout: 2_000, env: darwinPsEnv(), stdio: ["ignore", "pipe", "ignore"] },
      );
      return parseDarwinStartOutput(out);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function execProcessIdentityAsync(pid: number): Promise<string | undefined> {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(undefined);
  if (pid === process.pid && cachedCurrentProcessIdentity !== null) {
    return Promise.resolve(cachedCurrentProcessIdentity);
  }
  if (process.platform === "linux") {
    return Promise.resolve(readProcessIdentity(pid));
  }
  if (process.platform !== "win32" && process.platform !== "darwin") {
    return Promise.resolve(undefined);
  }
  return new Promise<string | undefined>((resolve) => {
    let settled = false;
    const finish = (value: string | undefined): void => {
      if (settled) return;
      settled = true;
      process.removeListener("exit", onExit);
      resolve(value);
    };
    let child: NodeChildProcess.ChildProcess | undefined;
    const onExit = (): void => {
      try {
        child?.kill();
      } catch {
        // Already exited.
      }
    };
    try {
      if (process.platform === "darwin") {
        child = NodeChildProcess.execFile(
          "/bin/ps",
          ["-o", "lstart=", "-p", String(pid)],
          { encoding: "utf8", timeout: 2_000, env: darwinPsEnv() },
          (error, stdout) => {
            if (error !== null) {
              finish(undefined);
              return;
            }
            finish(parseDarwinStartOutput(String(stdout ?? "")));
          },
        );
      } else {
        child = NodeChildProcess.execFile(
          windowsSystem32Path("WindowsPowerShell", "v1.0", "powershell.exe"),
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `$p = Get-Process -Id ${pid} -ErrorAction Stop; $p.StartTime.ToUniversalTime().Ticks`,
          ],
          {
            encoding: "utf8",
            timeout: 2_000,
            windowsHide: true,
            env: buildChildEnv(process.env),
          },
          (error, stdout) => {
            if (error !== null) {
              finish(undefined);
              return;
            }
            finish(parseWindowsTicksOutput(String(stdout ?? "")));
          },
        );
      }
      child.unref();
      (child.stdout as (NodeJS.ReadableStream & { unref?: () => void }) | null)?.unref?.();
      (child.stderr as (NodeJS.ReadableStream & { unref?: () => void }) | null)?.unref?.();
      (child.stdin as (NodeJS.WritableStream & { unref?: () => void }) | null)?.unref?.();
      process.once("exit", onExit);
    } catch {
      finish(undefined);
    }
  });
}

function readCachedProcessIdentitySync(pid: number): string | undefined {
  if (pid === process.pid && cachedCurrentProcessIdentity !== null) {
    return cachedCurrentProcessIdentity;
  }
  const now = Date.now();
  const cached = remoteIdentityCache.get(pid);
  if (cached !== undefined && now - cached.checkedAt < REMOTE_IDENTITY_CACHE_MS) {
    return cached.identity;
  }
  const identity = readProcessIdentity(pid);
  remoteIdentityCache.set(pid, { identity, checkedAt: now });
  return identity;
}

async function awaitIdentityWithinBudget(
  promise: Promise<string | undefined>,
  deadline: number,
  signal?: AbortSignal,
): Promise<string | undefined> {
  signal?.throwIfAborted();
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) return undefined;
  if (!Number.isFinite(remainingMs) && signal === undefined) return await promise;
  return await new Promise<string | undefined>((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      if (signal !== undefined) signal.removeEventListener("abort", onAbort);
    };
    const finish = (value: string | undefined): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onAbort = (): void => {
      fail(signal!.reason);
    };
    if (signal !== undefined) {
      if (signal.aborted) {
        fail(signal.reason);
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    if (Number.isFinite(remainingMs)) {
      timer = setTimeout(() => finish(undefined), remainingMs);
      timer.unref?.();
    }
    promise.then(finish, fail);
  });
}

async function readCachedProcessIdentityAsync(
  pid: number,
  deadline: number,
  signal?: AbortSignal,
): Promise<string | undefined> {
  signal?.throwIfAborted();
  if (pid === process.pid && cachedCurrentProcessIdentity !== null) {
    return cachedCurrentProcessIdentity;
  }
  const now = Date.now();
  const cached = remoteIdentityCache.get(pid);
  if (cached !== undefined && now - cached.checkedAt < REMOTE_IDENTITY_CACHE_MS) {
    return cached.identity;
  }
  if (deadline - now <= 0) return undefined;
  let pending = inFlightRemoteIdentity.get(pid);
  if (pending === undefined) {
    pending = execProcessIdentityAsync(pid).then((identity) => {
      remoteIdentityCache.set(pid, { identity, checkedAt: Date.now() });
      return identity;
    }).finally(() => {
      if (inFlightRemoteIdentity.get(pid) === pending) {
        inFlightRemoteIdentity.delete(pid);
      }
    });
    inFlightRemoteIdentity.set(pid, pending);
  }
  return await awaitIdentityWithinBudget(pending, deadline, signal);
}

/**
 * Resolve the current process's OS-native start identity without blocking the
 * event loop on Windows or macOS. Subsequent locks in this process automatically
 * include the cached identity once available.
 */
export function warmCurrentProcessIdentity(): Promise<string | undefined> {
  if (process.platform !== "win32" && process.platform !== "linux" && process.platform !== "darwin") {
    return Promise.resolve(undefined);
  }
  if (cachedCurrentProcessIdentity !== null) {
    return Promise.resolve(cachedCurrentProcessIdentity);
  }
  if (process.platform === "linux") {
    const resolved = readProcessIdentity(process.pid);
    if (resolved !== undefined) cachedCurrentProcessIdentity = resolved;
    return Promise.resolve(resolved);
  }
  if (warmCurrentProcessIdentityPromise !== undefined) {
    return warmCurrentProcessIdentityPromise;
  }
  warmCurrentProcessIdentityPromise = execProcessIdentityAsync(process.pid).then((value) => {
    if (value !== undefined) {
      cachedCurrentProcessIdentity = value;
    } else {
      warmCurrentProcessIdentityPromise = undefined;
    }
    return value;
  });
  return warmCurrentProcessIdentityPromise;
}

async function resolveCurrentProcessIdentityForLock(
  deadline: number,
  signal?: AbortSignal,
): Promise<string | undefined> {
  signal?.throwIfAborted();
  if (cachedCurrentProcessIdentity !== null) return cachedCurrentProcessIdentity;
  return await awaitIdentityWithinBudget(warmCurrentProcessIdentity(), deadline, signal);
}

function currentProcessIdentity(): string | undefined {
  if (process.platform === "linux") {
    if (cachedCurrentProcessIdentity === null) {
      const resolved = readProcessIdentity(process.pid);
      if (resolved !== undefined) cachedCurrentProcessIdentity = resolved;
      return resolved;
    }
    return cachedCurrentProcessIdentity;
  }
  if (process.platform === "win32" || process.platform === "darwin") {
    if (cachedCurrentProcessIdentity !== null) return cachedCurrentProcessIdentity;
    void warmCurrentProcessIdentity();
    return undefined;
  }
  return undefined;
}

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_BUFFER, 0, 0, Math.max(1, ms));
}

export function isProcessAlive(pid: number, expectedIdentity?: string): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
  if (expectedIdentity === undefined) return true;
  const identity = readProcessIdentity(pid);
  return identity === undefined || identity === expectedIdentity;
}

function parseLockMetadata(rawText: string): LockMetadata | undefined {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) return undefined;
  try {
    const raw: unknown = JSON.parse(trimmed);
    if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
      const record = raw as Record<string, unknown>;
      return {
        ...(typeof record.createdAt === "number" && Number.isFinite(record.createdAt)
          ? { createdAt: record.createdAt }
          : {}),
        ...(typeof record.pid === "number" && Number.isInteger(record.pid) && record.pid > 0
          ? { pid: record.pid }
          : {}),
        ...(typeof record.pidIdentity === "string" && record.pidIdentity.length > 0
          ? { pidIdentity: record.pidIdentity }
          : {}),
        ...(typeof record.token === "string" && record.token.length > 0
          ? { token: record.token }
          : {}),
        ...(typeof record.ticket === "number" && Number.isInteger(record.ticket) && record.ticket > 0
          ? { ticket: record.ticket }
          : {}),
        ...(record.heartbeat === true ? { heartbeat: true } : {}),
      };
    }
    return {};
  } catch {
    return undefined;
  }
}

// Read stat and contents from the exact same open file descriptor so a concurrent
// replacement can never pair a stale timestamp with a fresh owner's metadata.
function readLockSnapshot(filePath: string): LockSnapshot | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const stat = fs.fstatSync(fd);
    const raw = fs.readFileSync(fd, "utf8");
    return { mtimeMs: stat.mtimeMs, meta: parseLockMetadata(raw) };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

// Dead owners and tokens already released by this process are reclaimed immediately.
// A live PID is never evicted solely for exceeding staleMs. Once staleMs elapses
// without a heartbeat, if the owner recorded an exact OS-native process identity
// (Linux boot-relative start ticks, Windows FILETIME creation ticks, macOS ps lstart),
// we compare it so recycled PIDs are reclaimed while a blocked live owner is never evicted.
function isLockSnapshotStale(snapshot: LockSnapshot, staleMs: number): boolean {
  const now = Date.now();
  const meta = snapshot.meta;
  if (meta?.pid !== undefined) {
    if (meta.pid === process.pid && meta.token !== undefined && releasedLocalTokens.has(meta.token)) {
      return true;
    }
    if (!isProcessAlive(meta.pid)) {
      remoteIdentityCache.delete(meta.pid);
      return true;
    }
    if (now - snapshot.mtimeMs <= staleMs) return false;
    if (meta.pidIdentity === undefined) return false;
    const actualIdentity = readCachedProcessIdentitySync(meta.pid);
    if (actualIdentity === undefined) return false;
    return actualIdentity !== meta.pidIdentity;
  }
  if (now - snapshot.mtimeMs > staleMs) return true;
  if (meta?.createdAt !== undefined && now - meta.createdAt > staleMs) return true;
  return false;
}

async function isLockSnapshotStaleAsync(
  snapshot: LockSnapshot,
  staleMs: number,
  deadline: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const now = Date.now();
  const meta = snapshot.meta;
  if (meta?.pid !== undefined) {
    if (meta.pid === process.pid && meta.token !== undefined && releasedLocalTokens.has(meta.token)) {
      return true;
    }
    if (!isProcessAlive(meta.pid)) {
      remoteIdentityCache.delete(meta.pid);
      return true;
    }
    if (now - snapshot.mtimeMs <= staleMs) return false;
    if (meta.pidIdentity === undefined) return false;
    const actualIdentity = await readCachedProcessIdentityAsync(meta.pid, deadline, signal);
    if (actualIdentity === undefined) return false;
    return actualIdentity !== meta.pidIdentity;
  }
  if (now - snapshot.mtimeMs > staleMs) return true;
  if (meta?.createdAt !== undefined && now - meta.createdAt > staleMs) return true;
  return false;
}

function startLockHeartbeat(filePath: string, token: string, staleMs: number): () => void {
  const intervalMs = Math.max(1_000, Math.min(30_000, Math.floor(staleMs / 3)));
  const timer = setInterval(() => {
    const now = new Date();
    const snap = readLockSnapshot(filePath);
    if (snap?.meta?.token !== token) return;
    try {
      fs.utimesSync(filePath, now, now);
    } catch {
      // The file may have just been released.
    }
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

function isTransientUnlinkError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "";
  return TRANSIENT_UNLINK_CODES.has(code);
}

function markTokenReleased(token: string): void {
  releasedLocalTokens.add(token);
  if (releasedLocalTokens.size > MAX_RELEASED_TOKENS) {
    for (const candidate of releasedLocalTokens) {
      if (!pendingUnlinksByToken.has(candidate)) {
        releasedLocalTokens.delete(candidate);
        if (releasedLocalTokens.size <= MAX_RELEASED_TOKENS) break;
      }
    }
  }
}

function finishPendingUnlinkToken(token: string | undefined, removed: boolean): void {
  if (token === undefined) return;
  const remaining = (pendingUnlinksByToken.get(token) ?? 1) - 1;
  if (remaining <= 0) {
    pendingUnlinksByToken.delete(token);
    if (removed) releasedLocalTokens.delete(token);
  } else {
    pendingUnlinksByToken.set(token, remaining);
  }
}

function scheduleBackgroundUnlink(filePath: string, lockDir: string, token?: string): void {
  if (token !== undefined) {
    pendingUnlinksByToken.set(token, (pendingUnlinksByToken.get(token) ?? 0) + 1);
  }
  let timer: NodeJS.Timeout | undefined;
  let settled = false;
  const onExit = (): void => {
    try {
      fs.unlinkSync(filePath);
    } catch {
      // Best-effort cleanup on process exit.
    }
    cleanupEmptyDir(lockDir);
  };
  const done = (removed: boolean): void => {
    if (settled) return;
    settled = true;
    if (timer !== undefined) clearTimeout(timer);
    process.removeListener("exit", onExit);
    if (removed) cleanupEmptyDir(lockDir);
    finishPendingUnlinkToken(token, removed);
  };
  process.once("exit", onExit);

  let attempt = 0;
  const run = (): void => {
    const delayMs = ASYNC_UNLINK_RETRY_DELAYS_MS[Math.min(attempt, ASYNC_UNLINK_RETRY_DELAYS_MS.length - 1)]!;
    attempt += 1;
    timer = setTimeout(() => {
      void fs.promises.unlink(filePath).then(
        () => done(true),
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") {
            done(true);
            return;
          }
          if (isTransientUnlinkError(error)) {
            run();
            return;
          }
          done(false);
        },
      );
    }, delayMs);
    timer.unref?.();
  };
  run();
}

function safeUnlink(filePath: string): boolean {
  try {
    fs.unlinkSync(filePath);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

function releaseLockFileSync(filePath: string, lockDir: string, token?: string): boolean {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.unlinkSync(filePath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      if (!isTransientUnlinkError(error)) return false;
      const delayMs = SYNC_UNLINK_RETRY_DELAYS_MS[attempt];
      if (delayMs === undefined) {
        scheduleBackgroundUnlink(filePath, lockDir, token);
        return false;
      }
      sleepSync(delayMs);
    }
  }
}

async function releaseLockFileAsync(filePath: string, lockDir: string, token?: string): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.promises.unlink(filePath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      if (!isTransientUnlinkError(error)) return false;
      const delayMs = SYNC_UNLINK_RETRY_DELAYS_MS[attempt];
      if (delayMs === undefined) {
        scheduleBackgroundUnlink(filePath, lockDir, token);
        return false;
      }
      await delay(delayMs);
    }
  }
}

function cleanupEmptyDir(lockDir: string): void {
  try {
    fs.rmdirSync(lockDir);
  } catch {
    // Directory is still in use or already removed.
  }
}

function writeUniqueLockFile(filePath: string, payload: LockMetadata): void {
  const fd = fs.openSync(filePath, "wx", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(payload), "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function checkWaitStatus(
  lockDir: string,
  myToken: string,
  myTicket: number,
  staleMs: number,
): "ready" | "wait" | "evicted" {
  let entries: string[];
  try {
    entries = fs.readdirSync(lockDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "evicted";
    return "wait";
  }

  const myTicketName = `ticket-${myTicket}-${myToken}`;
  if (!entries.includes(myTicketName)) return "evicted";

  let mustWait = false;
  for (const name of entries) {
    if (name === myTicketName) continue;
    const entryPath = path.join(lockDir, name);
    if (name.startsWith(CHOOSING_PREFIX)) {
      const otherToken = name.slice(CHOOSING_PREFIX.length);
      if (otherToken === myToken) continue;
      if (releasedLocalTokens.has(otherToken)) {
        safeUnlink(entryPath);
        continue;
      }
      const snap = readLockSnapshot(entryPath);
      if (snap === undefined) {
        // The contender finished choosing after readdirSync; re-list so its new ticket is compared.
        return "wait";
      }
      if (isLockSnapshotStale(snap, staleMs)) {
        safeUnlink(entryPath);
        // Re-list after removing a stale choosing marker in case a ticket appeared first.
        return "wait";
      }
      mustWait = true;
      continue;
    }
    const match = TICKET_PATTERN.exec(name);
    if (match === null) continue;
    const otherTicket = Number.parseInt(match[1]!, 10);
    const otherToken = match[2]!;
    if (otherToken === myToken) continue;
    if (!Number.isSafeInteger(otherTicket) || otherTicket <= 0) continue;
    if (releasedLocalTokens.has(otherToken)) {
      safeUnlink(entryPath);
      continue;
    }

    const snap = readLockSnapshot(entryPath);
    if (snap === undefined) continue;
    if (isLockSnapshotStale(snap, staleMs)) {
      safeUnlink(entryPath);
      continue;
    }
    if (otherTicket < myTicket || (otherTicket === myTicket && otherToken < myToken)) {
      mustWait = true;
    }
  }
  return mustWait ? "wait" : "ready";
}

function registerTicketSync(
  lockDir: string,
  token: string,
): { choosingPath: string; choosingRemoved: boolean; ticketPath: string; ticket: number } {
  fs.mkdirSync(lockDir, { recursive: true });
  const choosingPath = path.join(lockDir, `${CHOOSING_PREFIX}${token}`);
  const pidIdentity = currentProcessIdentity();
  writeUniqueLockFile(choosingPath, {
    pid: process.pid,
    ...(pidIdentity === undefined ? {} : { pidIdentity }),
    createdAt: Date.now(),
    token,
  });
  let maxTicket = 0;
  try {
    for (const name of fs.readdirSync(lockDir)) {
      const match = TICKET_PATTERN.exec(name);
      if (match === null) continue;
      const parsed = Number.parseInt(match[1]!, 10);
      if (Number.isSafeInteger(parsed) && parsed > maxTicket) maxTicket = parsed;
    }
  } catch (error) {
    markTokenReleased(token);
    if (releaseLockFileSync(choosingPath, lockDir, token) && !pendingUnlinksByToken.has(token)) {
      releasedLocalTokens.delete(token);
    }
    throw error;
  }
  const ticket = maxTicket + 1;
  const ticketPath = path.join(lockDir, `ticket-${ticket}-${token}`);
  try {
    writeUniqueLockFile(ticketPath, {
      pid: process.pid,
      ...(pidIdentity === undefined ? {} : { pidIdentity }),
      createdAt: Date.now(),
      token,
      ticket,
      heartbeat: true,
    });
  } catch (error) {
    markTokenReleased(token);
    if (releaseLockFileSync(choosingPath, lockDir, token) && !pendingUnlinksByToken.has(token)) {
      releasedLocalTokens.delete(token);
    }
    throw error;
  }
  const choosingRemoved = releaseLockFileSync(choosingPath, lockDir);
  return { choosingPath, choosingRemoved, ticketPath, ticket };
}

export function acquireBakeryLockSync(
  lockPath: string,
  options: AcquireLockOptions,
): () => void {
  const lockDir = `${lockPath}.d`;
  const token = NodeCrypto.randomUUID();
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const deadline = Date.now() + options.lockTimeoutMs;
  const timeoutMessage =
    options.timeoutMessage ?? `Timed out waiting for lock ${lockPath}.`;

  let ticketInfo: { choosingPath: string; choosingRemoved: boolean; ticketPath: string; ticket: number } | undefined;
  try {
    while (ticketInfo === undefined) {
      try {
        ticketInfo = registerTicketSync(lockDir, token);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          if (Date.now() >= deadline) throw new Error(timeoutMessage);
          sleepSync(pollMs);
          continue;
        }
        throw error;
      }
    }

    while (true) {
      const status = checkWaitStatus(
        lockDir,
        token,
        ticketInfo.ticket,
        options.lockStaleMs,
      );
      if (status === "ready") break;
      if (status === "evicted") throw new Error(timeoutMessage);
      if (Date.now() >= deadline) throw new Error(timeoutMessage);
      sleepSync(pollMs);
    }

    const stopHeartbeat = startLockHeartbeat(
      ticketInfo.ticketPath,
      token,
      options.lockStaleMs,
    );
    let released = false;
    return () => {
      if (released) return;
      released = true;
      stopHeartbeat();
      markTokenReleased(token);
      let allRemoved = true;
      if (!ticketInfo!.choosingRemoved && !releaseLockFileSync(ticketInfo!.choosingPath, lockDir, token)) {
        allRemoved = false;
      }
      if (!releaseLockFileSync(ticketInfo!.ticketPath, lockDir, token)) {
        allRemoved = false;
      }
      if (allRemoved && !pendingUnlinksByToken.has(token)) {
        releasedLocalTokens.delete(token);
      }
      cleanupEmptyDir(lockDir);
    };
  } catch (error) {
    if (ticketInfo !== undefined) {
      markTokenReleased(token);
      let allRemoved = true;
      if (!releaseLockFileSync(ticketInfo.choosingPath, lockDir, token)) allRemoved = false;
      if (!releaseLockFileSync(ticketInfo.ticketPath, lockDir, token)) allRemoved = false;
      if (allRemoved && !pendingUnlinksByToken.has(token)) {
        releasedLocalTokens.delete(token);
      }
      cleanupEmptyDir(lockDir);
    }
    throw error;
  }
}

async function readLockSnapshotAsync(filePath: string): Promise<LockSnapshot | undefined> {
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(filePath, "r");
    const [stat, raw] = await Promise.all([handle.stat(), handle.readFile("utf8")]);
    return { mtimeMs: stat.mtimeMs, meta: parseLockMetadata(raw) };
  } catch {
    return undefined;
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
}

async function safeUnlinkAsync(filePath: string): Promise<boolean> {
  try {
    await fs.promises.unlink(filePath);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

async function writeUniqueLockFileAsync(filePath: string, payload: LockMetadata): Promise<void> {
  const handle = await fs.promises.open(filePath, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(payload), "utf8");
  } finally {
    await handle.close();
  }
}

async function checkWaitStatusAsync(
  lockDir: string,
  myToken: string,
  myTicket: number,
  staleMs: number,
  deadline: number,
  signal?: AbortSignal,
): Promise<"ready" | "wait" | "evicted"> {
  let entries: string[];
  try {
    entries = await fs.promises.readdir(lockDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "evicted";
    return "wait";
  }

  const myTicketName = `ticket-${myTicket}-${myToken}`;
  if (!entries.includes(myTicketName)) return "evicted";

  let mustWait = false;
  for (const name of entries) {
    if (name === myTicketName) continue;
    const entryPath = path.join(lockDir, name);
    if (name.startsWith(CHOOSING_PREFIX)) {
      const otherToken = name.slice(CHOOSING_PREFIX.length);
      if (otherToken === myToken) continue;
      if (releasedLocalTokens.has(otherToken)) {
        await safeUnlinkAsync(entryPath);
        continue;
      }
      const snap = await readLockSnapshotAsync(entryPath);
      if (snap === undefined) {
        return "wait";
      }
      if (await isLockSnapshotStaleAsync(snap, staleMs, deadline, signal)) {
        await safeUnlinkAsync(entryPath);
        return "wait";
      }
      mustWait = true;
      continue;
    }
    const match = TICKET_PATTERN.exec(name);
    if (match === null) continue;
    const otherTicket = Number.parseInt(match[1]!, 10);
    const otherToken = match[2]!;
    if (otherToken === myToken) continue;
    if (!Number.isSafeInteger(otherTicket) || otherTicket <= 0) continue;
    if (releasedLocalTokens.has(otherToken)) {
      await safeUnlinkAsync(entryPath);
      continue;
    }

    const snap = await readLockSnapshotAsync(entryPath);
    if (snap === undefined) continue;
    if (await isLockSnapshotStaleAsync(snap, staleMs, deadline, signal)) {
      await safeUnlinkAsync(entryPath);
      continue;
    }
    if (otherTicket < myTicket || (otherTicket === myTicket && otherToken < myToken)) {
      mustWait = true;
    }
  }
  return mustWait ? "wait" : "ready";
}

async function registerTicketAsync(
  lockDir: string,
  token: string,
  pidIdentity: string | undefined,
): Promise<{ choosingPath: string; choosingRemoved: boolean; ticketPath: string; ticket: number }> {
  await fs.promises.mkdir(lockDir, { recursive: true });
  const choosingPath = path.join(lockDir, `${CHOOSING_PREFIX}${token}`);
  await writeUniqueLockFileAsync(choosingPath, {
    pid: process.pid,
    ...(pidIdentity === undefined ? {} : { pidIdentity }),
    createdAt: Date.now(),
    token,
  });
  let maxTicket = 0;
  try {
    for (const name of await fs.promises.readdir(lockDir)) {
      const match = TICKET_PATTERN.exec(name);
      if (match === null) continue;
      const parsed = Number.parseInt(match[1]!, 10);
      if (Number.isSafeInteger(parsed) && parsed > maxTicket) maxTicket = parsed;
    }
  } catch (error) {
    markTokenReleased(token);
    if ((await releaseLockFileAsync(choosingPath, lockDir, token)) && !pendingUnlinksByToken.has(token)) {
      releasedLocalTokens.delete(token);
    }
    throw error;
  }
  const ticket = maxTicket + 1;
  const ticketPath = path.join(lockDir, `ticket-${ticket}-${token}`);
  try {
    await writeUniqueLockFileAsync(ticketPath, {
      pid: process.pid,
      ...(pidIdentity === undefined ? {} : { pidIdentity }),
      createdAt: Date.now(),
      token,
      ticket,
      heartbeat: true,
    });
  } catch (error) {
    markTokenReleased(token);
    if ((await releaseLockFileAsync(choosingPath, lockDir, token)) && !pendingUnlinksByToken.has(token)) {
      releasedLocalTokens.delete(token);
    }
    throw error;
  }
  const choosingRemoved = await releaseLockFileAsync(choosingPath, lockDir);
  return { choosingPath, choosingRemoved, ticketPath, ticket };
}

export async function acquireBakeryLock(
  lockPath: string,
  options: AcquireLockOptions & { signal?: AbortSignal },
): Promise<() => void> {
  const lockDir = `${lockPath}.d`;
  const token = NodeCrypto.randomUUID();
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const timeoutMessage =
    options.timeoutMessage ?? `Timed out waiting for lock ${lockPath}.`;
  const deadline = Date.now() + options.lockTimeoutMs;
  const pidIdentity = await resolveCurrentProcessIdentityForLock(deadline, options.signal);
  options.signal?.throwIfAborted();
  if (Date.now() >= deadline) throw new Error(timeoutMessage);

  let ticketInfo: { choosingPath: string; choosingRemoved: boolean; ticketPath: string; ticket: number } | undefined;
  try {
    while (ticketInfo === undefined) {
      options.signal?.throwIfAborted();
      try {
        ticketInfo = await registerTicketAsync(lockDir, token, pidIdentity);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          if (Date.now() >= deadline) throw new Error(timeoutMessage);
          await delay(pollMs, undefined, { signal: options.signal });
          continue;
        }
        throw error;
      }
    }

    while (true) {
      options.signal?.throwIfAborted();
      const status = await checkWaitStatusAsync(
        lockDir,
        token,
        ticketInfo.ticket,
        options.lockStaleMs,
        deadline,
        options.signal,
      );
      if (status === "ready") break;
      if (status === "evicted") throw new Error(timeoutMessage);
      if (Date.now() >= deadline) throw new Error(timeoutMessage);
      await delay(pollMs, undefined, { signal: options.signal });
    }

    options.signal?.throwIfAborted();
    const stopHeartbeat = startLockHeartbeat(
      ticketInfo.ticketPath,
      token,
      options.lockStaleMs,
    );
    let released = false;
    return () => {
      if (released) return;
      released = true;
      stopHeartbeat();
      markTokenReleased(token);
      let allRemoved = true;
      if (!ticketInfo!.choosingRemoved && !releaseLockFileSync(ticketInfo!.choosingPath, lockDir, token)) {
        allRemoved = false;
      }
      if (!releaseLockFileSync(ticketInfo!.ticketPath, lockDir, token)) {
        allRemoved = false;
      }
      if (allRemoved && !pendingUnlinksByToken.has(token)) {
        releasedLocalTokens.delete(token);
      }
      cleanupEmptyDir(lockDir);
    };
  } catch (error) {
    if (ticketInfo !== undefined) {
      markTokenReleased(token);
      let allRemoved = true;
      if (!(await releaseLockFileAsync(ticketInfo.choosingPath, lockDir, token))) allRemoved = false;
      if (!(await releaseLockFileAsync(ticketInfo.ticketPath, lockDir, token))) allRemoved = false;
      if (allRemoved && !pendingUnlinksByToken.has(token)) {
        releasedLocalTokens.delete(token);
      }
      cleanupEmptyDir(lockDir);
    }
    throw error;
  }
}
