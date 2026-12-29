import * as acp from "@agentclientprotocol/sdk/unstable";
import * as NodeCrypto from "node:crypto";
import type { HarnessConfig } from "../config.js";
import { writeDebugLog } from "../debugLog.js";
import { normalizeAudioMime, normalizeMimeType } from "../llm.js";
import { isPersistedTranscriptEntry, isValidAttachmentData, type TranscriptEntry } from "../sessionStore.js";
import type { AgentEvent, ClientSystemPrompt, PromptContent, TokenUsage, ToolContent, ToolLocation, WireContentPart } from "../types.js";
import { APP_NAME } from "../version.js";

export function debugLog(config: HarnessConfig, message: string): void {
  if (!config.debug) return;
  writeDebugLog(config.dataDir, message, APP_NAME);
}

export async function measureAcp<T>(config: HarnessConfig, operation: string, action: () => Promise<T>): Promise<T> {
  if (!config.debug) return action();
  const started = performance.now();
  let status = "failed";
  debugLog(config, `Performance: ACP ${operation} started`);
  try {
    const result = await action();
    status = "completed";
    return result;
  } finally {
    debugLog(config, `Performance: ACP ${operation} finished status=${status} duration_ms=${Math.round(performance.now() - started)}`);
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function asToolContent(content: ToolContent[]): acp.ToolCallContent[] {
  return content as unknown as acp.ToolCallContent[];
}

export function asLocations(locations: ToolLocation[]): acp.ToolCallLocation[] {
  return locations as unknown as acp.ToolCallLocation[];
}

export function buildAcpUsageUpdate(input: {
  used: number;
  size: number;
  inputLimit?: number;
  cacheUsage?: Record<string, unknown>;
}): acp.SessionUpdate {
  const used = Math.max(0, Math.round(input.used));
  const size = Math.max(1, Math.round(input.size));
  const roundedInputLimit =
    input.inputLimit !== undefined && Number.isFinite(input.inputLimit)
      ? Math.round(input.inputLimit)
      : undefined;
  const inputLimit =
    roundedInputLimit !== undefined && roundedInputLimit > 0 && roundedInputLimit < size
      ? roundedInputLimit
      : undefined;
  const meta: Record<string, unknown> = {};
  if (input.cacheUsage !== undefined && Object.keys(input.cacheUsage).length > 0) {
    meta.cacheUsage = input.cacheUsage;
  }
  if (inputLimit !== undefined) {
    meta.inputLimit = inputLimit;
  }
  return {
    sessionUpdate: "usage_update",
    used,
    size,
    ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}),
  } as acp.SessionUpdate;
}

// Bound each inline image before prompt setup decodes and compresses it.
const MAX_IMAGE_BYTES = 128 * 1024 * 1024;

