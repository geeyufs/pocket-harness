import type { CompactionMetadata, LoadedSkillRef } from "../context.js";
import type { AgentEvent, ClientSystemPrompt, PlanItem, TokenUsage, WireContentPart, WireMessage } from "../types.js";

export interface TranscriptEntry {
  id: string;
  role: "user" | "assistant" | "event";
  /** Original title input, or null for a model-backed local command. */
  titleText?: string | null;
  text: string;
  parts?: WireContentPart[];
  event?: AgentEvent;
}

export interface CacheUsage {
  cachedPromptTokens?: number;
  cacheCreationTokens?: number;
  promptCacheHitTokens?: number;
  promptCacheMissTokens?: number;
}

export interface StoredCursor {
  id: string;
  messageId: string;
  liveAnchorMessageId?: string;
  endAnchorMessageId?: string;
}

export interface PersistedSubagentState {
  status: "running" | "completed" | "failed" | "cancelled";
  turns: number;
  startedAt: string;
  finishedAt?: string;
  stopReason?: string;
  error?: string;
  unread?: boolean;
  undone?: boolean;
  resultPreview?: string;
  lastMessagePreview?: string;
  lastMessageFrom?: "subagent" | "parent";
  lastMessageAt?: string;
}

export interface StoredSession {
  id: string;
  cwd: string;
  additionalDirectories: string[];
  createdAt: string;
  updatedAt: string;
  title?: string;
  titleManuallySet?: boolean;
  acpTitleNoticeSent?: boolean;
  archived?: boolean;
  clientSystemPrompt?: ClientSystemPrompt;
  model?: string;
  reasoningEffort?: string;
  fullAccess?: boolean;
  planMode?: boolean;
  efficientMode?: boolean;
  operatorMode?: boolean;
  yapMode?: boolean;
  approvedWebSites?: string[];
  historySummary?: string;
  lastCompaction?: CompactionMetadata;
  contextUsedTokens?: number;
  providerPromptTokens?: number;
  providerPromptMessageCount?: number;
  providerPromptToolsFingerprint?: string;
  tokenEstimateRatio?: number;
  learnedRequestByteLimit?: number;
  lastCacheUsage?: CacheUsage;
  tokenUsage?: TokenUsage;
  todos?: PlanItem[];
  loadedSkills?: LoadedSkillRef[];
  parentSessionId?: string;
  subagentParentSessionId?: string;
  subagentState?: PersistedSubagentState;
  childSessionIds?: string[];
  cursors?: StoredCursor[];
  providerResponseId?: string;
  providerResponseNextInputIndex?: number;
  responsesChainingDisabled?: boolean;
  messages: WireMessage[];
  archivedMessages?: WireMessage[];
  transcript: TranscriptEntry[];
}

export type SessionSummary = Omit<
  StoredSession,
  "messages" | "archivedMessages" | "transcript"
> & {
  corrupt?: boolean;
  error?: string;
};

export interface SessionStoreOptions {
  lockTimeoutMs?: number;
  lockStaleMs?: number;
  journalMaxBytes?: number;
  journalMaxRecords?: number;
  snapshotFsync?: boolean;
  maxAttachmentBytes?: number;
  maxSessionAttachmentBytes?: number;
}

export class SessionNotFoundError extends Error {
  override readonly name = "SessionNotFoundError";
}

export class SessionConflictError extends Error {
  override readonly name = "SessionConflictError";
}

export class SessionAttachmentLimitError extends Error {
  override readonly name = "SessionAttachmentLimitError";
}

export const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export const SNAPSHOT_GENERATION_KEY = "__pocketHarnessGeneration";

export const ARRAY_FIELDS = ["messages", "archivedMessages", "transcript"] as const;

export type ArrayField = (typeof ARRAY_FIELDS)[number];

export const DEFAULT_LOCK_TIMEOUT_MS = 5_000;

export const DEFAULT_LOCK_STALE_MS = 30_000;

export const DEFAULT_JOURNAL_MAX_BYTES = 256 * 1024;

export const DEFAULT_JOURNAL_MAX_RECORDS = 200;

export const MAX_SNAPSHOT_CACHE_SESSIONS = 4;

export const LOCK_POLL_MS = 25;

export const MAX_SESSION_IMAGE_BYTES = 20 * 1024 * 1024;

export const DEFAULT_MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

export const DEFAULT_MAX_SESSION_ATTACHMENT_BYTES = 128 * 1024 * 1024;

export const ATTACHMENT_REF_PREFIX = "__pocket_attachment_v1__:";

export const ATTACHMENT_REF_PATTERN = /^__pocket_attachment_v1__:([a-f0-9]{64})$/u;

export const ATTACHMENT_REF_SCAN = /__pocket_attachment_v1__:([a-f0-9]{64})/gu;

export interface PrimitiveItemSnapshot {
  kind: "message" | "transcript" | "delta_event";
  keyCount: number;
  a: unknown;
  b: unknown;
  c: unknown;
  d: unknown;
  e: unknown;
  fingerprint: string;
}

export interface ArrayFingerprintSnapshots {
  messages: Array<PrimitiveItemSnapshot | undefined>;
  archivedMessages: Array<PrimitiveItemSnapshot | undefined>;
  transcript: Array<PrimitiveItemSnapshot | undefined>;
}

export interface ArrayFingerprints {
  messages: string[];
  archivedMessages: string[];
  transcript: string[];
  snapshots?: ArrayFingerprintSnapshots;
}

export interface JournalArrayPatch {
  append?: unknown[];
  /** Keeps this many items from the front; `append` replaces the rest. */
  keepFront?: number;
  dropFront?: number;
  replace?: unknown[];
}

export interface JournalRecord {
  /** 2 when an array uses `keepFront`, so that builds which do not know it refuse the journal instead of misreading it. */
  v: 1 | 2;
  g: number;
  compactAttachments?: true;
  meta?: Record<string, unknown>;
  removed?: string[];
  arrays?: Partial<Record<ArrayField, JournalArrayPatch>>;
}

export interface CursorManifest {
  __pocketHarnessCursor: 1;
  data: Record<string, unknown>;
  arrays: Partial<Record<ArrayField, string[]>>;
}

export interface SessionCacheEntry {
  meta: Record<string, unknown>;
  fingerprints: ArrayFingerprints;
  lastAttachmentIndex: Record<ArrayField, number>;
  signature: string;
  summarySignature?: string;
  summaryDeferred?: boolean;
  journalRecords: number;
  generation: number;
}
