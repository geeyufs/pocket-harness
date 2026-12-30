import * as path from "node:path";
import type { TurnFileCheckpoint } from "../turnFiles.js";
import type { WireContentPart, WireMessage } from "../types.js";
import { LargeStringFingerprintCache } from "./journal.js";
import {
  DEFAULT_JOURNAL_MAX_BYTES,
  DEFAULT_JOURNAL_MAX_RECORDS,
  DEFAULT_LOCK_STALE_MS,
  DEFAULT_LOCK_TIMEOUT_MS,
  DEFAULT_MAX_ATTACHMENT_BYTES,
  DEFAULT_MAX_SESSION_ATTACHMENT_BYTES,
  type SessionCacheEntry,
  type SessionStoreOptions,
  type SessionSummary,
  type StoredSession,
  type TranscriptEntry,
} from "./types.js";
import type { SessionStoreRuntime } from "./runtime.js";
import { SessionStorePaths } from "./paths.js";
import { SessionStoreAttachments } from "./attachments.js";
import { SessionStoreCursors } from "./cursors.js";
import { SessionStoreSummaries } from "./summaries.js";
import { SessionStoreMutations } from "./mutations.js";

class SessionStoreRuntimeImpl implements SessionStoreRuntime {
  readonly sessionsDir: string;
  readonly subagentIndexDir: string;
  readonly lockTimeoutMs: number;
  readonly lockStaleMs: number;
  readonly journalMaxBytes: number;
  readonly journalMaxRecords: number;
  readonly snapshotFsync: boolean;
  readonly maxAttachmentBytes: number;
  readonly maxSessionAttachmentBytes: number;
  readonly cache = new Map<string, SessionCacheEntry>();
  readonly largeStrings = new LargeStringFingerprintCache();
  readonly cursorReferences = new Map<string, { signature: string; references: string[]; chunks: string[] }>();
  readonly sessionOpQueues = new Map<string, Promise<void>>();
  readonly deleteEpochs = new Map<string, number>();
  sessionsDirReady = false;
  readonly paths: SessionStorePaths;
  readonly attachments: SessionStoreAttachments;
  readonly cursors: SessionStoreCursors;
  readonly summaries: SessionStoreSummaries;
  readonly mutations: SessionStoreMutations;
  readonly listAsync: SessionStoreSummaries["listAsync"];
  readonly readSummaryAsync: SessionStoreSummaries["readSummaryAsync"];

  constructor(
    dataDir: string,
    options: SessionStoreOptions | undefined,
    listAsync: SessionStoreSummaries["listAsync"],
    readSummaryAsync: SessionStoreSummaries["readSummaryAsync"],
  ) {
    this.sessionsDir = path.join(dataDir, "sessions");
    this.subagentIndexDir = path.join(this.sessionsDir, ".subagents-v1");
    this.lockTimeoutMs = options?.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    this.lockStaleMs = options?.lockStaleMs ?? DEFAULT_LOCK_STALE_MS;
    this.journalMaxBytes = options?.journalMaxBytes ?? DEFAULT_JOURNAL_MAX_BYTES;
    this.journalMaxRecords = options?.journalMaxRecords ?? DEFAULT_JOURNAL_MAX_RECORDS;
    this.snapshotFsync = options?.snapshotFsync ?? true;
    this.maxAttachmentBytes = options?.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
    this.maxSessionAttachmentBytes = options?.maxSessionAttachmentBytes ?? DEFAULT_MAX_SESSION_ATTACHMENT_BYTES;
    this.listAsync = listAsync;
    this.readSummaryAsync = readSummaryAsync;
    this.paths = new SessionStorePaths(this);
    this.attachments = new SessionStoreAttachments(this);
    this.cursors = new SessionStoreCursors(this);
    this.summaries = new SessionStoreSummaries(this);
    this.mutations = new SessionStoreMutations(this);
  }
}

export class SessionStore {
  private readonly rt: SessionStoreRuntime;

  constructor(dataDir: string, options?: SessionStoreOptions) {
    // Route listAsync and readSummaryAsync through SessionStore so existing JS
    // unit tests can spy on or stub either method directly on the store instance.
    this.rt = new SessionStoreRuntimeImpl(
      dataDir,
      options,
      () => this.listAsync(),
      (...args) => this.readSummaryAsync(...args),
    );
  }

  shellOutputDirectory(id: string): string {
    return this.rt.paths.shellOutputDirectory(id);
  }

