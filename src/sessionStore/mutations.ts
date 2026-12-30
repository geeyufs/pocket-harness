import * as fs from "node:fs";
import * as path from "node:path";
import { appendJournalRecordAsync, snapshotSessionForSave, syncParentDirAsync, writeSnapshotAtomicAsync } from "./io.js";
import { buildJournalRecord, computeFingerprints } from "./journal.js";
import { ARRAY_FIELDS, type JournalRecord, SESSION_ID_PATTERN, SessionConflictError, SessionNotFoundError, SNAPSHOT_GENERATION_KEY, type StoredSession } from "./types.js";
import { hasSessionAttachments, markLastTranscriptEntryPersisted } from "./validation.js";
import type { SessionStoreRuntime } from "./runtime.js";

export class SessionStoreMutations {
  constructor(private readonly rt: SessionStoreRuntime) {}

  async deleteAsync(id: string): Promise<boolean> {
    if (!SESSION_ID_PATTERN.test(id)) return false;
    this.rt.paths.bumpDeleteEpoch(id);
    return await this.rt.paths.enqueueSessionOp(id, async () => {
      try {
        await fs.promises.access(this.rt.sessionsDir);
      } catch {
        return false;
      }
      return await this.rt.paths.withLockAsync(id, async () => {
        const summary = await this.rt.summaries.tryReadCachedSummaryAsync(id);
        const parentId = summary === undefined
          ? (await this.rt.summaries.readCompositeLockedAsync(id, false, false).catch(() => undefined))?.state.subagentParentSessionId
          : summary.subagentParentSessionId;
        let removed = false;
        try {
          await fs.promises.unlink(this.rt.paths.snapshotPath(id));
          removed = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        try {
          await fs.promises.unlink(this.rt.paths.journalPath(id));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        try {
          await fs.promises.unlink(this.rt.paths.summaryPath(id));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        await Promise.all([
          this.rt.summaries.removeSubagentIndexEntryAsync(parentId, id),
          fs.promises.rm(path.join(this.rt.sessionsDir, `${id}.cursors`), { recursive: true, force: true }),
          fs.promises.rm(this.rt.paths.cursorChunkDir(id), { recursive: true, force: true }),
          fs.promises.rm(this.rt.paths.attachmentDir(id), { recursive: true, force: true }),
          fs.promises.rm(this.rt.paths.shellOutputDirectory(id), { recursive: true, force: true }),
          fs.promises.rm(this.rt.paths.turnFileDirectory(id), { recursive: true, force: true }),
          fs.promises.rm(this.rt.paths.tempImageDirectory(id), { recursive: true, force: true }),
        ]);
        this.rt.cache.delete(id);
        this.rt.cursors.clearPendingCursorDirSync(id);
        this.rt.largeStrings.clear();
        for (const cursor of this.rt.cursorReferences.keys()) {
          if (path.dirname(cursor) === path.join(this.rt.sessionsDir, `${id}.cursors`) || path.dirname(cursor) === this.rt.paths.cursorChunkDir(id)) this.rt.cursorReferences.delete(cursor);
        }
        return removed;
      });
    });
  }

  async compactJournalAsync(id: string, stored: StoredSession, generation: number): Promise<null | undefined> {
    const snapshotPath = this.rt.paths.snapshotPath(id);
    const snapshotText = JSON.stringify({ ...stored, [SNAPSHOT_GENERATION_KEY]: generation });
    await writeSnapshotAtomicAsync(snapshotPath, snapshotText, this.rt.snapshotFsync, false);
    try {
      if (this.rt.snapshotFsync) await syncParentDirAsync(snapshotPath);
      await fs.promises.unlink(this.rt.paths.journalPath(id));
      return null;
    } catch {
      return undefined;
    }
  }

  async saveLockedAsync(
    snapshotSession: StoredSession,
    options?: { requireExisting?: boolean; writeSummary?: boolean; compactSnapshot?: boolean },
  ): Promise<void> {
    const id = snapshotSession.id;
    const writeSummary = options?.writeSummary !== false;
    let attachmentsStaged = false;
    try {
      const snapshotPath = this.rt.paths.snapshotPath(id);
      const journalPath = this.rt.paths.journalPath(id);
      let snapshotExists = false;
      try {
        await fs.promises.access(snapshotPath);
        snapshotExists = true;
      } catch {
        snapshotExists = false;
      }
      if (!snapshotExists) {
        if (options?.requireExisting === true) {
          throw new SessionNotFoundError(`Unknown session: ${id}`);
        }
        const generation = 1;
        const hasMedia = hasSessionAttachments(snapshotSession);
        if (hasMedia) attachmentsStaged = true;
        const stored = hasMedia ? await this.rt.attachments.prepareAttachmentsAsync(id, snapshotSession, true) : snapshotSession;
        const fingerprints = computeFingerprints(snapshotSession, this.rt.largeStrings);
        const snapshotText = JSON.stringify({ ...stored, [SNAPSHOT_GENERATION_KEY]: generation });
        try {
          await fs.promises.unlink(journalPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        await this.rt.summaries.addSubagentIndexEntryAsync(snapshotSession.subagentParentSessionId, id);
        await writeSnapshotAtomicAsync(snapshotPath, snapshotText, this.rt.snapshotFsync, false);
        if (this.rt.snapshotFsync) await syncParentDirAsync(snapshotPath);
        await this.rt.summaries.rememberCommittedSaveAsync(id, snapshotSession, fingerprints, 0, generation, null, writeSummary);
        return;
      }
      let entry = this.rt.cache.get(id);
      if (entry === undefined) {
        const loaded = await this.rt.summaries.readCompositeLockedAsync(id);
        this.rt.summaries.remember(
          id,
          loaded.state,
          loaded.signature,
          loaded.fingerprints,
          loaded.journalRecords,
          loaded.generation,
        );
        entry = this.rt.cache.get(id)!;
      }
      const currentSignature = await this.rt.paths.fileSignatureAsync(id);
      if (entry.signature !== currentSignature) {
        throw new SessionConflictError(
          `Session ${id} changed on disk since it was loaded. Reload it before saving again.`,
        );
      }
      const nextFingerprints = computeFingerprints(
        snapshotSession,
        this.rt.largeStrings,
        entry.fingerprints.snapshots,
      );
      const diff = buildJournalRecord(
        entry.meta,
        entry.fingerprints,
        snapshotSession,
        nextFingerprints,
      );
      if (diff === undefined) {
        markLastTranscriptEntryPersisted(snapshotSession.transcript);
        if (writeSummary && entry.summarySignature !== currentSignature) {
          entry.summaryDeferred = false;
          if (await this.rt.summaries.writeSummaryAsync(id, snapshotSession, currentSignature)) {
            entry.summarySignature = currentSignature;
          }
        }
        return;
      }
      const arraysChanged = diff.arrays !== undefined && Object.keys(diff.arrays).length > 0;
      const hasMedia = arraysChanged && hasSessionAttachments(snapshotSession);
      let stored: StoredSession | undefined;
      if (hasMedia) {
        attachmentsStaged = true;
        stored = await this.rt.attachments.prepareAttachmentsAsync(id, snapshotSession, true);
      }
      const storedDiff = stored === undefined
        ? diff
        : buildJournalRecord(entry.meta, entry.fingerprints, stored, nextFingerprints)!;
      const v = ARRAY_FIELDS.some((field) => storedDiff.arrays?.[field]?.keepFront !== undefined) ? 2 : 1;
      const mayRemoveAttachments = arraysChanged &&
        ARRAY_FIELDS.some((field) => {
          const patch = diff.arrays?.[field];
          return patch?.replace !== undefined || patch?.dropFront !== undefined ||
            (patch?.keepFront !== undefined && patch.keepFront <= entry.lastAttachmentIndex[field]);
        });
      const compactForAttachments = mayRemoveAttachments && (await this.rt.attachments.attachmentInventoryAsync(id)).size > 0;
      if (compactForAttachments) attachmentsStaged = true;
      const record: JournalRecord = {
        v,
        g: entry.generation,
        ...storedDiff,
        ...(compactForAttachments ? { compactAttachments: true } : {}),
      };
      const previousParentId = entry.meta.subagentParentSessionId;
      const parentChanged = previousParentId !== snapshotSession.subagentParentSessionId;
      if (parentChanged) {
        // Keep the old marker in case journal recovery restores the previous owner.
        await this.rt.summaries.addSubagentIndexEntryAsync(snapshotSession.subagentParentSessionId, id);
      }
      const appendFailure = await appendJournalRecordAsync(
        journalPath,
        `${JSON.stringify(record)}\n`,
        this.rt.snapshotFsync,
      );
      if (appendFailure !== undefined) {
        if (appendFailure.restored) {
          try { entry.signature = await this.rt.paths.fileSignatureAsync(id); }
          catch { entry.signature = "unavailable-after-failed-append"; }
        }
        throw appendFailure.error;
      }
      if (hasMedia && !compactForAttachments) attachmentsStaged = false;
      const records = entry.journalRecords + 1;
      let journalStat: fs.Stats | undefined;
      try {
        journalStat = await fs.promises.stat(journalPath);
      } catch {
        journalStat = undefined;
      }
      const shouldCompact =
        records >= this.rt.journalMaxRecords ||
        (journalStat !== undefined && journalStat.size >= this.rt.journalMaxBytes) ||
        compactForAttachments ||
        options?.compactSnapshot === true;
      let generation = entry.generation;
      let committedRecords = records;
      let finalJournalStat: fs.Stats | null | undefined = journalStat;
      if (shouldCompact) {
        const nextGeneration = entry.generation + 1;
        try {
          if (stored === undefined) {
            const snapshotHasMedia = hasSessionAttachments(snapshotSession);
            if (snapshotHasMedia) {
              attachmentsStaged = true;
              stored = await this.rt.attachments.prepareAttachmentsAsync(id, snapshotSession, true);
            } else {
              stored = snapshotSession;
            }
          }
          finalJournalStat = await this.compactJournalAsync(id, stored, nextGeneration);
          generation = nextGeneration;
          committedRecords = 0;
          if (finalJournalStat === null && parentChanged && typeof previousParentId === "string") {
            await this.rt.summaries.removeSubagentIndexEntryAsync(previousParentId, id);
          }
        } catch {
          // The journal append already committed this save.
        }
      }
      await this.rt.summaries.rememberCommittedSaveAsync(
        id,
        snapshotSession,
        nextFingerprints,
        committedRecords,
        generation,
        finalJournalStat,
        writeSummary,
      );
    } finally {
      if (attachmentsStaged) {
        try { await this.rt.attachments.pruneAttachmentsAsync(id); } catch { /* Keep data if cleanup cannot safely complete. */ }
      }
    }
  }

  async updateAsync(
    id: string,
    updater: (stored: StoredSession) => boolean | void,
  ): Promise<StoredSession> {
    if (!SESSION_ID_PATTERN.test(id)) {
      throw new SessionNotFoundError(`Unknown session: ${id}`);
    }
    return await this.rt.paths.enqueueSessionOp(id, () => this.rt.paths.withLockAsync(id, async () => {
      const loaded = await this.rt.summaries.readCompositeLockedAsync(id);
      markLastTranscriptEntryPersisted(loaded.state.transcript);
      const summaryFresh =
        (await this.rt.summaries.hasFreshSummaryAsync(id, loaded.signature)) ||
        (await this.rt.summaries.writeSummaryAsync(id, loaded.state, loaded.signature));
      this.rt.summaries.remember(
        id,
        loaded.state,
        loaded.signature,
        loaded.fingerprints,
        loaded.journalRecords,
        loaded.generation,
        summaryFresh ? loaded.signature : undefined,
      );
      const shouldSave = updater(loaded.state);
      if (shouldSave !== false) {
        await this.saveLockedAsync(snapshotSessionForSave(loaded.state), { requireExisting: true });
      }
      return loaded.state;
    }));
  }

  async saveAsync(session: StoredSession, options?: { requireExisting?: boolean; writeSummary?: boolean; compactSnapshot?: boolean }): Promise<void> {
    if (!SESSION_ID_PATTERN.test(session.id)) {
      throw new Error(`Invalid session id: ${session.id}`);
    }
    const id = session.id;
    const startEpoch = this.rt.deleteEpochs.get(id) ?? 0;
    const snapshotSession = snapshotSessionForSave(session);
    await this.rt.paths.enqueueSessionOp(id, () => this.rt.paths.withLockAsync(id, async () => {
      if ((this.rt.deleteEpochs.get(id) ?? 0) !== startEpoch) {
        if (options?.requireExisting === true) {
          throw new SessionNotFoundError(`Unknown session: ${id}`);
        }
        return;
      }
      await this.saveLockedAsync(snapshotSession, options);
    }));
  }
}
