import * as acp from "@agentclientprotocol/sdk/unstable";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import { homedir } from "node:os";
import * as NodePath from "node:path";
import { Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";

import { HarnessCore, HarnessError, type AgentSession } from "./agent.js";
import { ModelCatalog, STARTUP_CATALOG_GRACE_MS, applyModelMetadata, type CatalogModel } from "./catalog.js";
import { modelReasoningOptions } from "./providerProfile.js";
import {
  REASONING_EFFORTS,
  parseReasoningEffort,
  type HarnessConfig,
  type ReasoningEffort,
} from "./config.js";
import { supportedEffortsForModel } from "./compaction.js";
import { effectiveContextWindow } from "./context.js";
import { writeDebugLog, writeSessionsLog, writeTokenLog } from "./debugLog.js";
import { discoverCommands, discoverSkills } from "./extensibility.js";
import { warmCurrentProcessIdentity } from "./fileLock.js";
import { LlmError, addTokenUsage, formatModelUsageLog, normalizeAudioMime, normalizeMimeType, sentRequestModel, streamChatCompletion, toTokenUsage } from "./llm.js";
import { McpManager, type McpRoot, type McpServerSpec } from "./mcp.js";
import { isPersistedTranscriptEntry, isValidAttachmentData, SessionAttachmentLimitError, SessionNotFoundError, SessionStore, type StoredCursor, type TranscriptEntry } from "./sessionStore.js";
import type {
  AgentEvent,
  AgentHost,
  ClientSystemPrompt,
  ElicitationRequest,
  ElicitationResponse,
  PermissionOutcome,
  PromptContent,
  TokenUsage,
  ToolContent,
  ToolLocation,
  WireContentPart,
} from "./types.js";
import { APP_NAME, APP_TITLE, VERSION } from "./version.js";
import { WorkspaceError } from "./workspace.js";

function debugLog(config: HarnessConfig, message: string): void {
  if (!config.debug) return;
  writeDebugLog(config.dataDir, message, APP_NAME);
}

async function measureAcp<T>(config: HarnessConfig, operation: string, action: () => Promise<T>): Promise<T> {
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asToolContent(content: ToolContent[]): acp.ToolCallContent[] {
  return content as unknown as acp.ToolCallContent[];
}

function asLocations(locations: ToolLocation[]): acp.ToolCallLocation[] {
  return locations as unknown as acp.ToolCallLocation[];
}

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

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

function promptToContent(blocks: acp.ContentBlock[], apiStyle: HarnessConfig["apiStyle"]): PromptContent {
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
  if (parts.some((part) => part.type === "audio" || part.type === "file")) return { text, parts };
  const images = parts.filter((part): part is Extract<WireContentPart, { type: "image" }> => part.type === "image")
    .map(({ data, mimeType }) => ({ data, mimeType }));
  return { text, images };
}

function validateAttachmentData(data: string, mimeType: string): void {
  if (!isValidAttachmentData(data)) {
    throw acp.RequestError.invalidParams({ mimeType }, "Attachment data must be nonempty base64.");
  }
}

function parseClientSystemPrompt(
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

function optionalStringArray(value: unknown, label: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw acp.RequestError.invalidParams({ [label]: value }, `${label} must be an array of strings.`);
  }
  return value as string[];
}

interface AcpCursorDelivery {
  announced: Set<string>;
  visibleAgentMessages: Set<string>;
}

interface AcpHostOptions {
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
  onTurnUsage?: (usage: TokenUsage) => void;
}

function toPromptResponseUsage(usage: TokenUsage | undefined): acp.Usage | undefined {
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

const MAX_REPLAY_DELTA_CHARS = 256 * 1024;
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

function mergeAdjacentDeltaEvents(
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

function batchLiveAcpDeltas(send: (event: AgentEvent) => Promise<void>) {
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
function isLiveOutput(event: AgentEvent): boolean {
  if (event.type === "subagent_event") return isLiveOutput(event.event);
  return event.type === "tool_call_update" && event.status === "in_progress" && event.content !== undefined;
}

function recordTranscriptEvent(transcript: TranscriptEntry[], event: AgentEvent): void {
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
  transcript.push({ id: NodeCrypto.randomUUID(), role: "event", text: "", event: structuredClone(event) });
}

interface AcpHost extends AgentHost {
  emit(event: AgentEvent): Promise<void>;
  flushLiveDeltas(): Promise<void>;
  sendLiveNotification(send: () => Promise<void>): Promise<void>;
  reportCommunicationTiming(): void;
}

export function makeAcpHost(
  client: acp.AgentContext,
  sessionId: string,
  config: HarnessConfig,
  options: AcpHostOptions,
  session?: AgentSession,
): AcpHost {
  let notifyCount = 0;
  let notifyTime = 0;
  let notifyMax = 0;
  let notifyFailures = 0;
  let liveDeltas: ReturnType<typeof batchLiveAcpDeltas> | undefined;
  const subagentHosts = new Map<string, AgentHost>();
  const notifyUpdate = async (update: acp.SessionUpdate): Promise<void> => {
    const started = performance.now();
    try {
      await client.notify("session/update", { sessionId, update, ...(options.replay ? { _meta: { isReplay: true } } : {}) });
    } catch (error) {
      notifyFailures++;
      throw error;
    } finally {
      if (config.debug) {
        const elapsed = performance.now() - started;
        notifyCount++;
        notifyTime += elapsed;
        notifyMax = Math.max(notifyMax, elapsed);
      }
    }
  };

  const host: AcpHost = {
    reportCommunicationTiming() {
      if (config.debug) debugLog(config, `Performance: ACP notification writes session=${sessionId} count=${notifyCount} failures=${notifyFailures} total_ms=${Math.round(notifyTime)} max_ms=${Math.round(notifyMax)}`);
    },
    async flushLiveDeltas() {
      await liveDeltas?.flush();
    },
    sendLiveNotification(send) {
      return liveDeltas?.sendNotification(send) ?? send();
    },
    ...(options.supportsMcpAttribution ? { mcpSessionId: sessionId } : {}),
    async emit(event: AgentEvent): Promise<void> {
      switch (event.type) {
        case "token_usage":
          if (!options.replay && event.background !== true) {
            options.onTurnUsage?.(event.usage);
          }
          if (options.supportsTokenUsage && !options.replay) {
            await client.notify("session/update", {
              sessionId,
              update: { sessionUpdate: "token_usage", usage: event.usage, ...(event.model === undefined ? {} : { model: event.model }) },
            } as never);
          }
          return;
        case "subagent_update":
          if (options.supportsSubagents) {
            await notifyUpdate({
              sessionUpdate: "subagent_update",
              sessionId: event.sessionId,
              ...(event.title === undefined ? {} : { title: event.title }),
              state: { state: event.state, ...(event.stopReason === undefined ? {} : { stopReason: event.stopReason }) },
              capabilities: {},
            } as acp.SessionUpdate);
          }
          return;
        case "subagent_message":
          if (options.supportsSubagents) {
            await client.notify("session/update", {
              sessionId: event.sessionId,
              ...(options.replay ? { _meta: { isReplay: true } } : {}),
              update: {
                sessionUpdate: "session_message", messageId: event.messageId,
                senderSessionId: sessionId, recipientSessionId: event.sessionId,
                content: [{ type: "text", text: event.text }],
              },
            });
          }
          return;
        case "subagent_event":
          if (options.supportsSubagents) {
            let subagentHost = subagentHosts.get(event.sessionId);
            if (subagentHost === undefined) {
              subagentHost = makeAcpHost(client, event.sessionId, config, {
                ...options,
                supportsSubagents: false,
                supportsCursors: false,
                cursorDelivery: undefined,
                onTurnUsage: undefined,
              });
              subagentHosts.set(event.sessionId, subagentHost);
            }
            await subagentHost.emit(event.event);
          }
          return;
        case "message_delta":
          await notifyUpdate({
            sessionUpdate: "agent_message_chunk",
            messageId: event.messageId,
            content: { type: "text", text: event.text },
          });
          options.cursorDelivery?.visibleAgentMessages.add(event.messageId);
          return;
        case "thought_delta":
          await notifyUpdate({
            sessionUpdate: "agent_thought_chunk",
            messageId: event.messageId,
            content: { type: "text", text: event.text },
          });
          return;
        case "tool_call":
          await notifyUpdate({
            sessionUpdate: "tool_call",
            toolCallId: event.toolCallId,
            title: event.title,
            name: event.name,
            kind: event.kind,
            status: "pending",
            rawInput: event.rawInput,
            ...(event.content === undefined ? {} : { content: asToolContent(event.content) }),
            ...(event.locations === undefined ? {} : { locations: asLocations(event.locations) }),
          });
          return;
        case "tool_call_update":
          await notifyUpdate({
            sessionUpdate: "tool_call_update",
            toolCallId: event.toolCallId,
            status: event.status,
            ...(event.content === undefined ? {} : { content: asToolContent(event.content) }),
            ...(event.rawOutput === undefined ? {} : { rawOutput: event.rawOutput }),
            ...(event.locations === undefined ? {} : { locations: asLocations(event.locations) }),
          });
          return;
        case "compaction_started":
          if (options.supportsCompaction) {
            await notifyUpdate({
              sessionUpdate: "compaction_update",
              compactionId: event.compactionId,
              status: "in_progress",
            });
          }
          return;
        case "compaction_summary_delta":
          if (options.supportsCompaction) {
            await notifyUpdate({
              sessionUpdate: "compaction_summary_chunk",
              compactionId: event.compactionId,
              content: { type: "text", text: event.text },
            });
          }
          return;
        case "compaction_completed":
          if (options.supportsCompaction) {
            await notifyUpdate({
              sessionUpdate: "compaction_update",
              compactionId: event.compactionId,
              status: "completed",
              summary: [{ type: "text", text: event.summary }],
            });
          }
          return;
        case "compaction_failed":
          if (options.supportsCompaction) {
            await notifyUpdate({
              sessionUpdate: "compaction_update",
              compactionId: event.compactionId,
              status: event.cancelled === true ? "cancelled" : "failed",
              ...(event.cancelled === true ? {} : { error: event.error }),
            });
          }
          return;
        case "usage_update": {
          const cacheMeta: Record<string, unknown> = {};
          if (event.cachedPromptTokens !== undefined) {
            cacheMeta.cachedPromptTokens = event.cachedPromptTokens;
          }
          if (event.cacheCreationTokens !== undefined) {
            cacheMeta.cacheCreationTokens = event.cacheCreationTokens;
          }
          if (event.promptCacheHitTokens !== undefined) {
            cacheMeta.promptCacheHitTokens = event.promptCacheHitTokens;
          }
          if (event.promptCacheMissTokens !== undefined) {
            cacheMeta.promptCacheMissTokens = event.promptCacheMissTokens;
          }
          await notifyUpdate({
            sessionUpdate: "usage_update",
            used: Math.max(0, Math.round(event.used)),
            size: Math.max(1, Math.round(event.size)),
            ...(Object.keys(cacheMeta).length > 0 ? { _meta: { cacheUsage: cacheMeta } } : {}),
          } as acp.SessionUpdate);
          return;
        }
        case "plan_update":
          await notifyUpdate({
            sessionUpdate: "plan",
            entries: event.todos.map((todo) => ({
              content: todo.content,
              status: todo.status,
              priority: todo.priority,
            })) as acp.PlanEntry[],
          });
          return;
      }
    },

    async requestPermission(request, signal): Promise<PermissionOutcome> {
      await liveDeltas?.flush();
      const explicitApproval =
        request.explicitApproval === true || request.name === "workspace_extensions";
      if (explicitApproval) {
        const workspaceExtensions = request.name === "workspace_extensions";
        if (!options.supportsElicitationForm) {
          debugLog(
            config,
            `Skipped "${request.name}" because the client does not support form elicitation for explicit approval${workspaceExtensions ? "; add the folder to trustedExtensionDirs to allow it." : "."}`,
          );
          return "deny";
        }
        const preview = request.content?.[0];
        const message = workspaceExtensions
          ? `${request.title}. Workspace extensions run inside the Pocket Harness process with access to environment variables and files. Allow only if you trust this workspace, or add the folder to trustedExtensionDirs.`
          : preview?.type === "content" && preview.content.type === "text" ? preview.content.text : undefined;
        if (message === undefined) return "deny";
        const response = await host.elicit!(
          {
            mode: "form",
            message,
            requestedSchema: {
              type: "object",
              properties: {
                allow: {
                  type: "boolean",
                  title: workspaceExtensions ? "Allow untrusted workspace extensions to load" :
                    request.name === "delete_file" ? "Permanently delete the listed files" :
                    request.name === "restore_turn" ? "Restore the listed files" : "Allow this action",
                  default: false,
                },
              },
              required: ["allow"],
            },
          },
          signal,
          request.toolCallId,
        );
        if (response.action === "cancel" || signal.aborted) return "cancelled";
        return response.action === "accept" && response.content?.allow === true ? "allow" : "deny";
      }
      try {
        const response = await measureAcp(config, `permission request session=${sessionId}`, () => client.request(
          "session/request_permission",
          {
            sessionId,
            toolCall: {
              toolCallId: request.toolCallId,
              title: request.title,
              kind: request.kind,
              status: "pending",
              rawInput: request.rawInput,
              ...(request.content === undefined ? {} : { content: asToolContent(request.content) }),
              ...(request.locations === undefined
                ? {}
                : { locations: asLocations(request.locations) }),
            },
            options: [
              { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject-once", name: "Reject", kind: "reject_once" },
            ],
          },
          { cancellationSignal: signal, stopWaitingOnCancel: true },
        ));
        if (response.outcome.outcome === "cancelled") return "cancelled";
        return response.outcome.optionId === "allow-once" ? "allow" : "deny";
      } catch (error) {
        if (
          signal.aborted ||
          (error instanceof acp.RequestError && error.code === -32800)
        ) {
          return "cancelled";
        }
        throw error;
      }
    },

    async elicit(
      request: ElicitationRequest,
      signal: AbortSignal,
      toolCallId?: string,
    ): Promise<ElicitationResponse> {
      await liveDeltas?.flush();
      const mode = request.mode === "url" ? "url" : "form";
      try {
        let params: acp.CreateElicitationRequest;
        if (mode === "url") {
          if (!options.supportsElicitationUrl || typeof request.url !== "string") {
            return { action: "decline" };
          }
          params = {
            mode: "url",
            sessionId,
            ...(toolCallId === undefined ? {} : { toolCallId }),
            message: request.message,
            elicitationId: request.elicitationId ?? `elicit_${Date.now().toString(36)}`,
            url: request.url,
          } as acp.CreateElicitationRequest;
        } else {
          if (!options.supportsElicitationForm) {
            return { action: "decline" };
          }
          const requestedSchema = isRecord(request.requestedSchema)
            ? (request.requestedSchema as acp.ElicitationSchema)
            : { type: "object", properties: {} };
          params = {
            mode: "form",
            sessionId,
            ...(toolCallId === undefined ? {} : { toolCallId }),
            message: request.message,
            requestedSchema,
          } as acp.CreateElicitationRequest;
        }
        const response = (await measureAcp(config, `elicitation request session=${sessionId}`, () => client.request("elicitation/create", params, {
          cancellationSignal: signal,
          stopWaitingOnCancel: true,
        }))) as unknown as Record<string, unknown>;
        const action = response.action;
        if (action === "accept") {
          const content = isRecord(response.content)
            ? (response.content as Record<string, unknown>)
            : undefined;
          return { action: "accept", ...(content === undefined ? {} : { content }) };
        }
        if (action === "decline") return { action: "decline" };
        if (action === "cancel") return { action: "cancel" };
        return { action: "cancel" };
      } catch (error) {
        if (
          signal.aborted ||
          (error instanceof acp.RequestError && error.code === -32800)
        ) {
          return { action: "cancel" };
        }
        throw error;
      }
    },

    debug(message: string): void {
      const effectiveConfig = session?.config ?? config;
      if (effectiveConfig.sessionsLog) writeSessionsLog(effectiveConfig.dataDir, message);
    },
  };
  if (session !== undefined && !options.replay) {
    const send = host.emit;
    const batcher = batchLiveAcpDeltas(send);
    liveDeltas = batcher;
    host.emit = async (event) => {
      const ephemeralUsage = event.type === "token_usage" ||
        (event.type === "subagent_event" && event.event.type === "token_usage");
      if (event.type !== "usage_update" && !ephemeralUsage && !isLiveOutput(event)) {
        recordTranscriptEvent(session.transcript, event);
      }
      return batcher.emit(event);
    };
  }
  if (options.supportsSubagents && !options.replay) {
    host.startSubagent = async (child) => {
      await host.emit({ type: "subagent_update", sessionId: child.sessionId, title: child.title, state: "running" });
      await host.emit({ type: "subagent_message", sessionId: child.sessionId, text: child.prompt, messageId: NodeCrypto.randomUUID() });
      const childHost = makeAcpHost(client, child.sessionId, config, { ...options, supportsSubagents: false, supportsCursors: false, cursorDelivery: undefined });
      let pendingActions = 0;
      const canEmitSubagentState = (actionSignal?: AbortSignal): boolean =>
        session?.deleted !== true &&
        session?.backgroundWorkCancelled !== true &&
        actionSignal?.aborted !== true;
      const withActionState = async <T>(actionSignal: AbortSignal, action: () => Promise<T>): Promise<T> => {
        pendingActions += 1;
        try {
          if (pendingActions === 1 && canEmitSubagentState(actionSignal)) {
            await host.emit({ type: "subagent_update", sessionId: child.sessionId, state: "requires_action" });
          }
          return await action();
        } finally {
          pendingActions -= 1;
          if (pendingActions === 0 && canEmitSubagentState(actionSignal)) {
            await host.emit({ type: "subagent_update", sessionId: child.sessionId, state: "running" });
          }
        }
      };
      return {
        host: {
          ...(options.supportsMcpAttribution ? { mcpSessionId: child.sessionId } : {}),
          emit: (event) => host.emit({ type: "subagent_event", sessionId: child.sessionId, event }),
          requestPermission: (request, signal) => withActionState(signal, () => childHost.requestPermission(request, signal)),
          elicit: (request, signal, toolCallId) => withActionState(signal, () => childHost.elicit!(request, signal, toolCallId)),
          debug: (message) => childHost.debug?.(message),
        },
        finish: async (stopReason) => {
          await host.emit({ type: "subagent_update", sessionId: child.sessionId, state: "idle", stopReason });
        },
      };
    };
  }
  if (options.supportsCursors && !options.replay) {
    host.cursorsInvalidated = async (ids) => {
      await liveDeltas?.flush();
      for (const cursorId of ids) {
        if (!options.cursorDelivery?.announced.has(cursorId)) continue;
        await client.notify("session/update", { sessionId, update: { sessionUpdate: "cursor_update", cursorId, capabilities: {} } } as never);
        options.cursorDelivery.announced.delete(cursorId);
      }
    };
    host.cursorCreated = async (cursor, invalidated) => {
      await host.cursorsInvalidated?.(invalidated);
      const anchor = cursor.endAnchorMessageId ?? cursor.liveAnchorMessageId;
      if (anchor !== undefined && options.cursorDelivery?.visibleAgentMessages.has(anchor)) {
        await publishCursor(
          client,
          sessionId,
          cursor,
          options.supportsRewind,
          options.supportsEndCursorRewind,
          false,
          options.cursorDelivery,
        );
      }
    };
  }
  return host;
}

async function publishCursor(
  client: acp.AgentContext,
  sessionId: string,
  cursor: StoredCursor,
  rewind: boolean,
  allowEndCursorRewind: boolean,
  replay: boolean,
  delivery: AcpCursorDelivery,
): Promise<void> {
  const anchor = cursor.endAnchorMessageId !== undefined
    ? { type: "agent_message", messageId: cursor.endAnchorMessageId, position: "after" }
    : replay
      ? { type: "user_message", messageId: cursor.messageId, position: "before" }
      : { type: "agent_message", messageId: cursor.liveAnchorMessageId, position: "after" };
  const canRewind = rewind && (allowEndCursorRewind || cursor.endAnchorMessageId === undefined);
  await client.notify("session/update", {
    sessionId,
    ...(replay ? { _meta: { isReplay: true } } : {}),
    update: { sessionUpdate: "cursor_update", cursorId: cursor.id, anchor, capabilities: { fork: {}, ...(canRewind ? { rewind: {} } : {}) } },
  } as never);
  delivery.announced.add(cursor.id);
}

const EFFORT_LABELS: Record<ReasoningEffort, string> = {
  off: "Off",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

function modelSelectOptions(
  models: readonly CatalogModel[],
  currentModel: string,
): acp.SessionConfigSelectOption[] {
  const options: acp.SessionConfigSelectOption[] = models.map((model) => ({
    value: model.id,
    name: model.name,
  }));
  if (currentModel.length > 0 && !options.some((option) => option.value === currentModel)) {
    options.unshift({ value: currentModel, name: currentModel });
  }
  return options;
}

interface PendingConfigChanges {
  planMode?: boolean;
  model?: string;
  reasoningEffort?: ReasoningEffort | "default";
  fullAccess?: boolean;
  models: readonly CatalogModel[];
}

function availableReasoningEfforts(
  models: readonly CatalogModel[],
  session: AgentSession,
  model: string,
): readonly ReasoningEffort[] {
  const metadata = models.find((entry) => entry.id === model);
  const sessionConfig = session.config;
  if (sessionConfig === undefined) return metadata?.supportedEfforts ?? REASONING_EFFORTS;
  return modelReasoningOptions(sessionConfig, model, metadata);
}

function configOptionsForSession(
  models: readonly CatalogModel[],
  session: AgentSession,
  pending?: PendingConfigChanges,
): acp.SessionConfigOption[] {
  const effectiveModel = pending?.model ?? session.model;
  const effectiveEffort = pending?.reasoningEffort ?? session.reasoningEffort;
  const effortOptions = availableReasoningEfforts(models, session, effectiveModel);
  const effectiveFullAccess = pending?.fullAccess ?? (session.fullAccess === true);
  const configOptions: acp.SessionConfigOption[] = [];
  const modelOptions = modelSelectOptions(models, effectiveModel);
  if (modelOptions.length > 0 && effectiveModel.length > 0) {
    configOptions.push({
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: effectiveModel,
      options: modelOptions,
    });
  }
  configOptions.push({
    id: "reasoning_effort",
    name: "Reasoning effort",
    category: "thought_level",
    type: "select",
    currentValue: effectiveEffort !== "default" && effortOptions.includes(effectiveEffort) ? effectiveEffort : "default",
    options: [
      { value: "default", name: "Provider default" },
      ...effortOptions.map((effort) => ({ value: effort, name: EFFORT_LABELS[effort] })),
    ],
  });
  configOptions.push({
    id: "access_mode",
    name: "Access mode",
    category: "mode",
    type: "select",
    currentValue: effectiveFullAccess ? "full_access" : "default",
    options: [
      { value: "default", name: "Workspace (ask permission)" },
      { value: "full_access", name: "Full access" },
    ],
  });
  configOptions.push({
    id: "collaboration_mode",
    category: "collaboration_mode",
    name: "Interaction mode",
    type: "select",
    currentValue: (pending?.planMode ?? session.planMode) ? "plan" : "build",
    options: [
      { value: "build", name: "Build" },
      { value: "plan", name: "Plan (read only)" },
    ],
  });
  return configOptions;
}

function mcpHeaderEntries(raw: unknown): Array<{ name: string; value: string }> {
  const entries: Array<{ name: string; value: string }> = [];
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (
        entry !== null &&
        typeof entry === "object" &&
        typeof (entry as { name?: unknown }).name === "string" &&
        typeof (entry as { value?: unknown }).value === "string"
      ) {
        const named = entry as { name: string; value: string };
        entries.push({ name: named.name, value: named.value });
      }
    }
  } else if (isRecord(raw)) {
    for (const [name, value] of Object.entries(raw)) {
      if (typeof value === "string") entries.push({ name, value });
    }
  }
  return entries;
}

function mcpServerSpecs(
  rawServers: readonly acp.McpServer[] | null | undefined,
): McpServerSpec[] {
  const servers: McpServerSpec[] = [];
  for (const server of rawServers ?? []) {
    const raw = server as unknown as Record<string, unknown>;
    const name = typeof raw.name === "string" && raw.name.trim().length > 0 ? raw.name.trim() : "mcp";
    const type = raw.type;
    if (type === "acp") {
      if (typeof raw.serverId !== "string" || raw.serverId.length === 0) {
        throw acp.RequestError.invalidParams(undefined, `MCP server "${name}" has an invalid server ID.`);
      }
      servers.push({ transport: "acp", name, serverId: raw.serverId });
      continue;
    }
    if (type === "http" || type === "sse") {
      if (typeof raw.url !== "string" || raw.url.trim().length === 0) {
        throw acp.RequestError.invalidParams(undefined, `MCP server "${name}" has an invalid ${type} URL.`);
      }
      servers.push({
        transport: type,
        name,
        url: raw.url.trim(),
        headers: mcpHeaderEntries(raw.headers),
      });
      continue;
    }
    if (typeof raw.command === "string" && raw.command.trim().length > 0) {
      const env: Array<{ name: string; value: string }> = [];
      if (Array.isArray(raw.env)) {
        for (const entry of raw.env) {
          if (
            entry !== null &&
            typeof entry === "object" &&
            typeof (entry as { name?: unknown }).name === "string" &&
            typeof (entry as { value?: unknown }).value === "string"
          ) {
            const named = entry as { name: string; value: string };
            env.push({ name: named.name, value: named.value });
          }
        }
      }
      servers.push({
        transport: "stdio",
        name,
        command: raw.command,
        args: Array.isArray(raw.args)
          ? raw.args.filter((argument): argument is string => typeof argument === "string")
          : [],
        env,
      });
      continue;
    }
    throw acp.RequestError.invalidParams(undefined, `MCP server "${name}" has an unsupported configuration.`);
  }
  return servers;
}

const AVAILABLE_COMMANDS: acp.AvailableCommand[] = [
  {
    name: "compact",
    description: "Compact the conversation context into a summary",
  },
  {
    name: "undo",
    description: "Undo the previous conversation turn",
  },
  {
    name: "redo",
    description: "Redo the last undone conversation turn",
  },
  {
    name: "branch",
    description: "Create a branched session copy from this conversation",
  },
  {
    name: "efficient-mode",
    description: "Toggle efficient thinking mode (on/off/status) to minimize thinking tokens",
  },
  {
    name: "config",
    description: "Open the local browser settings page to view and edit configuration",
  },
];

function availableCommandsForSession(session: AgentSession): acp.AvailableCommand[] {
  const commands = [...AVAILABLE_COMMANDS];
  const reserved = new Set(commands.map((command) => command.name));
  for (const command of discoverCommands(session.workspace.roots)) {
    if (reserved.has(command.name)) continue;
    reserved.add(command.name);
    commands.push({
      name: command.name,
      description: command.description ?? `Run custom command ${command.name}`,
    });
  }
  if (!(session.disabledTools ?? []).includes("skill")) {
    const skills = session.discoveredSkills ?? discoverSkills(session.workspace.roots);
    for (const skill of skills) {
      commands.push({ name: `$${skill.id}`, description: skill.description });
    }
  }
  return commands;
}

async function publishAvailableCommands(
  client: acp.AgentContext,
  session: AgentSession,
  precomputed?: acp.AvailableCommand[],
): Promise<void> {
  await client.notify("session/update", {
    sessionId: session.id,
    update: {
      sessionUpdate: "available_commands_update",
      availableCommands: precomputed ?? availableCommandsForSession(session),
    },
  });
}

function sessionCwdKey(cwd: string): string {
  let resolved = NodePath.resolve(cwd);
  try {
    resolved = NodeFS.realpathSync.native(resolved);
  } catch {
    // Keep the resolved path when the directory does not exist.
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

const REASONING_BODY_KEYS = new Set(["reasoning_effort", "reasoning", "thinking", "reasoningEffort"]);

function stripReasoningOverrides(extra: Record<string, unknown> | undefined): Record<string, unknown> {
  if (extra === undefined) return {};
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(extra)) {
    if (!REASONING_BODY_KEYS.has(key)) cleaned[key] = value;
  }
  return cleaned;
}

function isReasoningParamRejection(error: unknown): boolean {
  return error instanceof LlmError &&
    (error.status === 400 || error.status === 422) &&
    /reasoning|effort|none|unknown field|unknown param|unrecognized|unexpected (?:field|param|property|argument)|extra inputs|unsupported (?:field|param|value)/iu.test(error.message);
}

function toInternalError(error: unknown): Error {
  if (error instanceof acp.RequestError) return error;
  if (error instanceof SessionAttachmentLimitError) return acp.RequestError.invalidParams(undefined, error.message);
  if (error instanceof WorkspaceError) {
    return new acp.RequestError(-32602, error.message, { detail: error.message });
  }
  if (error instanceof HarnessError || error instanceof LlmError || error instanceof SessionNotFoundError) {
    return new acp.RequestError(-32603, error.message, { detail: error.message });
  }
  return new acp.RequestError(-32603, errorMessage(error), { detail: errorMessage(error) });
}

const SESSION_LIST_PAGE_SIZE = 50;
const SESSION_LIST_SNAPSHOT_LIMIT = 8;
const SESSION_LIST_SNAPSHOT_TTL_MS = 2 * 60_000;
const SESSION_LIST_CURSOR = /^(?:([0-9a-f]{32}):)?([0-9]+)$/u;

export function createAcpApp(
  config: HarnessConfig,
  options?: { forceFullAccess?: boolean },
): { app: acp.AgentApp; close: () => void } {
  const store = new SessionStore(config.dataDir);
  const sessionListSnapshots = new Map<string, {
    cwd: string | undefined;
    archived: acp.SessionArchiveFilter;
    expiresAt: number;
    sessions: acp.SessionInfo[];
  }>();
  const catalog = new ModelCatalog(config, (message) => debugLog(config, message));
  const core = new HarnessCore(config, store, catalog, options);
  const mcpManager = new McpManager((message) => debugLog(config, message));
  void catalog.ensureLoaded();
  void warmCurrentProcessIdentity();
  const sessions = new Map<string, AgentSession>();
  const loadingSessions = new Map<string, Promise<AgentSession>>();
  const pendingConfigChanges = new Map<string, PendingConfigChanges>();
  const pendingCatalogModels = new Map<string, CatalogModel[]>();
  const sessionModels = new Map<string, CatalogModel[]>();
  const modelsForSession = async (
    session: AgentSession,
    options?: { maxWaitMs?: number },
  ): Promise<CatalogModel[]> => {
    if (core.isLiveConfigSession(session)) {
      const models = await catalog.ensureLoaded(options);
      if (core.isLiveConfigSession(session)) {
        sessionModels.set(session.id, models);
        return models;
      }
    }
    return sessionModels.get(session.id) ?? (session.model.length > 0 ? [{ id: session.model, name: session.model }] : []);
  };
  let activeClient: acp.AgentContext | undefined;
  catalog.setUpdatedListener((models) => {
    const client = activeClient;
    if (client === undefined) return;
    for (const session of sessions.values()) {
      if (!core.isLiveConfigSession(session)) continue;
      sessionModels.set(session.id, models);
      const sessionCfg = session.config ?? config;
      if (activePrompts.has(session.id)) {
        pendingCatalogModels.set(session.id, models);
      } else {
        applyModelMetadata(session, sessionCfg, models);
      }
      void notifyDuringPrompt(client, session, {
        sessionUpdate: "config_option_update",
        configOptions: configOptionsForSession(models, session, pendingConfigChanges.get(session.id)),
      }).catch((error: unknown) => {
        debugLog(config, `Could not publish refreshed catalog options: ${errorMessage(error)}`);
      });
    }
  });
  const cursorDeliveries = new Map<string, AcpCursorDelivery>();
  const mcpActiveSessions = new Set<string>();
  // Keep the session as well as its controller until the prompt has actually
  // settled, even when the client closes it while cancellation is in flight.
  interface ActivePrompt {
    controller: AbortController;
    session: AgentSession;
    recordTurnUsage: (usage: TokenUsage) => void;
    host?: AcpHost;
  }
  const activePrompts = new Map<string, ActivePrompt>();
  const notifyDuringPrompt = (
    client: acp.AgentContext,
    session: AgentSession,
    update: acp.SessionUpdate | { sessionUpdate: "token_usage"; usage: TokenUsage; model?: string },
    recipientSessionId = session.id,
  ): Promise<void> => {
    const send = () => client.notify("session/update", { sessionId: recipientSessionId, update } as never);
    const active = activePrompts.get(session.id);
    return (active?.session === session ? active.host?.sendLiveNotification(send) : undefined) ?? send();
  };
  const startingPrompts = new Map<string, AbortController>();
  const isPromptActive = (sessionId: string): boolean =>
    activePrompts.has(sessionId) || startingPrompts.has(sessionId);
  const sessionTransitions = new Set<string>();
  let clientSupportsCompaction = false;
  let clientSupportsElicitationForm = false;
  let clientSupportsElicitationUrl = false;
  let clientSupportsSubagents = false;
  let clientSupportsCursors = false;
  let clientSupportsStandardRewind = false;
  let clientSupportsPrivateRewind = false;
  let clientSupportsTokenUsage = false;
  let clientSupportsPromptSuggestions = false;
  let clientIsLegacyT3 = false;
  const suggestionJobs = new Map<string, AbortController>();
  const visibleSuggestions = new Set<string>();
  const pendingSamplingUsage = new WeakMap<AgentSession, Array<{ usage: TokenUsage; model?: string }>>();

  const cancelSuggestions = (sessionId: string): boolean => {
    suggestionJobs.get(sessionId)?.abort();
    suggestionJobs.delete(sessionId);
    return visibleSuggestions.delete(sessionId);
  };

  const sendSuggestionsCleared = async (sessionId: string, client: acp.AgentContext, wasVisible: boolean): Promise<void> => {
    if (wasVisible && clientSupportsPromptSuggestions) {
      await client.notify("session/update", { sessionId, update: { sessionUpdate: "prompt_suggestions_update", suggestions: [] } });
    }
  };

  const publishSuggestions = (session: AgentSession, client: acp.AgentContext): void => {
    if (!clientSupportsPromptSuggestions || session.deleted === true || sessions.get(session.id) !== session) return;
    cancelSuggestions(session.id);
    const controller = new AbortController();
    suggestionJobs.set(session.id, controller);
    const history = session.transcript
      .filter((entry) => (entry.role === "user" || entry.role === "assistant") && entry.text.trim().length > 0)
      .slice(-8)
      .map((entry) => ({ role: entry.role as "user" | "assistant", content: entry.text.slice(0, 8000) }));
    const sessionCfg = session.config ?? config;
    const baseExtraBody = stripReasoningOverrides(sessionCfg.extraBody);
    const baseRequestConfig: HarnessConfig = {
      ...sessionCfg,
      logSessionId: session.id,
      model: session.model,
      reasoningEffort: "off",
      maxTokens: Math.min(sessionCfg.maxTokens ?? 160, 160),
      previousResponseId: undefined,
      responsesPreviousResponseId: false,
      extraBody: baseExtraBody,
    };
    setImmediate(() => {
      if (controller.signal.aborted || suggestionJobs.get(session.id) !== controller) return;
      void (async () => {
        try {
          const models = await modelsForSession(session, { maxWaitMs: 0 });
          if (controller.signal.aborted || suggestionJobs.get(session.id) !== controller || sessions.get(session.id) !== session) return;
          const catalogModel = models.find((model) => model.id === session.model);
          const supportedEfforts = supportedEffortsForModel(session.model, sessionCfg, catalogModel);
          const messages = [
            { role: "system" as const, content: "Predict up to three short, concrete next user prompts grounded in what naturally comes next in this conversation. Match the user's language and avoid generic filler. Return only a JSON array of strings. Do not answer the conversation." },
            ...history,
            { role: "user" as const, content: "Return the predicted next prompts as a JSON array of strings." },
          ];
          const primaryConfig: HarnessConfig =
            supportedEfforts === undefined || supportedEfforts.includes("off")
              ? sessionCfg.apiStyle === "responses"
                ? { ...baseRequestConfig, extraBody: { ...baseExtraBody, reasoning: { effort: "none" } } }
                : { ...baseRequestConfig, extraBody: { ...baseExtraBody, reasoning_effort: "none" } }
              : supportedEfforts.includes("low")
                ? { ...baseRequestConfig, reasoningEffort: "low" }
                : baseRequestConfig;
          let result;
          try {
            result = await streamChatCompletion(primaryConfig, messages, [], controller.signal, () => {});
          } catch (error) {
            if (controller.signal.aborted || primaryConfig === baseRequestConfig || !isReasoningParamRejection(error)) {
              throw error;
            }
            if (sessionCfg.sessionsLog) writeSessionsLog(sessionCfg.dataDir, `Prompt suggestion request rejected explicit reasoning setting; retrying without it: ${errorMessage(error)}`);
            result = await streamChatCompletion(baseRequestConfig, messages, [], controller.signal, () => {});
          }
          if (controller.signal.aborted || suggestionJobs.get(session.id) !== controller || sessions.get(session.id) !== session) return;
          const usage = toTokenUsage(result.usage);
          if (sessionCfg.sessionsLog && result.usage !== undefined) {
            writeTokenLog(
              sessionCfg.dataDir,
              formatModelUsageLog({
                sessionId: session.id,
                scope: "suggestions",
                model: result.model ?? sentRequestModel(baseRequestConfig),
                usage: result.usage,
              }),
            );
          }
          if (usage !== undefined) {
            core.recordTokenUsage(session, usage);
            if ((session.activePrompts ?? 0) === 0 && session.deleted !== true) {
              try {
                await core.persistSessionAsync(session);
              } catch {
                // Best-effort persistence for background suggestion usage.
              }
            } else {
              session.pendingTokenUsagePersist = true;
            }
          }
          if (clientSupportsTokenUsage && usage !== undefined) {
            await notifyDuringPrompt(client, session, {
              sessionUpdate: "token_usage", usage, ...(result.model === undefined ? {} : { model: result.model }),
            });
          }
          if (controller.signal.aborted || suggestionJobs.get(session.id) !== controller || sessions.get(session.id) !== session) return;
          let parsed: unknown;
          try { parsed = JSON.parse(result.content.trim().replace(/^```(?:json)?\s*/iu, "").replace(/\s*```$/u, "")); }
          catch { return; }
          if (!Array.isArray(parsed)) return;
          const texts = [...new Set(parsed.filter((value): value is string => typeof value === "string")
            .map((value) => value.trim()).filter((value) => value.length > 0 && value.length <= 500))].slice(0, 3);
          if (texts.length === 0) return;
          visibleSuggestions.add(session.id);
          await client.notify("session/update", {
            sessionId: session.id,
            update: { sessionUpdate: "prompt_suggestions_update", suggestions: texts.map((text) => ({ prompt: [{ type: "text", text }] })) },
          });
        } catch (error) {
          if (!controller.signal.aborted && sessionCfg.sessionsLog) {
            writeSessionsLog(sessionCfg.dataDir, `Could not generate prompt suggestions: ${errorMessage(error)}`);
          }
        } finally {
          if (suggestionJobs.get(session.id) === controller) suggestionJobs.delete(session.id);
        }
      })();
    });
  };

  const cursorDeliveryFor = (sessionId: string): AcpCursorDelivery => {
    let delivery = cursorDeliveries.get(sessionId);
    if (delivery === undefined) {
      delivery = { announced: new Set(), visibleAgentMessages: new Set() };
      cursorDeliveries.set(sessionId, delivery);
    }
    return delivery;
  };

  const sendSamplingUsage = (client: acp.AgentContext, session: AgentSession, recipientSessionId: string, event: { usage: TokenUsage; model?: string }): Promise<void> => {
    return notifyDuringPrompt(client, session, {
      sessionUpdate: "token_usage", usage: event.usage, ...(event.model === undefined ? {} : { model: event.model }),
    }, recipientSessionId);
  };

  const activateMcpAfterResponse = (session: AgentSession, client: acp.AgentContext): void => {
    setImmediate(() => {
      if (sessions.get(session.id) !== session) return;
      mcpActiveSessions.add(session.id);
      const pending = pendingSamplingUsage.get(session) ?? [];
      pendingSamplingUsage.delete(session);
      void (async () => {
        for (const event of pending) {
          if (sessions.get(session.id) !== session || !mcpActiveSessions.has(session.id)) break;
          await sendSamplingUsage(client, session, session.id, event);
        }
      })().catch((error: unknown) => debugLog(config, `Could not report MCP sampling usage: ${errorMessage(error)}`));
    });
  };

  const mcpConnections = new Map<string, AbortController>();
  const mcpNotices = new WeakMap<AgentSession, Map<McpServerSpec, string>>();

  const closeMcp = (id: string): void => {
    mcpConnections.get(id)?.abort();
    mcpConnections.delete(id);
    mcpManager.closeSession(id);
  };

  const buildMcpConnectOptions = (
    session: AgentSession,
    client: acp.AgentContext,
  ) => {
    const roots: McpRoot[] = session.workspace.roots.map((root) => ({
      uri: pathToFileURL(root).href,
      name: NodePath.basename(root),
    }));
    return {
      elicitation: clientSupportsElicitationForm,
      elicitationUrl: clientSupportsElicitationUrl,
      roots,
      acpTransport: {
        request: (method: string, params: unknown, signal: AbortSignal) =>
          measureAcp(config, `MCP request session=${session.id} method=${method}`, () => client.request(method, params, { cancellationSignal: signal, stopWaitingOnCancel: true })),
        notify: (method: string, params: unknown) => client.notify(method, params),
        allowLegacyT3: clientIsLegacyT3,
      },
      sampling: (request: Parameters<typeof core.sampleMcp>[1], signal: AbortSignal, callerSessionId?: string) => {
        const activePrompt = activePrompts.get(session.id);
        return core.sampleMcp(session, request, signal, async (result, meta) => {
          const usage = toTokenUsage(result.usage);
          if (usage !== undefined && !meta.background && !meta.isSubagent && activePrompt?.session === session) {
            activePrompt.recordTurnUsage(usage);
          }
          if (clientSupportsTokenUsage && usage !== undefined && (!meta.isSubagent || clientSupportsSubagents)) {
            const event = { usage, ...(result.model === undefined ? {} : { model: result.model }) };
            if (sessions.get(session.id) === session && mcpActiveSessions.has(session.id)) {
              await sendSamplingUsage(client, session, meta.sessionId, event);
            } else if (!meta.isSubagent) {
              const pending = pendingSamplingUsage.get(session) ?? [];
              pending.push(event);
              pendingSamplingUsage.set(session, pending);
            }
          }
        }, callerSessionId);
      },
      onToolsChanged: (bindings: AgentSession["mcpTools"]) => {
        session.mcpTools = bindings;
        core.rebindPluginTools(session);
      },
    };
  };

  const connectMcpForSession = async (
    session: AgentSession,
    rawServers: readonly acp.McpServer[] | null | undefined,
    client: acp.AgentContext,
  ): Promise<void> => {
    const servers = mcpServerSpecs(rawServers);
    const controller = new AbortController();
    const { signal } = controller;
    const notices = new Map<McpServerSpec, string>();
    mcpNotices.set(session, notices);
    const options = buildMcpConnectOptions(session, client);
    // Register the session before launching independent handshakes. Closing or
    // replacing it aborts unfinished handshakes as well as scheduled retries.
    closeMcp(session.id);
    mcpConnections.set(session.id, controller);
    await mcpManager.connectSession(session.id, [], session.workspace.cwd, options);
    if (signal.aborted || servers.length === 0) return;

    const connect = async (spec: McpServerSpec, attempt = 0): Promise<void> => {
      if (signal.aborted) return;
      let failure: string | undefined;
      try {
        const bindings = await mcpManager.connectAdditionalServers(
          session.id, [spec], session.workspace.cwd, {
            ...options,
            timeoutMs: attempt === 0 ? 30_000 : 3_000,
            onConnectionFailure: (_name, _index, reason) => { failure = reason; },
          }, signal,
        );
        if (signal.aborted || bindings === undefined) return;
        if (failure === undefined) {
          notices.delete(spec);
          options.onToolsChanged(bindings);
          return;
        }
      } catch (error) {
        if (signal.aborted) return;
        failure = errorMessage(error);
      }
      if (attempt === 0) {
        const notice = `MCP notice: Could not connect to ${spec.name}: ${failure}. Retrying in the background.\n\n`;
        if (activePrompts.get(session.id)?.session === session) {
          void sendMcpNotice(session, client, notice);
        } else {
          notices.set(spec, notice);
        }
      }
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", cancel);
        void connect(spec, attempt + 1);
      }, Math.min(60_000, 5_000 * 2 ** attempt));
      timer.unref();
      const cancel = () => clearTimeout(timer);
      signal.addEventListener("abort", cancel, { once: true });
    };

    // Give local tools a short startup window for the first model request.
    // Prompts never wait for handshakes or retries.
    await Promise.race([
      Promise.all(servers.map((spec) => connect(spec))),
      new Promise<void>((resolve) => setTimeout(resolve, 300).unref()),
    ]);
  };

  const sendMcpNotice = async (session: AgentSession, client: acp.AgentContext, text: string): Promise<void> => {
    try {
      await notifyDuringPrompt(client, session, {
        sessionUpdate: "agent_message_chunk",
        messageId: `mcp_notice_${NodeCrypto.randomUUID()}`,
        content: { type: "text", text },
      });
    } catch (error) {
      debugLog(config, `Could not send MCP notice: ${errorMessage(error)}`);
    }
  };

  const ensureNoSessionTransition = (sessionId: string): void => {
    if (sessionTransitions.has(sessionId)) {
      throw new acp.RequestError(-32603, "A session operation is already in progress.", { sessionId });
    }
  };

  const isLiveSubagent = (sessionId: string): boolean => {
    for (const session of sessions.values()) {
      for (const child of session.activeSubagents ?? []) {
        if (child.id === sessionId) return true;
      }
    }
    for (const { session } of activePrompts.values()) {
      for (const child of session.activeSubagents ?? []) {
        if (child.id === sessionId) return true;
      }
    }
    return false;
  };

  const ensureNotSubagentAsync = async (
    sessionId: string,
    options?: { allowCorrupt?: boolean },
  ): Promise<void> => {
    let child = sessions.get(sessionId)?.subagentParentSessionId !== undefined || isLiveSubagent(sessionId);
    if (!child) {
      try {
        child = (await store.getSummaryAsync(sessionId)).subagentParentSessionId !== undefined;
      } catch (error) {
        if (error instanceof SessionNotFoundError) {
          // Non-existent session is not a subagent.
        } else if (options?.allowCorrupt === true) {
          // Allow deleting damaged top-level sessions, while still blocking direct deletion of damaged subagents.
          child = await store.isCachedSubagentAsync(sessionId);
        } else {
          throw error;
        }
      }
    }
    if (child) throw acp.RequestError.invalidParams({ sessionId }, "Subagent sessions cannot be changed directly.");
  };

  const withSessionTransition = async <T>(sessionId: string, action: () => Promise<T>): Promise<T> => {
    await ensureNotSubagentAsync(sessionId);
    ensureNoSessionTransition(sessionId);
    if (isPromptActive(sessionId)) {
      throw new acp.RequestError(-32603, "A prompt is already running for this session.", { sessionId });
    }
    sessionTransitions.add(sessionId);
    try {
      return await action();
    } finally {
      sessionTransitions.delete(sessionId);
    }
  };

  const closeSession = (sessionId: string): boolean => {
    const wasVisible = cancelSuggestions(sessionId);
    pendingConfigChanges.delete(sessionId);
    pendingCatalogModels.delete(sessionId);
    sessionModels.delete(sessionId);
    const active = sessions.get(sessionId);
    if (active !== undefined) core.cancelBackgroundWork(active);
    activePrompts.get(sessionId)?.controller.abort();
    startingPrompts.get(sessionId)?.abort();
    loadingSessions.delete(sessionId);
    sessions.delete(sessionId);
    mcpActiveSessions.delete(sessionId);
    cursorDeliveries.delete(sessionId);
    closeMcp(sessionId);
    store.releaseSessionSnapshots(sessionId);
    return wasVisible;
  };

  const setArchived = async (sessionId: string, archived: boolean): Promise<boolean> => {
    await ensureNotSubagentAsync(sessionId);
    ensureNoSessionTransition(sessionId);
    sessionTransitions.add(sessionId);
    try {
      const pendingLoad = loadingSessions.get(sessionId);
      if (pendingLoad !== undefined) {
        await pendingLoad.catch(() => undefined);
      }
      // Update the in-memory session before awaiting disk I/O so any concurrent
      // active-session save snapshots the new archived state instead of undoing it.
      const active = sessions.get(sessionId) ?? activePrompts.get(sessionId)?.session;
      const previousArchived = active?.archived;
      if (active !== undefined) active.archived = archived;
      try {
        const summary = await store.getSummaryAsync(sessionId);
        if ((summary.archived === true) !== archived) {
          await store.updateAsync(sessionId, (stored) => {
            if ((stored.archived === true) === archived) return false;
            stored.archived = archived;
            return true;
          });
        }
        const liveAfter = sessions.get(sessionId) ?? activePrompts.get(sessionId)?.session;
        if (liveAfter !== undefined) liveAfter.archived = archived;
      } catch (error) {
        if (active !== undefined) active.archived = previousArchived;
        if (error instanceof SessionNotFoundError) throw acp.RequestError.sessionNotFound(sessionId);
        throw toInternalError(error);
      }
      return archived ? closeSession(sessionId) : false;
    } finally {
      sessionTransitions.delete(sessionId);
    }
  };

  const replaceSession = async (session: AgentSession, servers: readonly acp.McpServer[] | null | undefined, client: acp.AgentContext): Promise<void> => {
    await core.persistSessionAsync(session);
    await connectMcpForSession(session, servers, client);
    const existing = sessions.get(session.id);
    if (existing !== undefined) core.cancelBackgroundWork(existing);
    const wasVisible = cancelSuggestions(session.id);
    mcpActiveSessions.delete(session.id);
    loadingSessions.delete(session.id);
    sessions.set(session.id, session);
    await sendSuggestionsCleared(session.id, client, wasVisible);
  };

  const getSession = async (sessionId: string): Promise<AgentSession> => {
    await ensureNotSubagentAsync(sessionId);
    ensureNoSessionTransition(sessionId);
    const existing = sessions.get(sessionId);
    if (existing !== undefined) return existing;
    if (activePrompts.has(sessionId)) {
      throw new acp.RequestError(-32603, "A prompt is already running for this session.", { sessionId });
    }
    const inflight = loadingSessions.get(sessionId);
    if (inflight !== undefined) return await inflight;
    let loadPromise!: Promise<AgentSession>;
    loadPromise = (async () => {
      try {
        const loaded = await core.loadSessionAsync(sessionId);
        if (loadingSessions.get(sessionId) !== loadPromise) {
          const replacement = sessions.get(sessionId);
          if (replacement !== undefined) return replacement;
          if (!store.exists(sessionId)) throw acp.RequestError.sessionNotFound(sessionId);
          return loaded;
        }
        const alreadyLoaded = sessions.get(sessionId);
        if (alreadyLoaded !== undefined) return alreadyLoaded;
        sessions.set(sessionId, loaded);
        return loaded;
      } catch (error) {
        if (error instanceof SessionNotFoundError) {
          throw acp.RequestError.sessionNotFound(sessionId);
        }
        throw toInternalError(error);
      } finally {
        if (loadingSessions.get(sessionId) === loadPromise) {
          loadingSessions.delete(sessionId);
        }
      }
    })();
    loadingSessions.set(sessionId, loadPromise);
    return await loadPromise;
  };

  const loadSessionForRequest = async (
    sessionId: string,
    cwd: string | undefined,
    additionalDirectories: string[] | undefined,
    clientPrompt: ClientSystemPrompt | undefined,
  ): Promise<AgentSession> => {
    try {
      return await core.loadSessionAsync(
        sessionId,
        cwd,
        additionalDirectories ?? [],
        clientPrompt,
        { persist: false },
      );
    } catch (error) {
      if (error instanceof SessionNotFoundError) {
        throw acp.RequestError.sessionNotFound(sessionId);
      }
      if (error instanceof WorkspaceError) {
        throw acp.RequestError.invalidParams(
          { cwd, additionalDirectories },
          error.message,
        );
      }
      throw toInternalError(error);
    }
  };

  const publishSessionUsage = async (
    client: acp.AgentContext,
    session: AgentSession,
  ): Promise<void> => {
    if (session.contextUsedTokens === undefined) return;
    await client.notify("session/update", {
      sessionId: session.id,
      update: {
        sessionUpdate: "usage_update",
        used: Math.max(0, Math.round(session.contextUsedTokens)),
        size: Math.max(
          1,
          Math.round(effectiveContextWindow((session.config ?? config).contextWindow, session.contextWindow)),
        ),
        ...(session.lastCacheUsage === undefined ? {} : { _meta: { cacheUsage: session.lastCacheUsage } }),
      },
    });
  };

  const app = acp
    .agent({ name: APP_NAME })
    .onRequest("initialize", (context) => {
      const started = performance.now();
      debugLog(config, "initialize");
      clientIsLegacyT3 = context.params.clientInfo?.name === "t3-code";
      clientSupportsSubagents = context.params.clientCapabilities?.subagents != null;
      clientSupportsCursors = context.params.clientCapabilities?.session?.cursors != null;
      const sessionCapabilities = context.params.clientCapabilities?.session;
      clientSupportsStandardRewind =
        clientSupportsCursors &&
        (sessionCapabilities?._meta?.["pocket-harness:rewind"] === true ||
          isRecord((sessionCapabilities as unknown as Record<string, unknown> | undefined)?.rewind));
      clientSupportsTokenUsage = sessionCapabilities?._meta?.["pocket-harness:tokenUsage"] === true ||
        isRecord((sessionCapabilities as unknown as Record<string, unknown> | undefined)?.tokenUsage);
      clientSupportsPromptSuggestions = sessionCapabilities?.promptSuggestions != null;
      const metadata = context.params.clientCapabilities?._meta;
      const jetbrains = isRecord(metadata?.jetbrains) ? metadata.jetbrains : {};
      const air = isRecord(jetbrains.air) ? jetbrains.air : {};
      clientSupportsPrivateRewind = clientSupportsCursors && typeof air.version === "number" && Number.isSafeInteger(air.version) && air.version >= 1 && Array.isArray(air.capabilities) && air.capabilities.includes("sessionRewind");
      clientSupportsCompaction =
        context.params.clientCapabilities?.session?.compaction !== undefined &&
        context.params.clientCapabilities?.session?.compaction !== null;
      const elicitation = context.params.clientCapabilities?.elicitation;
      clientSupportsElicitationForm =
        elimitForm(elicitation);
      clientSupportsElicitationUrl = elimitUrl(elicitation);
      const agentCapabilities = {
        loadSession: true,
        mcpCapabilities: { http: true, sse: true, acp: true },
        promptCapabilities: {
          image: true,
          audio: true,
          embeddedContext: true,
        },
        sessionCapabilities: {
          list: {},
          delete: {},
          resume: {},
          close: {},
          archive: {},
          status: {},
          title: {},
          fork: {},
          additionalDirectories: {},
          systemPrompt: { mode: { override: {} } },
        },
        _meta: {
          "pocket-harness:cancelCommand": true,
        },
      } as unknown as acp.AgentCapabilities;
      debugLog(config, `Performance: ACP initialize handler duration_ms=${Math.round(performance.now() - started)} process_uptime_ms=${Math.round(process.uptime() * 1000)}`);
      return {
        protocolVersion: 1,
        agentCapabilities,
        agentInfo: { name: APP_NAME, title: APP_TITLE, version: VERSION },
        ...(clientSupportsPrivateRewind ? { _meta: { jetbrains: { air: { version: 1, capabilities: ["sessionRewind"] } } } } : {}),
      };
    })
    .onRequest("session/new", async (context) => measureAcp(config, "session/new", async () => {
      const { cwd, additionalDirectories, systemPrompt } = context.params;
      activeClient = context.client;
      debugLog(config, `session/new cwd=${cwd}`);
      const clientPrompt = parseClientSystemPrompt(systemPrompt);
      const additional = optionalStringArray(additionalDirectories, "additionalDirectories");
      let session: AgentSession;
      try {
        session = await core.newSession(cwd, additional ?? [], clientPrompt, { persist: false });
      } catch (error) {
        if (error instanceof WorkspaceError) {
          throw acp.RequestError.invalidParams(
            { cwd, additionalDirectories: additional },
            error.message,
          );
        }
        throw toInternalError(error);
      }
      const modelsPromise = measureAcp(
        config,
        `model catalog session=${session.id}`,
        () => catalog.ensureLoaded({ maxWaitMs: STARTUP_CATALOG_GRACE_MS }),
      );
      let availableCommands: acp.AvailableCommand[];
      try {
        const mcpPromise = measureAcp(
          config,
          `MCP connect session=${session.id}`,
          () => connectMcpForSession(session, context.params.mcpServers, context.client),
        );
        availableCommands = availableCommandsForSession(session);
        await mcpPromise;
        const saveStarted = performance.now();
        let saveStatus = "failed";
        try {
          await core.persistSessionAsync(session);
          saveStatus = "completed";
        } finally {
          const saveCfg = session.config ?? config;
          if (saveCfg.sessionsLog) writeSessionsLog(saveCfg.dataDir, `Performance: initial session save session=${session.id} status=${saveStatus} duration_ms=${Math.round(performance.now() - saveStarted)}`);
        }
      } catch (error) {
        void modelsPromise.catch(() => []);
        closeMcp(session.id);
        await store.deleteAsync(session.id);
        throw toInternalError(error);
      }
      sessions.set(session.id, session);
      await modelsPromise;
      const models = await modelsForSession(session, { maxWaitMs: 0 });
      debugLog(config, `Performance: ACP model catalog result session=${session.id} source=${catalog.hasLiveModels() ? "live" : "fallback"} models=${models.length}`);
      const configOptions = configOptionsForSession(models, session);
      applyModelMetadata(session, session.config ?? config, models);
      await publishAvailableCommands(context.client, session, availableCommands);
      activateMcpAfterResponse(session, context.client);
      return {
        sessionId: session.id,
        configOptions,
      };
    }))
    .onRequest("session/load", async (context) => measureAcp(config, `session/load session=${context.params.sessionId}`, () => withSessionTransition(context.params.sessionId, async () => {
      const { sessionId, cwd, additionalDirectories, systemPrompt } = context.params;
      activeClient = context.client;
      debugLog(config, `session/load ${sessionId}`);
      const clientPrompt = parseClientSystemPrompt(systemPrompt);
      const additional = optionalStringArray(additionalDirectories, "additionalDirectories");
      const session = await loadSessionForRequest(sessionId, cwd, additional, clientPrompt);
      const modelsPromise = catalog.ensureLoaded({ maxWaitMs: STARTUP_CATALOG_GRACE_MS });
      let availableCommands: acp.AvailableCommand[];
      try {
        const replacePromise = replaceSession(session, context.params.mcpServers, context.client);
        availableCommands = availableCommandsForSession(session);
        await replacePromise;
      } catch (error) {
        void modelsPromise.catch(() => []);
        throw error;
      }
      const models = await modelsPromise;
      if (core.isLiveConfigSession(session)) {
        sessionModels.set(session.id, models);
        applyModelMetadata(session, session.config ?? config, models);
      }
      // A full replay rebuilds the client's cursor and anchor state.
      cursorDeliveries.delete(session.id);
      const cursorDelivery = cursorDeliveryFor(session.id);
      const replayHost = makeAcpHost(context.client, session.id, session.config ?? config, {
        supportsCompaction: clientSupportsCompaction,
        supportsElicitationForm: clientSupportsElicitationForm,
        supportsElicitationUrl: clientSupportsElicitationUrl,
        supportsSubagents: clientSupportsSubagents,
        supportsCursors: clientSupportsCursors,
        supportsRewind: clientSupportsStandardRewind || clientSupportsPrivateRewind,
        supportsEndCursorRewind: clientSupportsStandardRewind,
        supportsMcpAttribution: false,
        supportsTokenUsage: clientSupportsTokenUsage,
        cursorDelivery,
        replay: true,
      });
      const streamedMessageIds = new Set<string>();
      for (const entry of session.transcript) {
        if (entry.event?.type === "message_delta") streamedMessageIds.add(entry.event.messageId);
      }
      const userCursorsByMessageId = new Map<string, StoredCursor[]>();
      const endCursorsByAnchorId = new Map<string, StoredCursor[]>();
      if (clientSupportsCursors && session.cursors !== undefined) {
        for (const cursor of session.cursors) {
          if (cursor.endAnchorMessageId === undefined) {
            const list = userCursorsByMessageId.get(cursor.messageId);
            if (list === undefined) userCursorsByMessageId.set(cursor.messageId, [cursor]);
            else list.push(cursor);
          } else {
            const list = endCursorsByAnchorId.get(cursor.endAnchorMessageId);
            if (list === undefined) endCursorsByAnchorId.set(cursor.endAnchorMessageId, [cursor]);
            else list.push(cursor);
          }
        }
      }
      let pendingReplayEvent: AgentEvent | undefined;
      const flushPendingReplayEvent = async (): Promise<void> => {
        if (pendingReplayEvent === undefined) return;
        const event = pendingReplayEvent;
        pendingReplayEvent = undefined;
        await replayHost.emit(event);
      };
      for (const entry of session.transcript) {
        if (entry.role === "event") {
          if (entry.event !== undefined && entry.event.type !== "plan_update") {
            if (pendingReplayEvent !== undefined) {
              const merged = mergeAdjacentDeltaEvents(
                pendingReplayEvent,
                entry.event,
                MAX_REPLAY_DELTA_CHARS,
              );
              if (merged !== undefined) {
                pendingReplayEvent = merged;
                continue;
              }
              await flushPendingReplayEvent();
            }
            pendingReplayEvent = entry.event;
          }
          continue;
        }
        await flushPendingReplayEvent();
        if (entry.role === "assistant" && streamedMessageIds.has(entry.id)) {
          if (clientSupportsCursors) {
            for (const cursor of endCursorsByAnchorId.get(entry.id) ?? []) {
              await publishCursor(
                context.client,
                session.id,
                cursor,
                clientSupportsStandardRewind,
                clientSupportsStandardRewind,
                true,
                cursorDelivery,
              );
            }
          }
          continue;
        }
        const sessionUpdate = entry.role === "user" ? "user_message_chunk" : "agent_message_chunk";
        if (entry.parts !== undefined) {
          for (const part of entry.parts) {
            const content: acp.ContentBlock = part.type === "file" || (part.type === "audio" && part.uri !== undefined)
              ? { type: "resource", resource: { uri: part.uri!, mimeType: part.mimeType, blob: part.data } }
              : part.type === "text" ? { type: "text", text: part.text }
                : { type: part.type, data: part.data, mimeType: part.mimeType };
            await context.client.notify("session/update", {
              _meta: { isReplay: true }, sessionId: session.id,
              update: { sessionUpdate, messageId: entry.id, content },
            });
          }
        } else {
          await context.client.notify("session/update", {
            _meta: { isReplay: true },
            sessionId: session.id,
            update: {
              sessionUpdate,
              messageId: entry.id,
              content: { type: "text", text: entry.text },
            },
          });
        }
        if (entry.role === "assistant") cursorDelivery.visibleAgentMessages.add(entry.id);
        if (entry.role === "user" && clientSupportsCursors) {
          for (const cursor of userCursorsByMessageId.get(entry.id) ?? []) {
            await publishCursor(
              context.client,
              session.id,
              cursor,
              clientSupportsStandardRewind || clientSupportsPrivateRewind,
              clientSupportsStandardRewind,
              true,
              cursorDelivery,
            );
          }
        }
        if (entry.role === "assistant" && clientSupportsCursors) {
          for (const cursor of endCursorsByAnchorId.get(entry.id) ?? []) {
            await publishCursor(
              context.client,
              session.id,
              cursor,
              clientSupportsStandardRewind,
              clientSupportsStandardRewind,
              true,
              cursorDelivery,
            );
          }
        }
      }
      await flushPendingReplayEvent();
      if (session.todos !== undefined) await replayHost.emit({ type: "plan_update", todos: session.todos });
      replayHost.reportCommunicationTiming();
      await publishAvailableCommands(context.client, session, availableCommands);
      await publishSessionUsage(context.client, session);
      activateMcpAfterResponse(session, context.client);
      const latestModels = await modelsForSession(session, { maxWaitMs: 0 });
      applyModelMetadata(session, session.config ?? config, latestModels);
      const configOptions = configOptionsForSession(latestModels, session, pendingConfigChanges.get(session.id));
      return { configOptions };
    })))
    .onRequest("session/resume", async (context) => measureAcp(config, `session/resume session=${context.params.sessionId}`, () => withSessionTransition(context.params.sessionId, async () => {
      const { sessionId, cwd, additionalDirectories, systemPrompt } = context.params;
      activeClient = context.client;
      debugLog(config, `session/resume ${sessionId}`);
      const clientPrompt = parseClientSystemPrompt(systemPrompt);
      const additional = optionalStringArray(additionalDirectories, "additionalDirectories");
      const session = await loadSessionForRequest(sessionId, cwd, additional, clientPrompt);
      const modelsPromise = catalog.ensureLoaded({ maxWaitMs: STARTUP_CATALOG_GRACE_MS });
      let availableCommands: acp.AvailableCommand[];
      try {
        const replacePromise = replaceSession(session, context.params.mcpServers, context.client);
        availableCommands = availableCommandsForSession(session);
        await replacePromise;
      } catch (error) {
        void modelsPromise.catch(() => []);
        throw error;
      }
      const models = await modelsPromise;
      if (core.isLiveConfigSession(session)) {
        sessionModels.set(session.id, models);
        applyModelMetadata(session, session.config ?? config, models);
      }
      await publishAvailableCommands(context.client, session, availableCommands);
      await publishSessionUsage(context.client, session);
      activateMcpAfterResponse(session, context.client);
      const latestModels = await modelsForSession(session, { maxWaitMs: 0 });
      applyModelMetadata(session, session.config ?? config, latestModels);
      const configOptions = configOptionsForSession(latestModels, session, pendingConfigChanges.get(session.id));
      return { configOptions };
    })))
    .onRequest("session/set_config_option", async (context) => {
      const { sessionId, configId, value } = context.params;
      await ensureNotSubagentAsync(sessionId);
      ensureNoSessionTransition(sessionId);
      const session = await getSession(sessionId);
      const models = await modelsForSession(session, { maxWaitMs: STARTUP_CATALOG_GRACE_MS });
      const existingPending = pendingConfigChanges.get(sessionId);
      const currentModel = existingPending?.model ?? session.model;
      let nextModel: string | undefined;
      let nextEffort: ReasoningEffort | "default" | undefined;
      let nextFullAccess: boolean | undefined;
      let nextPlanMode: boolean | undefined;
      if (configId === "model") {
        if (typeof value !== "string" || value.trim().length === 0) {
          throw acp.RequestError.invalidParams(
            { configId, value },
            "Model value must be a non-empty string.",
          );
        }
        const allowed = models.some((model) => model.id === value);
        if (!allowed && value !== session.model && value !== currentModel) {
          throw acp.RequestError.invalidParams(
            { configId, value, allowedValues: models.map((model) => model.id) },
            `Unknown model: ${value}`,
          );
        }
        nextModel = value;
        const currentEffort = existingPending?.reasoningEffort ?? session.reasoningEffort;
        if (value !== currentModel && currentEffort !== "default" &&
            !availableReasoningEfforts(models, session, value).includes(currentEffort)) {
          nextEffort = "default";
        }
      } else if (configId === "reasoning_effort") {
        if (typeof value !== "string") {
          throw acp.RequestError.invalidParams(
            { configId, value },
            "Reasoning effort must be a string.",
          );
        }
        const effort = value === "default" ? value : parseReasoningEffort(value);
        const allowed = availableReasoningEfforts(models, session, currentModel);
        if (effort === undefined || (effort !== "default" && !allowed.includes(effort))) {
          throw acp.RequestError.invalidParams(
            { configId, value, allowedValues: ["default", ...allowed] },
            `Unsupported reasoning effort: ${value}`,
          );
        }
        nextEffort = effort;
      } else if (configId === "collaboration_mode") {
        if (value !== "build" && value !== "plan") {
          throw acp.RequestError.invalidParams({ configId, value }, "Expected build or plan.");
        }
        nextPlanMode = value === "plan";
      } else if (configId === "access_mode") {
        if (value !== "default" && value !== "full_access") {
          throw acp.RequestError.invalidParams(
            { configId, value, allowedValues: ["default", "full_access"] },
            `Unsupported access mode: ${String(value)}`,
          );
        }
        nextFullAccess = value === "full_access";
      } else {
        throw acp.RequestError.invalidParams(
          { configId },
          `Unknown session config option: ${configId}`,
        );
      }
      if (isPromptActive(sessionId)) {
        const pending: PendingConfigChanges = {
          ...(existingPending ?? { models }),
          models,
          ...(nextModel === undefined ? {} : { model: nextModel }),
          ...(nextEffort === undefined ? {} : { reasoningEffort: nextEffort }),
          ...(nextPlanMode === undefined ? {} : { planMode: nextPlanMode }),
          ...(nextFullAccess === undefined ? {} : { fullAccess: nextFullAccess }),
        };
        pendingConfigChanges.set(sessionId, pending);
        debugLog(config, `session/set_config_option ${sessionId} ${configId}=${String(value)} (queued for next turn)`);
        return { configOptions: configOptionsForSession(models, session, pending) };
      }
      if (nextModel !== undefined) {
        core.setSessionModel(session, nextModel);
        applyModelMetadata(session, session.config ?? config, models);
      }
      if (nextEffort !== undefined) {
        session.reasoningEffort = nextEffort;
      } else if (nextPlanMode !== undefined) {
        session.planMode = nextPlanMode;
      } else if (nextFullAccess !== undefined) {
        core.setSessionFullAccess(session, nextFullAccess);
      }
      debugLog(config, `session/set_config_option ${sessionId} ${configId}=${String(value)}`);
      try {
        await core.persistSessionAsync(session, undefined, { requireExisting: true });
      } catch (error) {
        if (error instanceof SessionNotFoundError) {
          throw acp.RequestError.sessionNotFound(sessionId);
        }
        throw toInternalError(error);
      }
      if (configId === "model" && session.contextUsedTokens !== undefined) {
        await context.client.notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "usage_update",
            used: Math.max(0, Math.round(session.contextUsedTokens)),
            size: Math.max(
              1,
              Math.round(effectiveContextWindow((session.config ?? config).contextWindow, session.contextWindow)),
            ),
          },
        });
      }
      return { configOptions: configOptionsForSession(models, session) };
    })
    .onRequest("session/prompt", async (context) => measureAcp(config, `session/prompt session=${context.params.sessionId}`, async () => {
      const { sessionId, prompt } = context.params;
      debugLog(config, `session/prompt ${sessionId} (${prompt.length} block(s))`);
      ensureNoSessionTransition(sessionId);
      if (isPromptActive(sessionId)) {
        throw new acp.RequestError(-32603, "A prompt is already running for this session.", {
          sessionId,
        });
      }
      const controller = new AbortController();
      const abortFromRequest = () => controller.abort();
      if (context.signal.aborted) {
        controller.abort();
      } else {
        context.signal.addEventListener("abort", abortFromRequest, { once: true });
      }
      const applyPendingSessionChanges = async (target: AgentSession): Promise<void> => {
        const pending = pendingConfigChanges.get(sessionId);
        pendingConfigChanges.delete(sessionId);
        const refreshedModels = pendingCatalogModels.get(sessionId);
        pendingCatalogModels.delete(sessionId);
        if (target.deleted !== true && sessions.get(sessionId) === target) {
          if (pending !== undefined || refreshedModels !== undefined) {
            const latestModels = refreshedModels ?? pending?.models ?? [];
            let changed = false;
            if (pending?.model !== undefined) {
              core.setSessionModel(target, pending.model);
              applyModelMetadata(target, target.config ?? config, latestModels);
              changed = true;
            } else if (refreshedModels !== undefined) {
              applyModelMetadata(target, target.config ?? config, latestModels);
            }
            if (pending?.reasoningEffort !== undefined) {
              const effort = pending.reasoningEffort;
              target.reasoningEffort = effort === "default" || availableReasoningEfforts(latestModels, target, target.model).includes(effort)
                ? effort : "default";
              changed = true;
            }
            if (pending?.planMode !== undefined) {
              target.planMode = pending.planMode;
              changed = true;
            }
            if (pending?.fullAccess !== undefined) {
              core.setSessionFullAccess(target, pending.fullAccess);
              changed = true;
            }
            if (changed) {
              try {
                await core.persistSessionAsync(target, undefined, { requireExisting: true });
              } catch (error) {
                debugLog(config, `Could not save deferred config changes for ${sessionId}: ${errorMessage(error)}`);
              }
            }
            if (pending?.model !== undefined && target.contextUsedTokens !== undefined) {
              void context.client.notify("session/update", {
                sessionId,
                update: {
                  sessionUpdate: "usage_update",
                  used: Math.max(0, Math.round(target.contextUsedTokens)),
                  size: Math.max(
                    1,
                    Math.round(effectiveContextWindow((target.config ?? config).contextWindow, target.contextWindow)),
                  ),
                },
              }).catch((error: unknown) => {
                debugLog(config, `Could not publish deferred usage update: ${errorMessage(error)}`);
              });
            }
          }
        }
      };
      startingPrompts.set(sessionId, controller);
      let session: AgentSession;
      let content: PromptContent;
      try {
        session = await getSession(sessionId);
        if (controller.signal.aborted) {
          context.signal.removeEventListener("abort", abortFromRequest);
          if (startingPrompts.get(sessionId) === controller) {
            startingPrompts.delete(sessionId);
            await applyPendingSessionChanges(session);
          }
          return { stopReason: "cancelled" as const };
        }
        if (activePrompts.has(sessionId)) {
          context.signal.removeEventListener("abort", abortFromRequest);
          throw new acp.RequestError(-32603, "A prompt is already running for this session.", {
            sessionId,
          });
        }
        content = promptToContent(prompt, (session.config ?? config).apiStyle);
        // T3 can prepend app context and append runtime instructions as separate blocks.
        if (clientIsLegacyT3) {
          const request = prompt.find((block) => block.type === "text" && block.text.trimStart().startsWith("<t3_code_instructions>"));
          if (request?.type === "text") content.wrappedRequestText = request.text;
        }
      } catch (error) {
        context.signal.removeEventListener("abort", abortFromRequest);
        if (startingPrompts.get(sessionId) === controller) {
          startingPrompts.delete(sessionId);
          const loaded = sessions.get(sessionId);
          if (loaded !== undefined) await applyPendingSessionChanges(loaded);
        }
        throw error;
      } finally {
        if (startingPrompts.get(sessionId) === controller) startingPrompts.delete(sessionId);
      }
      let promptActive = true;
      let turnUsage: TokenUsage | undefined;
      const recordTurnUsage = (usage: TokenUsage): void => {
        if (!promptActive) return;
        if (usage.inputTokens === undefined || usage.outputTokens === undefined) return;
        turnUsage = addTokenUsage(turnUsage, usage);
      };
      const activePrompt: ActivePrompt = { controller, session, recordTurnUsage };
      activePrompts.set(sessionId, activePrompt);
      try {
        await sendSuggestionsCleared(sessionId, context.client, cancelSuggestions(sessionId));
        const host = makeAcpHost(context.client, sessionId, session.config ?? config, {
            supportsCompaction: clientSupportsCompaction,
            supportsElicitationForm: clientSupportsElicitationForm,
            supportsElicitationUrl: clientSupportsElicitationUrl,
            supportsSubagents: clientSupportsSubagents,
            supportsCursors: clientSupportsCursors,
            supportsRewind: clientSupportsStandardRewind || clientSupportsPrivateRewind,
            supportsEndCursorRewind: clientSupportsStandardRewind,
            supportsMcpAttribution: mcpActiveSessions.has(sessionId),
            supportsTokenUsage: clientSupportsTokenUsage,
            cursorDelivery: cursorDeliveryFor(sessionId),
            onTurnUsage: recordTurnUsage,
          }, session);
        activePrompt.host = host;
        session.waitForTurnWork = true;
        if (clientIsLegacyT3) {
          const home = process.env.T3CODE_HOME?.trim() || NodePath.join(homedir(), ".t3");
          session.workspace.t3AttachmentsDir = NodePath.resolve(home, "userdata", "attachments");
        }
        const notices = mcpNotices.get(session);
        if (notices !== undefined && notices.size > 0) {
          const text = [...notices.values()].join("");
          notices.clear();
          await sendMcpNotice(session, context.client, text);
        }
        if (controller.signal.aborted) {
          promptActive = false;
          const usage = toPromptResponseUsage(turnUsage);
          return { stopReason: "cancelled" as const, ...(usage === undefined ? {} : { usage }) };
        }
        const stopReason = await core.prompt(session, content, host, controller.signal);
        await host.flushLiveDeltas();
        promptActive = false;
        if (stopReason === "end_turn" && !controller.signal.aborted) {
          await core.publishEndCursor(session, host);
          publishSuggestions(session, context.client);
        }
        const usage = toPromptResponseUsage(turnUsage);
        return { stopReason, ...(usage === undefined ? {} : { usage }) };
      } catch (error) {
        promptActive = false;
        await activePrompt.host?.flushLiveDeltas().catch(() => {});
        if (controller.signal.aborted && !(error instanceof acp.RequestError)) {
          const usage = toPromptResponseUsage(turnUsage);
          return { stopReason: "cancelled" as const, ...(usage === undefined ? {} : { usage }) };
        }
        throw toInternalError(error);
      } finally {
        promptActive = false;
        activePrompt.host?.reportCommunicationTiming();
        context.signal.removeEventListener("abort", abortFromRequest);
        if (activePrompts.get(sessionId)?.controller === controller) {
          activePrompts.delete(sessionId);
          await applyPendingSessionChanges(session);
        }
      }
    }))
    .onRequest("session/list", async (context) => {
      const cwd = context.params.cwd;
      const archived = context.params.archived ?? "exclude";
      if (!["exclude", "include", "only"].includes(archived)) {
        throw acp.RequestError.invalidParams({ archived }, "Unsupported session archive filter.");
      }
      if (cwd !== undefined && cwd !== null && typeof cwd !== "string") {
        throw acp.RequestError.invalidParams({ cwd }, "cwd must be a string.");
      }
      if (typeof cwd === "string" && !NodePath.isAbsolute(cwd)) {
        throw acp.RequestError.invalidParams({ cwd }, "cwd must be an absolute path.");
      }
      let offset = 0;
      let snapshotId: string | undefined;
      const cursor = context.params.cursor;
      if (cursor !== undefined && cursor !== null) {
        const match = typeof cursor === "string" ? SESSION_LIST_CURSOR.exec(cursor) : null;
        if (match === null || match[0] !== cursor || !Number.isSafeInteger(Number(match[2]))) {
          throw acp.RequestError.invalidParams({ cursor }, "Invalid session list cursor.");
        }
        snapshotId = match[1];
        offset = Number(match[2]);
      }
      const requestedCwd = cwd ?? undefined;
      const now = Date.now();
      for (const [id, entry] of sessionListSnapshots) {
        if (entry.expiresAt <= now) sessionListSnapshots.delete(id);
      }
      const snapshot = snapshotId === undefined ? undefined : sessionListSnapshots.get(snapshotId);
      let all: acp.SessionInfo[];
      if (snapshotId !== undefined) {
        if (snapshot === undefined || snapshot.cwd !== requestedCwd || snapshot.archived !== archived) {
          throw acp.RequestError.invalidParams({ cursor }, "Session list cursor is unavailable. Restart from the first page.");
        }
        all = snapshot.sessions;
      } else {
        const targetCwdKey = requestedCwd === undefined ? undefined : sessionCwdKey(requestedCwd);
        const cwdKeyCache = new Map<string, string>();
        const cachedCwdKey = (value: string): string => {
          let key = cwdKeyCache.get(value);
          if (key === undefined) {
            key = sessionCwdKey(value);
            cwdKeyCache.set(value, key);
          }
          return key;
        };
        all = (await store.listAsync()).filter((session) => {
          if (session.subagentParentSessionId !== undefined) return false;
          if (archived === "exclude" && session.archived === true) return false;
          if (archived === "only" && session.archived !== true) return false;
          if (targetCwdKey === undefined) return true;
          if (session.corrupt === true && session.cwd === "") return true;
          return cachedCwdKey(session.cwd) === targetCwdKey;
        }).map((session) => ({
          sessionId: session.id,
          cwd: session.cwd || requestedCwd || process.cwd(),
          ...(session.additionalDirectories.length > 0
            ? { additionalDirectories: session.additionalDirectories }
            : {}),
          ...(session.title === undefined ? {} : { title: session.title }),
          archived: session.archived === true,
          updatedAt: session.updatedAt,
          ...(session.corrupt === true
            ? { _meta: { corrupt: true, error: session.error } }
            : {}),
        }));
        // Numeric legacy offsets still apply to a fresh listing.
        if (offset + SESSION_LIST_PAGE_SIZE < all.length) {
          if (sessionListSnapshots.size >= SESSION_LIST_SNAPSHOT_LIMIT) {
            sessionListSnapshots.delete(sessionListSnapshots.keys().next().value!);
          }
          snapshotId = NodeCrypto.randomUUID().replaceAll("-", "");
          sessionListSnapshots.set(snapshotId, {
            cwd: requestedCwd,
            archived,
            expiresAt: Date.now() + SESSION_LIST_SNAPSHOT_TTL_MS,
            sessions: all,
          });
        }
      }
      const page = all.slice(offset, offset + SESSION_LIST_PAGE_SIZE);
      const nextOffset = offset + page.length;
      return {
        sessions: page,
        ...(snapshotId !== undefined && nextOffset < all.length ? { nextCursor: `${snapshotId}:${nextOffset}` } : {}),
      };
    })
    .onRequest("session/status", (context) => {
      const { sessionId } = context.params;
      if (sessions.has(sessionId) || isLiveSubagent(sessionId)) return { status: "open" as const };
      if (!store.exists(sessionId)) throw acp.RequestError.sessionNotFound(sessionId);
      return { status: "saved" as const };
    })
    .onRequest("session/archive", async (context) => {
      const wasVisible = await setArchived(context.params.sessionId, true);
      await sendSuggestionsCleared(context.params.sessionId, context.client, wasVisible);
      return {};
    })
    .onRequest("session/unarchive", async (context) => {
      await setArchived(context.params.sessionId, false);
      return {};
    })
    .onRequest("session/delete", async (context) => {
      const sessionId = context.params.sessionId;
      await ensureNotSubagentAsync(sessionId, { allowCorrupt: true });
      ensureNoSessionTransition(sessionId);
      debugLog(config, `session/delete ${sessionId}`);
      const active = sessions.get(sessionId) ?? activePrompts.get(sessionId)?.session;
      if (active !== undefined) {
        active.deleted = true;
        for (const child of active.activeSubagents ?? []) {
          child.deleted = true;
        }
        for (const entry of active.subagents?.values() ?? []) {
          entry.session.deleted = true;
        }
        core.cancelBackgroundWork(active);
        for (const child of active.activeSubagents ?? []) {
          core.cancelBackgroundWork(child);
        }
      }
      activePrompts.get(sessionId)?.controller.abort();
      startingPrompts.get(sessionId)?.abort();
      const wasVisible = cancelSuggestions(sessionId);
      pendingConfigChanges.delete(sessionId);
      pendingCatalogModels.delete(sessionId);
      sessionModels.delete(sessionId);
      loadingSessions.delete(sessionId);
      sessions.delete(sessionId);
      mcpActiveSessions.delete(sessionId);
      cursorDeliveries.delete(sessionId);
      closeMcp(sessionId);
      try {
        await store.deleteSubagentSessionsAsync(sessionId);
        await store.deleteAsync(sessionId);
      } catch (error) {
        throw toInternalError(error);
      }
      await sendSuggestionsCleared(sessionId, context.client, wasVisible);
      return {};
    })
    .onRequest("session/close", async (context) => {
      const sessionId = context.params.sessionId;
      await ensureNotSubagentAsync(sessionId);
      ensureNoSessionTransition(sessionId);
      debugLog(config, `session/close ${sessionId}`);
      const wasVisible = closeSession(sessionId);
      await sendSuggestionsCleared(sessionId, context.client, wasVisible);
      return {};
    })
    .onRequest("session/set_title", async (context) => {
      const sessionId = context.params.sessionId;
      await ensureNotSubagentAsync(sessionId);
      ensureNoSessionTransition(sessionId);
      if (typeof context.params.title !== "string") {
        throw acp.RequestError.invalidParams({ title: context.params.title }, "title must be a string.");
      }
      const normalized = context.params.title.trim().slice(0, 512);
      if (normalized.length === 0) {
        throw acp.RequestError.invalidParams({ title: context.params.title }, "title cannot be empty.");
      }
      const pendingLoad = loadingSessions.get(sessionId);
      if (pendingLoad !== undefined) {
        await pendingLoad.catch(() => undefined);
      }
      const active = sessions.get(sessionId);
      if (active !== undefined) {
        active.title = normalized;
        try {
          await core.persistSessionAsync(active, undefined, { requireExisting: true });
        } catch (error) {
          if (error instanceof SessionNotFoundError) {
            throw acp.RequestError.sessionNotFound(sessionId);
          }
          throw toInternalError(error);
        }
        await notifyDuringPrompt(context.client, active, { sessionUpdate: "session_info_update", title: normalized });
        return { title: normalized };
      }
      if (isPromptActive(sessionId)) {
        throw new acp.RequestError(-32603, "A prompt is already running for this session.", { sessionId });
      }
      try {
        await store.updateAsync(sessionId, (stored) => {
          stored.title = normalized;
          stored.updatedAt = new Date().toISOString();
          return true;
        });
        const liveAfter = sessions.get(sessionId) ?? activePrompts.get(sessionId)?.session;
        if (liveAfter !== undefined) liveAfter.title = normalized;
      } catch (error) {
        if (error instanceof SessionNotFoundError) {
          throw acp.RequestError.sessionNotFound(sessionId);
        }
        throw toInternalError(error);
      }
      return { title: normalized };
    })
    .onNotification("session/cancel", async (context) => {
      const sessionId = context.params.sessionId;
      debugLog(config, `session/cancel ${sessionId}`);
      startingPrompts.get(sessionId)?.abort();
      activePrompts.get(sessionId)?.controller.abort();
      const session = sessions.get(sessionId);
      if (session !== undefined) core.cancelPrecompute(session);
      await sendSuggestionsCleared(sessionId, context.client, cancelSuggestions(sessionId));
    })
    .onRequest("_session/cancel_command", (params: unknown) => params, async (context) => {
      const raw = context.params;
      if (!isRecord(raw) || typeof raw.sessionId !== "string") {
        throw acp.RequestError.invalidParams(
          raw,
          "_session/cancel_command requires sessionId and commandId (or toolCallId).",
        );
      }
      const commandId =
        typeof raw.commandId === "string" && raw.commandId.trim().length > 0
          ? raw.commandId.trim()
          : typeof raw.toolCallId === "string" && raw.toolCallId.trim().length > 0
            ? raw.toolCallId.trim()
            : undefined;
      if (commandId === undefined) {
        throw acp.RequestError.invalidParams(
          raw,
          "_session/cancel_command requires a non-empty commandId or toolCallId.",
        );
      }
      const session = sessions.get(raw.sessionId) ?? activePrompts.get(raw.sessionId)?.session;
      if (session === undefined) {
        throw acp.RequestError.sessionNotFound(raw.sessionId);
      }
      debugLog(config, `_session/cancel_command session=${raw.sessionId} command=${commandId}`);
      return core.cancelForegroundCommand(session, commandId);
    })
    .onRequest("session/rewind", (params: unknown) => params, async (context) => {
      if (!clientSupportsStandardRewind) throw new acp.RequestError(-32601, "Method not found.");
      const raw = context.params;
      if (!isRecord(raw) || typeof raw.sessionId !== "string" || typeof raw.cursorId !== "string") {
        throw acp.RequestError.invalidParams(raw, "session/rewind requires sessionId and cursorId.");
      }
      await ensureNotSubagentAsync(raw.sessionId);
      const session = sessions.get(raw.sessionId);
      if (session === undefined) throw acp.RequestError.sessionNotFound(raw.sessionId);
      if (sessionTransitions.has(raw.sessionId) || isPromptActive(raw.sessionId)) {
        throw new acp.RequestError(-32603, "A prompt or session operation is already in progress.", {
          sessionId: raw.sessionId,
        });
      }
      sessionTransitions.add(raw.sessionId);
      try {
        try {
          await core.cursorCheckpoint(session, raw.cursorId);
        } catch (error) {
          if (error instanceof HarnessError) {
            throw acp.RequestError.invalidParams({ cursorId: raw.cursorId }, error.message);
          }
          throw toInternalError(error);
        }
        session.shellJobs?.closeAll();
        const cancelledSubagents: Array<{
          entry: NonNullable<AgentSession["subagents"]> extends Map<string, infer T> ? T : never;
          runPromise?: Promise<unknown>;
        }> = [];
        for (const entry of session.subagents?.values() ?? []) {
          if (entry.status === "running" || entry.runPromise !== undefined) {
            entry.cancelRequested = true;
            entry.controller?.abort();
            entry.controller = undefined;
            cancelledSubagents.push({
              entry,
              ...(entry.runPromise === undefined ? {} : { runPromise: entry.runPromise }),
            });
          }
        }
        const cancelledSubagentRuns = cancelledSubagents.flatMap((item) =>
          item.runPromise === undefined ? [] : [item.runPromise],
        );
        if (cancelledSubagentRuns.length > 0) {
          let timer: NodeJS.Timeout | undefined;
          let settled = false;
          const allSettled = Promise.allSettled(cancelledSubagentRuns).then(() => {
            settled = true;
          });
          const boundedWait = new Promise<void>((resolve) => {
            const finish = () => {
              if (timer !== undefined) clearTimeout(timer);
              context.signal.removeEventListener("abort", finish);
              resolve();
            };
            if (context.signal.aborted) {
              finish();
              return;
            }
            context.signal.addEventListener("abort", finish, { once: true });
            timer = setTimeout(finish, 5_000);
          });
          await Promise.race([allSettled, boundedWait]);
          if (!settled) {
            throw new acp.RequestError(-32603, "Timed out waiting for background subagents to stop.", {
              sessionId: raw.sessionId,
            });
          }
        }
        for (const { entry } of cancelledSubagents) {
          entry.status = "cancelled";
          entry.stopReason = "cancelled";
          entry.finishedAt ??= new Date().toISOString();
          session.activeSubagents?.delete(entry.session);
        }
        const previousCursors = session.cursors?.map((cursor) => cursor.id) ?? [];
        try {
          await core.rewindToCursor(session, raw.cursorId, { allowEndCursor: true });
        } catch (error) {
          if (error instanceof HarnessError) {
            throw acp.RequestError.invalidParams({ cursorId: raw.cursorId }, error.message);
          }
          throw toInternalError(error);
        }
        await sendSuggestionsCleared(raw.sessionId, context.client, cancelSuggestions(raw.sessionId));
        const delivery = cursorDeliveries.get(raw.sessionId);
        for (const cursorId of previousCursors) {
          if (!session.cursors?.some((cursor) => cursor.id === cursorId)) delivery?.announced.delete(cursorId);
        }
        await context.client.notify("session/update", {
          sessionId: raw.sessionId,
          update: { sessionUpdate: "session_rewound", cursorId: raw.cursorId },
        } as never);
        return {};
      } finally {
        sessionTransitions.delete(raw.sessionId);
      }
    })
    .onRequest("_session/rewind", (params: unknown) => params, async (context) => {
      if (!clientSupportsPrivateRewind) throw new acp.RequestError(-32601, "Method not found.");
      const raw = context.params;
      if (!isRecord(raw) || typeof raw.sessionId !== "string" || typeof raw.cursorId !== "string") {
        throw acp.RequestError.invalidParams(raw, "_session/rewind requires sessionId and cursorId.");
      }
      await ensureNotSubagentAsync(raw.sessionId);
      const session = sessions.get(raw.sessionId);
      if (session === undefined) throw acp.RequestError.sessionNotFound(raw.sessionId);
      if (sessionTransitions.has(raw.sessionId) || isPromptActive(raw.sessionId)) return { rewound: false, reason: "busy" };
      if (session.shellJobs.hasRunningJobs() || (session.activeSubagents?.size ?? 0) > 0) return { rewound: false, reason: "backgroundWork" };
      sessionTransitions.add(raw.sessionId);
      try {
        const previousCursors = session.cursors?.map((cursor) => cursor.id) ?? [];
        try { await core.rewindToCursor(session, raw.cursorId); }
        catch (error) {
          if (error instanceof HarnessError) throw acp.RequestError.invalidParams({ cursorId: raw.cursorId }, error.message);
          throw toInternalError(error);
        }
        await sendSuggestionsCleared(raw.sessionId, context.client, cancelSuggestions(raw.sessionId));
        const delivery = cursorDeliveries.get(raw.sessionId);
        for (const cursorId of previousCursors) {
          if (!session.cursors?.some((cursor) => cursor.id === cursorId)) delivery?.announced.delete(cursorId);
        }
        return { rewound: true };
      } finally {
        sessionTransitions.delete(raw.sessionId);
      }
    })
    .onRequest("session/fork", (params: unknown) => params, async (context) => {
      const raw = context.params;
      if (!isRecord(raw)) {
        throw acp.RequestError.invalidParams(undefined, "session/fork params must be an object.");
      }
      const sessionId = raw.sessionId;
      const cwd = raw.cwd;
      if (typeof sessionId !== "string" || typeof cwd !== "string") {
        throw acp.RequestError.invalidParams(raw, "session/fork requires sessionId and cwd.");
      }
      if (raw.cursorId !== undefined && raw.cursorId !== null && typeof raw.cursorId !== "string") {
        throw acp.RequestError.invalidParams(raw, "cursorId must be a string.");
      }
      return await withSessionTransition(sessionId, async () => {
      const additional = optionalStringArray(raw.additionalDirectories, "additionalDirectories");
      const clientPrompt = parseClientSystemPrompt(raw.systemPrompt as acp.SystemPrompt | undefined);
      let source = sessions.get(sessionId);
      const sourceIsActive = source !== undefined;
      if (source === undefined) {
        try {
          source = await core.loadSessionAsync(sessionId, cwd, additional, clientPrompt, { persist: false });
        } catch (error) {
          if (error instanceof SessionNotFoundError) {
            throw acp.RequestError.sessionNotFound(sessionId);
          }
          if (error instanceof WorkspaceError) {
            throw acp.RequestError.invalidParams({ cwd, additionalDirectories: additional }, error.message);
          }
          throw toInternalError(error);
        }
      }
      let checkpoint;
      if (typeof raw.cursorId === "string") {
        try { checkpoint = await core.cursorCheckpoint(source, raw.cursorId); }
        catch (error) {
          if (error instanceof HarnessError) throw acp.RequestError.invalidParams({ cursorId: raw.cursorId }, error.message);
          throw toInternalError(error);
        }
      }
      let forked: AgentSession;
      try {
        forked = await core.forkSession(source, cwd, additional, clientPrompt, { linkParent: false, persist: false });
      } catch (error) {
        if (error instanceof WorkspaceError) {
          throw acp.RequestError.invalidParams({ cwd, additionalDirectories: additional }, error.message);
        }
        throw toInternalError(error);
      }
      const modelsPromise = core.isLiveConfigSession(forked)
        ? catalog.ensureLoaded({ maxWaitMs: STARTUP_CATALOG_GRACE_MS })
        : Promise.resolve<CatalogModel[]>([]);
      let availableCommands: acp.AvailableCommand[];
      try {
        if (checkpoint !== undefined) {
          core.applyCursorCheckpoint(forked, checkpoint);
          forked.transcript = forked.transcript.filter((entry) => !entry.event?.type.startsWith("subagent_"));
        }
        const mcpPromise = connectMcpForSession(
          forked,
          Array.isArray(raw.mcpServers) ? (raw.mcpServers as acp.McpServer[]) : [],
          context.client,
        );
        availableCommands = availableCommandsForSession(forked);
        await mcpPromise;
        await core.persistSessionAsync(forked);
        if (sourceIsActive) {
          await core.linkForkAsync(source, forked);
        } else {
          await store.updateAsync(sessionId, (storedParent) => {
            storedParent.childSessionIds = [...(storedParent.childSessionIds ?? []), forked.id];
            storedParent.updatedAt = new Date().toISOString();
            return true;
          });
        }
      } catch (error) {
        void modelsPromise.catch(() => []);
        closeMcp(forked.id);
        await store.deleteAsync(forked.id);
        throw error;
      }
      sessions.set(forked.id, forked);
      const sourceModels = sessionModels.get(sessionId);
      if (sourceModels !== undefined) sessionModels.set(forked.id, sourceModels);
      await modelsPromise;
      const models = await modelsForSession(forked, { maxWaitMs: 0 });
      const configOptions = configOptionsForSession(models, forked);
      applyModelMetadata(forked, forked.config ?? config, models);
      await publishAvailableCommands(context.client, forked, availableCommands);
      activateMcpAfterResponse(forked, context.client);
      return { sessionId: forked.id, configOptions };
      });
    });

  return {
    app,
    close: () => {
      catalog.dispose();
      sessionListSnapshots.clear();
      for (const controller of suggestionJobs.values()) controller.abort();
      suggestionJobs.clear();
      visibleSuggestions.clear();
      for (const { controller } of activePrompts.values()) controller.abort();
      activePrompts.clear();
      for (const session of sessions.values()) core.cancelBackgroundWork(session);
      void core.closeConfigUi();
      sessions.clear();
      pendingConfigChanges.clear();
      pendingCatalogModels.clear();
      sessionModels.clear();
      cursorDeliveries.clear();
      mcpActiveSessions.clear();
      for (const id of mcpConnections.keys()) closeMcp(id);
      mcpManager.closeAll();
    },
  };
}

function elimitForm(elicitation: unknown): boolean {
  if (!isRecord(elicitation)) return false;
  const form = elicitation.form;
  return form !== undefined && form !== null;
}

function elimitUrl(elicitation: unknown): boolean {
  if (!isRecord(elicitation)) return false;
  const url = elicitation.url;
  return url !== undefined && url !== null;
}

/** Preserve draft session capabilities until the SDK schema includes them. */
export function preserveDraftCapabilities(stream: ReturnType<typeof acp.ndJsonStream>): ReturnType<typeof acp.ndJsonStream> {
  type Message = ReturnType<typeof acp.ndJsonStream>["readable"] extends ReadableStream<infer T> ? T : never;
  return {
    writable: stream.writable,
    readable: stream.readable.pipeThrough(new TransformStream<Message, Message>({
      transform(message, controller) {
        const raw: unknown = message;
        if (isRecord(raw) && raw.method === "initialize" && isRecord(raw.params) &&
            isRecord(raw.params.clientCapabilities) && isRecord(raw.params.clientCapabilities.session)) {
          const session = raw.params.clientCapabilities.session;
          const hasTokenUsage = isRecord(session.tokenUsage);
          const hasRewind = isRecord(session.rewind);
          if (hasTokenUsage || hasRewind) {
            const metadata = isRecord(session._meta) ? session._meta : {};
            controller.enqueue({
              ...raw,
              params: {
                ...raw.params,
                clientCapabilities: {
                  ...raw.params.clientCapabilities,
                  session: {
                    ...session,
                    _meta: {
                      ...metadata,
                      ...(hasTokenUsage ? { "pocket-harness:tokenUsage": true } : {}),
                      ...(hasRewind ? { "pocket-harness:rewind": true } : {}),
                    },
                  },
                },
              },
            } as Message);
            return;
          }
        }
        controller.enqueue(message);
      },
    })),
  };
}

export async function runAcpServer(
  config: HarnessConfig,
  options?: { forceFullAccess?: boolean },
): Promise<void> {
  const input = Writable.toWeb(process.stdout);
  const output = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
  const stream = preserveDraftCapabilities(acp.ndJsonStream(input, output));
  const { app, close } = createAcpApp(config, options);
  const onSignal = () => {
    close();
    process.exit(0);
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  process.once("exit", close);
  const connection = app.connect(stream);
  debugLog(config, `ACP server ready (model=${config.model || "unset"})`);
  debugLog(config, `Performance: ACP server ready process_uptime_ms=${Math.round(process.uptime() * 1000)}`);
  try {
    await connection.closed;
  } finally {
    process.removeListener("SIGTERM", onSignal);
    process.removeListener("SIGINT", onSignal);
    close();
  }
}
