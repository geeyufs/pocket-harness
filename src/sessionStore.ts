import * as NodeCrypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import type { CompactionMetadata, LoadedSkillRef } from "./context.js";
import { MAX_TURN_FILE_CHECKPOINT_BYTES, TURN_FILE_HISTORY_LIMIT, TURN_FILE_ID, parseTurnFileCheckpoint, type TurnFileCheckpoint } from "./turnFiles.js";
import { acquireBakeryLock } from "./fileLock.js";
import { SHELL_OUTPUT_COMPLETE_FILE, SHELL_OUTPUT_ID, SHELL_OUTPUT_TRUNCATION_FILES } from "./shellOutput.js";
import type { AgentEvent, ClientSystemPrompt, PlanItem, TokenUsage, WireContentPart, WireImage, WireMessage } from "./types.js";

export interface TranscriptEntry {
  id: string;
  role: "user" | "assistant" | "event";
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
}

export interface StoredSession {
  id: string;
  cwd: string;
  additionalDirectories: string[];
  createdAt: string;
  updatedAt: string;
  title?: string;
  archived?: boolean;
  clientSystemPrompt?: ClientSystemPrompt;
  model?: string;
  reasoningEffort?: string;
  fullAccess?: boolean;
  planMode?: boolean;
  efficientMode?: boolean;
  historySummary?: string;
  lastCompaction?: CompactionMetadata;
  contextUsedTokens?: number;
  providerPromptTokens?: number;
  providerPromptMessageCount?: number;
  tokenEstimateRatio?: number;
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

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const SNAPSHOT_GENERATION_KEY = "__pocketHarnessGeneration";
const ARRAY_FIELDS = ["messages", "archivedMessages", "transcript"] as const;
type ArrayField = (typeof ARRAY_FIELDS)[number];

const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_LOCK_STALE_MS = 30_000;
const DEFAULT_JOURNAL_MAX_BYTES = 256 * 1024;
const DEFAULT_JOURNAL_MAX_RECORDS = 200;
const MAX_SNAPSHOT_CACHE_SESSIONS = 4;
const LOCK_POLL_MS = 25;
const MAX_SESSION_IMAGE_BYTES = 20 * 1024 * 1024;
export const DEFAULT_MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
export const DEFAULT_MAX_SESSION_ATTACHMENT_BYTES = 128 * 1024 * 1024;
const ATTACHMENT_REF_PREFIX = "__pocket_attachment_v1__:";
const ATTACHMENT_REF_PATTERN = /^__pocket_attachment_v1__:([a-f0-9]{64})$/u;
const ATTACHMENT_REF_SCAN = /__pocket_attachment_v1__:([a-f0-9]{64})/gu;

export function isValidAttachmentData(data: string): boolean {
  if (data.length === 0 || data.length % 4 !== 0) return false;
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  const unpadded = padding === 0 ? data : data.slice(0, -padding);
  return unpadded.length > 0 && !/[^A-Za-z0-9+/]/u.test(unpadded);
}

function decodeAttachmentData(data: string): Buffer {
  if (!isValidAttachmentData(data)) {
    throw new Error("Attachment data must be nonempty base64.");
  }
  return Buffer.from(data, "base64");
}

const persistedTranscriptEntries = new WeakSet<object>();

export function isPersistedTranscriptEntry(entry: TranscriptEntry): boolean {
  return persistedTranscriptEntries.has(entry);
}

function markLastTranscriptEntryPersisted(transcript: readonly TranscriptEntry[]): void {
  const last = transcript.at(-1);
  if (last !== undefined) persistedTranscriptEntries.add(last);
}

function isMediaPart(part: unknown): boolean {
  if (part === null || typeof part !== "object" || Array.isArray(part)) return false;
  const item = part as Record<string, unknown>;
  return (item.type === "audio" || item.type === "file" || item.type === "image") && typeof item.data === "string";
}

function eventHasMedia(event: unknown, depth = 0): boolean {
  if (depth > 20 || event === null || typeof event !== "object" || Array.isArray(event)) return false;
  const record = event as Record<string, unknown>;
  if (record.type === "subagent_event") return eventHasMedia(record.event, depth + 1);
  if (record.type !== "tool_call_update" || !Array.isArray(record.content)) return false;
  for (const block of record.content) {
    if (block !== null && typeof block === "object" && !Array.isArray(block)) {
      const toolContent = block as Record<string, unknown>;
      if (toolContent.type === "content" && isMediaPart(toolContent.content)) return true;
    }
  }
  return false;
}

function messageHasAttachment(message: unknown): boolean {
  // Journal replay can leave malformed messages for history repair to handle.
  if (message === null || typeof message !== "object" || Array.isArray(message)) return false;
  const { content } = message as Record<string, unknown>;
  return Array.isArray(content) && content.some(isMediaPart);
}

function transcriptEntryHasAttachment(entry: unknown): boolean {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return false;
  const { parts, event } = entry as Record<string, unknown>;
  return (Array.isArray(parts) && parts.some(isMediaPart)) || eventHasMedia(event);
}

function hasSessionAttachments(session: StoredSession): boolean {
  return session.messages.some(messageHasAttachment) ||
    (session.archivedMessages?.some(messageHasAttachment) ?? false) ||
    session.transcript.some(transcriptEntryHasAttachment);
}

/** Transform prompt media, leaving arbitrary tool payloads alone. */
function mapSessionAttachments<T>(value: T, transform: (data: string) => string): T {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  const mapPart = (part: unknown): unknown => {
    if (part === null || typeof part !== "object" || Array.isArray(part)) return part;
    const item = part as Record<string, unknown>;
    if ((item.type !== "audio" && item.type !== "file" && item.type !== "image") || typeof item.data !== "string") return part;
    return { ...item, data: transform(item.data) };
  };
  const mapEvent = (event: unknown, depth = 0): unknown => {
    if (depth > 20 || event === null || typeof event !== "object" || Array.isArray(event)) return event;
    const record = event as Record<string, unknown>;
    if (record.type === "subagent_event") return { ...record, event: mapEvent(record.event, depth + 1) };
    if (record.type !== "tool_call_update" || !Array.isArray(record.content)) return event;
    return { ...record, content: record.content.map((block: unknown) => {
      if (block === null || typeof block !== "object" || Array.isArray(block)) return block;
      const toolContent = block as Record<string, unknown>;
      return toolContent.type === "content" ? { ...toolContent, content: mapPart(toolContent.content) } : block;
    }) };
  };
  const result = { ...record };
  for (const field of ["messages", "archivedMessages"] as const) {
    if (!Array.isArray(record[field])) continue;
    result[field] = (record[field] as unknown[]).map((message) => {
      if (message === null || typeof message !== "object" || Array.isArray(message)) return message;
      const item = message as Record<string, unknown>;
      return Array.isArray(item.content) ? { ...item, content: item.content.map(mapPart) } : message;
    });
  }
  if (Array.isArray(record.transcript)) {
    result.transcript = record.transcript.map((entry: unknown) => {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return entry;
      const item = entry as Record<string, unknown>;
      const mappedEvent = mapEvent(item.event);
      return {
        ...item,
        ...(mappedEvent === item.event ? {} : { event: mappedEvent }),
        ...(Array.isArray(item.parts) ? { parts: item.parts.map(mapPart) } : {}),
      };
    });
  }
  return result as T;
}

interface PrimitiveItemSnapshot {
  kind: "message" | "transcript" | "delta_event";
  keyCount: number;
  a: unknown;
  b: unknown;
  c: unknown;
  d: unknown;
  e: unknown;
  fingerprint: string;
}

interface ArrayFingerprintSnapshots {
  messages: Array<PrimitiveItemSnapshot | undefined>;
  archivedMessages: Array<PrimitiveItemSnapshot | undefined>;
  transcript: Array<PrimitiveItemSnapshot | undefined>;
}

interface ArrayFingerprints {
  messages: string[];
  archivedMessages: string[];
  transcript: string[];
  snapshots?: ArrayFingerprintSnapshots;
}

interface JournalArrayPatch {
  append?: unknown[];
  /** Keeps this many items from the front; `append` replaces the rest. */
  keepFront?: number;
  dropFront?: number;
  replace?: unknown[];
}

interface JournalRecord {
  /** 2 when an array uses `keepFront`, so that builds which do not know it refuse the journal instead of misreading it. */
  v: 1 | 2;
  g: number;
  compactAttachments?: true;
  meta?: Record<string, unknown>;
  removed?: string[];
  arrays?: Partial<Record<ArrayField, JournalArrayPatch>>;
}

interface CursorManifest {
  __pocketHarnessCursor: 1;
  data: Record<string, unknown>;
  arrays: Partial<Record<ArrayField, string[]>>;
}

function parseCursorManifest(value: unknown): CursorManifest {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid cursor checkpoint manifest.");
  }
  const record = value as Record<string, unknown>;
  if (
    record.__pocketHarnessCursor !== 1 ||
    record.data === null ||
    typeof record.data !== "object" ||
    Array.isArray(record.data) ||
    record.arrays === null ||
    typeof record.arrays !== "object" ||
    Array.isArray(record.arrays)
  ) {
    throw new Error("Invalid cursor checkpoint manifest.");
  }
  const arrays = record.arrays as Record<string, unknown>;
  for (const field of ARRAY_FIELDS) {
    if (arrays[field] !== undefined &&
        (!Array.isArray(arrays[field]) || !(arrays[field] as unknown[]).every((hash) => typeof hash === "string" && /^[a-f0-9]{64}$/u.test(hash)))) {
      throw new Error("Invalid cursor checkpoint chunk reference.");
    }
  }
  return record as unknown as CursorManifest;
}

function isValidJournalRecord(value: unknown): value is JournalRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.v !== 1 && record.v !== 2) return false;
  if (typeof record.g !== "number" || !Number.isInteger(record.g) || record.g < 1) return false;
  if (record.compactAttachments !== undefined && record.compactAttachments !== true) return false;
  if (record.meta !== undefined &&
      (record.meta === null || typeof record.meta !== "object" || Array.isArray(record.meta))) return false;
  if (record.meta !== undefined && ARRAY_FIELDS.some((field) => Object.hasOwn(record.meta as object, field))) return false;
  if (record.removed !== undefined &&
      (!Array.isArray(record.removed) || !record.removed.every((key: unknown) => typeof key === "string"))) return false;
  if (Array.isArray(record.removed) && record.removed.some((key: string) => ARRAY_FIELDS.some((field) => field === key))) return false;
  if (record.arrays !== undefined) {
    if (record.arrays === null || typeof record.arrays !== "object" || Array.isArray(record.arrays)) return false;
    const arrays = record.arrays as Record<string, unknown>;
    for (const field of ARRAY_FIELDS) {
      const value = arrays[field];
      if (value === undefined) continue;
      if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
      const patch = value as Record<string, unknown>;
      const isValidItem = field === "transcript" ? isValidTranscriptEntry : isValidWireMessage;
      const dropFront = patch.dropFront;
      if (dropFront !== undefined && (typeof dropFront !== "number" || !Number.isInteger(dropFront) || dropFront < 0)) return false;
      const keepFront = patch.keepFront;
      if (keepFront !== undefined && (typeof keepFront !== "number" || !Number.isInteger(keepFront) || keepFront < 0)) return false;
      if (keepFront !== undefined && (dropFront !== undefined || patch.replace !== undefined)) return false;
      // Malformed messages in a pure append can be repaired without losing prior history.
      const allowMessageRepair = field === "messages" && (dropFront === undefined || dropFront === 0);
      if (patch.append !== undefined && (!Array.isArray(patch.append) || (!allowMessageRepair && !patch.append.every(isValidItem)))) return false;
      if (patch.replace !== undefined && (!Array.isArray(patch.replace) || !patch.replace.every(isValidItem))) return false;
      if (patch.replace !== undefined && (patch.append !== undefined || dropFront !== undefined)) return false;
    }
  }
  return true;
}

