import type { CompactionMetadata, LoadedSkillRef } from "../context.js";
import type { ClientSystemPrompt, PlanItem, TokenUsage, WireImage, WireMessage } from "../types.js";
import { ARRAY_FIELDS, type CacheUsage, type CursorManifest, type JournalRecord, type PersistedSubagentState, type SessionSummary, type StoredCursor, type StoredSession, type TranscriptEntry } from "./types.js";

function parseApprovedWebSites(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    try {
      const parsed = new URL(entry.trim());
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      const rawHost = parsed.hostname.toLowerCase();
      const host = rawHost.endsWith(".") ? rawHost.slice(0, -1) : rawHost;
      const port = parsed.port.length > 0 ? `:${parsed.port}` : "";
      seen.add(`${parsed.protocol.toLowerCase()}//${host}${port}`);
    } catch {
      // Skip malformed stored website entries.
    }
  }
  return seen.size > 0 ? [...seen] : undefined;
}

export function isValidAttachmentData(data: string): boolean {
  if (data.length === 0 || data.length % 4 !== 0) return false;
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  const unpadded = padding === 0 ? data : data.slice(0, -padding);
  return unpadded.length > 0 && !/[^A-Za-z0-9+/]/u.test(unpadded);
}

export function decodeAttachmentData(data: string): Buffer {
  if (!isValidAttachmentData(data)) {
    throw new Error("Attachment data must be nonempty base64.");
  }
  return Buffer.from(data, "base64");
}

const persistedTranscriptEntries = new WeakSet<object>();

export function isPersistedTranscriptEntry(entry: TranscriptEntry): boolean {
  return persistedTranscriptEntries.has(entry);
}

export function markLastTranscriptEntryPersisted(transcript: readonly TranscriptEntry[]): void {
  const last = transcript.at(-1);
  if (last !== undefined) persistedTranscriptEntries.add(last);
}

function isMediaPart(part: unknown): boolean {
  if (part === null || typeof part !== "object" || Array.isArray(part)) return false;
  const item = part as Record<string, unknown>;
  return (item.type === "audio" || item.type === "file" || item.type === "image") && typeof item.data === "string";
}

