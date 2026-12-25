import * as NodeCrypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { rewriteJournalAtomicAsync, syncParentDirAsync } from "./io.js";
import { applyJournalRecord, computeFingerprints } from "./journal.js";
import { type ArrayFingerprints, MAX_SNAPSHOT_CACHE_SESSIONS, SESSION_ID_PATTERN, SessionNotFoundError, type SessionSummary, SNAPSHOT_GENERATION_KEY, type StoredSession } from "./types.js";
import { isValidJournalRecord, markLastTranscriptEntryPersisted, messageHasAttachment, metaFromSession, parseStoredSession, parseSummaryFile, summaryFromSession, transcriptEntryHasAttachment } from "./validation.js";
import type { SessionStoreRuntime } from "./runtime.js";

export class SessionStoreSummaries {
  constructor(private readonly rt: SessionStoreRuntime) {}

  async snapshotStartsWithNulAsync(id: string): Promise<boolean> {
    let handle: fs.promises.FileHandle | undefined;
    try {
      handle = await fs.promises.open(this.rt.paths.snapshotPath(id), "r");
      const first = Buffer.alloc(1);
      const { bytesRead } = await handle.read(first, 0, 1, 0);
      return bytesRead === 0 || first[0] === 0x00;
    } catch {
      return true;
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  async writeSummaryAsync(id: string, session: StoredSession, sourceSignature: string): Promise<boolean> {
    try {
      const target = this.rt.paths.summaryPath(id);
      const tempPath = `${target}.${process.pid}.${NodeCrypto.randomUUID()}.tmp`;
      const text = JSON.stringify({ ...summaryFromSession(session), sourceSignature });
      await this.rt.paths.ensureSessionsDirAsync();
      await fs.promises.writeFile(tempPath, text, "utf8");
      try {
        await fs.promises.rename(tempPath, target);
      } catch {
        await fs.promises.writeFile(target, text, "utf8");
        try {
          await fs.promises.unlink(tempPath);
        } catch {
          // The temp file may already be gone.
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  async hasFreshSummaryAsync(id: string, signature: string): Promise<boolean> {
    try {
      const raw: unknown = JSON.parse(await fs.promises.readFile(this.rt.paths.summaryPath(id), "utf8"));
      return parseSummaryFile(raw, id).sourceSignature === signature;
    } catch {
      return false;
    }
  }

  async getSummaryAsync(id: string): Promise<SessionSummary> {
    if (!SESSION_ID_PATTERN.test(id)) {
      throw new SessionNotFoundError(`Unknown session: ${id}`);
    }
    try {
      return await this.rt.readSummaryAsync(id);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new SessionNotFoundError(`Unknown session: ${id}`);
      }
      throw error;
    }
  }

  async readSummaryAsync(
    id: string,
    knownFiles?: { hasSummary?: boolean },
  ): Promise<SessionSummary> {
    const signature = await this.rt.paths.fileSignatureAsync(id);
    if (knownFiles?.hasSummary !== false) {
      try {
        const raw: unknown = JSON.parse(await fs.promises.readFile(this.rt.paths.summaryPath(id), "utf8"));
        const parsed = parseSummaryFile(raw, id);
        if (parsed.sourceSignature === signature && !(await this.snapshotStartsWithNulAsync(id))) {
          return parsed.summary;
        }
      } catch {
        // Missing or stale summary; rebuild it from the snapshot and journal below.
      }
    }
    return await this.rt.paths.withLockAsync(id, async () => {
      const result = await this.readCompositeLockedAsync(id, false, false);
      const summary = summaryFromSession(result.state);
      await this.writeSummaryAsync(id, result.state, result.signature);
      return summary;
    });
  }

  remember(
    id: string,
    state: StoredSession,
    signature: string,
    fingerprints: ArrayFingerprints,
    journalRecords: number,
    generation: number,
    summarySignature?: string,
  ): void {
    this.rt.cache.delete(id);
    this.rt.cache.set(id, {
      meta: structuredClone(metaFromSession(state)),
      fingerprints,
      lastAttachmentIndex: {
        messages: state.messages.findLastIndex(messageHasAttachment),
        archivedMessages: state.archivedMessages?.findLastIndex(messageHasAttachment) ?? -1,
        transcript: state.transcript.findLastIndex(transcriptEntryHasAttachment),
      },
      signature,
      ...(summarySignature === undefined ? {} : { summarySignature }),
      journalRecords,
      generation,
    });
    let withSnapshots = 0;
    for (const cached of this.rt.cache.values()) {
      if (cached.fingerprints.snapshots !== undefined) withSnapshots += 1;
    }
    if (withSnapshots > MAX_SNAPSHOT_CACHE_SESSIONS) {
      for (const cached of this.rt.cache.values()) {
        if (withSnapshots <= MAX_SNAPSHOT_CACHE_SESSIONS) break;
        if (cached.fingerprints.snapshots !== undefined) {
          cached.fingerprints.snapshots = undefined;
          withSnapshots -= 1;
        }
      }
    }
  }

  releaseSessionSnapshots(id: string): void {
    const cached = this.rt.cache.get(id);
    if (cached !== undefined) {
      cached.fingerprints.snapshots = undefined;
    }
  }

  async rememberCommittedSaveAsync(
    id: string,
    session: StoredSession,
    fingerprints: ArrayFingerprints,
    journalRecords: number,
    generation: number,
    knownJournalStat?: fs.Stats | null,
  ): Promise<void> {
  markLastTranscriptEntryPersisted(session.transcript);
    try {
      const signature = await this.rt.paths.fileSignatureAsync(id, knownJournalStat);
      const summaryWritten = await this.writeSummaryAsync(id, session, signature);
      this.remember(
        id,
        session,
        signature,
        fingerprints,
        journalRecords,
        generation,
        summaryWritten ? signature : undefined,
      );
    } catch {
      this.remember(id, session, "unavailable-after-commit", fingerprints, journalRecords, generation);
    }
  }

  async readCompositeLockedAsync(
    id: string,
    repairJournal = true,
    hydrate = true,
  ): Promise<{
    state: StoredSession;
    fingerprints: ArrayFingerprints;
    signature: string;
    journalRecords: number;
    generation: number;
  }> {
    const snapshotPath = this.rt.paths.snapshotPath(id);
    let text: string;
    try {
      text = await fs.promises.readFile(snapshotPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new SessionNotFoundError(`Unknown session: ${id}`);
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error(
        `Session ${id} is corrupt: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const rawGeneration =
      parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)[SNAPSHOT_GENERATION_KEY]
        : undefined;
    if (typeof rawGeneration !== "number" || !Number.isInteger(rawGeneration) || rawGeneration < 1) {
      throw new Error(`Session ${id} is corrupt: missing or invalid snapshot generation.`);
    }
    const generation = rawGeneration;
    let base = parseStoredSession(parsed);
    if (base.id !== id) {
      throw new Error(`Session file ${snapshotPath} contains a different session id.`);
    }
    let journalRecords = 0;
    const journalPath = this.rt.paths.journalPath(id);
    let journalText: string | undefined;
    try {
      journalText = await fs.promises.readFile(journalPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (journalText !== undefined && journalText.length > 0) {
      const lines = journalText.split(/\r?\n/u);
      const validLines: string[] = [];
      let rewriteJournal = journalText.includes("\r") || !journalText.endsWith("\n");
      let truncateTailOnly = !journalText.includes("\r") && !journalText.endsWith("\n");
      if (!journalText.endsWith("\n")) lines.pop();
      for (const line of lines) {
        if (line.trim().length === 0) continue;
        let record: unknown;
        try {
          record = JSON.parse(line);
        } catch {
          throw new Error(`Session ${id} journal is corrupt: an invalid complete record was found. The journal was preserved.`);
        }
        if (!isValidJournalRecord(record)) {
          throw new Error(`Session ${id} journal is corrupt: an invalid complete record was found. The journal was preserved.`);
        }
        const journalRecord = record;
        if (journalRecord.g < generation) {
          rewriteJournal = true;
          truncateTailOnly = false;
          continue;
        }
        if (journalRecord.g > generation) {
          throw new Error(`Session ${id} journal is corrupt: a record has a newer generation than the snapshot. The journal was preserved.`);
        }
        applyJournalRecord(base, journalRecord);
        journalRecords += 1;
        validLines.push(JSON.stringify(journalRecord));
      }
      base = parseStoredSession(base);
      if (rewriteJournal && repairJournal) {
        if (truncateTailOnly) {
          const complete = journalText.slice(0, journalText.lastIndexOf("\n") + 1);
          await fs.promises.truncate(journalPath, Buffer.byteLength(complete, "utf8"));
        } else {
          const repaired = validLines.length > 0 ? `${validLines.join("\n")}\n` : "";
          await rewriteJournalAtomicAsync(journalPath, repaired);
        }
      }
    }
    const state = hydrate ? await this.rt.attachments.hydrateAttachmentsAsync(id, base) : base;
    return {
      state,
      fingerprints: hydrate ? computeFingerprints(state, this.rt.largeStrings) : { messages: [], archivedMessages: [], transcript: [] },
      signature: await this.rt.paths.fileSignatureAsync(id),
      journalRecords,
      generation,
    };
  }

  async loadAsync(id: string): Promise<StoredSession> {
    if (!SESSION_ID_PATTERN.test(id)) {
      throw new SessionNotFoundError(`Unknown session: ${id}`);
    }
    return await this.rt.paths.enqueueSessionOp(id, () => this.rt.paths.withLockAsync(id, async () => {
      const result = await this.readCompositeLockedAsync(id);
      markLastTranscriptEntryPersisted(result.state.transcript);
      const summaryFresh =
        (await this.hasFreshSummaryAsync(id, result.signature)) ||
        (await this.writeSummaryAsync(id, result.state, result.signature));
      this.remember(
        id,
        result.state,
        result.signature,
        result.fingerprints,
        result.journalRecords,
        result.generation,
        summaryFresh ? result.signature : undefined,
      );
      return result.state;
    }));
  }

  exists(id: string): boolean {
    return SESSION_ID_PATTERN.test(id) && fs.existsSync(this.rt.paths.snapshotPath(id));
  }

  async tryReadCachedSummaryAsync(id: string): Promise<SessionSummary | undefined> {
    try {
      const raw: unknown = JSON.parse(await fs.promises.readFile(this.rt.paths.summaryPath(id), "utf8"));
      return parseSummaryFile(raw, id).summary;
    } catch {
      return undefined;
    }
  }

  async isCachedSubagentAsync(id: string): Promise<boolean> {
    if (!SESSION_ID_PATTERN.test(id)) return false;
    return (await this.tryReadCachedSummaryAsync(id))?.subagentParentSessionId !== undefined;
  }

  async makeCorruptSummaryAsync(id: string, error: unknown): Promise<SessionSummary> {
    const cached = await this.tryReadCachedSummaryAsync(id);
    let mtimeIso = cached?.updatedAt ?? new Date(0).toISOString();
    try {
      mtimeIso = (await fs.promises.stat(this.rt.paths.snapshotPath(id))).mtime.toISOString();
    } catch {
      // Keep cached or epoch timestamp if stat fails.
    }
    const reason = error instanceof Error ? error.message : String(error);
    return {
      ...(cached ?? {}),
      id,
      cwd: cached?.cwd ?? "",
      additionalDirectories: cached?.additionalDirectories ?? [],
      createdAt: cached?.createdAt ?? mtimeIso,
      updatedAt: mtimeIso,
      title: `[Damaged session: ${id}]`,
      corrupt: true,
      error: reason,
    };
  }

  async listAsync(): Promise<SessionSummary[]> {
    let names: string[];
    try {
      names = await fs.promises.readdir(this.rt.sessionsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const existingFiles = new Set(names);
    const ids: string[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -5);
      if (!SESSION_ID_PATTERN.test(id)) continue;
      ids.push(id);
    }
    return await this.listSummariesAsync(ids, existingFiles);
  }

  async listSummariesAsync(ids: readonly string[], existingFiles?: ReadonlySet<string>): Promise<SessionSummary[]> {
    const sessions: SessionSummary[] = [];
    const concurrency = Math.min(16, Math.max(1, ids.length));
    let nextIndex = 0;
    const workers = Array.from({ length: concurrency }, async () => {
      while (true) {
        const index = nextIndex++;
        if (index >= ids.length) return;
        const id = ids[index]!;
        try {
          sessions.push(
            await this.rt.readSummaryAsync(id, {
              hasSummary: existingFiles?.has(`${id}.json.meta`),
            }),
          );
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SessionNotFoundError) {
            continue;
          }
          sessions.push(await this.makeCorruptSummaryAsync(id, error));
        }
      }
    });
    await Promise.all(workers);
    sessions.sort((left, right) => {
      const leftCorrupt = left.corrupt === true ? 1 : 0;
      const rightCorrupt = right.corrupt === true ? 1 : 0;
      if (leftCorrupt !== rightCorrupt) return leftCorrupt - rightCorrupt;
      const updated = right.updatedAt.localeCompare(left.updatedAt);
      if (updated !== 0) return updated;
      return left.id.localeCompare(right.id);
    });
    return sessions;
  }

  async markSubagentIndexReadyAsync(): Promise<void> {
    await fs.promises.mkdir(this.rt.subagentIndexDir, { recursive: true });
    await fs.promises.writeFile(path.join(this.rt.subagentIndexDir, ".ready-v2"), "", { flag: "a", mode: 0o600 });
  }

  async addSubagentIndexEntryAsync(parentId: string | undefined, id: string): Promise<void> {
    if (parentId === undefined || !SESSION_ID_PATTERN.test(parentId)) return;
    await this.writeSubagentIndexMarkerAsync(parentId, id);
  }

  async writeSubagentIndexMarkerAsync(group: string, id: string): Promise<void> {
    const directory = path.join(this.rt.subagentIndexDir, group);
    const marker = path.join(directory, id);
    await fs.promises.mkdir(directory, { recursive: true });
    await fs.promises.writeFile(marker, "", { flag: "a", mode: 0o600 });
    if (this.rt.snapshotFsync) {
      await syncParentDirAsync(marker);
      await syncParentDirAsync(directory);
      await syncParentDirAsync(this.rt.subagentIndexDir);
    }
  }

  async removeSubagentIndexEntryAsync(parentId: string | undefined, id: string): Promise<void> {
    if (parentId === undefined || !SESSION_ID_PATTERN.test(parentId)) return;
    // Lookups also verify ownership, so a failed cleanup can only leave an unused marker.
    await fs.promises.unlink(path.join(this.rt.subagentIndexDir, parentId, id)).catch(() => {});
  }

  async initializeSubagentIndexAsync(): Promise<void> {
    try {
      await fs.promises.access(path.join(this.rt.subagentIndexDir, ".ready-v2"));
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    // Legacy sessions predate the index. Concurrent saves write their entries
    // before committing the session, and concurrent migrations are idempotent.
    for (const session of await this.rt.listAsync()) {
      await this.addSubagentIndexEntryAsync(session.subagentParentSessionId, session.id);
      if (session.corrupt === true) await this.writeSubagentIndexMarkerAsync(".unresolved", session.id);
    }
    await this.markSubagentIndexReadyAsync();
  }

  async readSubagentIndexGroupAsync(group: string): Promise<string[]> {
    try {
      const names = await fs.promises.readdir(path.join(this.rt.subagentIndexDir, group));
      return names.filter((id) => SESSION_ID_PATTERN.test(id));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  async listSubagentSessionsAsync(parentId: string): Promise<SessionSummary[]> {
    if (!SESSION_ID_PATTERN.test(parentId)) return [];
    let ids: string[];
    let unresolved: Set<string>;
    try {
      this.rt.subagentIndexInitialization ??= this.initializeSubagentIndexAsync().finally(() => {
        this.rt.subagentIndexInitialization = undefined;
      });
      await this.rt.subagentIndexInitialization;
      // Read unresolved IDs first so concurrent repair cannot move an ID past both reads.
      unresolved = new Set(await this.readSubagentIndexGroupAsync(".unresolved"));
      ids = await this.readSubagentIndexGroupAsync(parentId);
    } catch {
      return (await this.rt.listAsync()).filter((session) => session.subagentParentSessionId === parentId);
    }
    const summaries = await this.listSummariesAsync([...new Set([...ids, ...unresolved])]);
    for (const session of summaries) {
      if (!unresolved.has(session.id) || session.corrupt === true) continue;
      try {
        await this.addSubagentIndexEntryAsync(session.subagentParentSessionId, session.id);
        await fs.promises.unlink(path.join(this.rt.subagentIndexDir, ".unresolved", session.id));
      } catch {
        // Retry the repair on a later lookup if the marker could not be moved.
      }
    }
    return summaries.filter((session) => session.subagentParentSessionId === parentId);
  }

  async deleteSubagentSessionsAsync(parentId: string, retainedIds: ReadonlySet<string> = new Set()): Promise<void> {
    for (const child of await this.listSubagentSessionsAsync(parentId)) {
      if (!retainedIds.has(child.id)) {
        await this.rt.mutations.deleteAsync(child.id);
      }
    }
  }
}