interface SessionCacheEntry {
  meta: Record<string, unknown>;
  fingerprints: ArrayFingerprints;
  lastAttachmentIndex: Record<ArrayField, number>;
  signature: string;
  summarySignature?: string;
  journalRecords: number;
  generation: number;
}

function isValidWireImage(value: unknown): value is WireImage {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { mimeType?: unknown }).mimeType === "string" &&
    typeof (value as { data?: unknown }).data === "string"
  );
}

function isValidWireMessage(value: unknown): value is WireMessage {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const message = value as Record<string, unknown>;
  if (typeof message.role !== "string" || !["system", "user", "assistant", "tool"].includes(message.role)) return false;
  if (message.content !== null && typeof message.content !== "string") {
    if (!Array.isArray(message.content) || !message.content.every((part: unknown) => {
      if (part === null || typeof part !== "object" || Array.isArray(part)) return false;
      const item = part as Record<string, unknown>;
      if (item.type === "text") return typeof item.text === "string";
      if (!isValidWireImage(part)) return false;
      if (item.type === "image") return true;
      if (item.type === "audio") return item.uri === undefined || typeof item.uri === "string";
      return item.type === "file" && typeof item.uri === "string" && typeof item.filename === "string";
    })) return false;
  }
  if (message.origin !== undefined && message.origin !== "tool") return false;
  if (message.activeTurnSummary !== undefined && (message.activeTurnSummary !== true || message.role !== "assistant")) return false;
  if (message.loadedInstructionPaths !== undefined && (!Array.isArray(message.loadedInstructionPaths) || !message.loadedInstructionPaths.every((entry: unknown) => typeof entry === "string"))) return false;
  if (message.skillOutputLength !== undefined && (!Number.isSafeInteger(message.skillOutputLength) || (message.skillOutputLength as number) < 0)) return false;
  if (message.tool_call_id !== undefined && typeof message.tool_call_id !== "string") return false;
  if (message.reasoning_items !== undefined && !Array.isArray(message.reasoning_items)) return false;
  if (message.chatContinuation !== undefined) {
    const metadata = message.chatContinuation;
    if (message.role !== "assistant" || metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) return false;
    const entry = metadata as Record<string, unknown>;
    if (typeof entry.endpoint !== "string" || typeof entry.model !== "string" ||
        (entry.reasoningContent !== undefined && typeof entry.reasoningContent !== "string") ||
        (entry.googleThoughtSignature !== undefined && typeof entry.googleThoughtSignature !== "string") ||
        (entry.reasoningDetails !== undefined && (!Array.isArray(entry.reasoningDetails) ||
          !entry.reasoningDetails.every((detail: unknown) => detail !== null && typeof detail === "object" && !Array.isArray(detail))))) return false;
  }
  if (message.tool_calls !== undefined && (!Array.isArray(message.tool_calls) || !message.tool_calls.every((call: unknown) => {
    if (call === null || typeof call !== "object" || Array.isArray(call)) return false;
    const entry = call as Record<string, unknown>;
    if (typeof entry.id !== "string" || entry.type !== "function" || entry.function === null ||
        typeof entry.function !== "object" || Array.isArray(entry.function)) return false;
    const fn = entry.function as Record<string, unknown>;
    return typeof fn.name === "string" && typeof fn.arguments === "string" &&
      (entry.googleThoughtSignature === undefined || typeof entry.googleThoughtSignature === "string");
  }))) return false;
  return true;
}

function isValidTranscriptEntry(value: unknown): value is TranscriptEntry {
  if (value === null || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.id === "string" &&
    (entry.role === "user" || entry.role === "assistant" ||
      (entry.role === "event" && entry.event !== null && typeof entry.event === "object" &&
        typeof (entry.event as { type?: unknown }).type === "string")) &&
    typeof entry.text === "string" &&
    (entry.parts === undefined || (Array.isArray(entry.parts) && entry.parts.every((part: unknown) => {
      if (part === null || typeof part !== "object") return false;
      const item = part as Record<string, unknown>;
      if (item.type === "text") return typeof item.text === "string";
      if (!isValidWireImage(part)) return false;
      if (item.type === "image") return true;
      if (item.type === "audio") return item.uri === undefined || typeof item.uri === "string";
      return item.type === "file" && typeof item.uri === "string" && typeof item.filename === "string";
    })))
  );
}

function parseClientSystemPrompt(value: unknown): ClientSystemPrompt | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (
    (record.mode !== "append" && record.mode !== "override") ||
    typeof record.text !== "string" ||
    record.text.trim().length === 0
  ) {
    return undefined;
  }
  return { mode: record.mode, text: record.text };
}

function parseCacheUsage(value: unknown): CacheUsage | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const result: CacheUsage = {};
  for (const key of ["cachedPromptTokens", "cacheCreationTokens", "promptCacheHitTokens", "promptCacheMissTokens"] as const) {
    const count = record[key];
    if (typeof count === "number" && Number.isFinite(count) && count >= 0) {
      result[key] = count;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function parseTokenUsage(value: unknown): TokenUsage | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const totalTokens = record.totalTokens;
  if (typeof totalTokens !== "number" || !Number.isSafeInteger(totalTokens) || totalTokens < 0) {
    return undefined;
  }
  const result: TokenUsage = { totalTokens };
  for (const key of ["inputTokens", "outputTokens", "cachedReadTokens", "cachedWriteTokens", "thoughtTokens"] as const) {
    const count = record[key];
    if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) {
      result[key] = count;
    }
  }
  return result;
}

function parseCompactionMetadata(value: unknown): CompactionMetadata | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    record.trigger !== "auto" &&
    record.trigger !== "manual" &&
    record.trigger !== "overflow"
  ) {
    return undefined;
  }
  if (typeof record.compactedAt !== "string" || record.compactedAt.trim().length === 0) {
    return undefined;
  }
  const isNonNegativeInt = (entry: unknown): entry is number =>
    typeof entry === "number" && Number.isInteger(entry) && entry >= 0;
  if (
    !isNonNegativeInt(record.compactedMessageCount) ||
    !isNonNegativeInt(record.keptMessageCount) ||
    !isNonNegativeInt(record.keptTurnCount) ||
    !isNonNegativeInt(record.compactionCount) ||
    record.compactionCount < 1
  ) {
    return undefined;
  }
  return {
    trigger: record.trigger,
    compactedAt: record.compactedAt,
    compactedMessageCount: record.compactedMessageCount,
    keptMessageCount: record.keptMessageCount,
    keptTurnCount: record.keptTurnCount,
    compactionCount: record.compactionCount,
    ...(record.prunedToolOutputs === true ? { prunedToolOutputs: true } : {}),
  };
}