export function eventHasMedia(event: unknown, depth = 0): boolean {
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

export function messageHasAttachment(message: unknown): boolean {
  // Journal replay can leave malformed messages for history repair to handle.
  if (message === null || typeof message !== "object" || Array.isArray(message)) return false;
  const { content } = message as Record<string, unknown>;
  return Array.isArray(content) && content.some(isMediaPart);
}

export function transcriptEntryHasAttachment(entry: unknown): boolean {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return false;
  const { parts, event } = entry as Record<string, unknown>;
  return (Array.isArray(parts) && parts.some(isMediaPart)) || eventHasMedia(event);
}

export function hasSessionAttachments(session: StoredSession): boolean {
  return session.messages.some(messageHasAttachment) ||
    (session.archivedMessages?.some(messageHasAttachment) ?? false) ||
    session.transcript.some(transcriptEntryHasAttachment);
}

/** Transform prompt media, leaving arbitrary tool payloads alone. */
export function mapSessionAttachments<T>(value: T, transform: (data: string) => string): T {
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

export function parseCursorManifest(value: unknown): CursorManifest {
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

export function isValidJournalRecord(value: unknown): value is JournalRecord {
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
  if (message.instructionUpdate !== undefined && message.instructionUpdate !== true) return false;
  if (message.loadedInstructionPaths !== undefined && (!Array.isArray(message.loadedInstructionPaths) || !message.loadedInstructionPaths.every((entry: unknown) => typeof entry === "string"))) return false;
  if (message.removedInstructionPaths !== undefined && (!Array.isArray(message.removedInstructionPaths) || !message.removedInstructionPaths.every((entry: unknown) => typeof entry === "string"))) return false;
  if (message.discoveredSkillPaths !== undefined && (!Array.isArray(message.discoveredSkillPaths) || !message.discoveredSkillPaths.every((entry: unknown) => typeof entry === "string"))) return false;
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
    (entry.titleText === undefined || entry.titleText === null || typeof entry.titleText === "string") &&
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

export function parseStoredSession(value: unknown): StoredSession {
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
    ...(record.titleManuallySet === true ? { titleManuallySet: true } : {}),
    ...(record.acpTitleNoticeSent === true ? { acpTitleNoticeSent: true } : {}),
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
    ...(typeof record.operatorMode === "boolean" ? { operatorMode: record.operatorMode } : {}),
    ...(typeof record.yapMode === "boolean" ? { yapMode: record.yapMode } : {}),
    ...(parseApprovedWebSites(record.approvedWebSites) === undefined
      ? {}
      : { approvedWebSites: parseApprovedWebSites(record.approvedWebSites)! }),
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
    ...(typeof record.providerPromptToolsFingerprint === "string" &&
    /^[a-f0-9]{64}$/u.test(record.providerPromptToolsFingerprint)
      ? { providerPromptToolsFingerprint: record.providerPromptToolsFingerprint }
      : {}),
    ...(typeof record.tokenEstimateRatio === "number" &&
    Number.isFinite(record.tokenEstimateRatio) && record.tokenEstimateRatio > 0
      ? { tokenEstimateRatio: record.tokenEstimateRatio }
      : {}),
    ...(typeof record.learnedRequestByteLimit === "number" &&
    Number.isFinite(record.learnedRequestByteLimit) && record.learnedRequestByteLimit > 0
      ? { learnedRequestByteLimit: Math.floor(record.learnedRequestByteLimit) }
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
            ...(typeof (record.subagentState as { lastMessagePreview?: unknown }).lastMessagePreview === "string"
              ? { lastMessagePreview: (record.subagentState as PersistedSubagentState).lastMessagePreview }
              : {}),
            ...((record.subagentState as { lastMessageFrom?: unknown }).lastMessageFrom === "subagent" ||
                (record.subagentState as { lastMessageFrom?: unknown }).lastMessageFrom === "parent"
              ? { lastMessageFrom: (record.subagentState as PersistedSubagentState).lastMessageFrom }
              : {}),
            ...(typeof (record.subagentState as { lastMessageAt?: unknown }).lastMessageAt === "string"
              ? { lastMessageAt: (record.subagentState as PersistedSubagentState).lastMessageAt }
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

export function metaFromSession(session: StoredSession): Record<string, unknown> {
  const meta: Record<string, unknown> = {
    id: session.id,
    cwd: session.cwd,
    additionalDirectories: session.additionalDirectories,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
  if (session.title !== undefined) meta.title = session.title;
  if (session.titleManuallySet === true) meta.titleManuallySet = true;
  if (session.acpTitleNoticeSent === true) meta.acpTitleNoticeSent = true;
  if (session.archived !== undefined) meta.archived = session.archived;
  if (session.clientSystemPrompt !== undefined) meta.clientSystemPrompt = session.clientSystemPrompt;
  if (session.model !== undefined) meta.model = session.model;
  if (session.reasoningEffort !== undefined) meta.reasoningEffort = session.reasoningEffort;
  if (session.planMode) meta.planMode = true;
  if (session.fullAccess !== undefined) meta.fullAccess = session.fullAccess;
  if (session.efficientMode !== undefined) meta.efficientMode = session.efficientMode;
  if (session.operatorMode !== undefined) meta.operatorMode = session.operatorMode;
  if (session.yapMode !== undefined) meta.yapMode = session.yapMode;
  if (session.approvedWebSites !== undefined && session.approvedWebSites.length > 0) {
    meta.approvedWebSites = [...session.approvedWebSites];
  }
  if (session.historySummary !== undefined) meta.historySummary = session.historySummary;
  if (session.lastCompaction !== undefined) meta.lastCompaction = session.lastCompaction;
  if (session.contextUsedTokens !== undefined) meta.contextUsedTokens = session.contextUsedTokens;
  if (session.providerPromptTokens !== undefined) meta.providerPromptTokens = session.providerPromptTokens;
  if (session.providerPromptMessageCount !== undefined) meta.providerPromptMessageCount = session.providerPromptMessageCount;
  if (session.providerPromptToolsFingerprint !== undefined) meta.providerPromptToolsFingerprint = session.providerPromptToolsFingerprint;
  if (session.tokenEstimateRatio !== undefined) meta.tokenEstimateRatio = session.tokenEstimateRatio;
  if (session.learnedRequestByteLimit !== undefined) meta.learnedRequestByteLimit = session.learnedRequestByteLimit;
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

export function summaryFromSession(session: StoredSession): SessionSummary {
  const {
    messages: _messages,
    archivedMessages: _archivedMessages,
    transcript: _transcript,
    ...summary
  } = session;
  return summary;
}

export function parseSummaryFile(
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