  tempImageDirectory(id: string): string {
    return this.rt.paths.tempImageDirectory(id);
  }

  saveTurnFiles(id: string, turnId: string, text: string | undefined): Promise<void> {
    return this.rt.attachments.saveTurnFiles(id, turnId, text);
  }

  pruneTurnFiles(id: string): Promise<void> {
    return this.rt.attachments.pruneTurnFiles(id);
  }

  loadTurnFiles(id: string, turnId: string | undefined, activeTurnId: string | undefined): Promise<TurnFileCheckpoint | undefined> {
    return this.rt.attachments.loadTurnFiles(id, turnId, activeTurnId);
  }

  copyShellOutputAsync(
    sourceId: string,
    targetId: string,
    options?: { includeIds?: ReadonlySet<string>; referencedBy?: unknown },
  ): Promise<void> {
    return this.rt.attachments.copyShellOutputAsync(sourceId, targetId, options);
  }

  copyTempImagesAsync(
    sourceId: string,
    targetId: string,
    options?: { includeNames?: ReadonlySet<string>; referencedBy?: unknown },
  ): Promise<void> {
    return this.rt.attachments.copyTempImagesAsync(sourceId, targetId, options);
  }

  pruneTempImagesAsync(
    id: string,
    options?: { onlyNames?: ReadonlySet<string>; onlyReferencedBy?: unknown },
  ): Promise<void> {
    return this.rt.attachments.pruneTempImagesAsync(id, options);
  }

  assertAttachmentCapacityAsync(id: string, value: { messages: WireMessage[]; archivedMessages: WireMessage[]; transcript: TranscriptEntry[] }, parts: readonly WireContentPart[] = []): Promise<void> {
    return this.rt.attachments.assertAttachmentCapacityAsync(id, value, parts);
  }

  loadCursorAsync(id: string, cursorId: string): Promise<unknown> {
    return this.rt.cursors.loadCursorAsync(id, cursorId);
  }

  saveCursorAsync(id: string, cursorId: string, checkpoint: unknown): Promise<void> {
    return this.rt.cursors.saveCursorAsync(id, cursorId, checkpoint);
  }

  deleteCursorAsync(id: string, cursorId: string): Promise<void> {
    return this.rt.cursors.deleteCursorAsync(id, cursorId);
  }

  deleteCursorIfUnreferencedAsync(id: string, cursorId: string): Promise<void> {
    return this.rt.cursors.deleteCursorIfUnreferencedAsync(id, cursorId);
  }

  getSummaryAsync(id: string): Promise<SessionSummary> {
    return this.rt.summaries.getSummaryAsync(id);
  }

  releaseSessionSnapshots(id: string): void {
    return this.rt.summaries.releaseSessionSnapshots(id);
  }

  loadAsync(id: string): Promise<StoredSession> {
    return this.rt.summaries.loadAsync(id);
  }

  exists(id: string): boolean {
    return this.rt.summaries.exists(id);
  }

  isCachedSubagentAsync(id: string): Promise<boolean> {
    return this.rt.summaries.isCachedSubagentAsync(id);
  }

  listAsync(): Promise<SessionSummary[]> {
    return this.rt.summaries.listAsync();
  }

  listSubagentSessionsAsync(parentId: string): Promise<SessionSummary[]> {
    return this.rt.summaries.listSubagentSessionsAsync(parentId);
  }

  deleteSubagentSessionsAsync(parentId: string, retainedIds: ReadonlySet<string> = new Set()): Promise<void> {
    return this.rt.summaries.deleteSubagentSessionsAsync(parentId, retainedIds);
  }

  deleteAsync(id: string): Promise<boolean> {
    return this.rt.mutations.deleteAsync(id);
  }

  updateAsync(id: string, updater: (stored: StoredSession) => boolean | void): Promise<StoredSession> {
    return this.rt.mutations.updateAsync(id, updater);
  }

  saveAsync(session: StoredSession, options?: { requireExisting?: boolean; writeSummary?: boolean; compactSnapshot?: boolean }): Promise<void> {
    return this.rt.mutations.saveAsync(session, options);
  }

  // Retained as a private delegate so existing JavaScript unit tests can spy on
  // or stub summary reads directly on SessionStore instances.
  private readSummaryAsync(...args: Parameters<SessionStoreSummaries["readSummaryAsync"]>) {
    return this.rt.summaries.readSummaryAsync(...args);
  }
}