function parseStoredSession(value: unknown): StoredSession {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Session file is not a JSON object.");
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.id !== "string" ||
    typeof record.cwd !== "string" ||
    typeof record.createdAt !== "string" ||
    typeof record.updatedAt !== "string" ||
    !Array.isArray(record.messages) ||
    !Array.isArray(record.transcript) ||
    !record.transcript.every(isValidTranscriptEntry)
  ) {
    throw new Error("Session file is missing required fields.");
  }
  const additionalDirectories = Array.isArray(record.additionalDirectories)
    ? record.additionalDirectories.filter((entry): entry is string => typeof entry === "string")
    : [];
  return {
    id: record.id,
    cwd: record.cwd,
    additionalDirectories,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(typeof record.title === "string" ? { title: record.title } : {}),
    ...(typeof record.archived === "boolean" ? { archived: record.archived } : {}),
    ...(parseClientSystemPrompt(record.clientSystemPrompt) === undefined
      ? {}
      : { clientSystemPrompt: parseClientSystemPrompt(record.clientSystemPrompt)! }),
    ...(typeof record.model === "string" && record.model.length > 0 ? { model: record.model } : {}),
    ...(typeof record.reasoningEffort === "string"
      ? { reasoningEffort: record.reasoningEffort }
      : {}),
    ...(record.planMode === true ? { planMode: true } : {}),
    ...(typeof record.fullAccess === "boolean" ? { fullAccess: record.fullAccess } : {}),
    ...(typeof record.efficientMode === "boolean" ? { efficientMode: record.efficientMode } : {}),
    ...(typeof record.historySummary === "string" && record.historySummary.trim().length > 0
      ? { historySummary: record.historySummary }
      : {}),
    ...(parseCompactionMetadata(record.lastCompaction) === undefined
      ? {}
      : { lastCompaction: parseCompactionMetadata(record.lastCompaction)! }),
    ...(typeof record.contextUsedTokens === "number" &&
    Number.isFinite(record.contextUsedTokens) &&
    record.contextUsedTokens >= 0
      ? { contextUsedTokens: Math.floor(record.contextUsedTokens) }
      : {}),
    ...(typeof record.providerPromptTokens === "number" &&
    Number.isFinite(record.providerPromptTokens) && record.providerPromptTokens >= 0
      ? { providerPromptTokens: record.providerPromptTokens }
      : {}),
    ...(typeof record.providerPromptMessageCount === "number" &&
    Number.isInteger(record.providerPromptMessageCount) && record.providerPromptMessageCount >= 0
      ? { providerPromptMessageCount: record.providerPromptMessageCount }
      : {}),
    ...(typeof record.tokenEstimateRatio === "number" &&
    Number.isFinite(record.tokenEstimateRatio) && record.tokenEstimateRatio > 0
      ? { tokenEstimateRatio: record.tokenEstimateRatio }
      : {}),
    ...(parseCacheUsage(record.lastCacheUsage) === undefined
      ? {}
      : { lastCacheUsage: parseCacheUsage(record.lastCacheUsage)! }),
    ...(parseTokenUsage(record.tokenUsage) === undefined
      ? {}
      : { tokenUsage: parseTokenUsage(record.tokenUsage)! }),
    ...(Array.isArray(record.todos)
      ? {
          todos: record.todos.filter(
            (entry): entry is PlanItem =>
              entry !== null &&
              typeof entry === "object" &&
              typeof (entry as { content?: unknown }).content === "string" &&
              ["pending", "in_progress", "completed"].includes(
                String((entry as { status?: unknown }).status),
              ) &&
              ["high", "medium", "low"].includes(
                String((entry as { priority?: unknown }).priority),
              ),
          ),
        }
      : {}),
    ...(Array.isArray(record.loadedSkills)
      ? {
          loadedSkills: record.loadedSkills.filter(
            (entry): entry is LoadedSkillRef =>
              entry !== null &&
              typeof entry === "object" &&
              typeof (entry as { id?: unknown }).id === "string" &&
              (entry as { id: string }).id.trim().length > 0 &&
              typeof (entry as { path?: unknown }).path === "string" &&
              (entry as { path: string }).path.trim().length > 0,
          ),
        }
      : {}),
    ...(typeof record.parentSessionId === "string"
      ? { parentSessionId: record.parentSessionId }
      : {}),
    ...(typeof record.subagentParentSessionId === "string"
      ? { subagentParentSessionId: record.subagentParentSessionId }
      : {}),
    ...(record.subagentState !== null &&
    typeof record.subagentState === "object" &&
    !Array.isArray(record.subagentState) &&
    ["running", "completed", "failed", "cancelled"].includes(
      (record.subagentState as { status?: unknown }).status as string,
    ) &&
    typeof (record.subagentState as { turns?: unknown }).turns === "number" &&
    Number.isInteger((record.subagentState as { turns?: unknown }).turns) &&
    (record.subagentState as { turns: number }).turns >= 0 &&
    typeof (record.subagentState as { startedAt?: unknown }).startedAt === "string"
      ? {
          subagentState: {
            status: (record.subagentState as PersistedSubagentState).status,
            turns: (record.subagentState as PersistedSubagentState).turns,
            startedAt: (record.subagentState as PersistedSubagentState).startedAt,
            ...(typeof (record.subagentState as { finishedAt?: unknown }).finishedAt === "string"
              ? { finishedAt: (record.subagentState as PersistedSubagentState).finishedAt }
              : {}),
            ...(typeof (record.subagentState as { stopReason?: unknown }).stopReason === "string"
              ? { stopReason: (record.subagentState as PersistedSubagentState).stopReason }
              : {}),
            ...(typeof (record.subagentState as { error?: unknown }).error === "string"
              ? { error: (record.subagentState as PersistedSubagentState).error }
              : {}),
            ...(typeof (record.subagentState as { unread?: unknown }).unread === "boolean"
              ? { unread: (record.subagentState as PersistedSubagentState).unread }
              : {}),
            ...(typeof (record.subagentState as { undone?: unknown }).undone === "boolean"
              ? { undone: (record.subagentState as PersistedSubagentState).undone }
              : {}),
            ...(typeof (record.subagentState as { resultPreview?: unknown }).resultPreview === "string"
              ? { resultPreview: (record.subagentState as PersistedSubagentState).resultPreview }
              : {}),
          },
        }
      : {}),
    ...(Array.isArray(record.childSessionIds)
      ? {
          childSessionIds: record.childSessionIds.filter(
            (entry): entry is string => typeof entry === "string",
          ),
        }
      : {}),
    ...(Array.isArray(record.cursors) ? { cursors: record.cursors.filter((entry): entry is StoredCursor =>
      entry !== null && typeof entry === "object" && typeof entry.id === "string" && typeof entry.messageId === "string" &&
      (entry.liveAnchorMessageId === undefined || typeof entry.liveAnchorMessageId === "string") &&
      (entry.endAnchorMessageId === undefined || typeof entry.endAnchorMessageId === "string")) } : {}),
    ...(typeof record.providerResponseId === "string" &&
    record.providerResponseId.length > 0
      ? { providerResponseId: record.providerResponseId }
      : {}),
    ...(typeof record.providerResponseNextInputIndex === "number" &&
    Number.isInteger(record.providerResponseNextInputIndex) &&
    record.providerResponseNextInputIndex >= 0
      ? { providerResponseNextInputIndex: record.providerResponseNextInputIndex }
      : {}),
    ...(record.responsesChainingDisabled === true ? { responsesChainingDisabled: true } : {}),
    messages: record.messages as WireMessage[],
    ...(Array.isArray(record.archivedMessages)
      ? { archivedMessages: record.archivedMessages as WireMessage[] }
      : {}),
    transcript: record.transcript,
  };
}

function metaFromSession(session: StoredSession): Record<string, unknown> {
  const meta: Record<string, unknown> = {
    id: session.id,
    cwd: session.cwd,
    additionalDirectories: session.additionalDirectories,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
  if (session.title !== undefined) meta.title = session.title;
  if (session.archived !== undefined) meta.archived = session.archived;
  if (session.clientSystemPrompt !== undefined) meta.clientSystemPrompt = session.clientSystemPrompt;
  if (session.model !== undefined) meta.model = session.model;
  if (session.reasoningEffort !== undefined) meta.reasoningEffort = session.reasoningEffort;
  if (session.planMode) meta.planMode = true;
  if (session.fullAccess !== undefined) meta.fullAccess = session.fullAccess;
  if (session.efficientMode !== undefined) meta.efficientMode = session.efficientMode;
  if (session.historySummary !== undefined) meta.historySummary = session.historySummary;
  if (session.lastCompaction !== undefined) meta.lastCompaction = session.lastCompaction;
  if (session.contextUsedTokens !== undefined) meta.contextUsedTokens = session.contextUsedTokens;
  if (session.providerPromptTokens !== undefined) meta.providerPromptTokens = session.providerPromptTokens;
  if (session.providerPromptMessageCount !== undefined) meta.providerPromptMessageCount = session.providerPromptMessageCount;
  if (session.tokenEstimateRatio !== undefined) meta.tokenEstimateRatio = session.tokenEstimateRatio;
  if (session.lastCacheUsage !== undefined) meta.lastCacheUsage = session.lastCacheUsage;
  if (session.tokenUsage !== undefined) meta.tokenUsage = session.tokenUsage;
  if (session.todos !== undefined) meta.todos = session.todos;
  if (session.loadedSkills !== undefined) meta.loadedSkills = session.loadedSkills;
  if (session.parentSessionId !== undefined) meta.parentSessionId = session.parentSessionId;
  if (session.subagentParentSessionId !== undefined) meta.subagentParentSessionId = session.subagentParentSessionId;
  if (session.subagentState !== undefined) meta.subagentState = session.subagentState;
  if (session.childSessionIds !== undefined) meta.childSessionIds = session.childSessionIds;
  if (session.cursors !== undefined) meta.cursors = session.cursors;
  if (session.providerResponseId !== undefined) meta.providerResponseId = session.providerResponseId;
  if (session.providerResponseNextInputIndex !== undefined) {
    meta.providerResponseNextInputIndex = session.providerResponseNextInputIndex;
  }
  if (session.responsesChainingDisabled === true) {
    meta.responsesChainingDisabled = true;
  }
  return meta;
}

function summaryFromSession(session: StoredSession): SessionSummary {
  const {
    messages: _messages,
    archivedMessages: _archivedMessages,
    transcript: _transcript,
    ...summary
  } = session;
  return summary;
}

function parseSummaryFile(
  value: unknown,
  expectedId: string,
): { summary: SessionSummary; sourceSignature: string } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Session summary is not a JSON object.");
  }
  const record = value as Record<string, unknown>;
  if (typeof record.sourceSignature !== "string") {
    throw new Error("Session summary is missing its source signature.");
  }
  const parsed = parseStoredSession({
    ...record,
    messages: [],
    transcript: [],
  });
  if (parsed.id !== expectedId) {
    throw new Error("Session summary contains a different session id.");
  }
  return {
    summary: summaryFromSession(parsed),
    sourceSignature: record.sourceSignature,
  };
}

class LargeStringFingerprintCache {
  private readonly entries = new Map<string, { fingerprint?: string; attachment?: { hash: string; bytes: number } }>();
  private chars = 0;
  private readonly maxChars = 192 * 1024 * 1024;

  clear(): void {
    this.entries.clear();
    this.chars = 0;
  }

  private get(value: string): { fingerprint?: string; attachment?: { hash: string; bytes: number } } | undefined {
    const cached = this.entries.get(value);
    if (cached !== undefined) {
      this.entries.delete(value);
      this.entries.set(value, cached);
    }
    return cached;
  }

  private put(value: string, entry: { fingerprint?: string; attachment?: { hash: string; bytes: number } }): void {
    if (value.length < 65_536 || value.length > this.maxChars) return;
    if (this.entries.has(value)) {
      this.entries.delete(value);
      this.entries.set(value, entry);
      return;
    }
    if (value.length <= this.maxChars) {
      while (this.chars + value.length > this.maxChars) {
        const oldest = this.entries.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        this.entries.delete(oldest);
        this.chars -= oldest.length;
      }
      this.entries.set(value, entry);
      this.chars += value.length;
    }
  }

  attachment(value: string): { hash: string; bytes: number } | undefined {
    return this.get(value)?.attachment;
  }

  rememberAttachment(value: string, hash: string, bytes: number): void {
    const entry = this.get(value) ?? {};
    entry.attachment = { hash, bytes };
    this.put(value, entry);
  }

  fingerprint(value: string): string {
    const entry = this.get(value) ?? {};
    if (entry.fingerprint !== undefined) return entry.fingerprint;
    // UTF-16 preserves distinct unpaired surrogates in JSON strings.
    const hash = NodeCrypto.createHash("sha256").update(value, "utf16le").digest("hex");
    entry.fingerprint = hash;
    this.put(value, entry);
    return hash;
  }
}

function likelyHasLargeString(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return typeof value === "string" && value.length >= 65_536;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.content === "string" && record.content.length >= 65_536) return true;
  if (Array.isArray(record.content)) {
    for (const part of record.content) {
      if (part !== null && typeof part === "object") {
        const p = part as Record<string, unknown>;
        if ((typeof p.data === "string" && p.data.length >= 65_536) || (typeof p.text === "string" && p.text.length >= 65_536)) {
          return true;
        }
      }
    }
  }
  if (typeof record.text === "string" && record.text.length >= 65_536) return true;
  if (Array.isArray(record.parts)) {
    for (const part of record.parts) {
      if (part !== null && typeof part === "object") {
        const p = part as Record<string, unknown>;
        if ((typeof p.data === "string" && p.data.length >= 65_536) || (typeof p.text === "string" && p.text.length >= 65_536)) {
          return true;
        }
      }
    }
  }
  if (record.event !== undefined) return eventHasMedia(record.event);
  return false;
}

