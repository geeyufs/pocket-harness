import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import { isAbortError } from "../abort.js";
import { hookMatchesTool } from "../extensibility.js";
import { addTokenUsage, hasVisibleWireContent, toTokenUsage, type LlmResult, type LlmToolCall } from "../llm.js";
import { DEFAULT_MAX_ATTACHMENT_BYTES, isValidAttachmentData, type StoredSession, type TranscriptEntry } from "../sessionStore.js";
import { MAX_ACP_TEXT_CHARS, TOOL_DEFINITIONS, describeToolCall, parseToolArguments, parseWebFetchArgs, truncateMiddle, webFetchSiteKey } from "../tools.js";
import { parseUnifiedPatch } from "../tools/edit/patch.js";
import type { AgentEvent, AgentHost, McpToolBinding, StopReason, ToolContent, WireContent, WireContentPart, WireMessage } from "../types.js";
import { type AgentSession, HarnessError, PARALLEL_EDIT_BUILTIN_TOOLS, PARALLEL_READ_BUILTIN_TOOLS, SUBAGENT_TOOL_NAMES, type ToolBatchKind, errorMessage } from "./types.js";
export { errorMessage };

export function beginCompactionTransaction(session: AgentSession, host: AgentHost, options: { manual?: boolean } = {}): {
  host: AgentHost;
  rollback(error: unknown): Promise<void>;
  publish(): Promise<void>;
} {
  const hasMedia = session.messages.some((message) =>
    Array.isArray(message.content) && message.content.some((part) => part.type === "audio" || part.type === "file"),
  );
  const publishStarts = options.manual === true || !hasMedia;
  const original = {
    model: session.model,
    systemPrompt: session.systemPrompt,
    instructionPaths: session.instructionPaths === undefined ? undefined : [...session.instructionPaths],
    openingAmbientInstructions: session.openingAmbientInstructions?.map((file) => ({ ...file })),
    ambientInstructions: session.ambientInstructions?.map((file) => ({ ...file })),
    loadedNestedInstructions:
      session.loadedNestedInstructions === undefined
        ? undefined
        : new Map([...session.loadedNestedInstructions.entries()].map(([k, v]) => [k, { directory: v.directory, file: v.file === undefined ? undefined : { ...v.file } }])),
    discoveredSkills: session.discoveredSkills?.map((skill) => ({ ...skill })),
    messages: [...session.messages],
    archivedMessages: [...session.archivedMessages],
    historySummary: session.historySummary,
    contextUsedTokens: session.contextUsedTokens,
    lastCompaction: session.lastCompaction === undefined ? undefined : { ...session.lastCompaction },
    providerPromptTokens: session.providerPromptTokens,
    providerPromptMessageCount: session.providerPromptMessageCount,
    providerPromptToolsFingerprint: session.providerPromptToolsFingerprint,
    providerPromptToolsUnverified: session.providerPromptToolsUnverified,
    learnedRequestByteLimit: session.learnedRequestByteLimit,
    providerResponseState: session.providerResponseState,
    compactionOutputCap: session.compactionOutputCap,
  };
  const events: AgentEvent[] = [];
  const deliveredStarts = new Set<string>();
  const stagedHost: AgentHost = {
    emit: async (event) => {
      if (event.type === "compaction_started" || event.type === "compaction_summary_delta" || event.type === "compaction_completed" || event.type === "compaction_failed") {
        events.push(event);
        if (event.type === "compaction_started" && publishStarts) {
          deliveredStarts.add(event.compactionId);
          await host.emit(event);
        } else if (event.type === "compaction_summary_delta" && !hasMedia) {
          await host.emit(event);
        }
      } else {
        await host.emit(event);
      }
    },
    requestPermission: (request, signal) => host.requestPermission(request, signal),
    debug: (message) => host.debug?.(message),
  };
  return {
    host: stagedHost,
  async rollback(error) {
      session.systemPrompt = original.systemPrompt;
      session.instructionPaths = original.instructionPaths;
      session.openingAmbientInstructions = original.openingAmbientInstructions;
      session.ambientInstructions = original.ambientInstructions;
      session.loadedNestedInstructions = original.loadedNestedInstructions;
      session.discoveredSkills = original.discoveredSkills;
      session.messages = original.messages;
      session.archivedMessages = original.archivedMessages;
      session.historySummary = original.historySummary;
      session.lastCompaction = original.lastCompaction;
      if (session.model === original.model) {
        session.contextUsedTokens = original.contextUsedTokens;
        session.providerPromptTokens = original.providerPromptTokens;
        session.providerPromptMessageCount = original.providerPromptMessageCount;
        session.providerPromptToolsFingerprint = original.providerPromptToolsFingerprint;
        session.providerPromptToolsUnverified = original.providerPromptToolsUnverified;
        session.learnedRequestByteLimit = original.learnedRequestByteLimit;
        session.providerResponseState = original.providerResponseState;
        session.compactionOutputCap = original.compactionOutputCap;
      }
      const lastStarted = events.findLast((event) => event.type === "compaction_started");
      for (const started of events) {
        if (started.type !== "compaction_started" || (!deliveredStarts.has(started.compactionId) && started !== lastStarted)) continue;
        const failed = events.find((event) => event.type === "compaction_failed" && event.compactionId === started.compactionId);
        if (!deliveredStarts.has(started.compactionId)) await host.emit(started);
        await host.emit(failed?.type === "compaction_failed" ? failed : {
          type: "compaction_failed",
          compactionId: started.compactionId,
          error: isAbortError(error) ? "Cancelled" : errorMessage(error),
          ...(isAbortError(error) ? { cancelled: true } : {}),
        });
      }
    },
  async publish() {
      for (const event of events) {
        if (event.type === "compaction_started" && deliveredStarts.has(event.compactionId)) continue;
        if (event.type === "compaction_summary_delta" && !hasMedia) continue;
        await host.emit(event);
      }
    },
  };
}

