import type { LargeStringFingerprintCache } from "./journal.js";
import type { SessionCacheEntry } from "./types.js";
import type { SessionStorePaths } from "./paths.js";
import type { SessionStoreAttachments } from "./attachments.js";
import type { SessionStoreCursors } from "./cursors.js";
import type { SessionStoreSummaries } from "./summaries.js";
import type { SessionStoreMutations } from "./mutations.js";

export interface SessionStoreRuntime {
  readonly sessionsDir: string;
  readonly subagentIndexDir: string;
  readonly lockTimeoutMs: number;
  readonly lockStaleMs: number;
  readonly journalMaxBytes: number;
  readonly journalMaxRecords: number;
  readonly snapshotFsync: boolean;
  readonly maxAttachmentBytes: number;
  readonly maxSessionAttachmentBytes: number;
  readonly cache: Map<string, SessionCacheEntry>;
  readonly largeStrings: LargeStringFingerprintCache;
  readonly cursorReferences: Map<string, { signature: string; references: string[]; chunks: string[] }>;
  readonly sessionOpQueues: Map<string, Promise<void>>;
  readonly deleteEpochs: Map<string, number>;
  sessionsDirReady: boolean;
  subagentIndexInitialization: Promise<void> | undefined;
  readonly paths: SessionStorePaths;
  readonly attachments: SessionStoreAttachments;
  readonly cursors: SessionStoreCursors;
  readonly summaries: SessionStoreSummaries;
  readonly mutations: SessionStoreMutations;
  // Routed through SessionStore so existing JS unit tests can spy on or stub
  // listAsync and readSummaryAsync directly on SessionStore instances.
  readonly listAsync: SessionStoreSummaries["listAsync"];
  readonly readSummaryAsync: SessionStoreSummaries["readSummaryAsync"];
}