function itemFingerprint(value: unknown, largeStrings: LargeStringFingerprintCache): string {
  let serialized: string;
  try {
    if (!likelyHasLargeString(value)) {
      const fast = JSON.stringify(value);
      if (fast !== undefined && fast.length < 65_536) {
        return NodeCrypto.createHash("sha256").update("f:").update(fast).digest("hex");
      }
    }
    serialized = "l:" + (JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item !== "string") return item;
      // Tag every string so a literal value cannot impersonate a long-string digest.
      return item.length < 65_536
        ? `s:${item}`
        : `h:${item.length}:${largeStrings.fingerprint(item)}`;
    }) ?? String(value));
  } catch {
    serialized = `e:${String(value)}`;
  }
  return NodeCrypto.createHash("sha256").update(serialized).digest("hex");
}

function makePrimitiveSnapshot(value: unknown, fingerprint: string): PrimitiveItemSnapshot | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.role === "string" &&
    (record.content === null || typeof record.content === "string") &&
    record.tool_calls === undefined &&
    record.reasoning_items === undefined &&
    record.loadedInstructionPaths === undefined &&
    record.skillOutputLength === undefined &&
    (record.tool_call_id === undefined || typeof record.tool_call_id === "string") &&
    (record.origin === undefined || typeof record.origin === "string")
  ) {
    const keys = Object.keys(record);
    let expected = 2;
    if (record.tool_call_id !== undefined) expected += 1;
    if (record.origin !== undefined) expected += 1;
    if (keys.length === expected) {
      return {
        kind: "message",
        keyCount: keys.length,
        a: record.role,
        b: record.content,
        c: record.tool_call_id,
        d: record.origin,
        e: undefined,
        fingerprint,
      };
    }
  }
  if (
    typeof record.id === "string" &&
    typeof record.role === "string" &&
    typeof record.text === "string" &&
    record.parts === undefined
  ) {
    const keys = Object.keys(record);
    if (record.event === undefined && keys.length === 3) {
      return {
        kind: "transcript",
        keyCount: 3,
        a: record.id,
        b: record.role,
        c: record.text,
        d: undefined,
        e: undefined,
        fingerprint,
      };
    }
    if (
      keys.length === 4 &&
      record.role === "event" &&
      record.event !== null &&
      typeof record.event === "object" &&
      !Array.isArray(record.event)
    ) {
      const ev = record.event as Record<string, unknown>;
      if (
        (ev.type === "message_delta" || ev.type === "thought_delta") &&
        typeof ev.messageId === "string" &&
        typeof ev.text === "string" &&
        Object.keys(ev).length === 3
      ) {
        return {
          kind: "delta_event",
          keyCount: 4,
          a: record.id,
          b: record.text,
          c: ev.type,
          d: ev.messageId,
          e: ev.text,
          fingerprint,
        };
      }
    }
  }
  return undefined;
}

function matchesPrimitiveSnapshot(value: unknown, snapshot: PrimitiveItemSnapshot | undefined): boolean {
  if (snapshot === undefined || value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== snapshot.keyCount) return false;
  if (snapshot.kind === "message") {
    return (
      record.role === snapshot.a &&
      record.content === snapshot.b &&
      record.tool_call_id === snapshot.c &&
      record.origin === snapshot.d &&
      record.tool_calls === undefined &&
      record.reasoning_items === undefined &&
      record.loadedInstructionPaths === undefined &&
      record.skillOutputLength === undefined
    );
  }
  if (snapshot.kind === "transcript") {
    return (
      record.id === snapshot.a &&
      record.role === snapshot.b &&
      record.text === snapshot.c &&
      record.parts === undefined &&
      record.event === undefined
    );
  }
  if (
    record.id !== snapshot.a ||
    record.role !== "event" ||
    record.text !== snapshot.b ||
    record.parts !== undefined ||
    record.event === null ||
    typeof record.event !== "object" ||
    Array.isArray(record.event)
  ) {
    return false;
  }
  const ev = record.event as Record<string, unknown>;
  return (
    Object.keys(ev).length === 3 &&
    ev.type === snapshot.c &&
    ev.messageId === snapshot.d &&
    ev.text === snapshot.e
  );
}

// Tool events (including forwarded subagent events) hold most of a long transcript's bytes. They
// are cloned when recorded and replaced, never edited, so a fingerprint stays valid for as long as
// the entry object exists.
const toolEventFingerprints = new WeakMap<object, string>();

function isToolEvent(item: unknown): item is object {
  if (item === null || typeof item !== "object") return false;
  const type = (item as { event?: { type?: unknown } }).event?.type;
  return type === "tool_call" || type === "tool_call_update" || type === "subagent_event";
}

function fingerprintsFor(
  items: readonly unknown[],
  largeStrings: LargeStringFingerprintCache,
  previousSnapshots?: readonly (PrimitiveItemSnapshot | undefined)[],
): { fingerprints: string[]; snapshots: Array<PrimitiveItemSnapshot | undefined> } {
  const fingerprints = new Array<string>(items.length);
  const snapshots = new Array<PrimitiveItemSnapshot | undefined>(items.length);
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    const previous = previousSnapshots?.[index];
    if (matchesPrimitiveSnapshot(item, previous)) {
      fingerprints[index] = previous!.fingerprint;
      snapshots[index] = previous;
    } else if (isToolEvent(item)) {
      let fingerprint = toolEventFingerprints.get(item);
      if (fingerprint === undefined) {
        fingerprint = itemFingerprint(item, largeStrings);
        toolEventFingerprints.set(item, fingerprint);
      }
      fingerprints[index] = fingerprint;
    } else {
      const fingerprint = itemFingerprint(item, largeStrings);
      fingerprints[index] = fingerprint;
      snapshots[index] = makePrimitiveSnapshot(item, fingerprint);
    }
  }
  return { fingerprints, snapshots };
}

function computeFingerprints(
  session: StoredSession,
  largeStrings: LargeStringFingerprintCache,
  previousSnapshots?: ArrayFingerprintSnapshots,
): ArrayFingerprints {
  const messages = fingerprintsFor(session.messages, largeStrings, previousSnapshots?.messages);
  const archivedMessages = fingerprintsFor(
    session.archivedMessages ?? [],
    largeStrings,
    previousSnapshots?.archivedMessages,
  );
  const transcript = fingerprintsFor(session.transcript, largeStrings, previousSnapshots?.transcript);
  return {
    messages: messages.fingerprints,
    archivedMessages: archivedMessages.fingerprints,
    transcript: transcript.fingerprints,
    snapshots: {
      messages: messages.snapshots,
      archivedMessages: archivedMessages.snapshots,
      transcript: transcript.snapshots,
    },
  };
}

function commonPrefixSuffix(
  previousFingerprints: readonly string[],
  pattern: readonly string[],
): number {
  const patternLength = pattern.length;
  if (patternLength === 0 || previousFingerprints.length === 0) return 0;
  const prefixTable = new Array<number>(patternLength).fill(0);
  for (let index = 1; index < patternLength; index++) {
    let matched = prefixTable[index - 1]!;
    while (matched > 0 && pattern[index] !== pattern[matched]) {
      matched = prefixTable[matched - 1]!;
    }
    if (pattern[index] === pattern[matched]) matched += 1;
    prefixTable[index] = matched;
  }
  let matched = 0;
  let fullMatchAtEnd = false;
  for (let index = 0; index < previousFingerprints.length; index++) {
    const token = previousFingerprints[index]!;
    while (matched > 0 && pattern[matched] !== token) {
      matched = prefixTable[matched - 1]!;
    }
    if (pattern[matched] === token) matched += 1;
    if (matched === patternLength) {
      if (index === previousFingerprints.length - 1) fullMatchAtEnd = true;
      matched = prefixTable[matched - 1]!;
    }
  }
  return fullMatchAtEnd ? patternLength : matched;
}

function buildArrayPatch(
  previousFingerprints: readonly string[],
  nextItems: readonly unknown[],
  nextFingerprints: readonly string[],
): JournalArrayPatch | undefined {
  const previousLength = previousFingerprints.length;
  const nextLength = nextFingerprints.length;
  if (previousLength === 0 && nextLength === 0) return undefined;
  if (nextLength >= previousLength) {
    let same = 0;
    while (same < previousLength && previousFingerprints[same] === nextFingerprints[same]) same += 1;
    if (same === previousLength) {
      if (nextLength === previousLength) return undefined;
      return { append: nextItems.slice(previousLength).map((item) => item) };
    }
    // A reply that is still being written, or parallel tools that finish out of order, change only the last items.
    if (same * 2 >= previousLength) {
      return { keepFront: same, append: nextItems.slice(same).map((item) => item) };
    }
  }
  const remaining = Math.min(
    commonPrefixSuffix(previousFingerprints, nextFingerprints),
    previousLength - 1,
  );
  if (remaining > 0) {
    const patch: JournalArrayPatch = { dropFront: previousLength - remaining };
    if (nextLength > remaining) {
      patch.append = nextItems.slice(remaining).map((item) => item);
    }
    return patch;
  }
  return { replace: nextItems.map((item) => item) };
}

function buildJournalRecord(
  previousMeta: Record<string, unknown>,
  previousFingerprints: ArrayFingerprints,
  nextState: StoredSession,
  nextFingerprints: ArrayFingerprints,
): Omit<JournalRecord, "v" | "g"> | undefined {
  const nextMeta = metaFromSession(nextState);
  const meta: Record<string, unknown> = {};
  const removed: string[] = [];
  const metaKeys = new Set([...Object.keys(previousMeta), ...Object.keys(nextMeta)]);
  for (const key of metaKeys) {
    const hasPrevious = Object.hasOwn(previousMeta, key);
    const hasNext = Object.hasOwn(nextMeta, key);
    if (hasNext && (!hasPrevious || previousMeta[key] !== nextMeta[key])) {
      const previousValue = previousMeta[key];
      const nextValue = nextMeta[key];
      let equal = false;
      try {
        equal = JSON.stringify(previousValue) === JSON.stringify(nextValue);
      } catch {
        equal = false;
      }
      if (!equal) meta[key] = nextValue;
    } else if (hasPrevious && !hasNext) {
      removed.push(key);
    }
  }
  const arrays: Partial<Record<ArrayField, JournalArrayPatch>> = {};
  for (const field of ARRAY_FIELDS) {
    const nextItems =
      field === "messages"
        ? nextState.messages
        : field === "transcript"
          ? nextState.transcript
          : (nextState.archivedMessages ?? []);
    const patch = buildArrayPatch(
      previousFingerprints[field],
      nextItems,
      nextFingerprints[field],
    );
    if (patch !== undefined) arrays[field] = patch;
  }
  const result: Omit<JournalRecord, "v" | "g"> = {};
  if (Object.keys(meta).length > 0) result.meta = meta;
  if (removed.length > 0) result.removed = removed;
  if (Object.keys(arrays).length > 0) result.arrays = arrays;
  if (result.meta === undefined && result.removed === undefined && result.arrays === undefined) {
    return undefined;
  }
  return result;
}