export function expandDisabledTools(disabledTools: readonly string[] | undefined): string[] | undefined {
  if (disabledTools === undefined || disabledTools.length === 0) return undefined;
  const expanded = new Set(disabledTools);
  if (expanded.has("subagent")) {
    for (const name of SUBAGENT_TOOL_NAMES) expanded.add(name);
  }
  return [...expanded];
}

function hasMatchingToolHooks(session: AgentSession, toolName: string): boolean {
  return (session.hooks ?? []).some(
    (hook) =>
      (hook.event === "beforeTool" || hook.event === "afterTool") &&
      hookMatchesTool(hook, toolName),
  );
}

function normalizeEditTargetKey(filePath: string): string {
  return process.platform === "win32" || process.platform === "darwin"
    ? filePath.toLowerCase()
    : filePath;
}

function isInstructionTargetPath(filePath: string): boolean {
  const base = NodePath.basename(filePath).toLowerCase();
  return base === "agents.md" || base === "agents.override.md" || base === "claude.md";
}

export function editPathsOverlap(existing: ReadonlySet<string>, next: readonly string[]): boolean {
  for (const candidate of next) {
    if (existing.has(candidate)) return true;
    const candidatePrefix = candidate.endsWith(NodePath.sep)
      ? candidate
      : `${candidate}${NodePath.sep}`;
    for (const prev of existing) {
      const prevPrefix = prev.endsWith(NodePath.sep) ? prev : `${prev}${NodePath.sep}`;
      if (candidate.startsWith(prevPrefix) || prev.startsWith(candidatePrefix)) return true;
    }
  }
  return false;
}