function base64DecodedBytes(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

function validateImageAttachment(data: string, mimeType: string): void {
  validateAttachmentData(data, mimeType);
  if (base64DecodedBytes(data) > MAX_IMAGE_BYTES) {
    throw acp.RequestError.invalidParams(
      { mimeType },
      `Image attachment exceeds the ${MAX_IMAGE_BYTES} byte limit.`,
    );
  }
}

export function promptToContent(blocks: acp.ContentBlock[], apiStyle: HarnessConfig["apiStyle"]): PromptContent {
  const parts: WireContentPart[] = [];
  const addText = (text: string): void => { parts.push({ type: "text", text }); };
  const addAudio = (data: string, mimeType: string, uri?: string): void => {
    const mime = normalizeAudioMime(mimeType);
    if (mime === undefined || (apiStyle === "chat" && mime !== "audio/wav" && mime !== "audio/mpeg")) {
      throw acp.RequestError.invalidParams({ mimeType }, apiStyle === "chat"
        ? "Chat Completions supports WAV and MP3 audio attachments."
        : "Responses audio attachments must be WAV, MP3, M4A, WebM, or Ogg.");
    }
    validateAttachmentData(data, mimeType);
    parts.push({ type: "audio", data, mimeType, ...(uri === undefined ? {} : { uri }) });
  };
  for (const block of blocks) {
    switch (block.type) {
      case "text":
        addText(block.text);
        break;
      case "image": {
        if (typeof block.data !== "string" || typeof block.mimeType !== "string") {
          throw acp.RequestError.invalidParams(
            { type: "image" },
            "Image content must include base64 data and a mimeType.",
          );
        }
        validateImageAttachment(block.data, block.mimeType);
        parts.push({ type: "image", data: block.data, mimeType: block.mimeType });
        break;
      }
      case "audio":
        addAudio(block.data, block.mimeType);
        break;
      case "resource_link": {
        const details = [`[Linked resource: ${block.name}]`, `URI: ${block.uri}`];
        if (block.description) details.push(`Description: ${block.description}`);
        if (block.mimeType) details.push(`MIME type: ${block.mimeType}`);
        addText(details.join("\n"));
        break;
      }
      case "resource": {
        const resource = block.resource;
        if ("text" in resource && typeof resource.text === "string") {
          addText(`[Embedded resource: ${resource.uri}]\n${resource.text}`);
        } else if ("blob" in resource && typeof resource.blob === "string") {
          const mime = resource.mimeType ?? (resource.uri.toLowerCase().split(/[?#]/u)[0]?.endsWith(".pdf") ? "application/pdf" : "application/octet-stream");
          const normalizedMime = normalizeMimeType(mime);
          if (normalizedMime.startsWith("image/")) {
            validateImageAttachment(resource.blob, mime);
            parts.push({ type: "image", mimeType: mime, data: resource.blob });
          } else if (normalizedMime.startsWith("audio/")) {
            addAudio(resource.blob, mime, resource.uri);
          } else {
            if (apiStyle === "chat" && normalizedMime !== "application/pdf") {
              throw acp.RequestError.invalidParams({ mimeType: mime }, "Chat Completions supports PDF file attachments; use Responses for other file types.");
            }
            validateAttachmentData(resource.blob, mime);
            const rawName = resource.uri.split(/[?#]/u)[0]?.split(/[\\/]/u).at(-1) ?? "";
            let filename: string;
            try { filename = decodeURIComponent(rawName); } catch { filename = rawName; }
            filename = filename.replace(/[\\/<>:"|?*\x00-\x1f\x7f]/gu, "_") || "attachment";
            const extensions: Record<string, string> = {
              "application/pdf": ".pdf",
              "application/msword": ".doc",
              "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
              "application/vnd.ms-excel": ".xls",
              "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
              "application/vnd.ms-powerpoint": ".ppt",
              "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
              "application/rtf": ".rtf",
              "application/json": ".json",
              "text/csv": ".csv",
            };
            const extension = extensions[normalizedMime];
            if (extension !== undefined && !filename.toLowerCase().endsWith(extension)) filename += extension;
            parts.push({ type: "file", mimeType: mime, data: resource.blob, uri: resource.uri, filename });
          }
        } else {
          addText(
            `[Embedded resource: ${String((resource as { uri?: unknown }).uri ?? "unknown")}]`,
          );
        }
        break;
      }
      default: {
        const type = (block as { type?: unknown }).type;
        throw acp.RequestError.invalidParams(
          { type },
          `Unsupported prompt content block type: ${String(type)}`,
        );
      }
    }
  }
  const text = parts.filter((part): part is Extract<WireContentPart, { type: "text" }> => part.type === "text").map((part) => part.text).join("\n\n");
  const titleText = blocks.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n\n");
  if (parts.some((part) => part.type === "audio" || part.type === "file")) return { text, titleText, parts };
  const images = parts.filter((part): part is Extract<WireContentPart, { type: "image" }> => part.type === "image")
    .map(({ data, mimeType }) => ({ data, mimeType }));
  return { text, titleText, images };
}

function validateAttachmentData(data: string, mimeType: string): void {
  if (!isValidAttachmentData(data)) {
    throw acp.RequestError.invalidParams({ mimeType }, "Attachment data must be nonempty base64.");
  }
}

export function parseClientSystemPrompt(
  raw: acp.SystemPrompt | null | undefined,
): ClientSystemPrompt | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (!isRecord(raw)) {
    throw acp.RequestError.invalidParams(undefined, "systemPrompt must be an object.");
  }
  const mode = raw.mode;
  if (mode !== "append" && mode !== "override") {
    throw acp.RequestError.invalidParams(
      { mode },
      `Unsupported system prompt mode: ${String(mode)}`,
    );
  }
  const content = raw.content;
  if (!Array.isArray(content) || content.length === 0) {
    throw acp.RequestError.invalidParams(
      { mode },
      "systemPrompt.content must be a non-empty array of text blocks.",
    );
  }
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") {
      throw acp.RequestError.invalidParams(
        { mode },
        "systemPrompt.content only supports text blocks.",
      );
    }
    parts.push(block.text);
  }
  const text = parts.join("\n\n").trim();
  if (text.length === 0) {
    throw acp.RequestError.invalidParams(
      { mode },
      "systemPrompt.content cannot be empty.",
    );
  }
  return { mode, text };
}

export function optionalStringArray(value: unknown, label: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw acp.RequestError.invalidParams({ [label]: value }, `${label} must be an array of strings.`);
  }
  return value as string[];
}

export interface AcpCursorDelivery {
  announced: Set<string>;
  visibleAgentMessages: Set<string>;
}

export interface AcpHostOptions {
  supportsCompaction: boolean;
  supportsElicitationForm: boolean;
  supportsElicitationUrl: boolean;
  supportsSubagents: boolean;
  supportsCursors: boolean;
  supportsRewind: boolean;
  supportsEndCursorRewind: boolean;
  supportsMcpAttribution: boolean;
  supportsTokenUsage: boolean;
  cursorDelivery?: AcpCursorDelivery;
  replay?: boolean;
  localCommand?: boolean;
  onTurnUsage?: (usage: TokenUsage) => void;
}

export function toPromptResponseUsage(usage: TokenUsage | undefined): acp.Usage | undefined {
  if (usage === undefined) return undefined;
  const isValid = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (!isValid(usage.totalTokens) || !isValid(usage.inputTokens) || !isValid(usage.outputTokens)) {
    return undefined;
  }
  return {
    totalTokens: usage.totalTokens,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...(isValid(usage.cachedReadTokens) ? { cachedReadTokens: usage.cachedReadTokens } : {}),
    ...(isValid(usage.cachedWriteTokens) ? { cachedWriteTokens: usage.cachedWriteTokens } : {}),
    ...(isValid(usage.thoughtTokens) ? { thoughtTokens: usage.thoughtTokens } : {}),
  };
}

export const MAX_REPLAY_DELTA_CHARS = 256 * 1024;

const LIVE_DELTA_INTERVAL_MS = 20;

const MAX_LIVE_DELTA_CHARS = 8 * 1024;

function deltaEventTextLength(event: AgentEvent): number | undefined {
  if (
    event.type === "message_delta" ||
    event.type === "thought_delta" ||
    event.type === "compaction_summary_delta"
  ) {
    return event.text.length;
  }
  if (event.type === "subagent_event") {
    return deltaEventTextLength(event.event);
  }
  return undefined;
}

export function mergeAdjacentDeltaEvents(
  previous: AgentEvent,
  next: AgentEvent,
  maxChars?: number,
): AgentEvent | undefined {
  if (maxChars !== undefined) {
    const prevLen = deltaEventTextLength(previous);
    const nextLen = deltaEventTextLength(next);
    if (prevLen === undefined || nextLen === undefined || prevLen + nextLen > maxChars) {
      return undefined;
    }
  }
  if (
    (previous.type === "message_delta" && next.type === "message_delta") ||
    (previous.type === "thought_delta" && next.type === "thought_delta")
  ) {
    if (previous.messageId !== next.messageId) return undefined;
    return { ...previous, text: previous.text + next.text };
  }
  if (
    previous.type === "compaction_summary_delta" &&
    next.type === "compaction_summary_delta" &&
    previous.compactionId === next.compactionId
  ) {
    return { ...previous, text: previous.text + next.text };
  }
  if (
    previous.type === "subagent_event" &&
    next.type === "subagent_event" &&
    previous.sessionId === next.sessionId
  ) {
    const mergedInner = mergeAdjacentDeltaEvents(previous.event, next.event, maxChars);
    if (mergedInner !== undefined) {
      return { ...previous, event: mergedInner };
    }
  }
  return undefined;
}

export function batchLiveAcpDeltas(send: (event: AgentEvent) => Promise<void>) {
  let previous: { type: "message_delta" | "thought_delta"; messageId: string; childSessionId?: string } | undefined;
  let pending: AgentEvent | undefined;
  let timer: NodeJS.Timeout | undefined;
  let writes = Promise.resolve();

  const sendInOrder = (event: AgentEvent): Promise<void> => {
    writes = writes.then(() => send(event));
    return writes;
  };
  const flushPending = (): Promise<void> => {
    clearTimeout(timer);
    timer = undefined;
    if (pending === undefined) return writes;
    const event = pending;
    pending = undefined;
    return sendInOrder(event);
  };
  const flush = (): Promise<void> => {
    previous = undefined;
    return flushPending();
  };

  return {
    emit(event: AgentEvent): Promise<void> {
      const delta = event.type === "subagent_event" ? event.event : event;
      const childSessionId = event.type === "subagent_event" ? event.sessionId : undefined;
      if ((delta.type === "message_delta" || delta.type === "thought_delta") && delta.text.length > 0) {
        const continues = previous?.type === delta.type && previous.messageId === delta.messageId &&
          previous.childSessionId === childSessionId;
        previous = { type: delta.type, messageId: delta.messageId, childSessionId };
        if (continues && delta.text.length <= MAX_LIVE_DELTA_CHARS) {
          const merged = pending === undefined ? event : mergeAdjacentDeltaEvents(pending, event, MAX_LIVE_DELTA_CHARS);
          if (merged === undefined) void flushPending();
          pending = merged ?? event;
          timer ??= setTimeout(() => {
            // Keep a failed write on the queue for the next emit or final flush to report.
            void flushPending().catch(() => {});
          }, LIVE_DELTA_INTERVAL_MS);
          // Slow writes still backpressure the producer while at most one batch accumulates.
          return writes;
        }
      } else {
        previous = undefined;
      }
      void flushPending();
      return sendInOrder(event);
    },
    flush,
    sendNotification(sendNotification: () => Promise<void>): Promise<void> {
      const precedingWrites = flush();
      const notification = precedingWrites.then(sendNotification);
      // A best-effort notification can fail without stopping the prompt's output.
      writes = precedingWrites.then(() => notification.catch(() => {}));
      void writes.catch(() => {});
      return notification;
    },
  };
}

/** Output of a command that is still running. Its final update replaces it, so it is not saved. */
export function isLiveOutput(event: AgentEvent): boolean {
  if (event.type === "subagent_event") return isLiveOutput(event.event);
  return event.type === "tool_call_update" && event.status === "in_progress" && event.content !== undefined;
}

export const MAX_PERSISTED_DIFF_BYTES = 64 * 1024;
export const MAX_PERSISTED_EVENT_CONTENT_BYTES = 128 * 1024;
const PERSISTED_DIFF_PREVIEW_CONTEXT_CHARS = 500;
const PERSISTED_DIFF_PREVIEW_WINDOW_CHARS = 4_000;
const MAX_PERSISTED_TEXT_BLOCK_BYTES = 16 * 1024;

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function sliceToMaxUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8Bytes(text) <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (utf8Bytes(text.slice(0, mid)) <= maxBytes) low = mid;
    else high = mid - 1;
  }
  let end = low;
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

function isTextOrDiffBlock(block: ToolContent): boolean {
  return block.type === "diff" || (block.type === "content" && block.content.type === "text");
}

function blockByteSize(block: ToolContent): number {
  return utf8Bytes(JSON.stringify(block)) + 1;
}

function compactDiffBlock(block: Extract<ToolContent, { type: "diff" }>): ToolContent {
  const before = block.oldText ?? "";
  const after = block.newText;
  if (before === after) {
    const preview = `Saved diff preview: ${block.path} (file rewritten with identical content; full file omitted from saved transcript).`;
    return { type: "content", content: { type: "text", text: preview } };
  }
  let start = 0;
  const minLen = Math.min(before.length, after.length);
  while (start < minLen && before[start] === after[start]) start++;
  const offset = Math.max(0, start - PERSISTED_DIFF_PREVIEW_CONTEXT_CHARS);
  const line = before.slice(0, start).split("\n").length;
  const halfBudget = Math.floor(MAX_PERSISTED_TEXT_BLOCK_BYTES / 2) - 256;
  const beforeSnippet = sliceToMaxUtf8Bytes(before.slice(offset, start + PERSISTED_DIFF_PREVIEW_WINDOW_CHARS), halfBudget);
  const afterSnippet = sliceToMaxUtf8Bytes(after.slice(offset, start + PERSISTED_DIFF_PREVIEW_WINDOW_CHARS), halfBudget);
  const preview =
    `Saved diff preview: ${block.path} (full file diff omitted from saved transcript; first change at line ${line}).\n` +
    `Before:\n${beforeSnippet}\n` +
    `After:\n${afterSnippet}`;
  return { type: "content", content: { type: "text", text: preview } };
}

function compactToolContentForTranscript(content: ToolContent[] | undefined): ToolContent[] | undefined {
  if (content === undefined || content.length === 0) return content;
  let totalBytes = 0;
  let needsChange = false;
  for (const block of content) {
    // Non-text blocks (images, audio, files, terminal) are stored separately by SessionStore
    // and must never be dropped or counted against the diff/text preview budget.
    if (!isTextOrDiffBlock(block)) continue;
    const size = blockByteSize(block);
    totalBytes += size;
    if (block.type === "diff" && size > MAX_PERSISTED_DIFF_BYTES) needsChange = true;
  }
  if (!needsChange && totalBytes <= MAX_PERSISTED_EVENT_CONTENT_BYTES) return content;

  // 1. Compact individual diffs that exceed the per-diff serialized byte cap (keeping small diffs intact).
  const next: ToolContent[] = content.map((block) => {
    if (block.type !== "diff") return block;
    const size = blockByteSize(block);
    if (size <= MAX_PERSISTED_DIFF_BYTES) return block;
    const compacted = compactDiffBlock(block);
    return blockByteSize(compacted) < size ? compacted : block;
  });

  // 2. If aggregate diff/text serialized bytes still exceed the event budget, compact remaining diffs largest-first.
  let currentBytes = next.reduce((sum, block) => sum + (isTextOrDiffBlock(block) ? blockByteSize(block) : 0), 0);
  if (currentBytes > MAX_PERSISTED_EVENT_CONTENT_BYTES) {
    const diffIndices = next
      .map((block, index) => ({ block, index, size: blockByteSize(block) }))
      .filter((entry) => entry.block.type === "diff")
      .sort((a, b) => b.size - a.size);
    for (const entry of diffIndices) {
      if (currentBytes <= MAX_PERSISTED_EVENT_CONTENT_BYTES) break;
      const compacted = compactDiffBlock(entry.block as Extract<ToolContent, { type: "diff" }>);
      const compactedSize = blockByteSize(compacted);
      if (compactedSize < entry.size) {
        next[entry.index] = compacted;
        currentBytes -= entry.size - compactedSize;
      }
    }
  }

  // 3. Enforce a hard aggregate serialized byte ceiling across diff/text blocks only,
  // preserving all attachment/media blocks untouched.
  if (currentBytes > MAX_PERSISTED_EVENT_CONTENT_BYTES) {
    const noticeReserve = 256;
    const budget = Math.max(1024, MAX_PERSISTED_EVENT_CONTENT_BYTES - noticeReserve);
    const bounded: ToolContent[] = [];
    let used = 0;
    let keptTextOrDiff = 0;
    let omitted = 0;
    for (const block of next) {
      if (!isTextOrDiffBlock(block)) {
        bounded.push(block);
        continue;
      }
      const size = blockByteSize(block);
      if (used + size <= budget) {
        bounded.push(block);
        used += size;
        keptTextOrDiff += 1;
      } else if (block.type === "content" && block.content.type === "text" && keptTextOrDiff === 0) {
        const clipped = sliceToMaxUtf8Bytes(block.content.text, Math.max(256, Math.floor((budget - 128) / 2)));
        bounded.push({ type: "content", content: { type: "text", text: `${clipped}\n...[truncated in saved transcript]` } });
        used = budget;
        keptTextOrDiff += 1;
      } else {
        omitted += 1;
      }
    }
    if (omitted > 0) {
      bounded.push({
        type: "content",
        content: {
          type: "text",
          text: `[${omitted} additional tool output block(s) omitted from saved transcript to stay within the size budget.]`,
        },
      });
    }
    return bounded;
  }

  return next;
}

export function compactEventForTranscript(event: AgentEvent): AgentEvent {
  if (event.type === "subagent_event") {
    const compactedInner = compactEventForTranscript(event.event);
    return compactedInner === event.event ? event : { ...event, event: compactedInner };
  }
  if (event.type === "tool_call" || event.type === "tool_call_update") {
    const compactedContent = compactToolContentForTranscript(event.content);
    return compactedContent === event.content ? event : { ...event, content: compactedContent };
  }
  return event;
}

export function compactTranscriptForStorage(transcript: TranscriptEntry[]): TranscriptEntry[] {
  let changed = false;
  const result = transcript.map((entry) => {
    if (entry.role !== "event" || entry.event === undefined) return entry;
    const compacted = compactEventForTranscript(entry.event);
    if (compacted === entry.event) return entry;
    changed = true;
    return { ...entry, event: compacted };
  });
  return changed ? result : transcript;
}

export function recordTranscriptEvent(transcript: TranscriptEntry[], event: AgentEvent): void {
  const last = transcript.at(-1);
  if (
    last !== undefined &&
    last.role === "event" &&
    last.event !== undefined &&
    !isPersistedTranscriptEntry(last)
  ) {
    const merged = mergeAdjacentDeltaEvents(last.event, event);
    if (merged !== undefined) {
      transcript[transcript.length - 1] = { ...last, event: merged };
      return;
    }
  }
  transcript.push({ id: NodeCrypto.randomUUID(), role: "event", text: "", event: structuredClone(compactEventForTranscript(event)) });
}