function applyJournalRecord(state: StoredSession, record: JournalRecord): void {
  const asRecord = state as unknown as Record<string, unknown>;
  if (record.meta !== undefined) {
    for (const [key, value] of Object.entries(record.meta)) {
      asRecord[key] = value;
    }
  }
  if (record.removed !== undefined) {
    for (const key of record.removed) delete asRecord[key];
  }
  if (record.arrays === undefined) return;
  for (const field of ARRAY_FIELDS) {
    const patch = record.arrays[field];
    if (patch === undefined) continue;
    if (patch.replace !== undefined) {
      asRecord[field] = patch.replace.map((item) => item);
      continue;
    }
    let items: unknown[] =
      field === "messages"
        ? [...state.messages]
        : field === "transcript"
          ? [...state.transcript]
          : [...(state.archivedMessages ?? [])];
    if (patch.keepFront !== undefined) {
      items = items.slice(0, patch.keepFront);
    } else if (patch.dropFront !== undefined && patch.dropFront > 0) {
      items = items.slice(patch.dropFront);
    }
    if (patch.append !== undefined) {
      items = [...items, ...patch.append];
    }
    asRecord[field] = items;
  }
}

async function acquireLockAsync(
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
const TRANSIENT_LOCK_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);

function isTransientLockError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "";
  return TRANSIENT_LOCK_CODES.has(code);
}