export function toolBatchInfo(
  session: AgentSession,
  call: LlmToolCall,
  bindings?: readonly McpToolBinding[],
  serializePatchDeletions = false,
): { kind: ToolBatchKind; editPaths?: string[]; subagentId?: string; subagentMutates?: boolean } {
  if (hasMatchingToolHooks(session, call.name)) {
    return { kind: "sequential" };
  }
  if ((session.disabledTools ?? []).includes(call.name)) {
    return { kind: "sequential" };
  }
  if (call.name === "subagent") {
    return { kind: "subagent" };
  }
  if (
    call.name === "subagent_send" ||
    call.name === "subagent_wait" ||
    call.name === "subagent_cancel"
  ) {
    try {
      const args = parseToolArguments(call.arguments);
      const subagentId = typeof args.subagent_id === "string" ? args.subagent_id.trim() : "";
      if (subagentId.length === 0) return { kind: "sequential" };
      return { kind: "subagent", subagentId, subagentMutates: call.name === "subagent_send" };
    } catch {
      return { kind: "sequential" };
    }
  }
  if (PARALLEL_EDIT_BUILTIN_TOOLS.has(call.name)) {
    try {
      const args = parseToolArguments(call.arguments);
      const descriptor = describeToolCall(call.name, args, session.workspace);
      if (descriptor.kind === "read" && !descriptor.requiresPermission) {
        return { kind: "read" };
      }
      if (serializePatchDeletions && call.name === "apply_patch" && typeof args.patch === "string" &&
          parseUnifiedPatch(args.patch).some((file) => file.newPath === null)) {
        return { kind: "sequential" };
      }
      const locations = descriptor.locations ?? [];
      if (
        locations.length === 0 ||
        locations.some((location) => isInstructionTargetPath(location.path))
      ) {
        return { kind: "sequential" };
      }
      return {
        kind: "edit",
        editPaths: [...new Set(locations.map((location) => normalizeEditTargetKey(location.path)))],
      };
    } catch {
      return { kind: "sequential" };
    }
  }
  if (call.name === "web_fetch") {
    if (session.fullAccess === true) return { kind: "read" };
    try {
      const input = parseWebFetchArgs(parseToolArguments(call.arguments));
      return {
        kind: session.approvedWebSites?.has(webFetchSiteKey(input.url)) ? "read" : "sequential",
      };
    } catch {
      return { kind: "sequential" };
    }
  }
  const isBuiltinTool = TOOL_DEFINITIONS.some((tool) => tool.function.name === call.name);
  const binding = isBuiltinTool
    ? undefined
    : (bindings ?? [...session.mcpTools, ...(session.pluginTools ?? [])]).find(
        (entry) => entry.modelName === call.name,
      );
  if (binding !== undefined) {
    return {
      kind: binding.readOnly === true && binding.requiresPermission !== true ? "read" : "sequential",
    };
  }
  return { kind: PARALLEL_READ_BUILTIN_TOOLS.has(call.name) ? "read" : "sequential" };
}

function fitRawOutputString(text: string): { output: string; truncated: true } {
  let maxChars = MAX_ACP_TEXT_CHARS;
  while (maxChars > 0) {
    const candidate = { output: truncateMiddle(text, maxChars), truncated: true as const };
    const encoded = JSON.stringify(candidate);
    if (encoded.length <= MAX_ACP_TEXT_CHARS) return candidate;
    const excess = encoded.length - MAX_ACP_TEXT_CHARS;
    maxChars = Math.max(0, maxChars - Math.max(64, excess));
  }
  return { output: "", truncated: true };
}

export function boundPluginRawOutput(rawOutput: unknown, fallbackText: string): unknown {
  const value = rawOutput === undefined ? { output: fallbackText } : rawOutput;
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
      return boundPluginRawOutput({ output: fallbackText }, "");
    }
    if (serialized.length <= MAX_ACP_TEXT_CHARS) return value;
    return fitRawOutputString(serialized);
  } catch {
    return fitRawOutputString(String(value));
  }
}

