import * as fs from "node:fs";
import * as path from "node:path";
import { acquireLockAsync, ensureDirDurableAsync } from "./io.js";
import { SESSION_ID_PATTERN } from "./types.js";
import type { SessionStoreRuntime } from "./runtime.js";

export class SessionStorePaths {
  constructor(private readonly rt: SessionStoreRuntime) {}

  async ensureSessionsDirAsync(): Promise<void> {
    if (this.rt.sessionsDirReady) return;
    await ensureDirDurableAsync(this.rt.sessionsDir, this.rt.snapshotFsync);
    this.rt.sessionsDirReady = true;
  }

  bumpDeleteEpoch(id: string): number {
    const next = (this.rt.deleteEpochs.get(id) ?? 0) + 1;
    this.rt.deleteEpochs.set(id, next);
    if (this.rt.deleteEpochs.size > 1024) {
      const oldest = this.rt.deleteEpochs.keys().next().value;
      if (oldest !== undefined && oldest !== id) this.rt.deleteEpochs.delete(oldest);
    }
    return next;
  }

    enqueueSessionOp<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.rt.sessionOpQueues.get(id) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const settled = run.then(() => undefined, () => undefined);
    this.rt.sessionOpQueues.set(id, settled);
    void settled.finally(() => {
      if (this.rt.sessionOpQueues.get(id) === settled) {
        this.rt.sessionOpQueues.delete(id);
      }
    });
    return run;
  }

  snapshotPath(id: string): string {
    return path.join(this.rt.sessionsDir, `${id}.json`);
  }

  journalPath(id: string): string {
    return path.join(this.rt.sessionsDir, `${id}.jsonl`);
  }

  summaryPath(id: string): string {
    return path.join(this.rt.sessionsDir, `${id}.json.meta`);
  }

  lockPath(id: string): string {
    return path.join(this.rt.sessionsDir, `${id}.json.lock`);
  }

  cursorPath(id: string, cursorId: string): string {
    if (!SESSION_ID_PATTERN.test(id) || !SESSION_ID_PATTERN.test(cursorId)) throw new Error("Invalid session or cursor id.");
    return path.join(this.rt.sessionsDir, `${id}.cursors`, `${cursorId}.json`);
  }

  cursorChunkDir(id: string): string {
    if (!SESSION_ID_PATTERN.test(id)) throw new Error("Invalid session id.");
    return path.join(this.rt.sessionsDir, `${id}.cursor-chunks`);
  }

  cursorChunkPath(id: string, hash: string): string {
    if (!/^[a-f0-9]{64}$/u.test(hash)) throw new Error("Invalid cursor checkpoint chunk reference.");
    return path.join(this.cursorChunkDir(id), `${hash}.json`);
  }

  attachmentDir(id: string): string {
    if (!SESSION_ID_PATTERN.test(id)) throw new Error("Invalid session id.");
    return path.join(this.rt.sessionsDir, `${id}.attachments`);
  }

  shellOutputDirectory(id: string): string {
    if (!SESSION_ID_PATTERN.test(id)) throw new Error("Invalid session id.");
    return path.join(this.rt.sessionsDir, `${id}.shell-output`);
  }

  turnFileDirectory(id: string): string {
    if (!SESSION_ID_PATTERN.test(id)) throw new Error("Invalid session id.");
    return path.join(this.rt.sessionsDir, `${id}.turn-files`);
  }

  tempImageDirectory(id: string): string {
    if (!SESSION_ID_PATTERN.test(id)) throw new Error("Invalid session id.");
    return path.join(this.rt.sessionsDir, `${id}.temp-images`);
  }

    async withLockAsync<T>(id: string, fn: () => Promise<T>): Promise<T> {
    await this.ensureSessionsDirAsync();
    const release = await acquireLockAsync(this.lockPath(id), {
      lockTimeoutMs: this.rt.lockTimeoutMs,
      lockStaleMs: this.rt.lockStaleMs,
    });
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async fileSignatureAsync(id: string, knownJournalStat?: fs.Stats | null): Promise<string> {
    const snapshotPath = this.snapshotPath(id);
    const snapshotStatPromise = fs.promises.stat(snapshotPath);
    if (knownJournalStat !== undefined) {
      const snapshotStat = await snapshotStatPromise;
      const journalPart = knownJournalStat !== null
        ? `${knownJournalStat.size}:${knownJournalStat.mtimeMs}`
        : "missing";
      return `${snapshotStat.size}:${snapshotStat.mtimeMs}|${journalPart}`;
    }
    const journalStatPromise = fs.promises.stat(this.journalPath(id)).catch(() => null);
    const [snapshotStat, journalStat] = await Promise.all([snapshotStatPromise, journalStatPromise]);
    const journalPart = journalStat !== null
      ? `${journalStat.size}:${journalStat.mtimeMs}`
      : "missing";
    return `${snapshotStat.size}:${snapshotStat.mtimeMs}|${journalPart}`;
  }
}