async function retryWhileLockedAsync<T>(operation: () => Promise<T>): Promise<T> {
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

async function syncParentDirAsync(filePath: string): Promise<void> {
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

async function writeSnapshotAtomicAsync(
  filePath: string,
  text: string,
  fsync: boolean,
  ensureDir = true,
  mode?: number,
): Promise<void> {
  if (ensureDir) await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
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

async function rewriteJournalAtomicAsync(journalPath: string, text: string): Promise<void> {
  const tempPath = `${journalPath}.${NodeCrypto.randomUUID()}.tmp`;
  let renamed = false;
  try {
    await fs.promises.writeFile(tempPath, text, "utf8");
    await retryWhileLockedAsync(() => fs.promises.rename(tempPath, journalPath));
    renamed = true;
  } finally {
    if (!renamed) {
      try { await fs.promises.unlink(tempPath); }
      catch { /* The temp file may already have been renamed or never created. */ }
    }
  }
}

function snapshotSessionForSave(session: StoredSession): StoredSession {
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

async function appendJournalRecordAsync(
  journalPath: string,
  line: string,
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
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.promises.appendFile(journalPath, line, "utf8");
      return undefined;
    } catch (error) {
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
            if (appended === bytes.length) return undefined;
            if (appended > 0) await retryWhileLockedAsync(() => fs.promises.truncate(journalPath, originalSize));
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

export class SessionStore {
  private readonly sessionsDir: string;
  private readonly subagentIndexDir: string;
  private readonly lockTimeoutMs: number;
  private readonly lockStaleMs: number;
  private readonly journalMaxBytes: number;
  private readonly journalMaxRecords: number;
  private readonly snapshotFsync: boolean;
  private readonly maxAttachmentBytes: number;
  private readonly maxSessionAttachmentBytes: number;
  private readonly cache = new Map<string, SessionCacheEntry>();
  private readonly largeStrings = new LargeStringFingerprintCache();
  private readonly cursorReferences = new Map<string, { signature: string; references: string[]; chunks: string[] }>();
  private readonly sessionOpQueues = new Map<string, Promise<void>>();
  private readonly deleteEpochs = new Map<string, number>();
  private sessionsDirReady = false;
  private subagentIndexInitialization?: Promise<void>;

  constructor(dataDir: string, options: SessionStoreOptions = {}) {
    this.sessionsDir = path.join(dataDir, "sessions");
    this.subagentIndexDir = path.join(this.sessionsDir, ".subagents-v1");
    this.lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    this.lockStaleMs = options.lockStaleMs ?? DEFAULT_LOCK_STALE_MS;
    this.journalMaxBytes = options.journalMaxBytes ?? DEFAULT_JOURNAL_MAX_BYTES;
    this.journalMaxRecords = options.journalMaxRecords ?? DEFAULT_JOURNAL_MAX_RECORDS;
    this.snapshotFsync = options.snapshotFsync ?? true;
    this.maxAttachmentBytes = options.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
    this.maxSessionAttachmentBytes = options.maxSessionAttachmentBytes ?? DEFAULT_MAX_SESSION_ATTACHMENT_BYTES;
  }

  private async ensureSessionsDirAsync(): Promise<void> {
    if (this.sessionsDirReady) return;
    const created = await fs.promises.mkdir(this.sessionsDir, { recursive: true });
    if (created !== undefined) {
      await this.markSubagentIndexReadyAsync().catch(() => {});
    }
    this.sessionsDirReady = true;
  }

  private bumpDeleteEpoch(id: string): number {
    const next = (this.deleteEpochs.get(id) ?? 0) + 1;
    this.deleteEpochs.set(id, next);
    if (this.deleteEpochs.size > 1024) {
      const oldest = this.deleteEpochs.keys().next().value;
      if (oldest !== undefined && oldest !== id) this.deleteEpochs.delete(oldest);
    }
    return next;
  }

  private enqueueSessionOp<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.sessionOpQueues.get(id) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const settled = run.then(() => undefined, () => undefined);
    this.sessionOpQueues.set(id, settled);
    void settled.finally(() => {
      if (this.sessionOpQueues.get(id) === settled) {
        this.sessionOpQueues.delete(id);
      }
    });
    return run;
  }

  private snapshotPath(id: string): string {
    return path.join(this.sessionsDir, `${id}.json`);
  }

  private journalPath(id: string): string {
    return path.join(this.sessionsDir, `${id}.jsonl`);
  }

  private summaryPath(id: string): string {
    return path.join(this.sessionsDir, `${id}.json.meta`);
  }

  private lockPath(id: string): string {
    return path.join(this.sessionsDir, `${id}.json.lock`);
  }

  private cursorPath(id: string, cursorId: string): string {
    if (!SESSION_ID_PATTERN.test(id) || !SESSION_ID_PATTERN.test(cursorId)) throw new Error("Invalid session or cursor id.");
    return path.join(this.sessionsDir, `${id}.cursors`, `${cursorId}.json`);
  }

  private cursorChunkDir(id: string): string {
    if (!SESSION_ID_PATTERN.test(id)) throw new Error("Invalid session id.");
    return path.join(this.sessionsDir, `${id}.cursor-chunks`);
  }

  private cursorChunkPath(id: string, hash: string): string {
    if (!/^[a-f0-9]{64}$/u.test(hash)) throw new Error("Invalid cursor checkpoint chunk reference.");
    return path.join(this.cursorChunkDir(id), `${hash}.json`);
  }

  private async readCursorChunkAsync(id: string, hash: string): Promise<unknown[]> {
    const text = await fs.promises.readFile(this.cursorChunkPath(id, hash), "utf8");
    if (NodeCrypto.createHash("sha256").update(text).digest("hex") !== hash) throw new Error("Cursor checkpoint chunk is corrupt.");
    const result: unknown = JSON.parse(text);
    if (!Array.isArray(result)) throw new Error("Invalid cursor checkpoint chunk.");
    return result;
  }

  private attachmentDir(id: string): string {
    if (!SESSION_ID_PATTERN.test(id)) throw new Error("Invalid session id.");
    return path.join(this.sessionsDir, `${id}.attachments`);
  }

  shellOutputDirectory(id: string): string {
    if (!SESSION_ID_PATTERN.test(id)) throw new Error("Invalid session id.");
    return path.join(this.sessionsDir, `${id}.shell-output`);
  }

  private turnFileDirectory(id: string): string {
    if (!SESSION_ID_PATTERN.test(id)) throw new Error("Invalid session id.");
    return path.join(this.sessionsDir, `${id}.turn-files`);
  }

  private async turnFileIds(id: string): Promise<string[]> {
    try {
      const names = await fs.promises.readdir(this.turnFileDirectory(id));
      return names.filter((name) => name.endsWith(".json") && TURN_FILE_ID.test(name.slice(0, -5)))
        .map((name) => name.slice(0, -5)).sort().reverse();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  async saveTurnFiles(id: string, turnId: string, text: string | undefined): Promise<void> {
    const directory = this.turnFileDirectory(id);
    if (!TURN_FILE_ID.test(turnId) || (text !== undefined && Buffer.byteLength(text) > MAX_TURN_FILE_CHECKPOINT_BYTES)) {
      throw new Error("Invalid turn file checkpoint.");
    }
    const file = path.join(directory, `${turnId}.json`);
    await this.enqueueSessionOp(id, () => this.withLockAsync(id, async () => {
      if (!this.exists(id)) throw new SessionNotFoundError(id);
      if (text === undefined) {
        await fs.promises.unlink(file).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
      } else {
        await writeSnapshotAtomicAsync(file, text, this.snapshotFsync, true, 0o600);
      }
      if (this.snapshotFsync) await syncParentDirAsync(file);
    }));
  }

  async pruneTurnFiles(id: string): Promise<void> {
    const directory = this.turnFileDirectory(id);
    await this.enqueueSessionOp(id, () => this.withLockAsync(id, async () => {
      for (const expired of (await this.turnFileIds(id)).slice(TURN_FILE_HISTORY_LIMIT)) {
        await fs.promises.unlink(path.join(directory, `${expired}.json`)).catch(() => {});
      }
    }));
  }

  async loadTurnFiles(id: string, turnId: string | undefined, activeTurnId: string | undefined): Promise<TurnFileCheckpoint | undefined> {
    if (turnId !== undefined && !TURN_FILE_ID.test(turnId)) throw new Error("Invalid turn_id.");
    if (turnId !== undefined && turnId === activeTurnId) throw new Error("The current turn is still in progress.");
    const candidates = turnId === undefined ? (await this.turnFileIds(id)).filter((candidate) => candidate !== activeTurnId) : [turnId];
    for (const selected of candidates) {
      const file = path.join(this.turnFileDirectory(id), `${selected}.json`);
      try {
        if ((await fs.promises.stat(file)).size > MAX_TURN_FILE_CHECKPOINT_BYTES) {
          throw new Error("Turn file checkpoint exceeds its storage limit.");
        }
        const checkpoint = parseTurnFileCheckpoint(await fs.promises.readFile(file, "utf8"), selected);
        if (turnId !== undefined || checkpoint.incomplete || checkpoint.files.length > 0) return checkpoint;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return undefined;
  }

  async copyShellOutputAsync(sourceId: string, targetId: string): Promise<void> {
    const source = this.shellOutputDirectory(sourceId);
    const target = this.shellOutputDirectory(targetId);
    let captures: fs.Dirent[];
    try {
      if (!(await fs.promises.lstat(source)).isDirectory()) return;
      captures = await fs.promises.readdir(source, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    try {
      for (const capture of captures) {
        if (!capture.isDirectory() || !SHELL_OUTPUT_ID.test(capture.name)) continue;
        const from = path.join(source, capture.name);
        const files = await fs.promises.readdir(from, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return [];
          throw error;
        });
        if (!files.some((file) => file.isFile() && file.name === SHELL_OUTPUT_COMPLETE_FILE)) continue;
        const to = path.join(target, capture.name);
        await fs.promises.mkdir(to, { recursive: true, mode: 0o700 });
        for (const file of files) {
          if (!file.isFile() || (file.name !== "stdout.log" && file.name !== "stderr.log" &&
            file.name !== SHELL_OUTPUT_TRUNCATION_FILES.stdout && file.name !== SHELL_OUTPUT_TRUNCATION_FILES.stderr)) continue;
          const fromFile = path.join(from, file.name);
          const toFile = path.join(to, file.name);
          try { await fs.promises.link(fromFile, toFile); }
          catch { await fs.promises.copyFile(fromFile, toFile, fs.constants.COPYFILE_EXCL); }
        }
        await fs.promises.writeFile(path.join(to, SHELL_OUTPUT_COMPLETE_FILE), "", { flag: "wx", mode: 0o600 });
      }
    } catch (error) {
      await fs.promises.rm(target, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  private async attachmentInventoryAsync(id: string): Promise<Map<string, number>> {
    const dir = this.attachmentDir(id);
    let names: string[];
    try { names = await fs.promises.readdir(dir); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
      throw error;
    }
    const result = new Map<string, number>();
    for (const name of names) {
      if (!/^[a-f0-9]{64}$/u.test(name)) continue;
      const stat = await fs.promises.lstat(path.join(dir, name));
      if (!stat.isFile()) throw new Error(`Invalid attachment storage entry: ${name}`);
      result.set(name, stat.size);
    }
    return result;
  }

  private async prepareAttachmentsAsync<T>(id: string, value: T, write: boolean): Promise<T> {
    const inventory = await this.attachmentInventoryAsync(id);
    const pending = new Map<string, Buffer>();
    const refsByData = new Map<string, string>();
    const mapped = mapSessionAttachments(value, (data) => {
      const ref = ATTACHMENT_REF_PATTERN.exec(data);
      if (ref !== null) {
        if (!inventory.has(ref[1]!)) throw new Error("A saved attachment is missing.");
        return data;
      }
      const cached = refsByData.get(data);
      if (cached !== undefined) return cached;
      const known = this.largeStrings.attachment(data);
      let hash = known?.hash;
      let bytes: Buffer | undefined;
      if (hash === undefined || !inventory.has(hash)) {
        bytes = decodeAttachmentData(data);
        hash ??= NodeCrypto.createHash("sha256").update(bytes).digest("hex");
        this.largeStrings.rememberAttachment(data, hash, bytes.length);
      }
      if (!inventory.has(hash)) pending.set(hash, bytes!);
      const marker = `${ATTACHMENT_REF_PREFIX}${hash}`;
      refsByData.set(data, marker);
      return marker;
    });
    if (!write || pending.size === 0) return mapped;
    const dir = this.attachmentDir(id);
    await fs.promises.mkdir(dir, { recursive: true });
    for (const [hash, bytes] of pending) {
      const target = path.join(dir, hash);
      const temp = path.join(dir, `.${hash}.${NodeCrypto.randomUUID()}.tmp`);
      let renamed = false;
      try {
        const handle = await fs.promises.open(temp, "wx", 0o600);
        try {
          await handle.writeFile(bytes);
          if (this.snapshotFsync) await handle.sync();
        } finally { await handle.close(); }
        await fs.promises.rename(temp, target);
        renamed = true;
      } finally {
        if (!renamed) {
          try { await fs.promises.unlink(temp); } catch { /* Renamed or never created. */ }
        }
      }
    }
    return mapped;
  }

  async assertAttachmentCapacityAsync(
    id: string,
    value: { messages: WireMessage[]; archivedMessages: WireMessage[]; transcript: TranscriptEntry[] },
    parts: readonly WireContentPart[] = [],
  ): Promise<void> {
    if (!SESSION_ID_PATTERN.test(id)) throw new Error("Invalid session id.");
    const incoming = parts.filter((part): part is Extract<WireContentPart, { type: "audio" | "file" | "image" }> => part.type === "audio" || part.type === "file" || part.type === "image");
    if (incoming.length === 0) return;
    await this.enqueueSessionOp(id, () => this.withLockAsync(id, async () => {
      await this.pruneAttachmentsAsync(id, { retryCompaction: true });
      const retained = await this.attachmentInventoryAsync(id);
      mapSessionAttachments(value, (data) => {
        const ref = ATTACHMENT_REF_PATTERN.exec(data);
        if (ref !== null) {
          if (!retained.has(ref[1]!)) throw new Error("A saved attachment is missing.");
        } else {
          let known = this.largeStrings.attachment(data);
          if (known === undefined) {
            const bytes = decodeAttachmentData(data);
            known = { hash: NodeCrypto.createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length };
            this.largeStrings.rememberAttachment(data, known.hash, known.bytes);
          }
          retained.set(known.hash, known.bytes);
        }
        return data;
      });
      let total = [...retained.values()].reduce((sum, size) => sum + size, 0);
      for (const part of incoming) {
        let known = this.largeStrings.attachment(part.data);
        if (known === undefined) {
          const bytes = decodeAttachmentData(part.data);
          known = { hash: NodeCrypto.createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length };
          this.largeStrings.rememberAttachment(part.data, known.hash, known.bytes);
        }
        const limit = part.type === "image" ? Math.min(this.maxAttachmentBytes, MAX_SESSION_IMAGE_BYTES) : this.maxAttachmentBytes;
        if (known.bytes > limit) throw new SessionAttachmentLimitError(`An attachment exceeds the ${limit} byte limit.`);
        if (retained.has(known.hash)) continue;
        total += known.bytes;
        if (total > this.maxSessionAttachmentBytes) {
          throw new SessionAttachmentLimitError(`Attachments exceed the ${this.maxSessionAttachmentBytes} byte session limit.`);
        }
        retained.set(known.hash, known.bytes);
      }
    }));
  }

  private async hydrateAttachmentsAsync<T>(id: string, value: T): Promise<T> {
    const hashes = new Set<string>();
    mapSessionAttachments(value, (data) => {
      const match = ATTACHMENT_REF_PATTERN.exec(data);
      if (match === null) throw new Error("Invalid saved attachment reference.");
      hashes.add(match[1]!);
      return data;
    });
    if (hashes.size === 0) return value;
    const cache = new Map<string, string>();
    for (const hash of hashes) {
      const target = path.join(this.attachmentDir(id), hash);
      if (!(await fs.promises.lstat(target)).isFile()) throw new Error("Invalid saved attachment.");
      const bytes = await fs.promises.readFile(target);
      if (NodeCrypto.createHash("sha256").update(bytes).digest("hex") !== hash) throw new Error("Saved attachment is corrupt.");
      cache.set(hash, bytes.toString("base64"));
    }
    return mapSessionAttachments(value, (data) => {
      const match = ATTACHMENT_REF_PATTERN.exec(data);
      if (match === null) throw new Error("Invalid saved attachment reference.");
      return cache.get(match[1]!)!;
    });
  }

  private async pruneAttachmentsAsync(id: string, options?: { retryCompaction: boolean }): Promise<void> {
    const dir = this.attachmentDir(id);
    let names: string[];
    try { names = await fs.promises.readdir(dir); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      names = [];
    }
    const referenced = new Set<string>();
    const readText = async (filename: string): Promise<string | undefined> => {
      try { return await fs.promises.readFile(filename, "utf8"); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    };
    const collect = (text: string): void => {
      for (const match of text.matchAll(ATTACHMENT_REF_SCAN)) referenced.add(match[1]!);
    };
    const snapshot = await readText(this.snapshotPath(id));
    let snapshotGeneration: number | undefined;
    if (snapshot !== undefined) {
      collect(snapshot);
      try {
        const parsed: unknown = JSON.parse(snapshot);
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && (parsed as { id?: unknown }).id === id) {
          const raw = (parsed as Record<string, unknown>)[SNAPSHOT_GENERATION_KEY];
          if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1) {
            snapshotGeneration = raw;
          }
        }
      } catch {
        // If the snapshot cannot be interpreted, retain all journal references.
      }
    }
    const journal = await readText(this.journalPath(id));
    let retryCompaction = false;
    if (journal !== undefined) {
      for (const line of journal.split(/\r?\n/u)) {
        let stale = false;
        if (snapshotGeneration !== undefined) {
          try {
            const parsed: unknown = JSON.parse(line);
            if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && [1, 2].includes((parsed as { v?: unknown }).v as number)) {
              const { g: raw, compactAttachments } = parsed as Partial<JournalRecord>;
              if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1) {
                stale = raw < snapshotGeneration;
                if (raw === snapshotGeneration && compactAttachments === true) retryCompaction = true;
              }
            }
          } catch {
            // A malformed record is conservatively kept for this cleanup.
          }
        }
        if (!stale) collect(line);
      }
    }
    if (options?.retryCompaction && retryCompaction) {
      // A previous save committed the journal record but could not replace its snapshot.
      const loaded = await this.readCompositeLockedAsync(id, false, false);
      const generation = loaded.generation + 1;
      const journalStat = await this.compactJournalAsync(id, loaded.state, generation);
      const entry = this.cache.get(id);
      if (entry?.signature === loaded.signature) {
        entry.generation = generation;
        entry.journalRecords = 0;
        try { entry.signature = await this.fileSignatureAsync(id, journalStat); }
        catch { entry.signature = "unavailable-after-commit"; }
      }
      await this.pruneAttachmentsAsync(id);
      return;
    }
    const cursors = path.join(this.sessionsDir, `${id}.cursors`);
    let cursorNames: string[] = [];
    try { cursorNames = await fs.promises.readdir(cursors); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const scanCursorFile = async (file: string, isChunk: boolean): Promise<{ references: string[]; chunks: string[] } | undefined> => {
      let stat: fs.BigIntStats;
      try { stat = await fs.promises.stat(file, { bigint: true }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
      const signature = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      let cached = this.cursorReferences.get(file);
      if (cached?.signature !== signature) {
        const cursor = await readText(file);
        if (cursor === undefined) return undefined;
        const parsed: unknown = JSON.parse(cursor);
        const manifest = isChunk ? undefined : parseCursorManifest(parsed);
        if (isChunk) {
          const hash = path.basename(file, ".json");
          if (!Array.isArray(parsed) || NodeCrypto.createHash("sha256").update(cursor).digest("hex") !== hash) {
            throw new Error("Cursor checkpoint chunk is corrupt.");
          }
        }
        const references = [...cursor.matchAll(ATTACHMENT_REF_SCAN)].map((match) => match[1]!);
        const chunks = manifest === undefined ? [] : ARRAY_FIELDS.flatMap((field) => manifest.arrays[field] ?? []);
        cached = { signature, references, chunks };
        this.cursorReferences.delete(file);
        this.cursorReferences.set(file, cached);
        while (this.cursorReferences.size > 256) this.cursorReferences.delete(this.cursorReferences.keys().next().value!);
      }
      return cached;
    };
    const referencedChunks = new Set<string>();
    for (const name of cursorNames) {
      if (!name.endsWith(".json")) continue;
      const cursor = await scanCursorFile(path.join(cursors, name), false);
      if (cursor === undefined) continue;
      for (const hash of cursor.references) referenced.add(hash);
      for (const hash of cursor.chunks) referencedChunks.add(hash);
    }
    for (const hash of referencedChunks) {
      const chunk = await scanCursorFile(this.cursorChunkPath(id, hash), true);
      if (chunk === undefined) throw new Error("Cursor checkpoint chunk is missing.");
      for (const reference of chunk.references) referenced.add(reference);
    }
    for (const name of names) {
      if ((/^[a-f0-9]{64}$/u.test(name) && !referenced.has(name)) || /^\.[a-f0-9]{64}\.[a-f0-9-]+\.tmp$/u.test(name)) {
        await fs.promises.unlink(path.join(dir, name));
      }
    }
    let chunkNames: string[] = [];
    try { chunkNames = await fs.promises.readdir(this.cursorChunkDir(id)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    for (const name of chunkNames) {
      const match = /^([a-f0-9]{64})\.json$/u.exec(name);
      if (match !== null && !referencedChunks.has(match[1]!)) {
        const file = path.join(this.cursorChunkDir(id), name);
        await fs.promises.unlink(file);
        this.cursorReferences.delete(file);
      }
    }
  }

  async loadCursorAsync(id: string, cursorId: string): Promise<unknown> {
    const target = this.cursorPath(id, cursorId);
    return await this.enqueueSessionOp(id, () => this.withLockAsync(id, async () => {
      const raw: unknown = JSON.parse(await fs.promises.readFile(target, "utf8"));
      const manifest = parseCursorManifest(raw);
      const checkpoint = { ...manifest.data };
      for (const field of ARRAY_FIELDS) {
        const hashes = manifest.arrays[field];
        if (hashes !== undefined) {
          const chunks = await Promise.all(hashes.map((hash) => this.readCursorChunkAsync(id, hash)));
          checkpoint[field] = chunks.flat();
        }
      }
      return await this.hydrateAttachmentsAsync(id, checkpoint);
    }));
  }

  async saveCursorAsync(id: string, cursorId: string, checkpoint: unknown): Promise<void> {
    const target = this.cursorPath(id, cursorId);
    const startEpoch = this.deleteEpochs.get(id) ?? 0;
    const checkpointSnapshot = structuredClone(checkpoint);
    await this.enqueueSessionOp(id, () => this.withLockAsync(id, async () => {
      if ((this.deleteEpochs.get(id) ?? 0) !== startEpoch) return;
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      const temp = `${target}.${NodeCrypto.randomUUID()}.tmp`;
      let replacing = false;
      try {
        await fs.promises.access(target);
        replacing = true;
      } catch {
        replacing = false;
      }
      let committed = false;
      try {
        const stored = await this.prepareAttachmentsAsync(id, checkpointSnapshot, true);
        if (stored === null || typeof stored !== "object" || Array.isArray(stored)) {
          throw new Error("Cursor checkpoint must be an object.");
        }
        const data = { ...(stored as Record<string, unknown>) };
        const arrays: CursorManifest["arrays"] = {};
        for (const field of ARRAY_FIELDS) {
          const items = data[field];
          if (!Array.isArray(items)) continue;
          const hashes: string[] = [];
          for (let offset = 0; offset < items.length; offset += 128) {
            const text = JSON.stringify(items.slice(offset, offset + 128));
            const hash = NodeCrypto.createHash("sha256").update(text).digest("hex");
            const chunk = this.cursorChunkPath(id, hash);
            let chunkExists = false;
            try {
              await fs.promises.access(chunk);
              chunkExists = true;
            } catch {
              chunkExists = false;
            }
            if (!chunkExists) {
              await fs.promises.mkdir(path.dirname(chunk), { recursive: true });
              const chunkTemp = `${chunk}.${NodeCrypto.randomUUID()}.tmp`;
              let chunkRenamed = false;
              try {
                await fs.promises.writeFile(chunkTemp, text, { encoding: "utf8", mode: 0o600 });
                await fs.promises.rename(chunkTemp, chunk);
                chunkRenamed = true;
              } finally {
                if (!chunkRenamed) {
                  try { await fs.promises.unlink(chunkTemp); } catch { /* Renamed or never created. */ }
                }
              }
            }
            hashes.push(hash);
          }
          arrays[field] = hashes;
          delete data[field];
        }
        const persisted: CursorManifest = { __pocketHarnessCursor: 1, data, arrays };
        await fs.promises.writeFile(temp, JSON.stringify(persisted), { encoding: "utf8", mode: 0o600 });
        await fs.promises.rename(temp, target);
        committed = true;
      } finally {
        if (!committed) {
          try { await fs.promises.unlink(temp); } catch { /* Renamed or never created. */ }
        }
        if (!committed || replacing) {
          try { await this.pruneAttachmentsAsync(id); } catch { /* Keep data if cleanup cannot safely complete. */ }
        }
      }
    }));
  }

  async deleteCursorAsync(id: string, cursorId: string): Promise<void> {
    const target = this.cursorPath(id, cursorId);
    await this.enqueueSessionOp(id, () => this.withLockAsync(id, async () => {
      try { await fs.promises.unlink(target); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      this.cursorReferences.delete(target);
      await this.pruneAttachmentsAsync(id);
    }));
  }

  private async snapshotStartsWithNulAsync(id: string): Promise<boolean> {
    let handle: fs.promises.FileHandle | undefined;
    try {
      handle = await fs.promises.open(this.snapshotPath(id), "r");
      const first = Buffer.alloc(1);
      const { bytesRead } = await handle.read(first, 0, 1, 0);
      return bytesRead === 0 || first[0] === 0x00;
    } catch {
      return true;
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  private async writeSummaryAsync(id: string, session: StoredSession, sourceSignature: string): Promise<boolean> {
    try {
      const target = this.summaryPath(id);
      const tempPath = `${target}.${process.pid}.${NodeCrypto.randomUUID()}.tmp`;
      const text = JSON.stringify({ ...summaryFromSession(session), sourceSignature });
      await this.ensureSessionsDirAsync();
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

  private async hasFreshSummaryAsync(id: string, signature: string): Promise<boolean> {
    try {
      const raw: unknown = JSON.parse(await fs.promises.readFile(this.summaryPath(id), "utf8"));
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
      return await this.readSummaryAsync(id);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new SessionNotFoundError(`Unknown session: ${id}`);
      }
      throw error;
    }
  }

  private async readSummaryAsync(
    id: string,
    knownFiles?: { hasSummary?: boolean },
  ): Promise<SessionSummary> {
    const signature = await this.fileSignatureAsync(id);
    if (knownFiles?.hasSummary !== false) {
      try {
        const raw: unknown = JSON.parse(await fs.promises.readFile(this.summaryPath(id), "utf8"));
        const parsed = parseSummaryFile(raw, id);
        if (parsed.sourceSignature === signature && !(await this.snapshotStartsWithNulAsync(id))) {
          return parsed.summary;
        }
      } catch {
        // Missing or stale summary; rebuild it from the snapshot and journal below.
      }
    }
    return await this.withLockAsync(id, async () => {
      const result = await this.readCompositeLockedAsync(id, false, false);
      const summary = summaryFromSession(result.state);
      await this.writeSummaryAsync(id, result.state, result.signature);
      return summary;
    });
  }

  private async withLockAsync<T>(id: string, fn: () => Promise<T>): Promise<T> {
    await this.ensureSessionsDirAsync();
    const release = await acquireLockAsync(this.lockPath(id), {
      lockTimeoutMs: this.lockTimeoutMs,
      lockStaleMs: this.lockStaleMs,
    });
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async fileSignatureAsync(id: string, knownJournalStat?: fs.Stats | null): Promise<string> {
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

  private remember(
    id: string,
    state: StoredSession,
    signature: string,
    fingerprints: ArrayFingerprints,
    journalRecords: number,
    generation: number,
    summarySignature?: string,
  ): void {
    this.cache.delete(id);
    this.cache.set(id, {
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
    for (const cached of this.cache.values()) {
      if (cached.fingerprints.snapshots !== undefined) withSnapshots += 1;
    }
    if (withSnapshots > MAX_SNAPSHOT_CACHE_SESSIONS) {
      for (const cached of this.cache.values()) {
        if (withSnapshots <= MAX_SNAPSHOT_CACHE_SESSIONS) break;
        if (cached.fingerprints.snapshots !== undefined) {
          cached.fingerprints.snapshots = undefined;
          withSnapshots -= 1;
        }
      }
    }
  }

  releaseSessionSnapshots(id: string): void {
    const cached = this.cache.get(id);
    if (cached !== undefined) {
      cached.fingerprints.snapshots = undefined;
    }
  }

  private async rememberCommittedSaveAsync(
    id: string,
    session: StoredSession,
    fingerprints: ArrayFingerprints,
    journalRecords: number,
    generation: number,
    knownJournalStat?: fs.Stats | null,
  ): Promise<void> {
    markLastTranscriptEntryPersisted(session.transcript);
    try {
      const signature = await this.fileSignatureAsync(id, knownJournalStat);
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

  private async readCompositeLockedAsync(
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
    const snapshotPath = this.snapshotPath(id);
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
    const journalPath = this.journalPath(id);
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
    const state = hydrate ? await this.hydrateAttachmentsAsync(id, base) : base;
    return {
      state,
      fingerprints: hydrate ? computeFingerprints(state, this.largeStrings) : { messages: [], archivedMessages: [], transcript: [] },
      signature: await this.fileSignatureAsync(id),
      journalRecords,
      generation,
    };
  }

  async loadAsync(id: string): Promise<StoredSession> {
    if (!SESSION_ID_PATTERN.test(id)) {
      throw new SessionNotFoundError(`Unknown session: ${id}`);
    }
    return await this.enqueueSessionOp(id, () => this.withLockAsync(id, async () => {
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
    return SESSION_ID_PATTERN.test(id) && fs.existsSync(this.snapshotPath(id));
  }

  private async tryReadCachedSummaryAsync(id: string): Promise<SessionSummary | undefined> {
    try {
      const raw: unknown = JSON.parse(await fs.promises.readFile(this.summaryPath(id), "utf8"));
      return parseSummaryFile(raw, id).summary;
    } catch {
      return undefined;
    }
  }

  async isCachedSubagentAsync(id: string): Promise<boolean> {
    if (!SESSION_ID_PATTERN.test(id)) return false;
    return (await this.tryReadCachedSummaryAsync(id))?.subagentParentSessionId !== undefined;
  }

  private async makeCorruptSummaryAsync(id: string, error: unknown): Promise<SessionSummary> {
    const cached = await this.tryReadCachedSummaryAsync(id);
    let mtimeIso = cached?.updatedAt ?? new Date(0).toISOString();
    try {
      mtimeIso = (await fs.promises.stat(this.snapshotPath(id))).mtime.toISOString();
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
      names = await fs.promises.readdir(this.sessionsDir);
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

  private async listSummariesAsync(ids: readonly string[], existingFiles?: ReadonlySet<string>): Promise<SessionSummary[]> {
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
            await this.readSummaryAsync(id, {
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

  private async markSubagentIndexReadyAsync(): Promise<void> {
    await fs.promises.mkdir(this.subagentIndexDir, { recursive: true });
    await fs.promises.writeFile(path.join(this.subagentIndexDir, ".ready-v2"), "", { flag: "a", mode: 0o600 });
  }

  private async addSubagentIndexEntryAsync(parentId: string | undefined, id: string): Promise<void> {
    if (parentId === undefined || !SESSION_ID_PATTERN.test(parentId)) return;
    await this.writeSubagentIndexMarkerAsync(parentId, id);
  }

  private async writeSubagentIndexMarkerAsync(group: string, id: string): Promise<void> {
    const directory = path.join(this.subagentIndexDir, group);
    const marker = path.join(directory, id);
    await fs.promises.mkdir(directory, { recursive: true });
    await fs.promises.writeFile(marker, "", { flag: "a", mode: 0o600 });
    if (this.snapshotFsync) {
      await syncParentDirAsync(marker);
      await syncParentDirAsync(directory);
      await syncParentDirAsync(this.subagentIndexDir);
    }
  }

  private async removeSubagentIndexEntryAsync(parentId: string | undefined, id: string): Promise<void> {
    if (parentId === undefined || !SESSION_ID_PATTERN.test(parentId)) return;
    // Lookups also verify ownership, so a failed cleanup can only leave an unused marker.
    await fs.promises.unlink(path.join(this.subagentIndexDir, parentId, id)).catch(() => {});
  }

  private async initializeSubagentIndexAsync(): Promise<void> {
    try {
      await fs.promises.access(path.join(this.subagentIndexDir, ".ready-v2"));
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    // Legacy sessions predate the index. Concurrent saves write their entries
    // before committing the session, and concurrent migrations are idempotent.
    for (const session of await this.listAsync()) {
      await this.addSubagentIndexEntryAsync(session.subagentParentSessionId, session.id);
      if (session.corrupt === true) await this.writeSubagentIndexMarkerAsync(".unresolved", session.id);
    }
    await this.markSubagentIndexReadyAsync();
  }

  private async readSubagentIndexGroupAsync(group: string): Promise<string[]> {
    try {
      const names = await fs.promises.readdir(path.join(this.subagentIndexDir, group));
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
      this.subagentIndexInitialization ??= this.initializeSubagentIndexAsync().finally(() => {
        this.subagentIndexInitialization = undefined;
      });
      await this.subagentIndexInitialization;
      // Read unresolved IDs first so concurrent repair cannot move an ID past both reads.
      unresolved = new Set(await this.readSubagentIndexGroupAsync(".unresolved"));
      ids = await this.readSubagentIndexGroupAsync(parentId);
    } catch {
      return (await this.listAsync()).filter((session) => session.subagentParentSessionId === parentId);
    }
    const summaries = await this.listSummariesAsync([...new Set([...ids, ...unresolved])]);
    for (const session of summaries) {
      if (!unresolved.has(session.id) || session.corrupt === true) continue;
      try {
        await this.addSubagentIndexEntryAsync(session.subagentParentSessionId, session.id);
        await fs.promises.unlink(path.join(this.subagentIndexDir, ".unresolved", session.id));
      } catch {
        // Retry the repair on a later lookup if the marker could not be moved.
      }
    }
    return summaries.filter((session) => session.subagentParentSessionId === parentId);
  }

  async deleteSubagentSessionsAsync(parentId: string, retainedIds: ReadonlySet<string> = new Set()): Promise<void> {
    for (const child of await this.listSubagentSessionsAsync(parentId)) {
      if (!retainedIds.has(child.id)) {
        await this.deleteAsync(child.id);
      }
    }
  }

  async deleteAsync(id: string): Promise<boolean> {
    if (!SESSION_ID_PATTERN.test(id)) return false;
    this.bumpDeleteEpoch(id);
    return await this.enqueueSessionOp(id, async () => {
      try {
        await fs.promises.access(this.sessionsDir);
      } catch {
        return false;
      }
      return await this.withLockAsync(id, async () => {
        const summary = await this.tryReadCachedSummaryAsync(id);
        const parentId = summary === undefined
          ? (await this.readCompositeLockedAsync(id, false, false).catch(() => undefined))?.state.subagentParentSessionId
          : summary.subagentParentSessionId;
        let removed = false;
        try {
          await fs.promises.unlink(this.snapshotPath(id));
          removed = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        try {
          await fs.promises.unlink(this.journalPath(id));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        try {
          await fs.promises.unlink(this.summaryPath(id));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        await Promise.all([
          this.removeSubagentIndexEntryAsync(parentId, id),
          fs.promises.unlink(path.join(this.subagentIndexDir, ".unresolved", id)).catch(() => {}),
          fs.promises.rm(path.join(this.sessionsDir, `${id}.cursors`), { recursive: true, force: true }),
          fs.promises.rm(this.cursorChunkDir(id), { recursive: true, force: true }),
          fs.promises.rm(this.attachmentDir(id), { recursive: true, force: true }),
          fs.promises.rm(this.shellOutputDirectory(id), { recursive: true, force: true }),
          fs.promises.rm(this.turnFileDirectory(id), { recursive: true, force: true }),
        ]);
        this.cache.delete(id);
        this.largeStrings.clear();
        for (const cursor of this.cursorReferences.keys()) {
          if (path.dirname(cursor) === path.join(this.sessionsDir, `${id}.cursors`) || path.dirname(cursor) === this.cursorChunkDir(id)) this.cursorReferences.delete(cursor);
        }
        return removed;
      });
    });
  }

  private async compactJournalAsync(id: string, stored: StoredSession, generation: number): Promise<null | undefined> {
    const snapshotPath = this.snapshotPath(id);
    const snapshotText = JSON.stringify({ ...stored, [SNAPSHOT_GENERATION_KEY]: generation });
    await writeSnapshotAtomicAsync(snapshotPath, snapshotText, this.snapshotFsync, false);
    try {
      if (this.snapshotFsync) await syncParentDirAsync(snapshotPath);
      await fs.promises.unlink(this.journalPath(id));
      return null;
    } catch {
      return undefined;
    }
  }

  private async saveLockedAsync(
    snapshotSession: StoredSession,
    options?: { requireExisting?: boolean },
  ): Promise<void> {
    const id = snapshotSession.id;
    let attachmentsStaged = false;
    try {
      const snapshotPath = this.snapshotPath(id);
      const journalPath = this.journalPath(id);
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
        const stored = hasMedia ? await this.prepareAttachmentsAsync(id, snapshotSession, true) : snapshotSession;
        const fingerprints = computeFingerprints(snapshotSession, this.largeStrings);
        const snapshotText = JSON.stringify({ ...stored, [SNAPSHOT_GENERATION_KEY]: generation });
        try {
          await fs.promises.unlink(journalPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        await this.addSubagentIndexEntryAsync(snapshotSession.subagentParentSessionId, id);
        await writeSnapshotAtomicAsync(snapshotPath, snapshotText, this.snapshotFsync, false);
        await this.rememberCommittedSaveAsync(id, snapshotSession, fingerprints, 0, generation, null);
        return;
      }
      let entry = this.cache.get(id);
      if (entry === undefined) {
        const loaded = await this.readCompositeLockedAsync(id);
        this.remember(
          id,
          loaded.state,
          loaded.signature,
          loaded.fingerprints,
          loaded.journalRecords,
          loaded.generation,
        );
        entry = this.cache.get(id)!;
      }
      const currentSignature = await this.fileSignatureAsync(id);
      if (entry.signature !== currentSignature) {
        throw new SessionConflictError(
          `Session ${id} changed on disk since it was loaded. Reload it before saving again.`,
        );
      }
      const nextFingerprints = computeFingerprints(
        snapshotSession,
        this.largeStrings,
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
        if (entry.summarySignature !== currentSignature) {
          if (await this.writeSummaryAsync(id, snapshotSession, currentSignature)) {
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
        stored = await this.prepareAttachmentsAsync(id, snapshotSession, true);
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
      const compactForAttachments = mayRemoveAttachments && (await this.attachmentInventoryAsync(id)).size > 0;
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
        await this.addSubagentIndexEntryAsync(snapshotSession.subagentParentSessionId, id);
      }
      const appendFailure = await appendJournalRecordAsync(journalPath, `${JSON.stringify(record)}\n`);
      if (appendFailure !== undefined) {
        if (appendFailure.restored) {
          try { entry.signature = await this.fileSignatureAsync(id); }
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
        records >= this.journalMaxRecords ||
        (journalStat !== undefined && journalStat.size >= this.journalMaxBytes) ||
        compactForAttachments;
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
              stored = await this.prepareAttachmentsAsync(id, snapshotSession, true);
            } else {
              stored = snapshotSession;
            }
          }
          finalJournalStat = await this.compactJournalAsync(id, stored, nextGeneration);
          generation = nextGeneration;
          committedRecords = 0;
          if (finalJournalStat === null && parentChanged && typeof previousParentId === "string") {
            await this.removeSubagentIndexEntryAsync(previousParentId, id);
          }
        } catch {
          // The journal append already committed this save.
        }
      }
      await this.rememberCommittedSaveAsync(id, snapshotSession, nextFingerprints, committedRecords, generation, finalJournalStat);
    } finally {
      if (attachmentsStaged) {
        try { await this.pruneAttachmentsAsync(id); } catch { /* Keep data if cleanup cannot safely complete. */ }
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
    return await this.enqueueSessionOp(id, () => this.withLockAsync(id, async () => {
      const loaded = await this.readCompositeLockedAsync(id);
      markLastTranscriptEntryPersisted(loaded.state.transcript);
      const summaryFresh =
        (await this.hasFreshSummaryAsync(id, loaded.signature)) ||
        (await this.writeSummaryAsync(id, loaded.state, loaded.signature));
      this.remember(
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

  async saveAsync(session: StoredSession, options?: { requireExisting?: boolean }): Promise<void> {
    if (!SESSION_ID_PATTERN.test(session.id)) {
      throw new Error(`Invalid session id: ${session.id}`);
    }
    const id = session.id;
    const startEpoch = this.deleteEpochs.get(id) ?? 0;
    const snapshotSession = snapshotSessionForSave(session);
    await this.enqueueSessionOp(id, () => this.withLockAsync(id, async () => {
      if ((this.deleteEpochs.get(id) ?? 0) !== startEpoch) {
        if (options?.requireExisting === true) {
          throw new SessionNotFoundError(`Unknown session: ${id}`);
        }
        return;
      }
      await this.saveLockedAsync(snapshotSession, options);
    }));
  }
}