export function newId(prefix: string): string {
  return `${prefix}_${NodeCrypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
}

export async function emitModelUsage(
  host: AgentHost,
  session: AgentSession,
  result: LlmResult,
  options?: { background?: boolean; onRecorded?: () => void },
): Promise<void> {
  const usage = toTokenUsage(result.usage);
  if (usage === undefined) return;
  session.tokenUsage = addTokenUsage(session.tokenUsage, usage);
  options?.onRecorded?.();
  await host.emit({
    type: "token_usage",
    usage,
    ...(result.model === undefined ? {} : { model: result.model }),
    ...(options?.background === true ? { background: true } : {}),
  });
}

export function transcriptEntry(
  role: "user" | "assistant",
  text: string,
  parts?: WireContentPart[],
): TranscriptEntry {
  return {
    id: newId("msg"),
    role,
    text,
    ...(parts !== undefined && parts.length > 0 ? { parts } : {}),
  };
}

function persistableTranscript(transcript: readonly TranscriptEntry[]): TranscriptEntry[] {
  if (!transcript.some((entry) => entry.event?.type === "compaction_started" || entry.event?.type === "compaction_summary_delta")) {
    return transcript as TranscriptEntry[];
  }
  const terminalIds = new Set<string>();
  for (const entry of transcript) {
    const event = entry.event;
    if (event?.type === "compaction_completed" || event?.type === "compaction_failed") {
      terminalIds.add(event.compactionId);
    }
  }
  const filtered = transcript.filter((entry) =>
    (entry.event?.type !== "compaction_started" && entry.event?.type !== "compaction_summary_delta") ||
    terminalIds.has(entry.event.compactionId),
  );
  return filtered.length === transcript.length ? (transcript as TranscriptEntry[]) : filtered;
}

export function toStoredSession(session: AgentSession): StoredSession {
  return {
    id: session.id,
    cwd: session.cwd,
    additionalDirectories: session.additionalDirectories,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    ...(session.title === undefined ? {} : { title: session.title }),
    ...(session.titleManuallySet === true ? { titleManuallySet: true } : {}),
    ...(session.acpTitleNoticeSent === true ? { acpTitleNoticeSent: true } : {}),
    ...(session.archived === undefined ? {} : { archived: session.archived }),
    ...(session.clientSystemPrompt === undefined
      ? {}
      : { clientSystemPrompt: session.clientSystemPrompt }),
    model: session.model,
    reasoningEffort: session.reasoningEffort === "off" ? "disabled" : session.reasoningEffort,
    ...(session.planMode ? { planMode: true } : {}),
    ...(session.fullAccess === undefined ? {} : { fullAccess: session.fullAccess }),
    ...(session.efficientMode === undefined ? {} : { efficientMode: session.efficientMode }),
    ...(session.operatorMode === undefined ? {} : { operatorMode: session.operatorMode }),
    ...(session.yapMode === undefined ? {} : { yapMode: session.yapMode }),
    ...(session.approvedWebSites !== undefined && session.approvedWebSites.size > 0
      ? { approvedWebSites: [...session.approvedWebSites] }
      : {}),
    ...(session.historySummary === undefined
      ? {}
      : { historySummary: session.historySummary }),
    ...(session.lastCompaction === undefined
      ? {}
      : { lastCompaction: session.lastCompaction }),
    ...(session.contextUsedTokens === undefined
      ? {}
      : { contextUsedTokens: session.contextUsedTokens }),
    ...(session.providerPromptTokens === undefined ? {} : { providerPromptTokens: session.providerPromptTokens }),
    ...(session.providerPromptMessageCount === undefined ? {} : { providerPromptMessageCount: session.providerPromptMessageCount }),
    ...(session.providerPromptToolsFingerprint === undefined ? {} : { providerPromptToolsFingerprint: session.providerPromptToolsFingerprint }),
    ...(session.tokenEstimateRatio === undefined ? {} : { tokenEstimateRatio: session.tokenEstimateRatio }),
    ...(session.learnedRequestByteLimit === undefined ? {} : { learnedRequestByteLimit: session.learnedRequestByteLimit }),
    ...(session.lastCacheUsage === undefined ? {} : { lastCacheUsage: session.lastCacheUsage }),
    ...(session.tokenUsage === undefined ? {} : { tokenUsage: session.tokenUsage }),
    ...(session.todos === undefined ? {} : { todos: session.todos }),
    ...(session.loadedSkills === undefined ? {} : { loadedSkills: session.loadedSkills }),
    ...(session.parentSessionId === undefined
      ? {}
      : { parentSessionId: session.parentSessionId }),
    ...(session.subagentParentSessionId === undefined ? {} : { subagentParentSessionId: session.subagentParentSessionId }),
    ...(session.subagentState === undefined ? {} : { subagentState: session.subagentState }),
    ...(session.childSessionIds === undefined
      ? {}
      : { childSessionIds: session.childSessionIds }),
    ...(session.cursors === undefined ? {} : { cursors: session.cursors }),
    ...(session.providerResponseState === undefined
      ? {}
      : {
          providerResponseId: session.providerResponseState.responseId,
          providerResponseNextInputIndex: session.providerResponseState.nextInputIndex,
        }),
    ...(session.responsesChainingDisabled === true ? { responsesChainingDisabled: true } : {}),
    messages: session.messages,
    ...(session.archivedMessages.length === 0
      ? {}
      : { archivedMessages: session.archivedMessages }),
    transcript: persistableTranscript(session.transcript),
  };
}

export function textUpdate(text: string): ToolContent[] {
  return [{ type: "content", content: { type: "text", text } }];
}

export function stopReasonForFinish(finishReason: string | null): StopReason {
  if (finishReason === "length") return "max_tokens";
  if (finishReason === "content_filter") return "refusal";
  return "end_turn";
}

export function userRequest(text: string): string {
  return /^\s*<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>\s*<user_request>([\s\S]*)<\/user_request>\s*$/u.exec(text)?.[1]?.trim() ?? text;
}

export function titleFromPrompt(text: string): string | undefined {
  const firstLine = userRequest(text)
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine === undefined) return undefined;
  return firstLine.length <= 100 ? firstLine : `${firstLine.slice(0, 97)}...`;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateSamplingMediaData(data: string, mimeType: string, label: string): void {
  if (!isValidAttachmentData(data)) {
    throw new HarnessError(`Sampling ${label} (${mimeType}) must be valid nonempty base64.`);
  }
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  const bytes = Math.max(0, Math.floor((data.length * 3) / 4) - padding);
  if (bytes > DEFAULT_MAX_ATTACHMENT_BYTES) {
    throw new HarnessError(
      `Sampling ${label} (${mimeType}) exceeds the ${DEFAULT_MAX_ATTACHMENT_BYTES} byte limit (${bytes} bytes).`,
    );
  }
}

export function samplingContentToWire(content: unknown): WireContent {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: WireContentPart[] = [];
    for (const part of content) {
      if (!isPlainRecord(part)) continue;
      if (part.type === "text" && typeof part.text === "string") {
        parts.push({ type: "text", text: part.text });
      } else if (
        part.type === "image" &&
        typeof part.data === "string" &&
        typeof part.mimeType === "string"
      ) {
        validateSamplingMediaData(part.data, part.mimeType, "image");
        parts.push({ type: "image", data: part.data, mimeType: part.mimeType });
      } else if (
        part.type === "audio" &&
        typeof part.data === "string" &&
        typeof part.mimeType === "string"
      ) {
        validateSamplingMediaData(part.data, part.mimeType, "audio");
        parts.push({ type: "audio", data: part.data, mimeType: part.mimeType });
      }
    }
    return parts.length > 0 ? parts : null;
  }
  if (!isPlainRecord(content)) return null;
  if (content.type === "text" && typeof content.text === "string") return content.text;
  if (
    content.type === "image" &&
    typeof content.data === "string" &&
    typeof content.mimeType === "string"
  ) {
    validateSamplingMediaData(content.data, content.mimeType, "image");
    return [{ type: "image", data: content.data, mimeType: content.mimeType }];
  }
  if (
    content.type === "audio" &&
    typeof content.data === "string" &&
    typeof content.mimeType === "string"
  ) {
    validateSamplingMediaData(content.data, content.mimeType, "audio");
    return [{ type: "audio", data: content.data, mimeType: content.mimeType }];
  }
  if (typeof content.text === "string") return content.text;
  return null;
}

function isValidJsonObjectString(value: string): boolean {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

function hasWireMessageRole(value: unknown): value is Record<string, unknown> {
  return isPlainRecord(value) && typeof value.role === "string" &&
    ["system", "user", "assistant", "tool"].includes(value.role);
}

export function repairWireMessages(messages: readonly WireMessage[]): {
  messages: WireMessage[];
  repaired: boolean;
} {
  const out: WireMessage[] = [];
  const pendingCalls = new Set<string>();
  let repaired = false;
  const finishToolResults = () => {
    for (const id of pendingCalls) {
      out.push({
        role: "tool",
        tool_call_id: id,
        content: "Error: The tool result was not saved before the session was interrupted. The tool may have taken effect. Check the current state before retrying.",
      });
      repaired = true;
    }
    pendingCalls.clear();
  };

  for (const raw of messages) {
    if (!hasWireMessageRole(raw)) {
      repaired = true;
      continue;
    }
    let msg: WireMessage = raw;
    const invalidKeys: Array<Exclude<keyof WireMessage, "role" | "content">> = [];
    if (msg.origin !== undefined && msg.origin !== "tool") invalidKeys.push("origin");
    if (msg.activeTurnSummary !== undefined && (msg.activeTurnSummary !== true || msg.role !== "assistant")) invalidKeys.push("activeTurnSummary");
    if (msg.instructionUpdate !== undefined && msg.instructionUpdate !== true) invalidKeys.push("instructionUpdate");
    if (msg.loadedInstructionPaths !== undefined &&
        (!Array.isArray(msg.loadedInstructionPaths) || !msg.loadedInstructionPaths.every((entry) => typeof entry === "string"))) {
      invalidKeys.push("loadedInstructionPaths");
    }
    if (msg.removedInstructionPaths !== undefined &&
        (!Array.isArray(msg.removedInstructionPaths) || !msg.removedInstructionPaths.every((entry) => typeof entry === "string"))) {
      invalidKeys.push("removedInstructionPaths");
    }
    if (msg.discoveredSkillPaths !== undefined &&
        (!Array.isArray(msg.discoveredSkillPaths) || !msg.discoveredSkillPaths.every((entry) => typeof entry === "string"))) {
      invalidKeys.push("discoveredSkillPaths");
    }
    if (msg.skillOutputLength !== undefined && (!Number.isSafeInteger(msg.skillOutputLength) || msg.skillOutputLength < 0)) {
      invalidKeys.push("skillOutputLength");
    }
    if (msg.reasoning_items !== undefined && !Array.isArray(msg.reasoning_items)) invalidKeys.push("reasoning_items");
    if (msg.role !== "assistant" && msg.chatContinuation !== undefined) invalidKeys.push("chatContinuation");
    if (msg.role !== "assistant" && msg.tool_calls !== undefined) invalidKeys.push("tool_calls");
    if (msg.role !== "tool" && msg.tool_call_id !== undefined) invalidKeys.push("tool_call_id");
    if (invalidKeys.length > 0) {
      msg = { ...msg };
      for (const key of invalidKeys) delete msg[key];
      repaired = true;
    }

    if (msg.role === "tool") {
      const callId = typeof msg.tool_call_id === "string" ? msg.tool_call_id.trim() : "";
      if (!pendingCalls.delete(callId)) {
        repaired = true;
        continue;
      }
      const content = msg.content;
      if (typeof content !== "string" || callId !== msg.tool_call_id) {
        msg = {
          ...msg,
          tool_call_id: callId,
          content: typeof content === "string" ? content : content === null ? "" : JSON.stringify(content) ?? "",
        };
        repaired = true;
      }
      out.push(msg);
      continue;
    }

    if (msg.content !== null && typeof msg.content !== "string" && !Array.isArray(msg.content)) {
      msg = { ...msg, content: msg.role === "user" || msg.role === "system" ? "" : null };
      repaired = true;
    } else if (Array.isArray(msg.content)) {
      const parts = msg.content.filter((part) => isPlainRecord(part) &&
        (part.type === "text" ? typeof part.text === "string" :
          (part.type === "image" || part.type === "audio" || part.type === "file") && typeof part.data === "string" &&
          typeof part.mimeType === "string" && (part.type !== "audio" || part.uri === undefined || typeof part.uri === "string") &&
          (part.type !== "file" || (typeof part.uri === "string" && typeof part.filename === "string"))));
      if (parts.length !== msg.content.length) {
        msg = { ...msg, content: parts };
        repaired = true;
      }
    }

    if (msg.role === "assistant") {
      const rawCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      const validCalls: NonNullable<WireMessage["tool_calls"]> = [];
      const seenCallIds = new Set<string>();
      let callsChanged = msg.tool_calls !== undefined && !Array.isArray(msg.tool_calls);

      for (const tc of rawCalls) {
        const id = typeof tc?.id === "string" ? tc.id.trim() : "";
        const name = typeof tc?.function?.name === "string" ? tc.function.name.trim() : "";
        if (id.length === 0 || name.length === 0 || seenCallIds.has(id)) {
          callsChanged = true;
          continue;
        }
        seenCallIds.add(id);
        const rawArgs = typeof tc.function.arguments === "string" ? tc.function.arguments : "";
        const argsValid = isValidJsonObjectString(rawArgs);
        if (!argsValid || id !== tc.id || name !== tc.function.name || tc.type !== "function") {
          callsChanged = true;
          validCalls.push({
            id,
            type: "function",
            ...(typeof tc.googleThoughtSignature === "string" ? { googleThoughtSignature: tc.googleThoughtSignature } : {}),
            function: {
              name,
              arguments: argsValid ? rawArgs : "{}",
            },
          });
        } else {
          validCalls.push(tc);
        }
      }

      const hasReasoning = msg.chatContinuation !== undefined || (Array.isArray(msg.reasoning_items) && msg.reasoning_items.length > 0);
      const hasContent = hasVisibleWireContent(msg.content);

      if (validCalls.length === 0 && !hasContent && !hasReasoning) {
        repaired = true;
        continue;
      }

      if (callsChanged) {
        repaired = true;
        msg = { ...msg };
        if (validCalls.length > 0) msg.tool_calls = validCalls;
        else delete msg.tool_calls;
      }
    }

  finishToolResults();
    out.push(msg);
    for (const call of msg.tool_calls ?? []) pendingCalls.add(call.id);
  }
  finishToolResults();

  return { messages: out, repaired };
}

export function attachTrailingLiveStateFallback(
  messages: readonly WireMessage[],
  liveState: string,
): WireMessage[] {
  const block = `[System note]\n${liveState}`;
  const last = messages.at(-1);
  if (last !== undefined && last.role === "user") {
    const copy = messages.slice(0, -1);
    if (typeof last.content === "string") {
      const nextContent = last.content.length > 0 ? `${last.content}\n\n${block}` : block;
      copy.push({ ...last, content: nextContent });
    } else if (Array.isArray(last.content)) {
      copy.push({
        ...last,
        content: [...last.content, { type: "text", text: `\n\n${block}` }],
      });
    } else {
      copy.push({ ...last, content: block });
    }
    return copy;
  }
  return [...messages, { role: "user", content: block }];
}
