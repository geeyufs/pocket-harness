import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import { abortError, isAbortError, throwIfAborted } from "./abort.js";
import { modelSupportsImages } from "./providerProfile.js";
import { APP_TITLE } from "./version.js";
import { STARTUP_CATALOG_GRACE_MS, type CatalogLookup, type CatalogModel } from "./catalog.js";
import {
  resolveCompactionCandidates,
  resolveCompactionEffort,
  supportedEffortsForModel,
} from "./compaction.js";
import {
  configIssues,
  isNoConfigEnv,
  loadConfig,
  parseReasoningEffort,
  shouldUseResponsesChaining,
  type HarnessConfig,
  type ReasoningEffort,
} from "./config.js";
import {
  COMPACTION_SYSTEM_PROMPT,
  DEFAULT_ARCHIVED_MESSAGE_LIMIT,
  PRUNE_MIN_SAVING_TOKENS,
  PRUNE_PROTECT_TOKENS,
  archiveMessagesForStorage,
  buildCompactionUserMessage,
  collectGroundingFacts,
  compactionThreshold,
  countUserTurns,
  effectiveContextWindow,
  estimateMessageTokens,
  estimateRequestTokens,
  estimateTokens,
  formatPostCompactionLiveState,
  resolveCompactionReserve,
  resolveKeepRecentTokens,
  resolvePrecomputeTrigger,
  resolveSummaryMaxTokens,
  selectCompactionTranscript,
  splitCompletedHistory,
  trimArchivedMessages,
  wireContentText,
  withConversationSummary,
  type CompactionMetadata,
  type CompactionSkillSummary,
  type CompactionTrigger,
  type ConversationSummaryContext,
  type LoadedSkillRef,
} from "./context.js";
import {
  discoverCommands,
  discoverExtensionSources,
  expandCustomCommand,
  hookMatchesTool,
  isWorkspaceTrustedForExtensions,
  loadHookDefinitionsFromFiles,
  loadPluginsFromFiles,
  loadSkillsByPaths,
  type CachedSkillFile,
  type HookDefinition,
  type HookResult,
  type PluginTool,
  type SkillInfo,
} from "./extensibility.js";
import {
  LlmError,
  addTokenUsage,
  extractMaxOutputLimit,
  formatModelUsageLog,
  hasVisibleWireContent,
  isContextOverflowError,
  isExplicitPreviousResponseIdError,
  isExplicitPromptCacheKeyRejectionError,
  isExplicitReasoningIncludeRejectionError,
  isExplicitTrailingSystemRejectionError,
  isPreviousResponseIdError,
  isPromptCacheKeyRejectionError,
  isReasoningIncludeRejectionError,
  isModelUnavailableError,
  isOutputLimitError,
  isTrailingSystemRejectionError,
  sentRequestModel,
  streamChatCompletion,
  toTokenUsage,
  toolCallsToWire,
  type LlmResult,
  type LlmToolCall,
} from "./llm.js";
import { limitToolName, sanitizeToolName, uniqueModelToolName } from "./mcp.js";
import { writeSessionsLog, writeTokenLog } from "./debugLog.js";
import { applyEfficientModeToPrompt, buildSystemPrompt, discoverNestedInstructions, instructionPathKey } from "./prompt.js";
import { SessionAttachmentLimitError, SessionNotFoundError, SessionStore, type CacheUsage, type PersistedSubagentState, type SessionSummary, type StoredCursor, type StoredSession, type TranscriptEntry } from "./sessionStore.js";
import {
  MAX_ACP_TEXT_CHARS,
  MAX_MODEL_OUTPUT_CHARS,
  ShellJobManager,
  TOOL_DEFINITIONS,
  describeToolCall,
  executeTool,
  prepareEdit,
  prepareTurnFileTool,
  PartialRollbackError,
  parseAskUserArgs,
  parseToolArguments,
  runHookCommand,
  toolKindForName,
  toolResultForAcp,
  truncateMiddle,
  type ForegroundCancelResult,
} from "./tools.js";
import { TurnFileRecorder } from "./turnFiles.js";
import type {
  AgentEvent,
  AgentHost,
  ClientSystemPrompt,
  ElicitationRequest,
  McpToolBinding,
  PermissionOutcome,
  PermissionRequest,
  PlanItem,
  PromptContent,
  StopReason,
  TokenUsage,
  ToolContent,
  ToolDefinition,
  ToolDescriptor,
  WireContent,
  WireContentPart,
  WireImage,
  WireMessage,
} from "./types.js";
import { Workspace } from "./workspace.js";

export class HarnessError extends Error {
  override readonly name = "HarnessError";
}

class CancelledWithOutputError extends Error {
  override readonly name = "CancelledWithOutputError";
  constructor(readonly output: string) {
    super("Cancelled");
  }
}

class MediaCompactionError extends Error {
  override readonly name = "MediaCompactionError";
  constructor(error: unknown) {
    super(errorMessage(error), { cause: error });
  }
}

const MAX_COMPACTION_OUTPUT_RETRIES = 2;
const MAX_AUTOMATIC_COMPACTION_FAILURES = 2;
const MAX_ACTIVE_COMPACTION_INPUT_TOKENS = 32_768;
const MAX_ACTIVE_COMPACTION_OUTPUT_TOKENS = 8_192;
const ACTIVE_TURN_COMPACTION_INSTRUCTIONS = [
  "Summarize completed work inside the current turn. The original user request and the most recent work remain in the conversation.",
  "Carry forward relevant facts from the previous summary. Preserve verified values, units, decision precedence, corrections, failures, and source paths or commands needed to resume.",
  "Preserve relevant facts from transient tool output that cannot be recovered by rereading a file. Distinguish current decisions from superseded or unverified ones.",
].join(" ");
const LIVE_OUTPUT_CHARS = 8_000;
/** Far above what a command normally prints between two updates; bounds one that floods its output. */
const LIVE_OUTPUT_DELTA_CHARS = 64_000;
const LIVE_OUTPUT_INTERVAL_MS = 100;
const STREAM_CHECKPOINT_INTERVAL_MS = 750;
const MIN_COMPACTION_OUTPUT_TOKENS = 64;

function sliceTailChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  return text.slice(start);
}

export interface PrecomputedCompaction {
  messages: WireMessage[];
  historySummary: string | undefined;
  summary: string;
}

interface PrecomputeInFlight {
  messages: WireMessage[];
  historySummary: string | undefined;
  controller: AbortController;
  promise: Promise<string | undefined>;
  waiters: number;
}

interface AutomaticCompactionAttempt {
  messages: readonly WireMessage[];
  historySummary: string | undefined;
  model: string;
  effort: ReasoningEffort | "default";
  config: HarnessConfig;
  failures: number;
  mediaFailure?: MediaCompactionError;
}

export interface SessionCheckpoint {
  messages: WireMessage[];
  archivedMessages: WireMessage[];
  transcript: TranscriptEntry[];
  historySummary?: string;
  lastCompaction?: CompactionMetadata;
  contextUsedTokens?: number;
  providerPromptTokens?: number;
  providerPromptMessageCount?: number;
  tokenEstimateRatio?: number;
  title?: string;
  todos?: PlanItem[];
  loadedSkills?: LoadedSkillRef[];
  discoveredSkills?: SkillInfo[];
}

interface HookOutcome {
  denied: boolean;
  reason?: string;
  output: string;
}

type ToolAttachment = WireImage | Extract<WireContentPart, { type: "file" }>;

function attachmentPart(item: ToolAttachment): WireContentPart {
  return "type" in item && item.type === "file" ? item : { type: "image", data: item.data, mimeType: item.mimeType };
}

const PLAN_TOOLS = new Set([
  "read_file", "list_dir", "search_files", "glob", "inspect_git", "diff_turn", "web_search", "web_fetch", "ask_user",
  "job_list", "job_output", "shell_output", "subagent_list", "subagent_status", "skill",
]);

interface ToolCallMetadata {
  success?: boolean;
  instructionTargets?: string[];
  loadedInstructionPaths?: string[];
  skillOutputLength?: number;
  beforeEdit?: (descriptor: ToolDescriptor) => { text: string; paths: string[] };
  turnFiles?: TurnFileRecorder;
}

interface ToolCallOutcome {
  output: string;
  images: ToolAttachment[];
  cancelled: boolean;
  instructionTargets?: string[];
  loadedInstructionPaths?: string[];
  skillOutputLength?: number;
}

function toolOutcomeMessage(call: LlmToolCall, outcome: ToolCallOutcome): WireMessage {
  return {
    role: "tool",
    tool_call_id: call.id,
    content: outcome.output,
    ...(outcome.loadedInstructionPaths === undefined ? {} : { loadedInstructionPaths: outcome.loadedInstructionPaths }),
    ...(outcome.skillOutputLength === undefined ? {} : { skillOutputLength: outcome.skillOutputLength }),
  };
}

function isPrunedToolOutput(content: string): boolean {
  return (
    content.startsWith("[Earlier tool output omitted") ||
    content.startsWith("[Tool output omitted")
  );
}

function isCompactionSizeFailure(error: unknown): boolean {
  return (error instanceof LlmError && (error.code === "compaction_summary_truncated" ||
    error.code === "compaction_transcript_unavailable")) ||
    isContextOverflowError(error) || isOutputLimitError(error);
}

export interface AgentSession {
  id: string;
  cwd: string;
  additionalDirectories: string[];
  workspace: Workspace;
  systemPrompt: string;
  instructionPaths?: string[];
  createdAt: string;
  updatedAt: string;
  title?: string;
  archived?: boolean;
  clientSystemPrompt?: ClientSystemPrompt;
  model: string;
  reasoningEffort: ReasoningEffort | "default";
  fullAccess?: boolean;
  planMode?: boolean;
  waitForTurnWork?: boolean;
  efficientMode?: boolean;
  efficientModeInjected?: boolean;
  contextWindow?: number;
  maxOutputTokens?: number;
  supportsImages?: boolean;
  supportedEfforts?: readonly ReasoningEffort[];
  compactionOutputCap?: { model: string; tokens: number };
  historySummary?: string;
  lastCompaction?: CompactionMetadata;
  contextUsedTokens?: number;
  providerPromptTokens?: number;
  providerPromptMessageCount?: number;
  tokenEstimateRatio?: number;
  precomputedCompaction?: PrecomputedCompaction;
  precomputeInFlight?: PrecomputeInFlight;
  automaticCompactionAttempts?: Map<number, AutomaticCompactionAttempt>;
  messages: WireMessage[];
  archivedMessages: WireMessage[];
  transcript: TranscriptEntry[];
  mcpTools: McpToolBinding[];
  shellJobs: ShellJobManager;
  todos?: PlanItem[];
  loadedSkills?: LoadedSkillRef[];
  discoveredSkills?: SkillInfo[];
  parentSessionId?: string;
  subagentParentSessionId?: string;
  subagentState?: PersistedSubagentState;
  childSessionIds?: string[];
  cursors?: StoredCursor[];
  activeSubagents?: Set<AgentSession>;
  subagents?: Map<string, ManagedSubagent>;
  loadingSubagents?: Map<string, Promise<ManagedSubagent | undefined>>;
  imageReserveChain?: Promise<void>;
  storedSubagentsLoaded?: boolean;
  storedSubagentSummaries?: Map<string, SessionSummary>;
  undoneSubagentIds?: Set<string>;
  backgroundWorkCancelled?: boolean;
  disabledTools?: string[];
  undoStack?: SessionCheckpoint[];
  redoStack?: SessionCheckpoint[];
  hooks?: HookDefinition[];
  loadedPluginTools?: PluginTool[];
  pluginTools?: McpToolBinding[];
  extensionsLoaded?: boolean;
  sessionStartRan?: boolean;
  providerResponseState?: {
    responseId: string;
    nextInputIndex: number;
    lastSentLiveState?: string;
  };
  trailingSystemDisabled?: boolean;
  promptCacheKeyDisabled?: boolean;
  reasoningIncludeDisabled?: boolean;
  responsesChainingDisabled?: boolean;
  fullAccessToggledMidSession?: boolean;
  lastCacheUsage?: CacheUsage;
  tokenUsage?: TokenUsage;
  activePrompts?: number;
  pendingTokenUsagePersist?: boolean;
  isBackgroundSubagent?: boolean;
  config?: HarnessConfig;
  configGeneration?: number;
  deleted?: boolean;
}

function beginCompactionTransaction(session: AgentSession, host: AgentHost, options: { manual?: boolean } = {}): {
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
    messages: [...session.messages],
    archivedMessages: [...session.archivedMessages],
    historySummary: session.historySummary,
    contextUsedTokens: session.contextUsedTokens,
    lastCompaction: session.lastCompaction === undefined ? undefined : { ...session.lastCompaction },
    providerPromptTokens: session.providerPromptTokens,
    providerPromptMessageCount: session.providerPromptMessageCount,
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
      session.messages = original.messages;
      session.archivedMessages = original.archivedMessages;
      session.historySummary = original.historySummary;
      session.lastCompaction = original.lastCompaction;
      if (session.model === original.model) {
        session.contextUsedTokens = original.contextUsedTokens;
        session.providerPromptTokens = original.providerPromptTokens;
        session.providerPromptMessageCount = original.providerPromptMessageCount;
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

const SUBAGENT_TOOL_NAMES = [
  "subagent",
  "subagent_status",
  "subagent_wait",
  "subagent_send",
  "subagent_cancel",
  "subagent_list",
] as const;
const SUBAGENT_TOOL_NAME_SET = new Set<string>(SUBAGENT_TOOL_NAMES);

export type SubagentRunStatus = "running" | "completed" | "failed" | "cancelled";

export interface ManagedSubagent {
  id: string;
  title: string;
  session: AgentSession;
  status: SubagentRunStatus;
  startedAt: string;
  finishedAt?: string;
  stopReason?: StopReason | "error";
  result?: string;
  error?: string;
  turnCount: number;
  background: boolean;
  cancelRequested: boolean;
  unread: boolean;
  stepCount: number;
  runTranscriptStart: number;
  activeTool?: string;
  lastTool?: string;
  reloadedFromRunning?: boolean;
  runId: number;
  controller?: AbortController;
  runPromise?: Promise<void>;
  waiters: Set<() => void>;
}

function expandDisabledTools(disabledTools: readonly string[] | undefined): string[] | undefined {
  if (disabledTools === undefined || disabledTools.length === 0) return undefined;
  const expanded = new Set(disabledTools);
  if (expanded.has("subagent")) {
    for (const name of SUBAGENT_TOOL_NAMES) expanded.add(name);
  }
  return [...expanded];
}

const PARALLEL_READ_BUILTIN_TOOLS = new Set([
  "diff_turn",
  "read_file",
  "list_dir",
  "glob",
  "search_files",
  "inspect_git",
  "web_fetch",
  "web_search",
  "job_list",
  "job_output",
  "shell_output",
  "subagent_list",
  "subagent_status",
  "skill",
]);
const PARALLEL_EDIT_BUILTIN_TOOLS = new Set([
  "write_file",
  "edit_file",
  "edit_batch",
  "apply_patch",
]);
const FILE_OPERATION_TOOLS = new Set(["delete_file", "move_file", "copy_file"]);
const MAX_PARALLEL_TOOL_CALLS = 8;
const READ_TOOL_CHECKPOINT_WINDOW_MS = 20;
const MAX_UNREAD_NOTICE_SUBAGENTS = 20;
// Checkpoints kept per conversation for rewind, fork, and undo; older cursor files are deleted.
const MAX_CHECKPOINTS = 50;
const TOOL_IMAGE_QUOTA_OMISSION = "[Some tool images were omitted because the session attachment limit was reached.]";

type ToolBatchKind = "read" | "edit" | "subagent" | "sequential";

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
  return base === "agents.md" || base === "agents.override.md";
}

function editPathsOverlap(existing: ReadonlySet<string>, next: readonly string[]): boolean {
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

function toolBatchInfo(
  session: AgentSession,
  call: LlmToolCall,
  bindings?: readonly McpToolBinding[],
): { kind: ToolBatchKind; editPaths?: string[] } {
  if (hasMatchingToolHooks(session, call.name)) {
    return { kind: "sequential" };
  }
  if ((session.disabledTools ?? []).includes(call.name)) {
    return { kind: "sequential" };
  }
  if (
    call.name === "subagent" ||
    call.name === "subagent_send" ||
    call.name === "subagent_wait" ||
    call.name === "subagent_cancel"
  ) {
    return { kind: "subagent" };
  }
  if (PARALLEL_EDIT_BUILTIN_TOOLS.has(call.name)) {
    try {
      const args = parseToolArguments(call.arguments);
      const descriptor = describeToolCall(call.name, args, session.workspace);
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

function boundPluginRawOutput(rawOutput: unknown, fallbackText: string): unknown {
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

function newId(prefix: string): string {
  return `${prefix}_${NodeCrypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function emitModelUsage(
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

function transcriptEntry(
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

function toStoredSession(session: AgentSession): StoredSession {
  return {
    id: session.id,
    cwd: session.cwd,
    additionalDirectories: session.additionalDirectories,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    ...(session.title === undefined ? {} : { title: session.title }),
    ...(session.archived === undefined ? {} : { archived: session.archived }),
    ...(session.clientSystemPrompt === undefined
      ? {}
      : { clientSystemPrompt: session.clientSystemPrompt }),
    model: session.model,
    reasoningEffort: session.reasoningEffort === "off" ? "disabled" : session.reasoningEffort,
    ...(session.planMode ? { planMode: true } : {}),
    ...(session.fullAccess === undefined ? {} : { fullAccess: session.fullAccess }),
    ...(session.efficientMode === undefined ? {} : { efficientMode: session.efficientMode }),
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
    ...(session.tokenEstimateRatio === undefined ? {} : { tokenEstimateRatio: session.tokenEstimateRatio }),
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

function textUpdate(text: string): ToolContent[] {
  return [{ type: "content", content: { type: "text", text } }];
}

function stopReasonForFinish(finishReason: string | null): StopReason {
  if (finishReason === "length") return "max_tokens";
  if (finishReason === "content_filter") return "refusal";
  return "end_turn";
}

function userRequest(text: string): string {
  return /^\s*<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>\s*<user_request>([\s\S]*)<\/user_request>\s*$/u.exec(text)?.[1]?.trim() ?? text;
}

function titleFromPrompt(text: string): string | undefined {
  const firstLine = userRequest(text)
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine === undefined) return undefined;
  return firstLine.length <= 100 ? firstLine : `${firstLine.slice(0, 97)}...`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function samplingContentToWire(content: unknown): WireContent {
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
        parts.push({ type: "image", data: part.data, mimeType: part.mimeType });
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
    return [{ type: "image", data: content.data, mimeType: content.mimeType }];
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
    if (msg.loadedInstructionPaths !== undefined &&
        (!Array.isArray(msg.loadedInstructionPaths) || !msg.loadedInstructionPaths.every((entry) => typeof entry === "string"))) {
      invalidKeys.push("loadedInstructionPaths");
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

function attachTrailingLiveStateFallback(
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

export class HarnessCore {
  private readonly runningSubagentIds = new Map<string, Promise<void>>();
  private readonly failedActiveCompactions = new WeakMap<AgentSession, {
    request: WireMessage;
    first: WireMessage;
    previous: WireMessage | undefined;
    historySummary: string | undefined;
    config: HarnessConfig;
    model: string;
    effort: ReasoningEffort | "default";
  }>();
  private readonly turnSubagentsBySignal = new WeakMap<AbortSignal, Set<string>>();
  private readonly skillFileCache = new Map<string, CachedSkillFile>();
  private configUiServer: import("./configUi.js").ConfigUiServer | undefined;
  private configUiStarting: Promise<import("./configUi.js").ConfigUiServer | undefined> | undefined;
  private configUiGeneration = 0;
  private configReloadGeneration = 0;
  private configUiStartupWaiters = new Set<{ signal: AbortSignal | undefined }>();
  private readonly forceFullAccess: boolean;

  constructor(
    readonly config: HarnessConfig,
    readonly store: SessionStore,
    readonly catalog?: CatalogLookup,
    options?: { forceFullAccess?: boolean },
  ) {
    this.forceFullAccess = options?.forceFullAccess === true;
  }

  private performanceLogger(cfg: HarnessConfig): ((message: string) => void) | undefined {
    return cfg.sessionsLog ? (message) => writeSessionsLog(cfg.dataDir, message) : undefined;
  }

  async newSession(
    cwd: string,
    additionalDirectories: readonly string[] = [],
    clientSystemPrompt?: ClientSystemPrompt,
    options?: { disabledTools?: readonly string[]; fullAccess?: boolean; efficientMode?: boolean; subagentParentSessionId?: string; persist?: boolean; config?: HarnessConfig; configGeneration?: number },
  ): Promise<AgentSession> {
    const effectiveConfig = options?.config ?? this.config;
    const debug = this.performanceLogger(effectiveConfig);
    const started = performance.now();
    debug?.(`Performance: session setup started roots=${1 + additionalDirectories.length}`);
    const fullAccess = options?.fullAccess ?? (effectiveConfig.fullAccess === true);
    const efficientModeOverride = options?.efficientMode;
    const effectiveEfficientMode = efficientModeOverride ?? (effectiveConfig.efficientMode === true);
    const workspaceStarted = performance.now();
    const workspace = new Workspace(cwd, additionalDirectories, {
      allowOutsideRoots: fullAccess,
    });
    debug?.(`Performance: workspace setup duration_ms=${Math.round(performance.now() - workspaceStarted)}`);
    const now = new Date().toISOString();
    const disabledTools = expandDisabledTools(options?.disabledTools);
    let instructionPaths: string[] = [];
    let discoveredSkills: SkillInfo[] = [];
    const session: AgentSession = {
      id: newId("ph"),
      cwd: workspace.cwd,
      additionalDirectories: [...workspace.roots.slice(1)],
      workspace,
      systemPrompt: buildSystemPrompt(workspace, clientSystemPrompt, {
        ...(disabledTools === undefined ? {} : { disabledTools }),
        fullAccess,
        efficientMode: effectiveEfficientMode,
        debug,
        onInstructionPaths: (paths) => {
          instructionPaths = paths;
        },
        onSkills: (skills) => {
          discoveredSkills = skills;
        },
      }),
      instructionPaths,
      discoveredSkills,
      createdAt: now,
      updatedAt: now,
      ...(clientSystemPrompt === undefined ? {} : { clientSystemPrompt }),
      ...(disabledTools === undefined ? {} : { disabledTools }),
      ...(options?.subagentParentSessionId === undefined ? {} : { subagentParentSessionId: options.subagentParentSessionId }),
      model: effectiveConfig.model,
      reasoningEffort: effectiveConfig.reasoningEffort ?? "default",
      config: structuredClone(effectiveConfig),
      configGeneration: options?.configGeneration ?? this.configReloadGeneration,
      fullAccess,
      ...(efficientModeOverride === undefined ? {} : { efficientMode: efficientModeOverride }),
      efficientModeInjected: effectiveEfficientMode,
      ...(effectiveConfig.contextWindow === undefined
        ? {}
        : { contextWindow: effectiveConfig.contextWindow }),
      messages: [],
      archivedMessages: [],
      transcript: [],
      mcpTools: [],
      shellJobs: new ShellJobManager(),
      todos: [],
      loadedSkills: [],
      childSessionIds: [],
      cursors: [],
      undoStack: [],
      redoStack: [],
      hooks: [],
      pluginTools: [],
      extensionsLoaded: false,
      // A new session cannot have saved subagents yet, so there is nothing to look up.
      storedSubagentsLoaded: true,
      storedSubagentSummaries: new Map(),
    };
    if (options?.persist !== false) {
      const saveStarted = performance.now();
      let saveStatus = "failed";
      try {
        await this.store.saveAsync(toStoredSession(session));
        saveStatus = "completed";
      } finally {
        debug?.(`Performance: initial session save session=${session.id} status=${saveStatus} duration_ms=${Math.round(performance.now() - saveStarted)}`);
      }
    }
    debug?.(`Performance: session setup finished session=${session.id} duration_ms=${Math.round(performance.now() - started)}`);
    return session;
  }

  private hydrateLoadedSession(
    stored: StoredSession,
    cwd?: string,
    additionalDirectories?: readonly string[],
    clientSystemPrompt?: ClientSystemPrompt,
    options?: { config?: HarnessConfig; configGeneration?: number },
  ): AgentSession {
    const effectiveConfig = options?.config ?? this.config;
    const effectiveCwd = cwd ?? stored.cwd;
    const effectiveAdditional =
      additionalDirectories !== undefined
        ? additionalDirectories
        : stored.additionalDirectories;
    const fullAccess = stored.fullAccess ?? (effectiveConfig.fullAccess === true);
    const efficientModeOverride = stored.efficientMode;
    const effectiveEfficientMode = efficientModeOverride ?? (effectiveConfig.efficientMode === true);
    const workspace = new Workspace(effectiveCwd, effectiveAdditional, {
      allowOutsideRoots: fullAccess,
    });
    const effectiveSystemPrompt = clientSystemPrompt ?? stored.clientSystemPrompt;
    const archivedMessages = [...(stored.archivedMessages ?? [])];
    trimArchivedMessages(
      archivedMessages,
      Math.max(1, Math.floor(effectiveConfig.archivedMessageLimit ?? DEFAULT_ARCHIVED_MESSAGE_LIMIT)),
    );
    let instructionPaths: string[] = [];
    let discoveredSkills: SkillInfo[] = [];
    const session: AgentSession = {
      ...stored,
      cwd: workspace.cwd,
      additionalDirectories: [...workspace.roots.slice(1)],
      workspace,
      systemPrompt: buildSystemPrompt(workspace, effectiveSystemPrompt, {
        fullAccess,
        efficientMode: effectiveEfficientMode,
        debug: this.performanceLogger(effectiveConfig),
        onInstructionPaths: (paths) => {
          instructionPaths = paths;
        },
        onSkills: (skills) => {
          discoveredSkills = skills;
        },
      }),
      instructionPaths,
      discoveredSkills,
      ...(effectiveSystemPrompt === undefined
        ? { clientSystemPrompt: undefined }
        : { clientSystemPrompt: effectiveSystemPrompt }),
      model: stored.model ?? effectiveConfig.model,
      // An old "off" omitted the setting on the wire. Only newly saved "disabled" is explicit.
      reasoningEffort: stored.reasoningEffort === "default" || stored.reasoningEffort === "off"
        ? "default"
        : stored.reasoningEffort === "disabled"
          ? "off"
          : parseReasoningEffort(stored.reasoningEffort) ?? effectiveConfig.reasoningEffort ?? "default",
      config: structuredClone(effectiveConfig),
      configGeneration: options?.configGeneration ?? this.configReloadGeneration,
      fullAccess,
      planMode: stored.planMode === true,
      ...(efficientModeOverride === undefined ? { efficientMode: undefined } : { efficientMode: efficientModeOverride }),
      efficientModeInjected: effectiveEfficientMode,
      ...(effectiveConfig.contextWindow === undefined
        ? {}
        : { contextWindow: effectiveConfig.contextWindow }),
      ...(stored.tokenUsage === undefined ? {} : { tokenUsage: { ...stored.tokenUsage } }),
      messages: stored.messages,
      archivedMessages: [...archivedMessages],
      transcript: stored.transcript,
      mcpTools: [],
      shellJobs: new ShellJobManager(),
      todos: stored.todos ?? [],
      loadedSkills: stored.loadedSkills ?? [],
      childSessionIds: stored.childSessionIds ?? [],
      cursors: stored.cursors ?? [],
      undoStack: [],
      redoStack: [],
      hooks: [],
      pluginTools: [],
      extensionsLoaded: false,
      providerResponseState:
        stored.responsesChainingDisabled !== true &&
        stored.providerResponseId !== undefined &&
        stored.providerResponseNextInputIndex !== undefined
          ? {
              responseId: stored.providerResponseId,
              nextInputIndex: stored.providerResponseNextInputIndex,
            }
          : undefined,
      ...(stored.responsesChainingDisabled === true ? { responsesChainingDisabled: true } : {}),
      deleted: false,
    };
    this.repairSessionHistory(session);
    return session;
  }

  cancelForegroundCommand(session: AgentSession, commandId: string): ForegroundCancelResult {
    const direct = session.shellJobs.cancelForeground(commandId);
    if (direct.status !== "not_found") return direct;
    for (const subagent of session.subagents?.values() ?? []) {
      const nested = this.cancelForegroundCommand(subagent.session, commandId);
      if (nested.status !== "not_found") return nested;
    }
    return direct;
  }

  async loadSessionAsync(
    id: string,
    cwd?: string,
    additionalDirectories?: readonly string[],
    clientSystemPrompt?: ClientSystemPrompt,
    options?: { persist?: boolean; config?: HarnessConfig; configGeneration?: number },
  ): Promise<AgentSession> {
    if (options?.persist === false) {
      const stored = await this.store.loadAsync(id);
      return this.hydrateLoadedSession(stored, cwd, additionalDirectories, clientSystemPrompt, options);
    }
    let session!: AgentSession;
    await this.store.updateAsync(id, (stored) => {
      session = this.hydrateLoadedSession(stored, cwd, additionalDirectories, clientSystemPrompt, options);
      session.updatedAt = new Date().toISOString();
      const hydrated = toStoredSession(session);
      Object.assign(stored, hydrated);
      for (const key of ["providerResponseId", "providerResponseNextInputIndex", "providerPromptTokens", "providerPromptMessageCount"] as const) {
        if (hydrated[key] === undefined) delete stored[key];
      }
      session.pendingTokenUsagePersist = false;
      return true;
    });
    return session;
  }

  async forkSession(
    source: AgentSession,
    cwd?: string,
    additionalDirectories?: readonly string[],
    clientSystemPrompt?: ClientSystemPrompt,
    options?: { linkParent?: boolean; persist?: boolean },
  ): Promise<AgentSession> {
    const now = new Date().toISOString();
    const sourceCfg = this.configForSession(source);
    const fullAccess = source.fullAccess === true;
    const efficientModeOverride = source.efficientMode;
    const effectiveEfficientMode = efficientModeOverride ?? (sourceCfg.efficientMode === true);
    const workspace = new Workspace(
      cwd ?? source.cwd,
      additionalDirectories !== undefined
        ? additionalDirectories
        : source.additionalDirectories,
      { allowOutsideRoots: fullAccess },
    );
    const effectiveSystemPrompt = clientSystemPrompt ?? source.clientSystemPrompt;
    const forkedArchived = structuredClone(source.archivedMessages);
    trimArchivedMessages(forkedArchived, this.archivedMessageLimit(source));
    let instructionPaths: string[] = [];
    let discoveredSkills: SkillInfo[] = [];
    const session: AgentSession = {
      id: newId("ph"),
      cwd: workspace.cwd,
      additionalDirectories: [...workspace.roots.slice(1)],
      workspace,
      systemPrompt: buildSystemPrompt(workspace, effectiveSystemPrompt, {
        fullAccess,
        efficientMode: effectiveEfficientMode,
        debug: this.performanceLogger(this.configForSession(source)),
        onInstructionPaths: (paths) => {
          instructionPaths = paths;
        },
        onSkills: (skills) => {
          discoveredSkills = skills;
        },
      }),
      instructionPaths,
      discoveredSkills,
      ...(effectiveSystemPrompt === undefined
        ? {}
        : { clientSystemPrompt: effectiveSystemPrompt }),
      createdAt: now,
      updatedAt: now,
      ...(source.title === undefined ? {} : { title: source.title }),
      model: source.model,
      reasoningEffort: source.reasoningEffort,
      supportsImages: source.supportsImages,
      supportedEfforts: source.supportedEfforts,
      fullAccess,
      planMode: source.planMode === true,
      ...(efficientModeOverride === undefined ? {} : { efficientMode: efficientModeOverride }),
      efficientModeInjected: effectiveEfficientMode,
      ...(source.contextWindow === undefined ? {} : { contextWindow: source.contextWindow }),
      ...(source.maxOutputTokens === undefined
        ? {}
        : { maxOutputTokens: source.maxOutputTokens }),
      ...(source.historySummary === undefined
        ? {}
        : { historySummary: source.historySummary }),
      ...(source.lastCompaction === undefined
        ? {}
        : { lastCompaction: { ...source.lastCompaction } }),
      ...(source.contextUsedTokens === undefined
        ? {}
        : { contextUsedTokens: source.contextUsedTokens }),
      ...(source.providerPromptTokens === undefined
        ? {}
        : { providerPromptTokens: source.providerPromptTokens }),
      ...(source.providerPromptMessageCount === undefined
        ? {}
        : { providerPromptMessageCount: source.providerPromptMessageCount }),
      ...(source.tokenEstimateRatio === undefined
        ? {}
        : { tokenEstimateRatio: source.tokenEstimateRatio }),
      ...(source.lastCacheUsage === undefined ? {} : { lastCacheUsage: { ...source.lastCacheUsage } }),
      messages: structuredClone(source.messages),
      archivedMessages: forkedArchived,
      // Child session IDs are owned by the original session; do not reparent
      // historical child streams when a conversation is forked.
      transcript: structuredClone(source.transcript.filter((entry) => !entry.event?.type.startsWith("subagent_"))),
      mcpTools: [],
      shellJobs: new ShellJobManager(),
      todos: structuredClone(source.todos ?? []),
      loadedSkills: (source.loadedSkills ?? []).map((skill) => ({ ...skill })),
      parentSessionId: source.id,
      childSessionIds: [],
      cursors: [],
      undoStack: [],
      redoStack: [],
      hooks: [],
      pluginTools: [],
      extensionsLoaded: false,
      config: structuredClone(this.configForSession(source)),
      configGeneration: source.configGeneration ?? this.configReloadGeneration,
      storedSubagentsLoaded: true,
      storedSubagentSummaries: new Map(),
      deleted: false,
    };
    await this.store.copyShellOutputAsync(source.id, session.id);
    if (options?.persist !== false) {
      await this.store.saveAsync(toStoredSession(session));
    }
    if (options?.linkParent !== false) await this.linkForkAsync(source, session);
    return session;
  }

  async linkForkAsync(source: AgentSession, forked: AgentSession): Promise<void> {
    if (source.deleted === true) {
      throw new SessionNotFoundError(`Unknown session: ${source.id}`);
    }
    const previous = source.childSessionIds;
    source.childSessionIds = [...(previous ?? []), forked.id];
    try {
      await this.persistSessionAsync(source, undefined, { requireExisting: true });
    } catch (error) {
      source.childSessionIds = previous;
      throw error;
    }
  }

  async branchSessionAsync(source: AgentSession, title?: string): Promise<AgentSession> {
    const branch = await this.forkSession(source, undefined, undefined, undefined, {
      linkParent: false,
      persist: false,
    });
    const requested = title?.trim();
    if (requested !== undefined && requested.length > 0) {
      branch.title = requested.length <= 100 ? requested : `${requested.slice(0, 97)}...`;
    }
    await this.persistSessionAsync(branch);
    try {
      await this.linkForkAsync(source, branch);
    } catch (error) {
      await this.store.deleteAsync(branch.id).catch(() => {});
      throw error;
    }
    return branch;
  }

  async persistSessionAsync(
    session: AgentSession,
    host?: AgentHost,
    options?: { requireExisting?: boolean },
  ): Promise<void> {
    if (session.deleted === true) return;
    const tokenUsageAtStart = session.tokenUsage;
    try {
      session.updatedAt = new Date().toISOString();
      await this.store.saveAsync(toStoredSession(session), options);
      if (session.tokenUsage === tokenUsageAtStart) {
        session.pendingTokenUsagePersist = false;
      }
    } catch (error) {
      host?.debug?.(`Could not save session ${session.id}: ${errorMessage(error)}`);
      throw error;
    }
  }

  setSessionModel(session: AgentSession, model: string): void {
    if (session.model === model) return;
    session.model = model;
    session.supportsImages = undefined;
    session.supportedEfforts = undefined;
    session.compactionOutputCap = undefined;
    session.providerPromptTokens = undefined;
    session.providerPromptMessageCount = undefined;
    session.tokenEstimateRatio = undefined;
    session.providerResponseState = undefined;
    session.responsesChainingDisabled = false;
    session.reasoningIncludeDisabled = false;
    session.promptCacheKeyDisabled = false;
    this.resetPrecompute(session, true);
  }

  setSessionFullAccess(session: AgentSession, fullAccess: boolean): void {
    if (session.fullAccess === fullAccess && session.workspace.allowOutsideRoots === fullAccess) {
      return;
    }
    session.fullAccess = fullAccess;
    session.workspace.allowOutsideRoots = fullAccess;
    if (session.messages.length === 0) {
      session.fullAccessToggledMidSession = undefined;
      const effectiveEfficientMode = this.effectiveEfficientMode(session);
      session.systemPrompt = buildSystemPrompt(session.workspace, session.clientSystemPrompt, {
        ...(session.disabledTools === undefined ? {} : { disabledTools: session.disabledTools }),
        fullAccess,
        efficientMode: effectiveEfficientMode,
        debug: this.performanceLogger(this.configForSession(session)),
        onInstructionPaths: (paths) => {
          session.instructionPaths = paths;
        },
        onSkills: (skills) => {
          session.discoveredSkills = skills;
        },
      });
      session.efficientModeInjected = effectiveEfficientMode;
    } else {
      session.fullAccessToggledMidSession = true;
    }
    for (const child of session.activeSubagents ?? []) {
      this.setSessionFullAccess(child, fullAccess);
    }
    for (const entry of session.subagents?.values() ?? []) {
      this.setSessionFullAccess(entry.session, fullAccess);
    }
  }

  private configForSession(session: AgentSession): HarnessConfig {
    return session.config ?? this.config;
  }

  isLiveConfigSession(session: AgentSession): boolean {
    return (
      session.configGeneration === undefined ||
      session.configGeneration === this.configReloadGeneration
    );
  }

  reloadConfig(nextConfig?: HarnessConfig): void {
    const reloaded = nextConfig ?? loadConfig().config;
    const currentDataDir = this.config.dataDir;
    const mutable = this.config as unknown as Record<string, unknown>;
    for (const key of Object.keys(mutable)) {
      delete mutable[key];
    }
    Object.assign(this.config, reloaded, {
      dataDir: currentDataDir,
      ...(this.forceFullAccess ? { fullAccess: true } : {}),
    });
    this.configReloadGeneration += 1;
    this.catalog?.invalidate?.();
  }

  private effectiveEfficientMode(session: AgentSession): boolean {
    return session.efficientMode ?? (this.configForSession(session).efficientMode === true);
  }

  setSessionEfficientMode(session: AgentSession, efficientMode: boolean): void {
    const updated = applyEfficientModeToPrompt(
      session.systemPrompt,
      efficientMode,
      session.efficientModeInjected === true,
    );
    if (
      session.efficientMode === efficientMode &&
      session.systemPrompt === updated.systemPrompt &&
      session.efficientModeInjected === updated.injected
    ) {
      return;
    }
    session.efficientMode = efficientMode;
    session.systemPrompt = updated.systemPrompt;
    session.efficientModeInjected = updated.injected;
    for (const child of session.activeSubagents ?? []) {
      this.setSessionEfficientMode(child, efficientMode);
    }
    for (const entry of session.subagents?.values() ?? []) {
      this.setSessionEfficientMode(entry.session, efficientMode);
    }
  }

  async closeConfigUi(): Promise<void> {
    this.configUiGeneration += 1;
    const starting = this.configUiStarting;
    const existing = this.configUiServer;
    this.configUiStarting = undefined;
    this.configUiServer = undefined;
    this.configUiStartupWaiters.clear();
    const active = existing ?? (starting !== undefined ? await starting.catch(() => undefined) : undefined);
    if (active !== undefined) {
      await active.close();
    }
  }

  async handleConfigCommand(arg?: string, signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) return "";
    const normalized = (arg ?? "").trim().toLowerCase();
    if (normalized === "close" || normalized === "stop") {
      if (this.configUiServer === undefined && this.configUiStarting === undefined) {
        return `${APP_TITLE} settings helper is not running.`;
      }
      await this.closeConfigUi();
      return `Closed the ${APP_TITLE} settings helper.`;
    }
    const noOpen = normalized === "--no-open" || normalized === "no-open";
    if (normalized.length > 0 && !noOpen) {
      return "Usage: /config [--no-open|close]";
    }
    let handle = this.configUiServer;
    if (handle === undefined) {
      const waiter = { signal };
      this.configUiStartupWaiters.add(waiter);
      if (this.configUiStarting === undefined) {
        const generation = this.configUiGeneration;
        this.configUiStarting = (async () => {
          const { startConfigUiServer } = await import("./configUi.js");
          const started = await startConfigUiServer({
            open: false,
            allowSaveWhileRunning: true,
            onSaved: () => {
              this.reloadConfig();
            },
          });
          const hasLiveWaiter = [...this.configUiStartupWaiters].some((entry) => !entry.signal?.aborted);
          if (this.configUiGeneration !== generation || !hasLiveWaiter) {
            await started.close();
            return undefined;
          }
          this.configUiServer = started;
          void started.waitUntilClosed().then(() => {
            if (this.configUiServer === started) this.configUiServer = undefined;
          });
          return started;
        })().finally(() => {
          if (this.configUiGeneration === generation) {
            this.configUiStarting = undefined;
            this.configUiStartupWaiters.clear();
          }
        });
      }
      try {
        handle = await this.configUiStarting;
      } finally {
        this.configUiStartupWaiters.delete(waiter);
      }
    }
    if (signal?.aborted) return "";
    if (handle === undefined || this.configUiServer !== handle) {
      return `Closed the ${APP_TITLE} settings helper.`;
    }
    let opened = false;
    if (!noOpen) {
      const { openBrowser } = await import("./configUi.js");
      if (signal?.aborted) return "";
      if (this.configUiServer !== handle) {
        return `Closed the ${APP_TITLE} settings helper.`;
      }
      opened = openBrowser(handle.url);
    }
    return (
      `${APP_TITLE} settings helper running at ${handle.url}` +
      (noOpen
        ? ""
        : opened
          ? " (opened in your browser)."
          : " (open this URL in your browser).") +
      (isNoConfigEnv()
        ? " Saved changes will not apply in this run because clean-slate mode (--no-config / POCKET_HARNESS_NO_CONFIG) is active; restart normally to use them."
        : " Start a new thread after saving. Running sessions keep their current settings. Changing dataDir requires a restart.") +
      " Click 'Close helper' in the page or run /config close when finished."
    );
  }

  handleEfficientModeCommand(session: AgentSession, arg?: string): { changed: boolean; notice: string } {
    const normalized = (arg ?? "").trim().toLowerCase();
    const current = this.effectiveEfficientMode(session);
    if (normalized === "status") {
      return {
        changed: false,
        notice: `Efficient mode is currently ${current ? "enabled" : "disabled"}.`,
      };
    }
    let next: boolean;
    if (normalized.length === 0) {
      next = !current;
    } else if (normalized === "on" || normalized === "enable" || normalized === "true") {
      next = true;
    } else if (normalized === "off" || normalized === "disable" || normalized === "false") {
      next = false;
    } else {
      return {
        changed: false,
        notice: "Usage: /efficient-mode [on|off|status]",
      };
    }
    const previousOverride = session.efficientMode;
    this.setSessionEfficientMode(session, next);
    return {
      changed: previousOverride !== next,
      notice: `Efficient mode ${next ? "enabled" : "disabled"}.`,
    };
  }

  async prompt(
    session: AgentSession,
    prompt: PromptContent,
    host: AgentHost,
    signal: AbortSignal,
  ): Promise<StopReason> {
    session.activePrompts = (session.activePrompts ?? 0) + 1;
    const logCfg = this.configForSession(session);
    const started = logCfg.sessionsLog ? performance.now() : 0;
    let outcome: string = "failed";
    if (logCfg.sessionsLog) host.debug?.(`Performance: prompt started session=${session.id}`);
    try {
      const result = await this.runPrompt(session, prompt, host, signal);
      outcome = result;
      return result;
    } finally {
      session.activePrompts = Math.max(0, (session.activePrompts ?? 1) - 1);
      if (
        session.activePrompts === 0 &&
        session.pendingTokenUsagePersist === true &&
        session.deleted !== true
      ) {
        try {
          await this.persistSessionAsync(session, host);
        } catch {
          // Best-effort flush of deferred background usage.
        }
      }
      if (logCfg.sessionsLog) {
        host.debug?.(`Performance: prompt finished session=${session.id} status=${outcome} duration_ms=${Math.round(performance.now() - started)}`);
      }
    }
  }

  private async runPrompt(
    session: AgentSession,
    prompt: PromptContent,
    host: AgentHost,
    signal: AbortSignal,
  ): Promise<StopReason> {
    const originalUserText = prompt.text;
    let userText = originalUserText;
    const promptImages = prompt.images ?? [];
    const hasAttachments = promptImages.length > 0 || (prompt.parts ?? []).some((part) => part.type !== "text");
    const promptCancelled = () => signal.aborted || session.deleted === true;
    if (promptCancelled()) {
      return "cancelled";
    }
    if (!hasAttachments) {
      const configMatch = /^\/config(?:\s+([\s\S]*))?$/u.exec(userRequest(prompt.wrappedRequestText ?? userText).trim());
      if (configMatch !== null) {
        const notice = await this.handleConfigCommand(configMatch[1], signal);
        if (promptCancelled()) return "cancelled";
        await host.emit({ type: "message_delta", messageId: newId("msg"), text: notice });
        return "end_turn";
      }
    }
    const sessionCfg = this.configForSession(session);
    const issues = configIssues(sessionCfg, []);
    if (issues.length > 0) {
      throw new HarnessError(
        `Pocket Harness is not configured. ${issues.join(" ")} Enter /config in chat, save your settings, then start a new thread. You can also run "pocket-harness config" separately and restart the harness.`,
      );
    }
    if (userText.trim().length === 0 && !hasAttachments) {
      throw new HarnessError("Prompt is empty.");
    }
    const activeRequestConfig = this.sessionConfig(session);
    const activeModel = sentRequestModel(activeRequestConfig);
    const textOnly = modelSupportsImages(activeRequestConfig, activeModel) === false;
    if (textOnly && (promptImages.length > 0 || prompt.parts?.some((part) => part.type === "image"))) {
      throw new HarnessError(`Model "${activeModel}" does not support image input. Remove the image or choose a model that supports images.`);
    }
    this.repairSessionHistory(session);
    await this.store.assertAttachmentCapacityAsync(session.id, session, [
      ...(prompt.parts ?? []),
      ...promptImages.map((image) => ({ type: "image" as const, ...image })),
    ]);
    if (!hasAttachments) {
      const commandText = userText.trim();
      if (commandText === "/undo") {
        const previousCursors = (session.cursors ?? []).map((cursor) => cursor.id);
        const notice = await this.undoSession(session, { persist: false });
        const removedCursors = previousCursors.filter((id) => !session.cursors?.some((cursor) => cursor.id === id));
        await host.cursorsInvalidated?.(removedCursors);
        await host.emit({ type: "message_delta", messageId: newId("msg"), text: notice });
        await this.persistSessionAsync(session, host);
        for (const cursorId of removedCursors) {
          try { await this.store.deleteCursorAsync(session.id, cursorId); } catch { /* The persisted cursor list is authoritative. */ }
        }
        return "end_turn";
      }
      if (commandText === "/redo") {
        const previousCursors = (session.cursors ?? []).map((cursor) => cursor.id);
        const notice = await this.redoSession(session, { persist: false });
        const removedCursors = previousCursors.filter((id) => !session.cursors?.some((cursor) => cursor.id === id));
        await host.cursorsInvalidated?.(removedCursors);
        await host.emit({ type: "message_delta", messageId: newId("msg"), text: notice });
        await this.persistSessionAsync(session, host);
        for (const cursorId of removedCursors) {
          try { await this.store.deleteCursorAsync(session.id, cursorId); } catch { /* The persisted cursor list is authoritative. */ }
        }
        return "end_turn";
      }
      const branchMatch = /^\/branch(?:\s+([\s\S]*))?$/u.exec(commandText);
      if (branchMatch !== null) {
        const branch = await this.branchSessionAsync(session, branchMatch[1]?.trim());
        const notice = `Created branch session ${branch.id}${branch.title === undefined ? "" : ` (${branch.title})`}.`;
        await host.emit({ type: "message_delta", messageId: newId("msg"), text: notice });
        await this.persistSessionAsync(session, host);
        return "end_turn";
      }
      const efficientModeMatch = /^\/efficient-mode(?:\s+([\s\S]*))?$/u.exec(commandText);
      if (efficientModeMatch !== null) {
        const outcome = this.handleEfficientModeCommand(session, efficientModeMatch[1]);
        await host.emit({ type: "message_delta", messageId: newId("msg"), text: outcome.notice });
        await this.persistSessionAsync(session, host);
        return "end_turn";
      }
    }
    const compactCommand =
      !hasAttachments
        ? /^\/compact(?:\s+([\s\S]*))?$/u.exec(userText.trim())
        : null;
    if (compactCommand !== null) {
      await this.loadStoredSubagents(session);
      if (promptCancelled()) return "cancelled";
      return await this.handleManualCompact(
        session,
        host,
        signal,
        this.sessionConfig(session),
        this.sessionTools(session),
        compactCommand[1]?.trim(),
      );
    }

    await this.loadStoredSubagents(session);
    if (promptCancelled()) return "cancelled";

    try {
      if (!session.planMode) await this.ensureExtensionsLoaded(session, host, signal);
    } catch (error) {
      if (promptCancelled() || error instanceof CancelledWithOutputError) return "cancelled";
      throw error;
    }
    if (promptCancelled()) return "cancelled";
    // A command can replace one text block without changing which attachment
    // the surrounding text refers to. Do not flatten multipart prompts.
    const textPartCount = prompt.parts?.filter((part) => part.type === "text").length ?? 0;
    const customCommandMatch = textPartCount > 1
      ? null
      : /^\/([A-Za-z0-9_-]+)(?:\s+([\s\S]*))?$/u.exec(userText.trim());
    if (customCommandMatch !== null) {
      const commandName = customCommandMatch[1]!.toLowerCase();
      const command = discoverCommands(session.workspace.roots).find(
        (entry) => entry.name === commandName,
      );
      if (command !== undefined) {
        userText = expandCustomCommand(command, customCommandMatch[2] ?? "");
      }
    }
    const textBeforeHooks = userText;

    let promptHook: HookOutcome;
    try {
      promptHook = await this.runHooks(
        session,
        "userPromptSubmit",
        { prompt: userText },
        signal,
      );
    } catch (error) {
      if (promptCancelled()) return "cancelled";
      throw error;
    }
    if (promptCancelled()) return "cancelled";
    if (promptHook.denied) {
      const notice = `Prompt blocked by hook: ${promptHook.reason ?? "no reason given"}`;
      await host.emit({ type: "message_delta", messageId: newId("msg"), text: notice });
      await this.persistSessionAsync(session, host);
      return "end_turn";
    }
    if (promptHook.output.length > 0) {
      userText = `${userText}\n\nAdditional context from hooks:\n${promptHook.output}`;
    }

    const checkpoint = host.cursorCreated === undefined ? undefined : this.makeCheckpoint(session);
    // A cursor anchored after an assistant message must not skip over later
    // tool calls or other visible timeline entities in the same turn.
    let liveAnchorMessageId: string | undefined;
    if (checkpoint !== undefined) {
      for (let index = session.transcript.length - 1; index >= 0; index--) {
        const entry = session.transcript[index]!;
        if (entry.role === "assistant" && entry.text.length > 0) { liveAnchorMessageId = entry.id; break; }
        if (entry.event?.type === "message_delta") { liveAnchorMessageId = entry.event.messageId; break; }
        if (entry.event !== undefined && ["tool_call", "tool_call_update", "thought_delta", "compaction_started", "compaction_completed", "compaction_failed", "subagent_update", "subagent_event", "subagent_message"].includes(entry.event.type)) break;
      }
    }
    if (promptCancelled()) return "cancelled";
    this.pushUndoCheckpoint(session);
    if (session.title === undefined) {
      session.title = titleFromPrompt(prompt.wrappedRequestText ?? originalUserText);
    }
    let promptParts = prompt.parts;
    if (promptParts !== undefined) {
      if (textBeforeHooks !== originalUserText) {
        promptParts = promptParts.map((part) => part.type === "text" ? { type: "text", text: textBeforeHooks } : part);
      } else {
        promptParts = [...promptParts];
      }
      if (promptHook.output.length > 0) {
        promptParts.push({ type: "text", text: `Additional context from hooks:\n${promptHook.output}` });
      }
    }
    const effectiveParts: WireContentPart[] | undefined =
      promptParts !== undefined
        ? structuredClone(promptParts)
        : promptImages.length > 0
          ? [
              ...(userText.length > 0 ? [{ type: "text" as const, text: userText }] : []),
              ...promptImages.map((image) => ({
                type: "image" as const,
                data: image.data,
                mimeType: image.mimeType,
              })),
            ]
          : undefined;
    const userEntry = transcriptEntry("user", userText, effectiveParts);
    const turnFiles = new TurnFileRecorder(session.workspace, (id, text) => this.store.saveTurnFiles(session.id, id, text));
    if (textOnly && session.messages.some((message) =>
      Array.isArray(message.content) && message.content.some((part) => part.type === "image"))) {
      await host.emit({
        type: "message_delta",
        messageId: newId("msg"),
        text: `Earlier images will be omitted from requests to "${activeModel}" because it does not support image input.`,
      });
    }
    session.transcript.push(userEntry);
    session.messages.push({
      role: "user",
      content: effectiveParts !== undefined ? structuredClone(effectiveParts) : userText,
    });
    await this.deleteUndoneSubagents(session);
    if (promptCancelled()) {
      await this.persistSessionAsync(session, host);
      return "cancelled";
    }
    if (checkpoint !== undefined && host.cursorCreated !== undefined) {
      const cursor: StoredCursor = {
        id: newId("cur"), messageId: userEntry.id,
        ...(liveAnchorMessageId === undefined ? {} : { liveAnchorMessageId }),
      };
      await this.store.saveCursorAsync(session.id, cursor.id, checkpoint);
      const cursors = session.cursors ?? (session.cursors = []);
      cursors.push(cursor);
      const invalidated = cursors.length > MAX_CHECKPOINTS ? cursors.splice(0, cursors.length - MAX_CHECKPOINTS) : [];
      await this.persistSessionAsync(session, host);
      for (const old of invalidated) {
        try { await this.store.deleteCursorAsync(session.id, old.id); }
        catch (error) { host.debug?.(`Could not remove expired cursor ${old.id}: ${errorMessage(error)}`); }
      }
      await host.cursorCreated(cursor, invalidated.map((old) => old.id));
    } else {
      await this.persistSessionAsync(session, host);
      if (promptCancelled()) return "cancelled";
    }

    const priorJobs = session.waitForTurnWork ? new Set(session.shellJobs.list().map((job) => job.id)) : undefined;
    const turnSubagents = new Set<string>();
    this.turnSubagentsBySignal.set(signal, turnSubagents);
    const cancelledSubagents: string[] = [];
    const cancellationSaves: Promise<void>[] = [];
    let cancellationNotice: Promise<void> | undefined;
    let stopNotice: string | undefined;
    const emitStopNotice = async () => {
      const runningJobs = (session.shellJobs?.list() ?? []).filter((job) => job.status === "running");
      const parts: string[] = [];
      if (cancelledSubagents.length > 0) {
        parts.push(`Cancelled subagents started by this turn: ${cancelledSubagents.join(", ")}.`);
      }
      if (runningJobs.length > 0) {
        const jobList = runningJobs.map((job) => {
          const command = job.command.length > 80 ? `${job.command.slice(0, 77)}...` : job.command;
          const status = job.terminationUnconfirmed ? ", exit unconfirmed" : "";
          return `${job.id} (${command}${status})`;
        }).join(", ");
        parts.push(`Background shell jobs still running: ${jobList}.`);
      }
      if (parts.length > 0) {
        stopNotice = parts.join("\n");
        try {
          await host.emit({ type: "message_delta", messageId: newId("msg"), text: stopNotice });
        } catch {
          // The client may already have disconnected.
        }
      }
    };
    const stopTurnWork = () => {
      if (session.deleted === true || session.backgroundWorkCancelled === true) return;
      for (const subagentId of turnSubagents) {
        const entry = session.subagents?.get(subagentId);
        if (entry?.status !== "running") continue;
        entry.cancelRequested = true;
        entry.status = "cancelled";
        entry.stopReason = "cancelled";
        entry.finishedAt = new Date().toISOString();
        entry.controller?.abort();
        entry.controller = undefined;
        session.activeSubagents?.delete(entry.session);
        this.cancelBackgroundWork(entry.session);
        cancelledSubagents.push(`${entry.session.id} (${entry.title})`);
        this.resolveSubagentWaiters(entry);
        cancellationSaves.push(this.persistSubagentState(session, entry));
      }
      cancellationNotice ??= emitStopNotice();
    };
    signal.addEventListener("abort", stopTurnWork);
    if (signal.aborted) stopTurnWork();
    let stopReason: StopReason = "end_turn";
    let stepNumber = 0;

    try {
      while (true) {
        if (sessionCfg.maxSteps !== undefined && stepNumber >= sessionCfg.maxSteps) {
          const notice = `Stopped after reaching the configured max steps (${sessionCfg.maxSteps}). Send another message to continue.`;
          const noticeId = newId("msg");
          await host.emit({ type: "message_delta", messageId: noticeId, text: notice });
          session.transcript.push({ id: noticeId, role: "assistant", text: notice });
          session.messages.push({ role: "assistant", content: notice });
          stopReason = "max_turn_requests";
          break;
        }

        throwIfAborted(signal);
        const requestConfig = this.sessionConfig(session);
        const stepBindings = this.sessionBindings(session);
        const tools = this.sessionToolsFromBindings(session, stepBindings);
        const stepId = newId("msg");
        const thoughtId = newId("thought");
        let result: LlmResult | undefined;
        let overflowRecoveries = 0;
        let localRequestTokens = 0;
        let chainFallbackUsed = false;
        let chainFallbackWasGeneric = false;
        let reasoningIncludeFallbackUsed = false;
        let reasoningIncludeFallbackWasGeneric = false;
        let suppressReasoningInclude = false;
        let includeRetriedAfterOtherFallback = false;
        let promptCacheKeyFallbackUsed = false;
        let promptCacheKeyFallbackWasGeneric = false;
        let trailingSystemFallbackUsed = false;
        let committedLiveState: string | undefined;
        let partialReply: { messageIndex: number; transcriptIndex: number } | undefined;
        while (result === undefined) {
          this.repairSessionHistory(session);
          const preparationStarted = performance.now();
          await this.autoCompactIfNeeded(session, host, signal, requestConfig, tools);
          if (requestConfig.sessionsLog) host.debug?.(`Performance: context preparation session=${session.id} duration_ms=${Math.round(performance.now() - preparationStarted)}`);
          throwIfAborted(signal);
          const summaryCtx = this.summaryContext(session);
          localRequestTokens = this.localContextTokens(session, tools, summaryCtx);
          const useResponsesChain =
            shouldUseResponsesChaining(requestConfig) &&
            session.responsesChainingDisabled !== true &&
            session.providerResponseState !== undefined;
          const messagesForRequest = useResponsesChain
            ? session.messages.slice(session.providerResponseState!.nextInputIndex)
            : session.messages;
          const hasExplicitInclude = Object.hasOwn(requestConfig.extraBody ?? {}, "include");
          const sendAutoReasoningInclude =
            (requestConfig.apiStyle ?? "chat") === "responses" &&
            !hasExplicitInclude &&
            !suppressReasoningInclude &&
            session.reasoningIncludeDisabled !== true &&
            requestConfig.replayReasoningItems !== false;
          const hasExplicitPromptCacheKey = Object.hasOwn(requestConfig.extraBody ?? {}, "prompt_cache_key");
          const sendAutoPromptCacheKey =
            !hasExplicitPromptCacheKey &&
            !promptCacheKeyFallbackUsed &&
            session.promptCacheKeyDisabled !== true &&
            typeof requestConfig.sessionId === "string" &&
            requestConfig.sessionId.trim().length > 0;
          const baseCallConfig: HarnessConfig = useResponsesChain
            ? {
                ...requestConfig,
                previousResponseId: session.providerResponseState!.responseId,
              }
            : session.responsesChainingDisabled === true || chainFallbackUsed
              ? {
                  ...requestConfig,
                  responsesPreviousResponseId: false,
                }
              : requestConfig;
          const includeCallConfig: HarnessConfig =
            sendAutoReasoningInclude
              ? { ...baseCallConfig, includeEncryptedReasoning: true }
              : baseCallConfig;
          const modelCallConfig: HarnessConfig =
            sendAutoPromptCacheKey || hasExplicitPromptCacheKey
              ? includeCallConfig
              : { ...includeCallConfig, sendPromptCacheKey: false };
          const compactionLiveState = formatPostCompactionLiveState(session.historySummary, summaryCtx);
          const unreadNotices = [
            this.formatUnreadSubagentNotice(session, summaryCtx.subagents),
            this.formatUnreadJobNotice(summaryCtx.jobs),
          ].filter((entry): entry is string => entry !== undefined);
          const baseLiveState =
            compactionLiveState ?? (unreadNotices.length > 0 ? unreadNotices.join("\n\n") : undefined);
          const accessModeLiveState = this.formatAccessModeLiveState(session);
          const liveState =
            baseLiveState !== undefined && accessModeLiveState !== undefined
              ? `${baseLiveState}\n\n${accessModeLiveState}`
              : baseLiveState ?? accessModeLiveState;
          const previousLiveState = useResponsesChain
            ? session.providerResponseState?.lastSentLiveState
            : undefined;
          const needLiveState =
            liveState !== undefined && (!useResponsesChain || liveState !== previousLiveState);
          const sendTrailingLiveState =
            needLiveState && session.trailingSystemDisabled !== true;
          const attachLiveStateToTail =
            needLiveState && session.trailingSystemDisabled === true;
          const openingSystem = withConversationSummary(
            session.systemPrompt,
            session.historySummary,
            summaryCtx.compaction,
          );
          const requestMessages = attachLiveStateToTail
            ? attachTrailingLiveStateFallback(messagesForRequest, liveState)
            : messagesForRequest;
          const modelMessages: WireMessage[] = [
            { role: "system", content: openingSystem },
            ...requestMessages,
            ...(sendTrailingLiveState ? [{ role: "system" as const, content: liveState }] : []),
          ];
          let emittedOutput = false;
          let streamedText = "";
          let checkpointTimer: NodeJS.Timeout | undefined;
          let checkpointSave: Promise<void> | undefined;
          let checkpointDirty = false;
          const scheduleCheckpoint = () => {
            checkpointDirty = true;
            if (checkpointTimer !== undefined || checkpointSave !== undefined) return;
            checkpointTimer = setTimeout(() => {
              checkpointTimer = undefined;
              checkpointDirty = false;
              checkpointSave = this.persistSessionAsync(session, host).catch(() => {
                // The turn's final save still reports any persistent storage error.
              }).finally(() => {
                checkpointSave = undefined;
                if (checkpointDirty) scheduleCheckpoint();
              });
            }, STREAM_CHECKPOINT_INTERVAL_MS);
            checkpointTimer.unref();
          };
          const modelStarted = performance.now();
          let firstDeltaMs: number | undefined;
          if (requestConfig.sessionsLog) host.debug?.(`Performance: model started session=${session.id} step=${stepNumber + 1} model=${requestConfig.model}`);
          try {
            result = await streamChatCompletion(
              modelCallConfig,
              modelMessages,
              tools,
              signal,
              async (delta) => {
                if (delta.text.length > 0 && firstDeltaMs === undefined) firstDeltaMs = Math.round(performance.now() - modelStarted);
                if (delta.text.length > 0) emittedOutput = true;
                if (delta.type === "text") {
                  await host.emit({ type: "message_delta", messageId: stepId, text: delta.text });
                  if (delta.text.length > 0) {
                    streamedText += delta.text;
                    const firstText = partialReply === undefined;
                    const reply = partialReply ??= {
                      messageIndex: session.messages.length,
                      transcriptIndex: session.transcript.length,
                    };
                    if (firstText) session.providerResponseState = undefined;
                    session.messages[reply.messageIndex] = { role: "assistant", content: streamedText };
                    session.transcript[reply.transcriptIndex] = { id: stepId, role: "assistant", text: streamedText };
                    if (firstText) await this.persistSessionAsync(session, host);
                    else scheduleCheckpoint();
                  }
                } else {
                  await host.emit({ type: "thought_delta", messageId: thoughtId, text: delta.text });
                  if (delta.text.length > 0) scheduleCheckpoint();
                }
              },
            );
            committedLiveState =
              sendTrailingLiveState || attachLiveStateToTail ? liveState : previousLiveState;
            if (chainFallbackWasGeneric) {
              session.responsesChainingDisabled = true;
              session.providerResponseState = undefined;
            }
            if (reasoningIncludeFallbackWasGeneric) {
              session.reasoningIncludeDisabled = true;
            }
            if (promptCacheKeyFallbackWasGeneric) {
              session.promptCacheKeyDisabled = true;
            }
            if (requestConfig.sessionsLog) host.debug?.(`Performance: model finished session=${session.id} step=${stepNumber + 1} status=completed duration_ms=${Math.round(performance.now() - modelStarted)} first_text_ms=${firstDeltaMs ?? "none"} tool_calls=${result.toolCalls.length}`);
          } catch (error) {
            if (requestConfig.sessionsLog) host.debug?.(`Performance: model finished session=${session.id} step=${stepNumber + 1} status=${signal.aborted ? "cancelled" : "failed"} duration_ms=${Math.round(performance.now() - modelStarted)} first_text_ms=${firstDeltaMs ?? "none"}`);
            if (signal.aborted) throw error;
            if (!useResponsesChain) chainFallbackWasGeneric = false;
            if (!sendAutoReasoningInclude) {
              reasoningIncludeFallbackWasGeneric = false;
              suppressReasoningInclude = false;
            }
            if (!sendAutoPromptCacheKey) promptCacheKeyFallbackWasGeneric = false;
            if (
              useResponsesChain &&
              !chainFallbackUsed &&
              !emittedOutput &&
              isExplicitPreviousResponseIdError(error)
            ) {
              chainFallbackUsed = true;
              includeRetriedAfterOtherFallback = false;
              host.debug?.(
                `Responses previous_response_id was rejected; retrying with full history: ${errorMessage(error)}`,
              );
              session.providerResponseState = undefined;
              session.responsesChainingDisabled = true;
              await this.persistSessionAsync(session, host);
              continue;
            }
            if (
              sendAutoReasoningInclude &&
              !reasoningIncludeFallbackUsed &&
              !emittedOutput &&
              isExplicitReasoningIncludeRejectionError(error)
            ) {
              reasoningIncludeFallbackUsed = true;
              reasoningIncludeFallbackWasGeneric = false;
              session.reasoningIncludeDisabled = true;
              host.debug?.(
                `Provider rejected reasoning.encrypted_content include; retrying without it: ${errorMessage(error)}`,
              );
              continue;
            }
            if (
              sendAutoPromptCacheKey &&
              !promptCacheKeyFallbackUsed &&
              !emittedOutput &&
              isExplicitPromptCacheKeyRejectionError(error)
            ) {
              promptCacheKeyFallbackUsed = true;
              promptCacheKeyFallbackWasGeneric = false;
              includeRetriedAfterOtherFallback = false;
              session.promptCacheKeyDisabled = true;
              host.debug?.(
                `Provider rejected prompt_cache_key; retrying without it: ${errorMessage(error)}`,
              );
              continue;
            }
            if (
              sendTrailingLiveState &&
              !trailingSystemFallbackUsed &&
              !emittedOutput &&
              isExplicitTrailingSystemRejectionError(error)
            ) {
              trailingSystemFallbackUsed = true;
              includeRetriedAfterOtherFallback = false;
              session.trailingSystemDisabled = true;
              host.debug?.(
                `Provider rejected trailing system message; attaching live session state to the tail message instead: ${errorMessage(error)}`,
              );
              continue;
            }
            if (
              useResponsesChain &&
              !chainFallbackUsed &&
              !emittedOutput &&
              isPreviousResponseIdError(error)
            ) {
              chainFallbackUsed = true;
              chainFallbackWasGeneric = true;
              host.debug?.(
                `Responses request was rejected generically; retrying with full history: ${errorMessage(error)}`,
              );
              session.providerResponseState = undefined;
              await this.persistSessionAsync(session, host);
              continue;
            }
            if (
              sendAutoReasoningInclude &&
              !reasoningIncludeFallbackUsed &&
              !emittedOutput &&
              isReasoningIncludeRejectionError(error)
            ) {
              reasoningIncludeFallbackUsed = true;
              reasoningIncludeFallbackWasGeneric = true;
              suppressReasoningInclude = true;
              host.debug?.(
                `Provider rejected request generically while sending reasoning.encrypted_content include; retrying once without it: ${errorMessage(error)}`,
              );
              continue;
            }
            if (
              sendAutoPromptCacheKey &&
              !promptCacheKeyFallbackUsed &&
              !emittedOutput &&
              isPromptCacheKeyRejectionError(error)
            ) {
              promptCacheKeyFallbackUsed = true;
              promptCacheKeyFallbackWasGeneric = true;
              includeRetriedAfterOtherFallback = false;
              host.debug?.(
                `Provider rejected request generically while sending prompt_cache_key; retrying once without it: ${errorMessage(error)}`,
              );
              continue;
            }
            if (
              sendAutoReasoningInclude &&
              reasoningIncludeFallbackUsed &&
              (promptCacheKeyFallbackUsed || trailingSystemFallbackUsed || chainFallbackUsed) &&
              !includeRetriedAfterOtherFallback &&
              !emittedOutput &&
              isReasoningIncludeRejectionError(error)
            ) {
              includeRetriedAfterOtherFallback = true;
              reasoningIncludeFallbackWasGeneric = true;
              if (promptCacheKeyFallbackUsed && !trailingSystemFallbackUsed) {
                promptCacheKeyFallbackWasGeneric = true;
              }
              suppressReasoningInclude = true;
              host.debug?.(
                `Provider rejected request generically while sending reasoning.encrypted_content include after another fallback; retrying once without it: ${errorMessage(error)}`,
              );
              continue;
            }
            if (
              sendTrailingLiveState &&
              !trailingSystemFallbackUsed &&
              !emittedOutput &&
              isTrailingSystemRejectionError(error)
            ) {
              trailingSystemFallbackUsed = true;
              includeRetriedAfterOtherFallback = false;
              session.trailingSystemDisabled = true;
              host.debug?.(
                `Provider rejected request generically while sending trailing system message; attaching live session state to the tail message instead: ${errorMessage(error)}`,
              );
              continue;
            }
            if (partialReply !== undefined || overflowRecoveries >= 1 || !isContextOverflowError(error)) throw error;
            overflowRecoveries += 1;
            host.debug?.(
              `Model reported context overflow; forcing compaction and retrying once: ${errorMessage(error)}`,
            );
            this.clearProviderMeasurement(session);
            const policy = this.compactionSettings(session);
            const target = Math.max(256, Math.floor(policy.windowSize * 0.6));
            const reduced = await this.forceReduceContext(
              session,
              host,
              signal,
              requestConfig,
              tools,
              target,
            );
            if (!reduced) throw error;
          } finally {
            checkpointDirty = false;
            clearTimeout(checkpointTimer);
            await checkpointSave;
          }
        }
        stepNumber += 1;
        if (requestConfig.sessionsLog && result.usage !== undefined) {
          writeTokenLog(
            requestConfig.dataDir,
            formatModelUsageLog({
              sessionId: session.id,
              scope: session.subagentParentSessionId !== undefined ? "subagent" : "main",
              model: result.model ?? sentRequestModel(requestConfig),
              step: stepNumber,
              usage: result.usage,
            }),
          );
        }
        await emitModelUsage(host, session, result);
        throwIfAborted(signal);

        const refusalMissingFromContent =
          result.refusal !== undefined &&
          result.refusal.trim().length > 0 &&
          !result.content.includes(result.refusal);
        let assistantText = result.content;
        if (refusalMissingFromContent) {
          const suffix = result.content.length > 0 ? `\n\n${result.refusal}` : result.refusal!;
          assistantText = `${result.content}${suffix}`;
          if (result.refusalEmitted !== true) {
            await host.emit({ type: "message_delta", messageId: stepId, text: suffix });
          }
        }
        const incompleteToolCalls = result.toolCalls.length > 0 &&
          (result.finishReason === "length" || result.finishReason === "content_filter");
        const assistantMessage: WireMessage = {
          role: "assistant",
          content: assistantText.length > 0
            ? assistantText
            : incompleteToolCalls
              ? "[The model response stopped before its tool calls could be run.]"
              : null,
        };
        if (result.toolCalls.length > 0 && !incompleteToolCalls) {
          assistantMessage.tool_calls = toolCallsToWire(result.toolCalls);
        }
        if (!incompleteToolCalls && result.chatContinuation !== undefined) {
          assistantMessage.chatContinuation = result.chatContinuation;
        }
        if (!incompleteToolCalls && sessionCfg.replayReasoningItems !== false && Array.isArray(result.outputItems)) {
          const reasoningItems = result.outputItems.filter(
            (item) => isPlainRecord(item) && item.type === "reasoning",
          );
          if (reasoningItems.length > 0) assistantMessage.reasoning_items = reasoningItems;
        }
        if (partialReply === undefined) {
          session.messages.push(assistantMessage);
        } else {
          session.messages[partialReply.messageIndex] = assistantMessage;
          session.transcript.splice(partialReply.transcriptIndex, 1);
        }
        if (assistantText.trim().length > 0) {
          session.transcript.push({ id: stepId, role: "assistant", text: assistantText });
        }
        if ((requestConfig.apiStyle ?? "chat") === "responses") {
          if (
            !incompleteToolCalls &&
            !chainFallbackUsed &&
            shouldUseResponsesChaining(requestConfig) &&
            session.responsesChainingDisabled !== true &&
            typeof result.responseId === "string" &&
            result.responseId.length > 0
          ) {
            session.providerResponseState = {
              responseId: result.responseId,
              nextInputIndex: session.messages.length,
              ...(committedLiveState === undefined ? {} : { lastSentLiveState: committedLiveState }),
            };
          } else {
            session.providerResponseState = undefined;
          }
        }
        const providerPromptTokens = result.usage?.promptTokens;
        if (providerPromptTokens !== undefined) {
          if (localRequestTokens > 0) {
            const rawRatio = providerPromptTokens / localRequestTokens;
            if (Number.isFinite(rawRatio) && rawRatio > 0) {
              session.tokenEstimateRatio = Math.min(4, Math.max(0.25, rawRatio));
            }
          }
          session.providerPromptTokens = providerPromptTokens;
          session.providerPromptMessageCount = session.messages.length - 1;
        } else {
          session.providerPromptTokens = undefined;
          session.providerPromptMessageCount = undefined;
        }
        const cacheUsage: AgentSession["lastCacheUsage"] | undefined =
          result.usage === undefined
            ? undefined
            : (() => {
                const entry: NonNullable<AgentSession["lastCacheUsage"]> = {};
                if (result.usage!.cachedPromptTokens !== undefined) {
                  entry.cachedPromptTokens = result.usage!.cachedPromptTokens;
                }
                if (result.usage!.cacheCreationTokens !== undefined) {
                  entry.cacheCreationTokens = result.usage!.cacheCreationTokens;
                }
                if (result.usage!.promptCacheHitTokens !== undefined) {
                  entry.promptCacheHitTokens = result.usage!.promptCacheHitTokens;
                }
                if (result.usage!.promptCacheMissTokens !== undefined) {
                  entry.promptCacheMissTokens = result.usage!.promptCacheMissTokens;
                }
                return Object.keys(entry).length > 0 ? entry : undefined;
              })();
        if (cacheUsage !== undefined) {
          session.lastCacheUsage = cacheUsage;
        }
        await this.emitUsage(
          host,
          session,
          this.currentContextTokens(session, tools),
          cacheUsage,
        );
        if (!signal.aborted) {
          this.maybeSchedulePrecompute(session, host, requestConfig, tools);
        }

        if (result.toolCalls.length === 0 || incompleteToolCalls) {
          stopReason = stopReasonForFinish(result.finishReason);
          break;
        }

        await this.persistSessionAsync(session, host);
        const toolCalls = result.toolCalls;
        // Only suppress instructions that are still present in model-visible history.
        // A later access reloads them after compaction removes the original result.
        const seenInstructions = new Set((session.instructionPaths ?? []).map(instructionPathKey));
        for (const message of session.messages) {
          if (message.role !== "tool") continue;
          if (!Array.isArray(message.loadedInstructionPaths)) continue;
          for (const instruction of message.loadedInstructionPaths) {
            if (typeof instruction === "string") seenInstructions.add(instructionPathKey(instruction));
          }
        }
        const collectInstructions = (targets: readonly string[], includeTarget = false): { text: string; paths: string[] } => {
          const sections: string[] = [];
          const paths: string[] = [];
          const candidates: Array<{ path: string; text: string }> = [];
          const pending = new Set(seenInstructions);
          let remaining = 24_000;
          for (const target of targets) {
            for (const item of discoverNestedInstructions(session.workspace, target, true, includeTarget, pending)) {
              const key = instructionPathKey(item.path);
              if (pending.has(key)) continue;
              pending.add(key);
              candidates.push(item);
            }
          }
          for (const item of candidates) {
            const heading = `Instructions from ${item.path}:\n`;
            const available = remaining - heading.length - 2;
            if (item.text.length > available) continue;
            sections.push(`${heading}${item.text}`);
            remaining -= heading.length + item.text.length + 2;
            paths.push(item.path);
            seenInstructions.add(instructionPathKey(item.path));
          }
          // A single oversized instruction cannot fit in any future result; show a
          // bounded prefix rather than repeatedly deferring the same operation.
          if (sections.length === 0 && candidates.length > 0) {
            const item = candidates[0]!;
            const heading = `Instructions from ${item.path}:\n`;
            const note = "\n...(instructions truncated to fit the context budget)";
            const available = Math.max(0, remaining - heading.length - note.length - 2);
            sections.push(`${heading}${item.text.slice(0, available)}${note}`);
            paths.push(item.path);
            seenInstructions.add(instructionPathKey(item.path));
          }
          return { text: sections.join("\n\n"), paths };
        };
        let cancelledDuringTools = false;
        const returnedImages: Array<{ toolName: string; images: ToolAttachment[] }> = [];
        const imageMessage = (entries: Array<{ toolName: string; images: ToolAttachment[] }>): WireMessage | undefined => {
          const allImages = entries.flatMap((entry) => entry.images);
          if (allImages.length === 0) return undefined;
          const names = [...new Set(entries.map((entry) => entry.toolName))].join(", ");
          return { role: "user", origin: "tool", content: [
            { type: "text", text: allImages.some((item) => "type" in item && item.type === "file")
              ? `Attachments returned by tool ${names}` : `Images returned by tool ${names} (${allImages.length} image(s)):` },
            ...allImages.map(attachmentPart),
          ] };
        };
        const enrichedOutcomes = new WeakSet<ToolCallOutcome>();
        const enrichOutcome = (call: LlmToolCall, outcome: ToolCallOutcome) => {
          if (enrichedOutcomes.has(outcome)) return;
          enrichedOutcomes.add(outcome);
          if (!outcome.cancelled && outcome.instructionTargets !== undefined && ["read_file", "list_dir"].includes(call.name)) {
            try {
              const args = parseToolArguments(call.arguments);
              const target = typeof args.path === "string" ? args.path : ".";
              const guidance = collectInstructions([target, ...outcome.instructionTargets]);
              if (guidance.paths.length > 0) {
                const budget = Math.max(0, MAX_MODEL_OUTPUT_CHARS - guidance.text.length - 2);
                outcome.output = `${truncateMiddle(outcome.output, budget)}\n\n${guidance.text}`;
                outcome.loadedInstructionPaths = guidance.paths;
              }
            } catch (error) {
              host.debug?.(`Could not discover nested instructions: ${errorMessage(error)}`);
            }
          }
        };
        // Reserve images as parallel calls finish, before any of them can emit
        // or persist their results, so their combined size obeys the quota.
        const reservedToolImages: ToolAttachment[] = [];
        const batches: Array<{ kind: ToolBatchKind; calls: LlmToolCall[]; editPaths?: Set<string> }> = [];
        for (const call of toolCalls) {
          const info = toolBatchInfo(session, call, stepBindings);
          const previous = batches.at(-1);
          if (
            info.kind === "edit" &&
            previous?.kind === "edit" &&
            previous.editPaths !== undefined &&
            info.editPaths !== undefined &&
            !editPathsOverlap(previous.editPaths, info.editPaths)
          ) {
            previous.calls.push(call);
            for (const target of info.editPaths) previous.editPaths.add(target);
          } else if (
            info.kind !== "sequential" &&
            info.kind !== "edit" &&
            previous?.kind === info.kind
          ) {
            previous.calls.push(call);
          } else {
            batches.push({
              kind: info.kind,
              calls: [call],
              ...(info.editPaths === undefined ? {} : { editPaths: new Set(info.editPaths) }),
            });
          }
        }
        const executeOneToolCall = async (
          call: LlmToolCall,
          callSignal: AbortSignal,
        ): Promise<ToolCallOutcome> => {
          if (callSignal.aborted) {
            return {
              output: "Error: Cancelled by the user before this tool ran.",
              images: [],
              cancelled: true,
            };
          }
          const pendingImages: ToolAttachment[] = [];
          const toolStarted = performance.now();
          let toolOutcome = "returned";
          if (requestConfig.sessionsLog) host.debug?.(`Performance: tool started session=${session.id} tool=${call.name} call=${call.id}`);
          try {
            const toolMetadata: ToolCallMetadata = {
              beforeEdit: (descriptor) => collectInstructions((descriptor.locations ?? []).map((location) => location.path), true),
              turnFiles,
            };
            const output = await this.runToolCall(
              session,
              call,
              host,
              callSignal,
              pendingImages,
              reservedToolImages,
              stepBindings,
              toolMetadata,
            );
            return {
              output,
              images: pendingImages,
              cancelled: false,
              ...(toolMetadata.success ? { instructionTargets: toolMetadata.instructionTargets ?? [] } : {}),
              ...(toolMetadata.loadedInstructionPaths === undefined ? {} : { loadedInstructionPaths: toolMetadata.loadedInstructionPaths }),
              ...(toolMetadata.skillOutputLength === undefined ? {} : { skillOutputLength: toolMetadata.skillOutputLength }),
            };
          } catch (error) {
            toolOutcome = callSignal.aborted || error instanceof CancelledWithOutputError ? "cancelled" : "failed";
            if (error instanceof CancelledWithOutputError) {
              return { output: error.output, images: [], cancelled: true };
            }
            if (callSignal.aborted) {
              const detail =
                isAbortError(error) && error.message.length > 0 && error.message !== "Aborted"
                  ? ` ${error.message}`
                  : "";
              return {
                output: `Error: The user stopped the turn before a tool result was available.${detail} The tool may have taken effect. Check the current state before retrying.`,
                images: [],
                cancelled: true,
              };
            }
            return {
              output: `Error: ${errorMessage(error)}`,
              images: [],
              cancelled: false,
            };
          } finally {
            if (requestConfig.sessionsLog) host.debug?.(`Performance: tool finished session=${session.id} tool=${call.name} call=${call.id} status=${toolOutcome} duration_ms=${Math.round(performance.now() - toolStarted)}`);
          }
        };

        for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
          const batch = batches[batchIndex]!;
          if (signal.aborted) {
            for (let remainingBatch = batchIndex; remainingBatch < batches.length; remainingBatch++) {
              for (const skipped of batches[remainingBatch]!.calls) {
                session.messages.push({
                  role: "tool",
                  tool_call_id: skipped.id,
                  content: "Error: Cancelled by the user before this tool ran.",
                });
              }
            }
            cancelledDuringTools = true;
            break;
          }

          const batchMessageStart = session.messages.length;
          let outcomes: ToolCallOutcome[];
          if (batch.kind !== "sequential" && batch.calls.length > 1) {
            outcomes = new Array(batch.calls.length);
            const batchController = new AbortController();
            this.turnSubagentsBySignal.set(batchController.signal, turnSubagents);
            const onParentAbort = () => batchController.abort();
            if (signal.aborted) {
              batchController.abort();
            } else {
              signal.addEventListener("abort", onParentAbort, { once: true });
            }
            const savedSlots: number[] = [];
            let readCheckpointTimer: NodeJS.Timeout | undefined;
            let readCheckpointSave: Promise<void> | undefined;
            let readCheckpointFailure: { error: unknown } | undefined;
            let readCheckpointDue: number | undefined;
            let workersFinished = false;
            const scheduleReadCheckpoint = () => {
              if (workersFinished || readCheckpointFailure !== undefined ||
                  readCheckpointTimer !== undefined || readCheckpointSave !== undefined ||
                  readCheckpointDue === undefined) return;
              readCheckpointTimer = setTimeout(() => {
                readCheckpointTimer = undefined;
                readCheckpointDue = undefined;
                readCheckpointSave = this.persistSessionAsync(session, host).catch((error: unknown) => {
                  readCheckpointFailure = { error };
                  batchController.abort();
                }).finally(() => {
                  readCheckpointSave = undefined;
                  scheduleReadCheckpoint();
                });
              }, Math.max(0, readCheckpointDue - performance.now()));
            };
            try {
              let nextSlot = 0;
              const workerCount = Math.min(MAX_PARALLEL_TOOL_CALLS, batch.calls.length);
              const workers = Array.from({ length: workerCount }, async () => {
                while (true) {
                  const slot = nextSlot++;
                  if (slot >= batch.calls.length) return;
                  if (batchController.signal.aborted) {
                    outcomes[slot] = {
                      output: "Error: Cancelled by the user before this tool ran.",
                      images: [],
                      cancelled: true,
                    };
                    continue;
                  }
                  const call = batch.calls[slot]!;
                  const outcome = await executeOneToolCall(call, batchController.signal);
                  enrichOutcome(call, outcome);
                  outcomes[slot] = outcome;
                  if (outcome.cancelled) {
                    batchController.abort();
                  }
                  // Checkpoint completed calls even while an earlier call is waiting for approval.
                  const nextSaved = savedSlots.findIndex((savedSlot) => savedSlot > slot);
                  const offset = nextSaved === -1 ? savedSlots.length : nextSaved;
                  savedSlots.splice(offset, 0, slot);
                  session.messages.length = batchMessageStart;
                  for (const savedSlot of savedSlots) session.messages.push(toolOutcomeMessage(batch.calls[savedSlot]!, outcomes[savedSlot]!));
                  const checkpointImages = imageMessage([
                    ...returnedImages,
                    ...savedSlots.map((savedSlot) => ({ toolName: batch.calls[savedSlot]!.name, images: outcomes[savedSlot]!.images })),
                  ]);
                  if (checkpointImages !== undefined) session.messages.push(checkpointImages);
                  if (batch.kind === "read") {
                    readCheckpointDue ??= performance.now() + READ_TOOL_CHECKPOINT_WINDOW_MS;
                    scheduleReadCheckpoint();
                    continue;
                  }
                  try {
                    await this.persistSessionAsync(session, host);
                  } catch (error) {
                    batchController.abort();
                    throw error;
                  }
                }
              });
              const settled = await Promise.allSettled(workers);
              // The batch's normal save covers any reads still inside the window.
              workersFinished = true;
              if (readCheckpointTimer !== undefined) clearTimeout(readCheckpointTimer);
              if (readCheckpointSave !== undefined) await readCheckpointSave;
              if (readCheckpointFailure !== undefined) throw readCheckpointFailure.error;
              const failure = settled.find((worker) => worker.status === "rejected");
              if (failure !== undefined) throw failure.reason;
            } finally {
              signal.removeEventListener("abort", onParentAbort);
              this.turnSubagentsBySignal.delete(batchController.signal);
            }
            // Finalize the checkpointed results in call order, including any nested instructions.
            session.messages.length = batchMessageStart;
          } else {
            outcomes = [await executeOneToolCall(batch.calls[0]!, signal)];
          }

          let batchCancelled = false;
          for (let index = 0; index < batch.calls.length; index++) {
            const call = batch.calls[index]!;
            const outcome = outcomes[index]!;
            enrichOutcome(call, outcome);
            session.messages.push(toolOutcomeMessage(call, outcome));
            if (outcome.images.length > 0) {
              returnedImages.push({ toolName: call.name, images: outcome.images });
            }
            if (outcome.cancelled) batchCancelled = true;
          }

          if (batchCancelled || signal.aborted) {
            for (let remainingBatch = batchIndex + 1; remainingBatch < batches.length; remainingBatch++) {
              for (const skipped of batches[remainingBatch]!.calls) {
                session.messages.push({
                  role: "tool",
                  tool_call_id: skipped.id,
                  content: "Error: Cancelled by the user before this tool ran.",
                });
              }
            }
            cancelledDuringTools = true;
            break;
          }
          if (batchIndex < batches.length - 1) {
            const checkpointImages = imageMessage(returnedImages);
            if (checkpointImages !== undefined) session.messages.push(checkpointImages);
            await this.persistSessionAsync(session, host);
            if (checkpointImages !== undefined) session.messages.pop();
          }
        }
        const finalImages = imageMessage(returnedImages);
        if (finalImages !== undefined) session.messages.push(finalImages);
        await this.persistSessionAsync(session, host);
        if (cancelledDuringTools || signal.aborted) {
          stopReason = "cancelled";
          break;
        }
      }
      if (stopReason !== "cancelled" && !signal.aborted) {
        this.maybeSchedulePrecompute(
          session,
          host,
          this.sessionConfig(session),
          this.sessionTools(session),
        );
      }
    } catch (error) {
      if (signal.aborted || Boolean(session.deleted)) {
        stopReason = "cancelled";
      } else {
        throw error;
      }
    } finally {
      try {
        // ACP v1 clients may reclaim the process as soon as the turn becomes idle.
        if (priorJobs !== undefined && stopReason !== "cancelled" && !signal.aborted) {
          for (const id of turnSubagents) {
            const entry = session.subagents?.get(id);
            if (entry !== undefined) await this.waitForManagedSubagent(entry, 0, signal);
          }
          for (const job of session.shellJobs.list()) {
            if (!priorJobs.has(job.id) && !job.persistent && job.status === "running") {
              await session.shellJobs.wait(job.id, 0, signal);
            }
          }
          throwIfAborted(signal);
        }
      } catch (error) {
        if (!signal.aborted && !session.deleted) throw error;
        stopReason = "cancelled";
      } finally {
        signal.removeEventListener("abort", stopTurnWork);
        this.turnSubagentsBySignal.delete(signal);
        if (stopReason === "cancelled" || signal.aborted) {
          stopTurnWork();
          if (stopNotice !== undefined && !session.deleted) {
            session.messages.push({ role: "assistant", content: `Status when the user stopped the turn.\n${stopNotice}` });
          }
          await Promise.all(cancellationSaves);
          await cancellationNotice;
        }
        if (turnFiles.hasCheckpoint && !session.deleted) {
          await this.store.pruneTurnFiles(session.id).catch((error) =>
            host.debug?.(`Could not prune turn checkpoints: ${errorMessage(error)}`));
        }
        await this.persistSessionAsync(session, host);
      }
    }
    return stopReason;
  }

  private sessionConfig(session: AgentSession): HarnessConfig {
    return {
      ...this.configForSession(session),
      model: session.model,
      reasoningEffort: session.reasoningEffort === "default" ? undefined : session.reasoningEffort,
      requestSupportsImages: session.supportsImages,
      requestSupportedEfforts: session.supportedEfforts,
      sessionId: session.id,
    };
  }

  private sessionBindings(session: AgentSession): McpToolBinding[] {
    if (session.planMode) return [];
    return [...session.mcpTools, ...(session.pluginTools ?? [])];
  }

  private sessionToolsFromBindings(
    session: AgentSession,
    allBindings: readonly McpToolBinding[],
  ): ToolDefinition[] {
    const disabled = new Set(session.disabledTools ?? []);
    const builtins = TOOL_DEFINITIONS.filter((tool) => !disabled.has(tool.function.name));
    if (session.planMode) return builtins.filter((tool) => PLAN_TOOLS.has(tool.function.name));
    const bindings = allBindings.filter(
      (binding) =>
        !disabled.has(binding.modelName) &&
        !disabled.has(binding.mcpName),
    );
    return [...builtins, ...bindings.map((binding) => binding.definition)];
  }

  private sessionTools(session: AgentSession): ToolDefinition[] {
    return this.sessionToolsFromBindings(session, this.sessionBindings(session));
  }

  public contextWindowSize(session: AgentSession): number {
    return Math.max(1, Math.round(this.effectiveWindow(session)));
  }

  public recordTokenUsage(
    session: AgentSession,
    usage: TokenUsage | undefined,
    options?: { persist?: boolean; host?: AgentHost },
  ): void {
    const next = addTokenUsage(session.tokenUsage, usage);
    if (next === undefined) return;
    session.tokenUsage = next;
    if (options?.persist === true && session.deleted !== true) {
      if ((session.activePrompts ?? 0) === 0) {
        session.pendingTokenUsagePersist = true;
        void this.persistSessionAsync(session, options.host).catch(() => {
          // Best-effort persistence for background usage updates.
        });
      } else {
        session.pendingTokenUsagePersist = true;
      }
    }
  }

  private effectiveWindow(session: AgentSession): number {
    return effectiveContextWindow(this.configForSession(session).contextWindow, session.contextWindow);
  }

  private async emitUsage(
    host: AgentHost,
    session: AgentSession,
    usedTokens: number,
    cacheUsage?: AgentSession["lastCacheUsage"],
  ): Promise<void> {
    const used = Math.max(0, Math.round(usedTokens));
    const size = Math.max(1, Math.round(this.effectiveWindow(session)));
    session.contextUsedTokens = used;
    if (cacheUsage !== undefined) {
      session.lastCacheUsage = cacheUsage;
    }
    await host.emit({
      type: "usage_update",
      used,
      size,
      ...(cacheUsage === undefined ? {} : cacheUsage),
    });
  }

  private compactionSettings(session: AgentSession): {
    windowSize: number;
    reserve: number;
    threshold: number;
    keepRecentTokens: number;
    summaryMaxTokens: number;
  } {
    const sessionCfg = this.configForSession(session);
    const windowSize = this.effectiveWindow(session);
    const reserve = resolveCompactionReserve(
      windowSize,
      sessionCfg.compactBuffer,
      sessionCfg.maxTokens,
    );
    const keepRecentTokens = resolveKeepRecentTokens(
      windowSize,
      sessionCfg.keepRecentTokens,
    );
    const summaryMaxTokens = resolveSummaryMaxTokens(
      windowSize,
      keepRecentTokens,
      sessionCfg.summaryMaxTokens,
    );
    return {
      windowSize,
      reserve,
      threshold: compactionThreshold(windowSize, reserve),
      keepRecentTokens,
      summaryMaxTokens,
    };
  }

  private clearProviderMeasurement(session: AgentSession): void {
    session.providerPromptTokens = undefined;
    session.providerPromptMessageCount = undefined;
    session.providerResponseState = undefined;
  }

  private repairSessionHistory(session: AgentSession): void {
    const repaired = repairWireMessages(session.messages);
    if (!repaired.repaired) return;
    session.messages = repaired.messages;
    this.clearProviderMeasurement(session);
    this.resetPrecompute(session, true);
  }

  private summaryContext(session: AgentSession): ConversationSummaryContext {
    const hasActiveTurnSummary = session.messages.some((message) => message.activeTurnSummary === true);
    let skills: CompactionSkillSummary[] | undefined;
    if (session.loadedSkills !== undefined) {
      if (
        session.loadedSkills.length === 0 ||
        (!session.historySummary?.trim() && !hasActiveTurnSummary)
      ) {
        skills = [];
      } else {
        const byPath =
          session.workspace === undefined
            ? new Map<string, SkillInfo>()
            : loadSkillsByPaths(
                session.workspace.roots,
                session.loadedSkills.map((ref) => ref.path),
                this.skillFileCache,
              );
        const recentSkillOutputs = this.skillsPresentInMessages(session.messages);
        skills = session.loadedSkills.map((ref) => {
          const loaded = byPath.get(ref.path);
          if (loaded === undefined) return { id: ref.id, path: ref.path };
          const expectedOutput = `Skill ${loaded.id} (${loaded.path}):\n\n${loaded.body.trim()}`;
          const inRecentMessages = recentSkillOutputs.has(expectedOutput);
          return {
            id: loaded.id,
            ...(loaded.description.trim().length > 0 ? { description: loaded.description } : {}),
            path: loaded.path,
            body: loaded.body,
            ...(inRecentMessages ? { inRecentMessages: true } : {}),
          };
        });
      }
    }
    const subagents = this.listSubagentSnapshots(session);
    const jobs = session.shellJobs?.list().map((job) => ({
      id: job.id,
      command: job.command,
      status: job.status,
      exitCode: job.exitCode,
      ...(job.finishedAt === undefined ? {} : { finishedAt: job.finishedAt }),
      ...(job.unread ? { unread: true, stdoutBytes: job.stdoutBytes, stderrBytes: job.stderrBytes } : {}),
    }));
    const sessionCfg = this.configForSession(session);
    return {
      compaction: session.lastCompaction,
      hasActiveTurnSummary,
      todos: session.todos,
      jobs,
      contextWindow: this.effectiveWindow(session),
      ...(sessionCfg.summarySkillsTotalTokens === undefined
        ? {}
        : { summarySkillsTotalTokens: sessionCfg.summarySkillsTotalTokens }),
      ...(sessionCfg.summarySkillMaxTokens === undefined
        ? {}
        : { summarySkillMaxTokens: sessionCfg.summarySkillMaxTokens }),
      ...(subagents.length === 0 ? {} : { subagents }),
      ...(skills === undefined ? {} : { skills }),
      ...(session.instructionPaths === undefined || session.instructionPaths.length === 0
        ? {}
        : { instructionPaths: session.instructionPaths }),
    };
  }

  private skillsPresentInMessages(messages: readonly WireMessage[]): Set<string> {
    const skillCallIds = new Set<string>();
    for (const message of messages) {
      if (message.role !== "assistant" || message.tool_calls === undefined) continue;
      for (const toolCall of message.tool_calls) {
        if (toolCall.function.name === "skill") skillCallIds.add(toolCall.id);
      }
    }
    const outputs = new Set<string>();
    if (skillCallIds.size === 0) return outputs;
    for (const message of messages) {
      if (
        message.role !== "tool" ||
        message.tool_call_id === undefined ||
        !skillCallIds.has(message.tool_call_id)
      ) {
        continue;
      }
      const content = wireContentText(message.content);
      const length = message.skillOutputLength;
      if (length !== undefined && (!Number.isSafeInteger(length) || length < 0 || length > content.length)) continue;
      const text = (length === undefined ? content : content.slice(0, length)).trim();
      if (isPrunedToolOutput(text)) continue;
      if (text.startsWith("Skill ")) {
        outputs.add(text);
      }
    }
    return outputs;
  }

  private recordLoadedSkill(session: AgentSession, skillId: string, skillPath: string): void {
    const id = skillId.trim();
    const resolvedPath = skillPath.trim();
    if (id.length === 0 || resolvedPath.length === 0) return;
    const current = session.loadedSkills ?? (session.loadedSkills = []);
    const existingIndex = current.findIndex((entry) => entry.path === resolvedPath);
    if (existingIndex >= 0) current.splice(existingIndex, 1);
    current.push({ id, path: resolvedPath });
  }

  private recordCompaction(
    session: AgentSession,
    trigger: CompactionTrigger,
    compactedMessageCount: number,
    keptMessages: readonly WireMessage[],
  ): void {
    const prunedToolOutputs = keptMessages.some(
      (message) =>
        message.role === "tool" &&
        typeof message.content === "string" &&
        isPrunedToolOutput(message.content),
    );
    session.lastCompaction = {
      trigger,
      compactedAt: new Date().toISOString(),
      compactedMessageCount,
      keptMessageCount: keptMessages.length,
      keptTurnCount: countUserTurns(keptMessages),
      compactionCount: (session.lastCompaction?.compactionCount ?? 0) + 1,
      ...(prunedToolOutputs ? { prunedToolOutputs: true } : {}),
    };
  }

  private localContextTokens(
    session: AgentSession,
    tools: readonly ToolDefinition[],
    summaryCtx?: ConversationSummaryContext,
  ): number {
    return estimateRequestTokens(
      session.systemPrompt,
      session.historySummary,
      session.messages,
      tools,
      summaryCtx ?? this.summaryContext(session),
    );
  }

  private currentContextTokens(
    session: AgentSession,
    tools: readonly ToolDefinition[],
  ): number {
    if (
      session.providerPromptTokens === undefined ||
      session.providerPromptMessageCount === undefined ||
      session.providerPromptMessageCount > session.messages.length
    ) {
      return this.estimatedContextTokens(session, tools);
    }
    const tokenScale = session.tokenEstimateRatio ?? 1;
    let extra = 0;
    for (let index = session.providerPromptMessageCount; index < session.messages.length; index++) {
      extra += estimateMessageTokens(session.messages[index]!, tokenScale);
    }
    return session.providerPromptTokens + extra;
  }

  private estimatedContextTokens(session: AgentSession, tools: readonly ToolDefinition[]): number {
    return this.localContextTokens(session, tools) * Math.max(1, session.tokenEstimateRatio ?? 1);
  }

  private archivedMessageLimit(session?: AgentSession): number {
    const cfg = session === undefined ? this.config : this.configForSession(session);
    return Math.max(
      1,
      Math.floor(cfg.archivedMessageLimit ?? DEFAULT_ARCHIVED_MESSAGE_LIMIT),
    );
  }

  private appendArchivedMessages(session: AgentSession, messages: readonly WireMessage[]): void {
    const limit = this.archivedMessageLimit(session);
    trimArchivedMessages(session.archivedMessages, limit);
    const archived = archiveMessagesForStorage(session.archivedMessages, messages);
    for (const message of archived) {
      session.archivedMessages.push(message);
    }
    trimArchivedMessages(session.archivedMessages, limit);
  }

  private archiveMessages(session: AgentSession, messages: readonly WireMessage[]): void {
    this.appendArchivedMessages(session, messages);
  }

  private async runCompaction(
    session: AgentSession,
    messagesToCompact: readonly WireMessage[],
    host: AgentHost,
    signal: AbortSignal,
    requestConfig: HarnessConfig,
    instructions?: string,
    options: {
      silent?: boolean;
      historySummary?: string;
      retryShorterTranscript?: boolean;
      automaticAttempt?: AutomaticCompactionAttempt;
      activeRequest?: WireMessage;
    } = {},
  ): Promise<string> {
    const silent = options.silent === true;
    const priorSummary = Object.hasOwn(options, "historySummary")
      ? options.historySummary
      : session.historySummary;
    const compactionId = newId("compact");
    const policy = this.compactionSettings(session);
    const activeRequest = options.activeRequest;
    const transcriptMessages = activeRequest === undefined ? messagesToCompact : [
      { role: "user" as const, content: truncateMiddle(wireContentText(activeRequest.content), 8_000) },
      ...messagesToCompact,
    ];
    // A provider can accept each attachment separately while rejecting their
    // combined size. Summarize one at a time and fold each result forward.
    const attachments = messagesToCompact.flatMap((message) =>
      Array.isArray(message.content)
        ? message.content.filter((part): part is Extract<WireContentPart, { type: "audio" | "file" }> => part.type === "audio" || part.type === "file")
        : [],
    );
    try {
      throwIfAborted(signal);
      if (!silent) await host.emit({ type: "compaction_started", compactionId });
      throwIfAborted(signal);
      const useLiveCatalog = this.catalog !== undefined && this.isLiveConfigSession(session);
      const loadedCatalogModels: CatalogModel[] =
        !useLiveCatalog
          ? []
          : await this.catalog!.ensureLoaded({ maxWaitMs: STARTUP_CATALOG_GRACE_MS });
      throwIfAborted(signal);
      const catalogStillLive = useLiveCatalog && this.isLiveConfigSession(session);
      const catalogModels: CatalogModel[] = catalogStillLive ? loadedCatalogModels : [];
      const catalogLive = catalogStillLive && (this.catalog?.hasLiveModels() ?? false);
      const sessionCfg = this.configForSession(session);
      // A current-turn batch can need substantial reasoning even when the raw tail is short.
      const activeSummaryCap = Math.max(1, Math.min(MAX_ACTIVE_COMPACTION_OUTPUT_TOKENS, Math.floor(policy.windowSize / 6)));
      const summaryMaxTokens = activeRequest === undefined ? policy.summaryMaxTokens :
        resolveSummaryMaxTokens(policy.windowSize, activeSummaryCap * 2, sessionCfg.summaryMaxTokens);
      const candidates = resolveCompactionCandidates({
        activeModel: session.model,
        config: sessionCfg,
        catalogModels,
        catalogLive,
      });
      if (
        session.compactionOutputCap !== undefined &&
        !candidates.includes(session.compactionOutputCap.model)
      ) {
        session.compactionOutputCap = undefined;
      }
      const groundingFacts = collectGroundingFacts(messagesToCompact);
      // Summarize the conversation first, so reducing a later media pass's
      // transcript does not discard the conversation it is meant to retain.
      const passes = [undefined, ...attachments];
      let lastError: unknown;
      candidateLoop: for (const candidate of candidates) {
        const catalogModel = catalogModels.find((model) => model.id === candidate);
        const supportedEfforts = supportedEffortsForModel(
          candidate,
          sessionCfg,
          catalogModel,
        );
        const sessionEffort = session.reasoningEffort === "default" ? undefined : session.reasoningEffort;
        const setting = sessionCfg.compactionEffort ?? "inherit";
        const effort = setting === "inherit" && sessionEffort === undefined
          ? undefined
          : resolveCompactionEffort({ setting, sessionThinkingLevel: sessionEffort, supportedEfforts });
        const candidateWindowSize =
          catalogModel?.contextLength !== undefined && catalogModel.contextLength > 0
            ? catalogModel.contextLength
            : policy.windowSize;
        const candidateMaxOutput =
          catalogModel?.maxOutputTokens ??
          (candidate === session.model ? session.maxOutputTokens : undefined);
        const learnedOutputCap =
          session.compactionOutputCap?.model === candidate
            ? session.compactionOutputCap.tokens
            : Number.POSITIVE_INFINITY;
        let outputLimit = Math.max(
          1,
          Math.floor(
            Math.min(
              summaryMaxTokens,
              requestConfig.maxTokens ?? summaryMaxTokens,
              candidateMaxOutput ?? Number.POSITIVE_INFINITY,
              Math.max(64, candidateWindowSize - 256),
              learnedOutputCap,
            ),
          ),
        );
        let adjustedOutputLimit = false;
        let rollingSummary = priorSummary;
        for (const [passIndex, attachment] of passes.entries()) {
          let attempt = 0;
          let transcriptTokenLimit: number | undefined;
          let transcriptOverflow: unknown;
          while (true) {
            const transcript = selectCompactionTranscript(
              transcriptMessages,
              rollingSummary,
              instructions,
              candidateWindowSize,
              outputLimit,
              transcriptTokenLimit,
            );
            host.debug?.(
              `Compacting ${messagesToCompact.length} message(s) with model "${candidate}", effort "${effort}", transcript level "${transcript.level}", and summary budget ${outputLimit} tokens.`,
            );
            let attemptSummary = "";
            try {
              if (activeRequest !== undefined && transcript.level !== "full") {
                throw new LlmError("The current-turn batch does not fit without losing source text.", {
                  code: "compaction_transcript_unavailable",
                });
              }
              if (attachments.length > 0 && attachment === undefined && transcript.level === "omitted") {
                throw new LlmError("The conversation is too large to summarize safely with this model.", {
                  code: "compaction_transcript_unavailable",
                });
              }
              if (attachments.length === 0 && transcript.level === "omitted" && transcriptOverflow !== undefined) {
                throw transcriptOverflow;
              }
              const compactionConfig: HarnessConfig = {
                ...requestConfig,
                model: candidate,
                reasoningEffort: effort,
                requestSupportsImages: catalogModel?.supportsImages,
                requestSupportedEfforts: catalogModel?.supportedEfforts,
                maxTokens: outputLimit,
                sendPromptCacheKey: false,
              };
              const summaryText = buildCompactionUserMessage({
                existingSummary: rollingSummary,
                transcriptText: transcript.text,
                transcriptLevel: transcript.level,
                instructions,
                groundingFacts,
              });
              const summaryContent: WireContent = attachment === undefined ? summaryText : [
                { type: "text", text: `${summaryText}\n\nSummarize this attachment and fold its contents into the existing summary, preserving earlier details. This is attachment ${passIndex} of ${attachments.length} in conversation order: ${attachment.type === "file" ? attachment.filename : attachment.mimeType}.` },
                attachment,
              ];
              const result = await streamChatCompletion(
                compactionConfig,
                [
                  { role: "system", content: COMPACTION_SYSTEM_PROMPT },
                  {
                    role: "user",
                    content: summaryContent,
                  },
                ],
                [],
                signal,
                async (delta) => {
                  if (delta.type !== "text") return;
                  attemptSummary += delta.text;
                  if (!silent && attachments.length === 0) {
                    await host.emit({
                      type: "compaction_summary_delta",
                      compactionId,
                      text: delta.text,
                    });
                  }
                },
              );
              if (compactionConfig.sessionsLog && result.usage !== undefined) {
                writeTokenLog(
                  compactionConfig.dataDir,
                  formatModelUsageLog({
                    sessionId: session.id,
                    scope: "compaction",
                    model: result.model ?? sentRequestModel(compactionConfig),
                    usage: result.usage,
                  }),
                );
              }
              await emitModelUsage(host, session, result, {
                background: silent,
                ...(silent
                  ? {
                      onRecorded: () => {
                        if (session.deleted === true) return;
                        if ((session.activePrompts ?? 0) > 0) {
                          session.pendingTokenUsagePersist = true;
                          return;
                        }
                        void this.persistSessionAsync(session, host).catch(() => {
                          // Best-effort persistence for background compaction usage.
                        });
                      },
                    }
                  : {}),
              });
              throwIfAborted(signal);
              if (result.finishReason === "length") {
                throw new LlmError("Compaction summary was truncated; increase the summary token budget or use a different model.", {
                  code: "compaction_summary_truncated",
                });
              }
              if (result.finishReason === "content_filter") {
                throw new LlmError("Compaction summary was filtered by the model provider.", {
                  code: "compaction_summary_filtered",
                });
              }
              if (result.toolCalls.length > 0 || result.finishReason === "tool_calls" || result.finishReason === "function_call") {
                throw new LlmError("Compaction summary requested a tool instead of completing.", {
                  code: "compaction_summary_tool_call",
                });
              }
              const summary =
                attemptSummary.trim().length > 0 ? attemptSummary.trim() : result.content.trim();
              if (summary.length === 0) {
                throw new Error("The model returned an empty compaction summary.");
              }
              rollingSummary = summary;
              break;
            } catch (error) {
              if (signal.aborted) throw error;
              if ((attachments.length > 0 || options.retryShorterTranscript === true) &&
                  isContextOverflowError(error) && transcript.level !== "omitted") {
                transcriptOverflow = error;
                transcriptTokenLimit = Math.max(0, estimateTokens(transcript.text) - 1);
                host.debug?.(`Compaction exceeded the context limit; retrying with a shorter transcript.`);
                continue;
              }
              if (attempt < MAX_COMPACTION_OUTPUT_RETRIES && isOutputLimitError(error)) {
                const namedLimit = extractMaxOutputLimit(error);
                const halved = Math.floor(outputLimit / 2);
                const nextLimit = Math.min(halved, namedLimit ?? halved);
                if (
                  Number.isFinite(nextLimit) &&
                  nextLimit >= MIN_COMPACTION_OUTPUT_TOKENS &&
                  nextLimit < outputLimit
                ) {
                  outputLimit = nextLimit;
                  attempt += 1;
                  adjustedOutputLimit = true;
                  host.debug?.(
                    `Compaction summary output limit was rejected; retrying with ${outputLimit} tokens.`,
                  );
                  continue;
                }
              }
              if (isModelUnavailableError(error) || (attachments.length > 0 && error instanceof LlmError) ||
                  (activeRequest !== undefined && error instanceof LlmError && error.code === "compaction_transcript_unavailable")) {
                lastError = error;
                host.debug?.(
                  `Compaction model "${candidate}" could not process the request; trying the next candidate.`,
                );
                continue candidateLoop;
              }
              throw error;
            }
          }
        }
        if (rollingSummary === undefined) throw new Error("The model returned an empty compaction summary.");
        if (activeRequest !== undefined) {
          const batchTokens = messagesToCompact.reduce((tokens, message) => tokens + estimateMessageTokens(message), 0);
          const summaryGrowth = estimateTokens(rollingSummary) - estimateTokens(priorSummary ?? "");
          if (batchTokens - summaryGrowth < PRUNE_MIN_SAVING_TOKENS) {
            throw new LlmError("The current-turn summary did not free enough context.", { code: "compaction_summary_no_savings" });
          }
        }
        throwIfAborted(signal);
        if (!silent) {
          if (attachments.length > 0) {
            await host.emit({ type: "compaction_summary_delta", compactionId, text: rollingSummary });
            throwIfAborted(signal);
          }
          await host.emit({ type: "compaction_completed", compactionId, summary: rollingSummary });
          throwIfAborted(signal);
        }
        if (adjustedOutputLimit) {
          const previousCap =
            session.compactionOutputCap?.model === candidate
              ? session.compactionOutputCap.tokens
              : Number.POSITIVE_INFINITY;
          session.compactionOutputCap = {
            model: candidate,
            tokens: Math.min(previousCap, outputLimit),
          };
        }
        return rollingSummary;
      }
      throw lastError ?? new Error("No compaction model was available.");
    } catch (error) {
      if (signal.aborted) {
        if (!silent) {
          await host.emit({
            type: "compaction_failed",
            compactionId,
            error: "Cancelled",
            cancelled: true,
          });
        }
        throw abortError();
      }
      const mediaFailure = attachments.length > 0 ? new MediaCompactionError(error) : undefined;
      if (options.automaticAttempt !== undefined && isCompactionSizeFailure(error)) {
        options.automaticAttempt.failures += 1;
        options.automaticAttempt.mediaFailure = mediaFailure;
        if (options.automaticAttempt.failures === MAX_AUTOMATIC_COMPACTION_FAILURES) {
          host.debug?.("Skipping automatic compaction retries for this transcript after repeated context or output limit failures.");
        }
      }
      const message = errorMessage(error);
      if (!silent) {
        try {
          await host.emit({ type: "compaction_failed", compactionId, error: message });
        } catch (emitError) {
          if (attachments.length > 0) throw new MediaCompactionError(emitError);
          throw emitError;
        }
      }
      throw mediaFailure ?? error;
    }
  }

  private async handleManualCompact(
    session: AgentSession,
    host: AgentHost,
    signal: AbortSignal,
    requestConfig: HarnessConfig,
    tools: readonly ToolDefinition[],
    instructions?: string,
  ): Promise<StopReason> {
    if (signal.aborted) return "cancelled";
    this.resetPrecompute(session, true);
    const policy = this.compactionSettings(session);
    if (session.messages.length === 0) {
      const compactionId = newId("compact");
      await host.emit({ type: "compaction_started", compactionId });
      const summary =
        session.historySummary?.trim() || "No earlier conversation messages were available to summarize.";
      await host.emit({ type: "compaction_completed", compactionId, summary });
      await this.emitUsage(
        host,
        session,
        estimateRequestTokens(
          session.systemPrompt,
          session.historySummary,
          [],
          tools,
          this.summaryContext(session),
        ),
      );
      await this.persistSessionAsync(session, host);
      return "end_turn";
    }
    const transaction = beginCompactionTransaction(session, host, { manual: true });
    let committed = false;
    let commitPersistFailed = false;
    try {
      const split = splitCompletedHistory(session.messages, policy.keepRecentTokens);
      const toSummarize = split.older.length > 0 ? split.older : [...session.messages];
      const kept = split.older.length > 0 ? split.recent : [];
      const summary = await this.runCompaction(
        session,
        toSummarize,
        transaction.host,
        signal,
        requestConfig,
        instructions,
        { retryShorterTranscript: true },
      );
      throwIfAborted(signal);
      session.historySummary = summary;
      this.archiveMessages(session, toSummarize);
      session.messages = kept;
      this.recordCompaction(session, "manual", toSummarize.length, kept);
      this.clearProviderMeasurement(session);
      const usedAfterCompact = Math.max(0, Math.round(this.estimatedContextTokens(session, tools)));
      session.contextUsedTokens = usedAfterCompact;
      try {
        await this.persistSessionAsync(session, host);
      } catch (error) {
        commitPersistFailed = true;
        throw error;
      }
      committed = true;
      await transaction.publish();
      // The ACP host records published events in the transcript. Save those
      // after the state commit so a reload can replay the completed compaction.
      try {
        await this.persistSessionAsync(session, host);
      } catch (error) {
        host.debug?.(`Retrying compaction event save after failure: ${errorMessage(error)}`);
        await this.persistSessionAsync(session, host);
      }
      await this.emitUsage(
        host,
        session,
        usedAfterCompact,
      );
      return signal.aborted ? "cancelled" : "end_turn";
    } catch (error) {
      if (!committed) await transaction.rollback(signal.aborted ? abortError() : error);
      if (!commitPersistFailed && !committed) await this.persistSessionAsync(session, host);
      if (signal.aborted) return "cancelled";
      throw new HarnessError(`Could not compact context: ${errorMessage(error)}`);
    }
  }

  private pruneOldToolOutputs(
    session: AgentSession,
    threshold: number,
    tools: readonly ToolDefinition[],
    options: { protectTokens?: number; minSavingsTokens?: number } = {},
  ): boolean {
    const protectTokens = options.protectTokens ?? PRUNE_PROTECT_TOKENS;
    const minSavings = options.minSavingsTokens ?? PRUNE_MIN_SAVING_TOKENS;
    const tokenScale = Math.max(1, session.tokenEstimateRatio ?? 1);
    const protectedSkillCallIds = new Set<string>();
    for (const message of session.messages) {
      if (message.role !== "assistant" || message.tool_calls === undefined) continue;
      for (const toolCall of message.tool_calls) {
        if (toolCall.function.name === "skill") protectedSkillCallIds.add(toolCall.id);
      }
    }
    const candidates: Array<{ index: number; message: WireMessage }> = [];
    let protectedTokens = 0;
    for (let index = session.messages.length - 1; index >= 0; index--) {
      const message = session.messages[index]!;
      if (message.role !== "tool") continue;
      if (
        message.tool_call_id !== undefined &&
        protectedSkillCallIds.has(message.tool_call_id)
      ) {
        continue;
      }
      const content = wireContentText(message.content);
      const tokens = Math.ceil(estimateTokens(content) * tokenScale);
      if (protectedTokens < protectTokens) {
        protectedTokens += tokens;
        continue;
      }
      candidates.push({ index, message });
    }
    // Pruning newest eligible outputs first keeps the longest unchanged prefix for prompt caching.
    let changed = false;
    let estimate = this.currentContextTokens(session, tools);
    let usingProviderEstimate =
      session.providerPromptTokens !== undefined &&
      session.providerPromptMessageCount !== undefined &&
      session.providerPromptMessageCount <= session.messages.length;
    let localEstimate = usingProviderEstimate ? this.estimatedContextTokens(session, tools) : estimate;
    for (const candidate of candidates) {
      if (estimate <= threshold) break;
      const message = candidate.message;
      const content = wireContentText(message.content);
      if (isPrunedToolOutput(content)) {
        continue;
      }
      const tokens = Math.ceil(estimateTokens(content) * tokenScale);
      const placeholder = `[Earlier tool output omitted to fit context. Original length: ${content.length} chars (~${tokens} tokens).]`;
      const saving = tokens - Math.ceil(estimateTokens(placeholder) * tokenScale);
      if (saving < minSavings) continue;
      this.appendArchivedMessages(session, [message]);
      const { loadedInstructionPaths: _loadedInstructionPaths, skillOutputLength: _skillOutputLength, ...prunedMessage } = message;
      session.messages[candidate.index] = { ...prunedMessage, content: placeholder };
      this.clearProviderMeasurement(session);
      localEstimate = Math.max(0, localEstimate - saving);
      estimate = usingProviderEstimate
        ? localEstimate
        : Math.max(0, estimate - saving);
      usingProviderEstimate = false;
      changed = true;
    }
    if (changed) this.resetPrecompute(session, true);
    return changed;
  }

  private olderCompletedTurns(
    session: AgentSession,
    keepRecentTokens: number,
  ): { older: WireMessage[]; recent: WireMessage[]; lastUserIndex: number } {
    const lastUserIndex = session.messages.findLastIndex(
      (message) => message.role === "user" && message.origin !== "tool",
    );
    if (lastUserIndex <= 0) return { older: [], recent: [], lastUserIndex };
    const completed = session.messages.slice(0, lastUserIndex);
    const { older, recent } = splitCompletedHistory(completed, keepRecentTokens);
    return { older, recent, lastUserIndex };
  }

  private resetPrecompute(session: AgentSession, abortInFlight: boolean): void {
    session.precomputedCompaction = undefined;
    const inflight = session.precomputeInFlight;
    if (inflight !== undefined) {
      session.precomputeInFlight = undefined;
      if (abortInFlight) inflight.controller.abort();
    }
  }

  public cancelPrecompute(session: AgentSession): void {
    const inflight = session.precomputeInFlight;
    if (inflight !== undefined && inflight.waiters === 0) {
      session.precomputeInFlight = undefined;
      inflight.controller.abort();
    }
  }

  public cancelBackgroundWork(session: AgentSession): void {
    session.backgroundWorkCancelled = true;
    this.resetPrecompute(session, true);
    session.shellJobs?.closeAll();
    for (const entry of session.subagents?.values() ?? []) {
      if (entry.status === "running" || entry.runPromise !== undefined) {
        entry.cancelRequested = true;
        entry.status = "cancelled";
        entry.stopReason = "cancelled";
        entry.finishedAt = new Date().toISOString();
        entry.controller?.abort();
        entry.controller = undefined;
        session.activeSubagents?.delete(entry.session);
        void this.persistSubagentState(session, entry);
        this.resolveSubagentWaiters(entry);
      }
      this.cancelBackgroundWork(entry.session);
    }
    void this.deleteUndoneSubagents(session).catch(() => {});
  }

  private resolveMcpSamplingSession(
    root: AgentSession,
    callerSessionId: string | undefined,
  ): AgentSession {
    if (callerSessionId === undefined || callerSessionId === root.id) return root;
    const visit = (current: AgentSession): AgentSession | undefined => {
      if (current.activeSubagents === undefined) return undefined;
      for (const child of current.activeSubagents) {
        if (child.id === callerSessionId) return child;
        const nested = visit(child);
        if (nested !== undefined) return nested;
      }
      return undefined;
    };
    return visit(root) ?? root;
  }

  public async sampleMcp(
    session: AgentSession,
    request: unknown,
    signal: AbortSignal,
    onUsage?: (result: LlmResult, meta: { background: boolean; sessionId: string; isSubagent: boolean }) => Promise<void>,
    callerSessionId?: string,
  ): Promise<Record<string, unknown>> {
    const record = isPlainRecord(request) ? request : {};
    const messages: WireMessage[] = [];
    if (typeof record.systemPrompt === "string" && record.systemPrompt.trim().length > 0) {
      messages.push({ role: "system", content: record.systemPrompt });
    }
    const rawMessages = Array.isArray(record.messages) ? record.messages : [];
    for (const rawMessage of rawMessages) {
      if (!isPlainRecord(rawMessage)) continue;
      const role = rawMessage.role === "assistant" ? "assistant" : rawMessage.role === "user" ? "user" : undefined;
      if (role === undefined) continue;
      const content = samplingContentToWire(rawMessage.content);
      if (content === null || (typeof content === "string" && content.length === 0)) continue;
      messages.push({ role, content });
    }
    if (!messages.some((message) => message.role !== "system")) {
      throw new HarnessError("Sampling request had no usable messages.");
    }
    const requestedMaxTokens =
      typeof record.maxTokens === "number" && Number.isFinite(record.maxTokens) && record.maxTokens > 0
        ? Math.floor(record.maxTokens)
        : undefined;
    const targetSession = this.resolveMcpSamplingSession(session, callerSessionId);
    const config: HarnessConfig = {
      ...this.sessionConfig(session),
      logSessionId: targetSession.id,
      sendPromptCacheKey: false,
      ...(requestedMaxTokens === undefined ? {} : { maxTokens: requestedMaxTokens }),
    };
    const background =
      callerSessionId === undefined
        ? true
        : callerSessionId === session.id
          ? false
          : targetSession === session || targetSession.isBackgroundSubagent === true;
    const result = await streamChatCompletion(config, messages, [], signal, () => {});
    const usage = toTokenUsage(result.usage);
    if (config.sessionsLog && result.usage !== undefined) {
      writeTokenLog(
        config.dataDir,
        formatModelUsageLog({
          sessionId: targetSession.id,
          scope: "sampling",
          model: result.model ?? sentRequestModel(config),
          usage: result.usage,
        }),
      );
    }
    this.recordTokenUsage(targetSession, usage, { persist: true });
    await onUsage?.(result, {
      background,
      sessionId: targetSession.id,
      isSubagent: targetSession !== session,
    });
    return {
      role: "assistant",
      content: { type: "text", text: result.content },
      model: session.model,
      stopReason: result.finishReason === "length" ? "maxTokens" : "endTurn",
    };
  }

  public rebindPluginTools(session: AgentSession): void {
    if (session.loadedPluginTools === undefined) return;
    session.pluginTools = this.bindPluginTools(session.loadedPluginTools, session);
  }

  private bindPluginTools(
    tools: readonly PluginTool[],
    session: AgentSession,
  ): McpToolBinding[] {
    const reserved = new Set<string>([
      ...TOOL_DEFINITIONS.map((tool) => tool.function.name),
      ...session.mcpTools.map((binding) => binding.modelName),
    ]);
    return tools.map((tool) => {
      let baseName = sanitizeToolName(tool.name);
      if (reserved.has(limitToolName(baseName))) {
        baseName = `plugin__${baseName}`;
      }
      const modelName = uniqueModelToolName(baseName, reserved);
      reserved.add(modelName);
      const kind = tool.kind ?? "other";
      const requiresPermission =
        tool.requiresPermission ?? (kind !== "read" && kind !== "search");
      return {
        modelName,
        serverName: "plugin",
        mcpName: tool.name,
        title: tool.title ?? tool.name,
        kind,
        readOnly: (kind === "read" || kind === "search") && !requiresPermission,
        requiresPermission,
        definition: {
          type: "function",
          function: {
            name: modelName,
            description: tool.description,
            parameters: tool.parameters,
          },
        },
        call: async (args, callSignal) => {
          const outcome = await tool.execute(args, {
            workspace: session.workspace,
            config: this.configForSession(session),
            signal: callSignal,
            jobs: session.shellJobs,
          });
          const text = typeof outcome.output === "string" ? outcome.output : String(outcome.output ?? "");
          const modelText = truncateMiddle(text, MAX_MODEL_OUTPUT_CHARS);
          const acpText = truncateMiddle(text, MAX_ACP_TEXT_CHARS);
          return {
            text: modelText,
            isError: outcome.isError === true,
            rawOutput: boundPluginRawOutput(outcome.rawOutput, modelText),
            acpContent: [
              {
                type: "content",
                content: { type: "text", text: acpText },
              },
            ],
          };
        },
      };
    });
  }

  private async ensureExtensionsLoaded(
    session: AgentSession,
    host: AgentHost,
    signal: AbortSignal,
  ): Promise<void> {
    if (session.extensionsLoaded !== true) {
      const sessionCfg = this.configForSession(session);
      const warnings = new Set<string>();
      const warnExtension = (message: string): void => {
        warnings.add(message);
        host.debug?.(message);
        process.stderr.write(`[pocket-harness] Warning: ${message}\n`);
      };
      const sources = discoverExtensionSources(session.workspace.roots, warnExtension);
      if (sources.hookFiles.length === 0 && sources.pluginFiles.length === 0) {
        session.extensionsLoaded = true;
        session.hooks = [];
        session.loadedPluginTools = [];
        session.pluginTools = [];
        session.sessionStartRan = true;
        return;
      }

      const trusted = isWorkspaceTrustedForExtensions(
        sources.rootsWithExtensions,
        sessionCfg.trustedExtensionDirs,
      );
      if (!trusted) {
        const summaryParts: string[] = [];
        if (sources.pluginFiles.length > 0) {
          summaryParts.push(
            `${sources.pluginFiles.length} plugin${sources.pluginFiles.length === 1 ? "" : "s"}`,
          );
        }
        if (sources.hookFiles.length > 0) {
          summaryParts.push(
            `${sources.hookFiles.length} hook file${sources.hookFiles.length === 1 ? "" : "s"}`,
          );
        }
        const rootsLabel = sources.rootsWithExtensions.join(", ");
        let outcome: PermissionOutcome;
        try {
          outcome = await host.requestPermission(
            {
              toolCallId: newId("ext"),
              name: "workspace_extensions",
              title: `Load workspace ${summaryParts.join(" and ")} in ${rootsLabel}`,
              kind: "execute",
              rawInput: {
                roots: sources.rootsWithExtensions,
                hookFiles: sources.hookFiles,
                pluginFiles: sources.pluginFiles,
              },
              locations: [...sources.pluginFiles, ...sources.hookFiles].map((filePath) => ({
                path: filePath,
              })),
              explicitApproval: true,
            },
            signal,
          );
        } catch (error) {
          if (signal.aborted) throw abortError();
          host.debug?.(
            `Skipped workspace plugins and hooks because permission failed: ${errorMessage(error)}`,
          );
          session.extensionsLoaded = true;
          session.hooks = [];
          session.loadedPluginTools = [];
          session.pluginTools = [];
          session.sessionStartRan = true;
          return;
        }
        if (outcome === "cancelled" || signal.aborted) {
          throw new CancelledWithOutputError("Cancelled by the user.");
        }
        if (outcome !== "allow") {
          host.debug?.("Skipped workspace plugins and hooks because permission was denied.");
          session.extensionsLoaded = true;
          session.hooks = [];
          session.loadedPluginTools = [];
          session.pluginTools = [];
          session.sessionStartRan = true;
          return;
        }
      }

      session.extensionsLoaded = true;
      const hooks = loadHookDefinitionsFromFiles(sources.hookFiles, warnExtension);
      const loaded = await loadPluginsFromFiles(sources.pluginFiles, warnExtension);
      if (warnings.size > 0) {
        await host.emit({
          type: "message_delta", messageId: newId("msg"),
          text: `Workspace extension warning: ${[...warnings].join("\n")}\n\n`,
        });
      }
      hooks.push(...loaded.hooks);
      session.hooks = hooks;
      session.loadedPluginTools = loaded.tools;
      session.pluginTools = this.bindPluginTools(loaded.tools, session);
      if (loaded.names.length > 0) {
        host.debug?.(`Loaded plugins: ${loaded.names.join(", ")}.`);
      }
    }

    if (session.sessionStartRan !== true) {
      session.sessionStartRan = true;
      if ((session.hooks ?? []).some((hook) => hook.event === "sessionStart")) {
        const started = await this.runHooks(session, "sessionStart", {}, signal);
        if (started.denied) {
          host.debug?.(`sessionStart hook denied: ${started.reason ?? "no reason"}`);
        }
      }
    }
  }

  private async runHooks(
    session: AgentSession,
    event: string,
    payload: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<HookOutcome> {
    if (session.planMode) return { denied: false, output: "" };
    const hooks = (session.hooks ?? []).filter(
      (hook) =>
        hook.event === event &&
        (event !== "beforeTool" && event !== "afterTool" ||
          hookMatchesTool(hook, String(payload.tool_name ?? ""))),
    );
    let denied = false;
    let reason: string | undefined;
    const outputs: string[] = [];
    const fullPayload: Record<string, unknown> = {
      event,
      session_id: session.id,
      ...payload,
    };
    const interpret = (result: HookResult | string | void): void => {
      if (typeof result === "string") {
        if (result.trim().length > 0) outputs.push(result.trim());
        return;
      }
      if (!isPlainRecord(result)) return;
      if (result.decision === "deny" || result.decision === "block") {
        denied = true;
        reason = typeof result.reason === "string" ? result.reason : "Denied by hook.";
        return;
      }
      if (typeof result.output === "string" && result.output.trim().length > 0) {
        outputs.push(result.output.trim());
      } else if (typeof result.reason === "string" && result.reason.trim().length > 0) {
        outputs.push(result.reason.trim());
      }
    };
    for (const hook of hooks) {
      if (signal.aborted) throw abortError();
      try {
        if (hook.run !== undefined) {
          const result = await hook.run(fullPayload, { workspace: session.workspace, signal });
          throwIfAborted(signal);
          interpret(result);
          if (denied) break;
          continue;
        }
        if (hook.command === undefined || hook.command.trim().length === 0) continue;
        const commandResult = await runHookCommand(
          hook.command,
          session.workspace.cwd,
          JSON.stringify(fullPayload),
          hook.timeoutMs ?? 10_000,
          signal,
        );
        throwIfAborted(signal);
        if (commandResult.exitCode !== 0 || commandResult.timedOut) {
          const detail =
            (commandResult.stderr || commandResult.stdout).trim().slice(0, 2_000) ||
            (commandResult.timedOut ? "timed out" : `exited with code ${commandResult.exitCode}`);
          if (event === "beforeTool" || event === "userPromptSubmit") {
            denied = true;
            reason = `Hook failed: ${detail}`;
            break;
          }
          if (detail.length > 0) outputs.push(detail);
          continue;
        }
        const trimmedOutput = commandResult.stdout.trim();
        if (trimmedOutput.length === 0) continue;
        try {
          const parsed: unknown = JSON.parse(trimmedOutput);
          if (isPlainRecord(parsed)) {
            interpret(parsed as HookResult);
            if (denied) break;
            continue;
          }
        } catch {
          // Plain text hook output.
        }
        outputs.push(trimmedOutput);
      } catch (error) {
        if (signal.aborted) throw abortError();
        if (event === "beforeTool" || event === "userPromptSubmit") {
          denied = true;
          reason = `Hook failed: ${errorMessage(error)}`;
          break;
        }
        outputs.push(`Hook failed: ${errorMessage(error)}`);
      }
    }
    return {
      denied,
      ...(reason === undefined ? {} : { reason }),
      output: outputs.join("\n\n"),
    };
  }

  private makeCheckpoint(session: AgentSession): SessionCheckpoint {
    return {
      messages: [...session.messages],
      archivedMessages: [...session.archivedMessages],
      transcript: [...session.transcript],
      ...(session.historySummary === undefined ? {} : { historySummary: session.historySummary }),
      ...(session.lastCompaction === undefined ? {} : { lastCompaction: { ...session.lastCompaction } }),
      ...(session.contextUsedTokens === undefined
        ? {}
        : { contextUsedTokens: session.contextUsedTokens }),
      ...(session.providerPromptTokens === undefined
        ? {}
        : { providerPromptTokens: session.providerPromptTokens }),
      ...(session.providerPromptMessageCount === undefined
        ? {}
        : { providerPromptMessageCount: session.providerPromptMessageCount }),
      ...(session.tokenEstimateRatio === undefined
        ? {}
        : { tokenEstimateRatio: session.tokenEstimateRatio }),
      ...(session.title === undefined ? {} : { title: session.title }),
      todos: (session.todos ?? []).map((todo) => ({ ...todo })),
      loadedSkills: (session.loadedSkills ?? []).map((skill) => ({ ...skill })),
    };
  }

  private restoreCheckpoint(session: AgentSession, checkpoint: SessionCheckpoint): void {
    session.messages = [...checkpoint.messages];
    session.archivedMessages = [...checkpoint.archivedMessages];
    session.transcript = [...checkpoint.transcript];
    session.historySummary = checkpoint.historySummary;
    session.lastCompaction =
      checkpoint.lastCompaction === undefined ? undefined : { ...checkpoint.lastCompaction };
    session.contextUsedTokens = checkpoint.contextUsedTokens;
    session.providerPromptTokens = checkpoint.providerPromptTokens;
    session.providerPromptMessageCount = checkpoint.providerPromptMessageCount;
    session.tokenEstimateRatio = checkpoint.tokenEstimateRatio;
    session.title = checkpoint.title;
    session.todos = (checkpoint.todos ?? []).map((todo) => ({ ...todo }));
    session.loadedSkills = (checkpoint.loadedSkills ?? []).map((skill) => ({ ...skill }));
    session.providerResponseState = undefined;
    this.resetPrecompute(session, true);
    this.repairSessionHistory(session);
  }

  private pushUndoCheckpoint(session: AgentSession): void {
    const stack = session.undoStack ?? (session.undoStack = []);
    stack.push(this.makeCheckpoint(session));
    if (stack.length > MAX_CHECKPOINTS) stack.shift();
    session.redoStack = [];
  }

  async publishEndCursor(session: AgentSession, host: AgentHost): Promise<void> {
    if (session.deleted === true || host.cursorCreated === undefined) return;
    let anchorId: string | undefined;
    let userId: string | undefined;
    for (let index = session.transcript.length - 1; index >= 0; index--) {
      const entry = session.transcript[index]!;
      if (entry.role === "user") { userId = entry.id; break; }
      if (anchorId === undefined) {
        if (entry.role === "assistant" && entry.text.length > 0) anchorId = entry.id;
        else if (entry.event !== undefined && ["message_delta", "tool_call", "tool_call_update", "thought_delta", "compaction_started", "compaction_completed", "compaction_failed", "subagent_update", "subagent_event", "subagent_message"].includes(entry.event.type)) return;
      }
    }
    if (anchorId === undefined || userId === undefined) return;
    const cursor: StoredCursor = { id: newId("cur"), messageId: userId, endAnchorMessageId: anchorId };
    await this.store.saveCursorAsync(session.id, cursor.id, this.makeCheckpoint(session));
    const cursors = session.cursors ?? (session.cursors = []);
    cursors.push(cursor);
    const invalidated = cursors.length > MAX_CHECKPOINTS ? cursors.splice(0, cursors.length - MAX_CHECKPOINTS) : [];
    await this.persistSessionAsync(session, host);
    for (const old of invalidated) {
      try { await this.store.deleteCursorAsync(session.id, old.id); }
      catch (error) { host.debug?.(`Could not remove expired cursor ${old.id}: ${errorMessage(error)}`); }
    }
    await host.cursorCreated(cursor, invalidated.map((old) => old.id));
  }

  async cursorCheckpoint(session: AgentSession, cursorId: string): Promise<SessionCheckpoint> {
    const cursor = session.cursors?.find((entry) => entry.id === cursorId);
    if (cursor === undefined || !session.transcript.some((entry) => entry.role === "user" && entry.id === cursor.messageId) ||
        (cursor.endAnchorMessageId !== undefined && !session.transcript.some((entry) => entry.role === "assistant" && entry.id === cursor.endAnchorMessageId))) {
      throw new HarnessError("Unknown or invalid session cursor.");
    }
    let checkpoint: unknown;
    try { checkpoint = await this.store.loadCursorAsync(session.id, cursorId); }
    catch { throw new HarnessError("Session cursor checkpoint is unavailable."); }
    if (!isPlainRecord(checkpoint) || !Array.isArray(checkpoint.messages) ||
        !Array.isArray(checkpoint.archivedMessages) || !Array.isArray(checkpoint.transcript)) {
      throw new HarnessError("Session cursor checkpoint is invalid.");
    }
    return checkpoint as unknown as SessionCheckpoint;
  }

  applyCursorCheckpoint(session: AgentSession, checkpoint: SessionCheckpoint, preservePlan = false): void {
    const title = session.title;
    const todos = session.todos;
    this.restoreCheckpoint(session, checkpoint);
    session.title = title;
    if (preservePlan) session.todos = todos;
    session.undoStack = [];
    session.redoStack = [];
  }

  async rewindToCursor(
    session: AgentSession,
    cursorId: string,
    options?: { allowEndCursor?: boolean },
  ): Promise<void> {
    const targetCursor = session.cursors?.find((cursor) => cursor.id === cursorId);
    if (options?.allowEndCursor !== true && targetCursor?.endAnchorMessageId !== undefined) {
      throw new HarnessError("This cursor does not support rewind.");
    }
    const checkpoint = await this.cursorCheckpoint(session, cursorId);
    const oldCheckpoint = this.makeCheckpoint(session);
    const oldCursors = session.cursors ?? [];
    const oldProviderResponseState = session.providerResponseState;
    const oldUndoStack = session.undoStack;
    const oldRedoStack = session.redoStack;
    const index = oldCursors.findIndex((cursor) => cursor.id === cursorId);
    this.applyCursorCheckpoint(session, checkpoint, true);
    session.cursors = oldCursors.slice(0, index);
    try { await this.persistSessionAsync(session); }
    catch (error) {
      this.restoreCheckpoint(session, oldCheckpoint);
      session.cursors = oldCursors;
      session.providerResponseState = oldProviderResponseState;
      session.undoStack = oldUndoStack;
      session.redoStack = oldRedoStack;
      throw error;
    }
    for (const removed of oldCursors.slice(index)) {
      try { await this.store.deleteCursorAsync(session.id, removed.id); } catch { /* The persisted cursor list is authoritative. */ }
    }
    session.undoneSubagentIds = undefined;
    await this.pruneUnreferencedSubagents(session);
  }

  private async referencedSubagentIds(session: AgentSession): Promise<Set<string>> {
    const retainedChildren = new Set<string>();
    for (const entry of session.transcript) {
      const event = entry.event;
      if (event?.type === "subagent_update" || event?.type === "subagent_message" || event?.type === "subagent_event") {
        retainedChildren.add(event.sessionId);
      } else if (event?.type === "tool_call_update" && isPlainRecord(event.rawOutput)) {
        if (typeof event.rawOutput.session_id === "string") retainedChildren.add(event.rawOutput.session_id);
        if (typeof event.rawOutput.subagent_id === "string") retainedChildren.add(event.rawOutput.subagent_id);
      }
    }
    const candidateIds = new Set<string>(session.subagents?.keys() ?? []);
    try {
      for (const child of await this.store.listSubagentSessionsAsync(session.id)) {
        candidateIds.add(child.id);
      }
    } catch {
      // Fall back to in-memory candidates if store listing fails.
    }
    const remaining = [...candidateIds].filter((id) => !retainedChildren.has(id));
    if (remaining.length > 0) {
      const scanMessages = (messages: readonly WireMessage[]) => {
        for (const message of messages) {
          if (message.role !== "tool" || typeof message.content !== "string") continue;
          for (const id of remaining) {
            if (
              !retainedChildren.has(id) &&
              (message.content.includes(`Subagent ${id} finished:`) ||
                message.content.includes(`background subagent ${id}`) ||
                message.content.includes(`subagent ${id}`) ||
                message.content.includes(`subagent_id: ${id}`))
            ) {
              retainedChildren.add(id);
            }
          }
        }
      };
      scanMessages(session.messages);
      scanMessages(session.archivedMessages);
    }
    return retainedChildren;
  }

  private async pruneUnreferencedSubagents(session: AgentSession): Promise<void> {
    const retainedChildren = await this.referencedSubagentIds(session);
    try {
      await this.store.deleteSubagentSessionsAsync(session.id, retainedChildren);
      if (session.subagents !== undefined) {
        for (const id of [...session.subagents.keys()]) {
          if (!retainedChildren.has(id)) session.subagents.delete(id);
        }
      }
      if (session.storedSubagentSummaries !== undefined) {
        for (const id of [...session.storedSubagentSummaries.keys()]) {
          if (!retainedChildren.has(id)) session.storedSubagentSummaries.delete(id);
        }
      }
    } catch { /* The persisted rewind/undo has already completed; parent deletion can retry cleanup. */ }
  }

  private pruneCursors(session: AgentSession): StoredCursor[] {
    const messageIds = new Set(session.transcript.filter((entry) => entry.role === "user").map((entry) => entry.id));
    const assistantIds = new Set(session.transcript.filter((entry) => entry.role === "assistant").map((entry) => entry.id));
    const isValid = (cursor: StoredCursor): boolean => messageIds.has(cursor.messageId) &&
      (cursor.endAnchorMessageId === undefined || assistantIds.has(cursor.endAnchorMessageId));
    const removed = (session.cursors ?? []).filter((cursor) => !isValid(cursor));
    session.cursors = (session.cursors ?? []).filter(isValid);
    return removed;
  }

  private async deleteUndoneSubagents(session: AgentSession): Promise<void> {
    const ids = session.undoneSubagentIds;
    if (ids === undefined || ids.size === 0) return;
    session.undoneSubagentIds = undefined;
    for (const id of ids) {
      session.subagents?.delete(id);
      session.storedSubagentSummaries?.delete(id);
      try {
        const summary = await this.store.getSummaryAsync(id);
        if (summary.subagentParentSessionId === session.id) {
          await this.store.deleteAsync(id);
        }
      } catch {
        // Ignore if already deleted.
      }
    }
  }

  private async setSubagentUndoneFlag(session: AgentSession, subagentId: string, undone: boolean): Promise<void> {
    const entry = session.subagents?.get(subagentId);
    if (entry !== undefined) {
      await this.persistSubagentState(session, entry, undone, { requireExisting: undone });
      return;
    }
    try {
      await this.store.updateAsync(subagentId, (stored) => {
        if (stored.subagentParentSessionId !== session.id) return false;
        const base = stored.subagentState ?? {
          status: "completed" as const,
          turns: Math.max(1, stored.transcript.filter((item) => item.role === "user").length),
          startedAt: stored.createdAt,
          finishedAt: stored.updatedAt,
          stopReason: "end_turn",
        };
        stored.subagentState = undone
          ? { ...base, undone: true }
          : (() => {
              const { undone: _removed, ...rest } = base;
              return rest;
            })();
        return true;
      });
    } catch {
      // Best-effort metadata update.
    }
  }

  public async undoSession(session: AgentSession, options?: { persist?: boolean }): Promise<string> {
    if (session.shellJobs.hasRunningJobs() || (session.activeSubagents?.size ?? 0) > 0) {
      return "Cannot undo while background jobs or subagents are running.";
    }
    const undoStack = session.undoStack ?? [];
    if (undoStack.length === 0) return "Nothing to undo.";
    const beforeIds = await this.referencedSubagentIds(session);
    const redoStack = session.redoStack ?? (session.redoStack = []);
    redoStack.push(this.makeCheckpoint(session));
    const checkpoint = undoStack.pop()!;
    this.restoreCheckpoint(session, checkpoint);
    const afterIds = await this.referencedSubagentIds(session);
    for (const id of beforeIds) {
      if (!afterIds.has(id)) {
        (session.undoneSubagentIds ??= new Set()).add(id);
        await this.setSubagentUndoneFlag(session, id, true);
      }
    }
    const removed = this.pruneCursors(session);
    if (options?.persist !== false) {
      await this.persistSessionAsync(session);
      for (const cursor of removed) {
        try { await this.store.deleteCursorAsync(session.id, cursor.id); } catch { /* The persisted cursor list is authoritative. */ }
      }
    }
    return "Undid the previous turn.";
  }

  public async redoSession(session: AgentSession, options?: { persist?: boolean }): Promise<string> {
    if (session.shellJobs.hasRunningJobs() || (session.activeSubagents?.size ?? 0) > 0) {
      return "Cannot redo while background jobs or subagents are running.";
    }
    const redoStack = session.redoStack ?? [];
    if (redoStack.length === 0) return "Nothing to redo.";
    const undoStack = session.undoStack ?? (session.undoStack = []);
    undoStack.push(this.makeCheckpoint(session));
    const checkpoint = redoStack.pop()!;
    this.restoreCheckpoint(session, checkpoint);
    if (session.undoneSubagentIds !== undefined && session.undoneSubagentIds.size > 0) {
      const restoredIds = await this.referencedSubagentIds(session);
      if (Boolean(session.deleted) || Boolean(session.backgroundWorkCancelled)) {
        const previous = undoStack.pop();
        if (previous !== undefined) this.restoreCheckpoint(session, previous);
        redoStack.push(checkpoint);
        return "Cannot redo after the session was closed.";
      }
      for (const id of restoredIds) {
        if (session.undoneSubagentIds?.has(id)) {
          await this.setSubagentUndoneFlag(session, id, false);
          if (Boolean(session.deleted) || Boolean(session.backgroundWorkCancelled)) {
            await this.setSubagentUndoneFlag(session, id, true);
            break;
          }
          session.undoneSubagentIds?.delete(id);
        }
      }
      if (session.undoneSubagentIds?.size === 0) session.undoneSubagentIds = undefined;
    }
    if (Boolean(session.deleted) || Boolean(session.backgroundWorkCancelled)) {
      const previous = undoStack.pop();
      if (previous !== undefined) this.restoreCheckpoint(session, previous);
      redoStack.push(checkpoint);
      return "Cannot redo after the session was closed.";
    }
    const removed = this.pruneCursors(session);
    if (options?.persist !== false) {
      await this.persistSessionAsync(session);
      for (const cursor of removed) {
        try { await this.store.deleteCursorAsync(session.id, cursor.id); } catch { /* The persisted cursor list is authoritative. */ }
      }
    }
    return "Redid the undone turn.";
  }

  private precomputeMatches(
    session: AgentSession,
    messages: readonly WireMessage[],
    historySummary: string | undefined,
    requiredOlder?: readonly WireMessage[],
  ): boolean {
    if (session.historySummary !== historySummary) return false;
    if (messages.length === 0 || session.messages.length < messages.length) return false;
    if (requiredOlder !== undefined && requiredOlder.length !== messages.length) return false;
    // Messages are replaced, never edited in place, so comparing the objects is enough.
    for (let index = 0; index < messages.length; index++) {
      if (session.messages[index] !== messages[index]) return false;
      if (requiredOlder !== undefined && requiredOlder[index] !== messages[index]) return false;
    }
    return true;
  }

  private automaticCompactionAttempt(session: AgentSession, older: readonly WireMessage[]): AutomaticCompactionAttempt {
    const attempts = (session.automaticCompactionAttempts ??= new Map());
    const historySummary = session.historySummary;
    const config = this.configForSession(session);
    const existing = attempts.get(older.length);
    if (existing !== undefined && existing.config === config && existing.model === session.model &&
        existing.effort === session.reasoningEffort &&
        this.precomputeMatches(session, existing.messages, existing.historySummary, older)) {
      return existing;
    }
    const attempt: AutomaticCompactionAttempt = {
      messages: older,
      historySummary,
      model: session.model,
      effort: session.reasoningEffort,
      config,
      failures: 0,
    };
    attempts.set(older.length, attempt);
    // Overflow recovery can try both the normal prefix and all completed turns.
    if (attempts.size > 2) attempts.delete(attempts.keys().next().value!);
    return attempt;
  }

  private awaitPrecompute(
    session: AgentSession,
    inflight: PrecomputeInFlight,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    if (signal.aborted) {
      if (inflight.waiters === 0 && session.precomputeInFlight === inflight) {
        session.precomputeInFlight = undefined;
        inflight.controller.abort();
      }
      return Promise.reject(abortError());
    }
    inflight.waiters += 1;
    return new Promise<string | undefined>((resolve, reject) => {
      let settled = false;
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        signal.removeEventListener("abort", onAbort);
        inflight.waiters = Math.max(0, inflight.waiters - 1);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (inflight.waiters === 0 && session.precomputeInFlight === inflight) {
          session.precomputeInFlight = undefined;
          inflight.controller.abort();
        }
        reject(abortError());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      inflight.promise.then(
        (summary) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(summary);
        },
        () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(undefined);
        },
      );
    });
  }

  private maybeSchedulePrecompute(
    session: AgentSession,
    host: AgentHost,
    requestConfig: HarnessConfig,
    tools: readonly ToolDefinition[],
  ): void {
    const sessionCfg = this.configForSession(session);
    if (sessionCfg.autoCompact === false) return;
    if (sessionCfg.precomputeCompaction === false) return;
    if (session.deleted === true) return;
    const policy = this.compactionSettings(session);
    const estimate = this.currentContextTokens(session, tools);
    if (estimate > policy.threshold) return;
    if (estimate < resolvePrecomputeTrigger(policy.windowSize, policy.threshold)) return;
    const { older } = this.olderCompletedTurns(session, policy.keepRecentTokens);
    if (older.length === 0) return;
    const historySummary = session.historySummary;
    const cached = session.precomputedCompaction;
    if (
      cached !== undefined &&
      this.precomputeMatches(session, cached.messages, cached.historySummary, older)
    ) {
      return;
    }
    const inflight = session.precomputeInFlight;
    if (
      inflight !== undefined &&
      this.precomputeMatches(session, inflight.messages, inflight.historySummary, older)
    ) {
      return;
    }
    const attempt = this.automaticCompactionAttempt(session, older);
    if (attempt.failures >= MAX_AUTOMATIC_COMPACTION_FAILURES) return;
    this.resetPrecompute(session, true);
    const controller = new AbortController();
    const snapshot = [...older];
    const state: PrecomputeInFlight = {
      messages: snapshot,
      historySummary,
      controller,
      promise: Promise.resolve(undefined),
      waiters: 0,
    };
    session.precomputeInFlight = state;
    state.promise = (async (): Promise<string | undefined> => {
      try {
        const summary = await this.runCompaction(
          session,
          snapshot,
          host,
          controller.signal,
          requestConfig,
          undefined,
          { silent: true, historySummary, automaticAttempt: attempt },
        );
        if (session.precomputeInFlight === state && session.deleted !== true && !controller.signal.aborted) {
          session.precomputedCompaction = {
            messages: snapshot,
            historySummary,
            summary,
          };
          host.debug?.("Compaction summary precomputed in the background.");
        }
        return summary;
      } catch (error) {
        if (!controller.signal.aborted && !isAbortError(error)) {
          host.debug?.(`Background compaction precompute failed: ${errorMessage(error)}`);
        }
        return undefined;
      } finally {
        if (session.precomputeInFlight === state) session.precomputeInFlight = undefined;
      }
    })();
  }

  private async compactOlderCompletedTurns(
    session: AgentSession,
    keepRecentTokens: number,
    host: AgentHost,
    signal: AbortSignal,
    requestConfig: HarnessConfig,
    trigger: CompactionTrigger = "auto",
  ): Promise<boolean> {
    const { older, recent, lastUserIndex } = this.olderCompletedTurns(session, keepRecentTokens);
    if (older.length === 0) return false;
    let summary: string | undefined;
    const cached = session.precomputedCompaction;
    if (
      cached !== undefined &&
      this.precomputeMatches(session, cached.messages, cached.historySummary, older)
    ) {
      summary = cached.summary;
    } else {
      const inflight = session.precomputeInFlight;
      if (
        inflight !== undefined &&
        this.precomputeMatches(session, inflight.messages, inflight.historySummary, older)
      ) {
        const precomputed = await this.awaitPrecompute(session, inflight, signal);
        if (precomputed !== undefined) summary = precomputed;
      }
    }
    if (summary === undefined) {
      const attempt = this.automaticCompactionAttempt(session, older);
      if (attempt.failures >= MAX_AUTOMATIC_COMPACTION_FAILURES) {
        // Keep media compaction fail-closed so recovery cannot prune attachment context.
        if (attempt.mediaFailure !== undefined) throw attempt.mediaFailure;
        return false;
      }
      this.resetPrecompute(session, true);
      summary = await this.runCompaction(session, older, host, signal, requestConfig, undefined, { automaticAttempt: attempt });
    } else {
      this.resetPrecompute(session, true);
      const compactionId = newId("compact");
      await host.emit({ type: "compaction_started", compactionId });
      throwIfAborted(signal);
      await host.emit({ type: "compaction_completed", compactionId, summary });
    }
    throwIfAborted(signal);
    session.historySummary = summary;
    this.archiveMessages(session, older);
    const keptMessages = [...recent, ...session.messages.slice(lastUserIndex)];
    session.messages = keptMessages;
    this.recordCompaction(session, trigger, older.length, keptMessages);
    this.clearProviderMeasurement(session);
    return true;
  }

  private async compactActiveTurn(
    session: AgentSession,
    host: AgentHost,
    signal: AbortSignal,
    requestConfig: HarnessConfig,
    trigger: "auto" | "overflow",
  ): Promise<boolean> {
    const messages = session.messages;
    const requestIndex = messages.findLastIndex((message) => message.role === "user" && message.origin !== "tool");
    if (requestIndex < 0) return false;
    const previousIndex = messages.findLastIndex((message) => message.activeTurnSummary === true);
    let start = Math.max(requestIndex, previousIndex) + 1;
    if (messages[start]?.role !== "assistant") return false;

    const policy = this.compactionSettings(session);
    const tokenScale = Math.max(1, session.tokenEstimateRatio ?? 1);
    const keepTokens = Math.max(1_000, policy.keepRecentTokens);
    const limit = Math.min(MAX_ACTIVE_COMPACTION_INPUT_TOKENS, Math.floor(policy.windowSize / 2));
    let remainingTokens = messages.slice(start).reduce((tokens, message) => tokens + estimateMessageTokens(message, tokenScale), 0);
    const batches: Array<{ end: number; tokens: number }> = [];
    let batchTokens = 0;
    let exchangeTokens = 0;
    let exchangeHasAttachment = false;
    for (let index = start; index < messages.length; index++) {
      const message = messages[index]!;
      const tokens = estimateMessageTokens(message, tokenScale);
      exchangeTokens += tokens;
      remainingTokens -= tokens;
      exchangeHasAttachment ||= message.role === "system" ||
        (Array.isArray(message.content) && message.content.some((part) => part.type !== "text"));
      if (messages[index + 1]?.role !== "assistant") continue;
      if (remainingTokens < keepTokens) break;

      // Preserve an exchange that cannot be summarized whole. If it comes before
      // any viable batch, start looking again on the other side of it.
      if (exchangeHasAttachment || batchTokens + exchangeTokens > limit) {
        if (batches.length > 0) break;
        start = index + 1;
        batchTokens = 0;
      } else {
        batchTokens += exchangeTokens;
        if (batchTokens >= PRUNE_MIN_SAVING_TOKENS) batches.push({ end: index + 1, tokens: batchTokens });
      }
      exchangeTokens = 0;
      exchangeHasAttachment = false;
    }
    const batch = batches.at(-1);
    if (batch === undefined) return false;
    const smaller = batches.findLast((item) => item.tokens <= batch.tokens / 2) ?? batches[0]!;
    const previous = start - 1 === previousIndex ? messages[previousIndex] : undefined;
    const source = {
      request: messages[requestIndex]!,
      first: messages[start]!,
      previous,
      historySummary: session.historySummary,
      config: this.configForSession(session),
      model: session.model,
      effort: session.reasoningEffort,
    };
    const failed = this.failedActiveCompactions.get(session);
    if (failed?.request === source.request && failed.first === source.first && failed.previous === previous && failed.historySummary === source.historySummary &&
        failed.config === source.config && failed.model === source.model && failed.effort === source.effort) return false;

    this.resetPrecompute(session, true);
    for (const attempt of smaller === batch ? [batch] : [batch, smaller]) {
      const older = messages.slice(start, attempt.end);
      let summary: string;
      try {
        summary = await this.runCompaction(session, older, host, signal, requestConfig,
          ACTIVE_TURN_COMPACTION_INSTRUCTIONS, {
            activeRequest: source.request,
            historySummary: previous === undefined ? undefined : wireContentText(previous.content),
          });
      } catch (error) {
        throwIfAborted(signal);
        host.debug?.(`Current-turn compaction failed: ${errorMessage(error)}`);
        if (!isCompactionSizeFailure(error)) return false;
        continue;
      }
      throwIfAborted(signal);
      this.recordActiveTurnCompaction(session, previous === undefined ? start : start - 1, start, attempt.end, summary, trigger);
      return true;
    }
    this.failedActiveCompactions.set(session, source);
    return false;
  }

  private recordActiveTurnCompaction(
    session: AgentSession,
    summaryIndex: number,
    start: number,
    end: number,
    summary: string,
    trigger: "auto" | "overflow",
  ): void {
    const older = session.messages.slice(start, end);
    const kept: WireMessage[] = [
      ...session.messages.slice(0, summaryIndex),
      { role: "assistant", activeTurnSummary: true, content: `Working summary of earlier steps in this turn:\n\n${summary}` },
      ...session.messages.slice(end),
    ];
    this.archiveMessages(session, older);
    session.messages = kept;
    this.recordCompaction(session, trigger, older.length, kept);
    this.clearProviderMeasurement(session);
  }

  private async autoCompactIfNeeded(
    session: AgentSession,
    host: AgentHost,
    signal: AbortSignal,
    requestConfig: HarnessConfig,
    tools: readonly ToolDefinition[],
  ): Promise<void> {
    if (this.configForSession(session).autoCompact === false) return;
    const policy = this.compactionSettings(session);
    const initialEstimate = this.currentContextTokens(session, tools);
    if (initialEstimate <= policy.threshold) {
      this.maybeSchedulePrecompute(session, host, requestConfig, tools);
      return;
    }

    const transaction = beginCompactionTransaction(session, host);
    const compactionHost = transaction.host;
    let compacted = false;
    try {
      compacted = await this.compactOlderCompletedTurns(
        session,
        policy.keepRecentTokens,
        compactionHost,
        signal,
        requestConfig,
      );
      throwIfAborted(signal);
    } catch (error) {
      if (signal.aborted || error instanceof MediaCompactionError) {
        const reason = signal.aborted ? abortError() : error;
        await transaction.rollback(reason);
        throw reason;
      }
      host.debug?.(`Automatic compaction failed: ${errorMessage(error)}`);
    }

    try {
      if (this.currentContextTokens(session, tools) > policy.threshold) {
        compacted = await this.compactActiveTurn(session, compactionHost, signal, requestConfig, "auto") || compacted;
      }
      throwIfAborted(signal);
    } catch (error) {
      await transaction.rollback(error);
      throw error;
    }
    let pruned = false;
    if (this.currentContextTokens(session, tools) > policy.threshold) {
      const protectTokens = Math.min(
        PRUNE_PROTECT_TOKENS,
        Math.max(1_000, Math.floor(policy.windowSize * 0.05)),
      );
      pruned = this.pruneOldToolOutputs(session, policy.threshold, tools, {
        protectTokens,
        minSavingsTokens: PRUNE_MIN_SAVING_TOKENS,
      });
      if (pruned && session.lastCompaction !== undefined) {
        session.lastCompaction = { ...session.lastCompaction, prunedToolOutputs: true };
      }
    }
    let usedAfterAutoCompact: number | undefined;
    if (compacted || pruned) {
      this.clearProviderMeasurement(session);
      usedAfterAutoCompact = Math.max(0, Math.round(this.estimatedContextTokens(session, tools)));
      session.contextUsedTokens = usedAfterAutoCompact;
      try {
        await this.persistSessionAsync(session, host);
      } catch (error) {
        await transaction.rollback(error);
        throw error;
      }
    }
    await transaction.publish();
    if (compacted || pruned) {
      await this.emitUsage(host, session, usedAfterAutoCompact!);
      if (!signal.aborted) this.maybeSchedulePrecompute(session, host, requestConfig, tools);
    }
  }

  private async forceReduceContext(
    session: AgentSession,
    host: AgentHost,
    signal: AbortSignal,
    requestConfig: HarnessConfig,
    tools: readonly ToolDefinition[],
    targetTokens: number,
  ): Promise<boolean> {
    const policy = this.compactionSettings(session);
    const transaction = beginCompactionTransaction(session, host);
    const recoveryHost = transaction.host;
    const abortRecovery = async (error: unknown): Promise<void> => {
      if (!signal.aborted && !(error instanceof MediaCompactionError)) return;
      const reason = signal.aborted ? abortError() : error;
      await transaction.rollback(reason);
      if (signal.aborted) throw reason;
      throw error;
    };
    let changed = false;
    try {
      const compacted = await this.compactOlderCompletedTurns(
        session,
        policy.keepRecentTokens,
        recoveryHost,
        signal,
        requestConfig,
        "overflow",
      );
      throwIfAborted(signal);
      if (compacted) changed = true;
    } catch (error) {
      await abortRecovery(error);
      host.debug?.(`Overflow compaction pass failed: ${errorMessage(error)}`);
    }

    try {
      if (!changed || this.estimatedContextTokens(session, tools) > targetTokens) {
        changed = await this.compactActiveTurn(session, recoveryHost, signal, requestConfig, "overflow") || changed;
      }
      throwIfAborted(signal);
    } catch (error) {
      await transaction.rollback(error);
      throw error;
    }
    if (!changed || this.estimatedContextTokens(session, tools) > targetTokens) {
      const protectTokens = Math.min(
        PRUNE_PROTECT_TOKENS,
        Math.max(1_000, Math.floor(policy.windowSize * 0.03)),
      );
      if (
        this.pruneOldToolOutputs(session, targetTokens, tools, {
          protectTokens,
          minSavingsTokens: 50,
        })
      ) {
        changed = true;
        if (session.lastCompaction !== undefined) {
          session.lastCompaction = { ...session.lastCompaction, prunedToolOutputs: true };
        }
      }
    }

    if (!changed || this.estimatedContextTokens(session, tools) > targetTokens) {
      try {
        const compacted = await this.compactOlderCompletedTurns(
          session,
          0,
          recoveryHost,
          signal,
          requestConfig,
          "overflow",
        );
        throwIfAborted(signal);
        if (compacted) changed = true;
      } catch (error) {
        await abortRecovery(error);
        host.debug?.(`Overflow full-tail compaction failed: ${errorMessage(error)}`);
      }
    }

    if (signal.aborted) await abortRecovery(abortError());
    if (!changed || this.estimatedContextTokens(session, tools) > targetTokens) {
      const lastUserIndex = session.messages.findLastIndex(
        (message) => message.role === "user" && message.origin !== "tool",
      );
      if (lastUserIndex >= 0 && lastUserIndex < session.messages.length - 1) {
        const previous = session.messages[lastUserIndex + 1];
        const hasActiveSummary = previous?.activeTurnSummary === true;
        const start = lastUserIndex + (hasActiveSummary ? 2 : 1);
        const tail = session.messages.slice(start);
        const keepSummaryInTurn = hasActiveSummary || tail.some((message) => message.activeTurnSummary === true);
        try {
          this.resetPrecompute(session, true);
          const summary = await this.runCompaction(session, tail, recoveryHost, signal, requestConfig, undefined,
            keepSummaryInTurn ? { historySummary: hasActiveSummary ? wireContentText(previous.content) : undefined } : undefined);
          throwIfAborted(signal);
          if (keepSummaryInTurn) {
            this.recordActiveTurnCompaction(session, lastUserIndex + 1, start, session.messages.length, summary, "overflow");
          } else {
            session.historySummary = summary;
            this.archiveMessages(session, tail);
            const keptMessages = session.messages.slice(0, lastUserIndex + 1);
            session.messages = keptMessages;
            this.recordCompaction(session, "overflow", tail.length, keptMessages);
            this.clearProviderMeasurement(session);
          }
          changed = true;
        } catch (error) {
          await abortRecovery(error);
          host.debug?.(`Overflow current-turn compaction failed: ${errorMessage(error)}`);
        }
      }
    }

    try {
      throwIfAborted(signal);
    } catch (error) {
      await abortRecovery(error);
      throw error;
    }
    let usedAfterRecovery: number | undefined;
    if (changed) {
      this.clearProviderMeasurement(session);
      usedAfterRecovery = Math.max(0, Math.round(this.estimatedContextTokens(session, tools)));
      session.contextUsedTokens = usedAfterRecovery;
      try {
        await this.persistSessionAsync(session, host);
      } catch (error) {
        await transaction.rollback(error);
        throw error;
      }
    }
    await transaction.publish();
    if (changed) {
      await this.emitUsage(host, session, usedAfterRecovery!);
      if (!signal.aborted) this.maybeSchedulePrecompute(session, host, requestConfig, tools);
    }
    return changed && this.estimatedContextTokens(session, tools) < policy.windowSize;
  }

  private async requestToolPermission(
    request: PermissionRequest,
    host: AgentHost,
    signal: AbortSignal,
    options?: { suppressCancelUpdate?: () => boolean },
  ): Promise<string | undefined> {
    let outcome: PermissionOutcome;
    try {
      outcome = await host.requestPermission(request, signal);
    } catch (error) {
      if (signal.aborted) {
        if (!options?.suppressCancelUpdate?.()) {
          await host.emit({
            type: "tool_call_update",
            toolCallId: request.toolCallId,
            status: "failed",
            content: textUpdate("Cancelled."),
          });
        }
        throw abortError();
      }
      const message = `Permission request failed: ${errorMessage(error)}`;
      await host.emit({
        type: "tool_call_update",
        toolCallId: request.toolCallId,
        status: "failed",
        content: textUpdate(`Error: ${message}`),
      });
      return `Error: ${message}`;
    }
    if (outcome === "cancelled" || signal.aborted) {
      if (!options?.suppressCancelUpdate?.()) {
        await host.emit({
          type: "tool_call_update",
          toolCallId: request.toolCallId,
          status: "failed",
          content: textUpdate("Permission request cancelled."),
        });
      }
      throw new CancelledWithOutputError("Error: Cancelled by the user before this tool ran.");
    }
    if (outcome !== "allow") {
      await host.emit({
        type: "tool_call_update",
        toolCallId: request.toolCallId,
        status: "failed",
        content: textUpdate("Permission denied by the user."),
      });
      return "Error: Permission denied by the user. Do not retry this exact action unless the user changes their mind; choose another approach or explain what is blocked.";
    }
    return undefined;
  }

  private async reserveSessionImages(
    session: AgentSession,
    reservedImages: ToolAttachment[],
    candidates: readonly ToolAttachment[],
  ): Promise<{ acceptedData: Set<string>; omitted: boolean }> {
    const previous = session.imageReserveChain ?? Promise.resolve();
    const run = previous.then(async () => {
      const unique = [...new Map(candidates.map((image) => [image.data, image])).values()];
      const toParts = (images: readonly ToolAttachment[]): WireContentPart[] => images.map(attachmentPart);
      const accepted: ToolAttachment[] = [];
      if (unique.length > 0) {
        try {
          await this.store.assertAttachmentCapacityAsync(session.id, session, toParts([...reservedImages, ...unique]));
          accepted.push(...unique);
        } catch (error) {
          if (!(error instanceof SessionAttachmentLimitError)) throw error;
          for (const image of unique) {
            try {
              await this.store.assertAttachmentCapacityAsync(session.id, session, toParts([...reservedImages, ...accepted, image]));
              accepted.push(image);
            } catch (candidateError) {
              if (!(candidateError instanceof SessionAttachmentLimitError)) throw candidateError;
            }
          }
        }
      }
      reservedImages.push(...accepted);
      return { acceptedData: new Set(accepted.map((image) => image.data)), omitted: accepted.length < unique.length };
    });
    const settled = run.then(() => undefined, () => undefined);
    session.imageReserveChain = settled;
    void settled.finally(() => {
      if (session.imageReserveChain === settled) session.imageReserveChain = undefined;
    });
    return await run;
  }

  private async runMcpToolCall(
    session: AgentSession,
    call: LlmToolCall,
    args: Record<string, unknown>,
    binding: McpToolBinding,
    host: AgentHost,
    signal: AbortSignal,
    pendingImages: ToolAttachment[],
    reservedImages: ToolAttachment[],
  ): Promise<string> {
    await host.emit({
      type: "tool_call",
      toolCallId: call.id,
      name: binding.mcpName,
      title: binding.title,
      kind: binding.kind,
      rawInput: args,
    });
    const permissionRequest: PermissionRequest = {
      toolCallId: call.id,
      name: binding.mcpName,
      title: binding.title,
      kind: binding.kind,
      rawInput: args,
    };
    let explicitlyApproved = false;
    if (binding.requiresPermission === true && session.fullAccess !== true) {
      const denied = await this.requestToolPermission(
        permissionRequest,
        host,
        signal,
      );
      if (denied !== undefined) return denied;
      explicitlyApproved = true;
    }
    await host.emit({
      type: "tool_call_update",
      toolCallId: call.id,
      status: "in_progress",
    });
    if (binding.requiresPermission === true && !explicitlyApproved && session.fullAccess !== true) {
      const denied = await this.requestToolPermission(permissionRequest, host, signal);
      if (denied !== undefined) return denied;
    }
    try {
      throwIfAborted(signal);
      const elicit =
        host.elicit === undefined
          ? undefined
          : (request: Parameters<NonNullable<AgentHost["elicit"]>>[0], elicitSignal: AbortSignal) =>
              host.elicit!(request, elicitSignal, call.id);
      const outcome = await binding.call(
        args,
        signal,
        elicit,
        host.mcpSessionId === undefined ? undefined : { sessionId: host.mcpSessionId, toolCallId: call.id },
        session.id,
      );
      throwIfAborted(signal);
      const candidates: ToolAttachment[] = [...(outcome.images ?? [])];
      for (const block of outcome.acpContent ?? []) {
        if (block.type === "content" && block.content.type === "image") candidates.push(block.content);
      }
      const { acceptedData, omitted } = await this.reserveSessionImages(session, reservedImages, candidates);
      if (outcome.images !== undefined) pendingImages.push(...outcome.images.filter((image) => acceptedData.has(image.data)));
      const output = omitted ? truncateMiddle(`${outcome.text}\n${TOOL_IMAGE_QUOTA_OMISSION}`, MAX_MODEL_OUTPUT_CHARS) : outcome.text;
      const content = outcome.acpContent?.filter((block) =>
        block.type !== "content" || block.content.type !== "image" || acceptedData.has(block.content.data));
      if (omitted && content !== undefined) content.push({ type: "content", content: { type: "text", text: TOOL_IMAGE_QUOTA_OMISSION } });
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status: outcome.isError ? "failed" : "completed",
        content: content ?? textUpdate(output),
        rawOutput: outcome.rawOutput ?? { output },
      });
      return outcome.isError && !output.startsWith("Error:")
        ? `Error: ${output}`
        : output;
    } catch (error) {
      if (signal.aborted) {
        const detailedAbort =
          isAbortError(error) && error.message.length > 0 && error.message !== "Aborted";
        await host.emit({
          type: "tool_call_update",
          toolCallId: call.id,
          status: "failed",
          content: textUpdate(detailedAbort ? `Cancelled. ${error.message}` : "Cancelled."),
        });
        throw abortError(detailedAbort ? error.message : "Aborted");
      }
      const message = errorMessage(error);
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status: "failed",
        content: textUpdate(`Error: ${message}`),
      });
      return `Error: ${message}`;
    }
  }

  private async runTodoToolCall(
    session: AgentSession,
    call: LlmToolCall,
    args: Record<string, unknown>,
    host: AgentHost,
  ): Promise<{ output: string; status: "completed" | "failed"; rawOutput?: unknown }> {
    const rawTodos = Array.isArray(args.todos) ? args.todos : [];
    const todos: PlanItem[] = rawTodos.map((entry) => {
      const record = isPlainRecord(entry) ? entry : {};
      const status = record.status === "in_progress" || record.status === "completed" ? record.status : "pending";
      const priority = record.priority === "high" || record.priority === "low" ? record.priority : "medium";
      return {
        content: typeof record.content === "string" ? record.content.trim() : "",
        status,
        priority,
      };
    });
    session.todos = todos;
    await host.emit({
      type: "tool_call_update",
      toolCallId: call.id,
      status: "in_progress",
    });
    await host.emit({ type: "plan_update", todos });
    const output = `Updated todo list with ${todos.length} item(s).`;
    await this.persistSessionAsync(session, host);
    return { output, status: "completed", rawOutput: { todos } };
  }

  private resolveSubagentWaiters(entry: ManagedSubagent): void {
    const waiters = [...entry.waiters];
    entry.waiters.clear();
    for (const waiter of waiters) waiter();
  }

  private lastSubagentAssistantText(child: AgentSession, fromIndex = 0): string | undefined {
    const start = Math.max(0, Math.min(fromIndex, child.transcript.length));
    for (let index = child.transcript.length - 1; index >= start; index -= 1) {
      const entry = child.transcript[index]!;
      if (entry.role === "assistant") {
        const text = entry.text.trim();
        return text.length > 0 ? text : undefined;
      }
    }
    return undefined;
  }

  private lastSubagentTurnAssistantText(child: AgentSession): string | undefined {
    let lastUserIndex = -1;
    for (let index = child.transcript.length - 1; index >= 0; index -= 1) {
      if (child.transcript[index]?.role === "user") {
        lastUserIndex = index;
        break;
      }
    }
    return this.lastSubagentAssistantText(child, lastUserIndex + 1);
  }

  /** Does the lookup for a reopened session without blocking other sessions in this process. */
  private async loadStoredSubagents(session: AgentSession): Promise<void> {
    if (session.storedSubagentsLoaded === true) return;
    try {
      const summaries = await this.store.listSubagentSessionsAsync(session.id);
      const { cache, orphanedUndoneIds } = this.partitionStoredSubagents(session, summaries);
      for (const id of orphanedUndoneIds) {
        try {
          await this.store.deleteAsync(id);
        } catch {
          // Best-effort cleanup of orphaned undone subagents from earlier processes.
        }
      }
      session.storedSubagentSummaries = cache;
      session.storedSubagentsLoaded = true;
    } catch {
      // Ignore store listing failures; in-memory subagents remain authoritative.
    }
  }

  private partitionStoredSubagents(
    session: AgentSession,
    summaries: readonly SessionSummary[],
  ): { cache: Map<string, SessionSummary>; orphanedUndoneIds: string[] } {
    const cache = new Map<string, SessionSummary>();
    const orphanedUndoneIds: string[] = [];
    for (const summary of summaries) {
      if (summary.subagentParentSessionId !== session.id) continue;
      if (summary.subagentState?.undone === true && !session.undoneSubagentIds?.has(summary.id)) {
        orphanedUndoneIds.push(summary.id);
        continue;
      }
      cache.set(summary.id, summary);
    }
    return { cache, orphanedUndoneIds };
  }

  private syncChildFromParent(session: AgentSession, child: AgentSession): void {
    const childDisabledTools = [
      ...new Set([...(session.disabledTools ?? []), ...SUBAGENT_TOOL_NAMES]),
    ];
    child.disabledTools = childDisabledTools;
    this.setSessionFullAccess(child, session.fullAccess === true);
    if (session.efficientMode !== undefined) {
      this.setSessionEfficientMode(child, session.efficientMode);
    } else {
      child.efficientMode = undefined;
      const updated = applyEfficientModeToPrompt(
        child.systemPrompt,
        this.effectiveEfficientMode(session),
        child.efficientModeInjected === true,
      );
      child.systemPrompt = updated.systemPrompt;
      child.efficientModeInjected = updated.injected;
    }
    child.model = session.model;
    child.reasoningEffort = session.reasoningEffort;
    child.supportsImages = session.supportsImages;
    child.supportedEfforts = session.supportedEfforts;
    child.config = structuredClone(this.configForSession(session));
    if (session.configGeneration !== undefined) child.configGeneration = session.configGeneration;
    if (session.contextWindow !== undefined) child.contextWindow = session.contextWindow;
    if (session.maxOutputTokens !== undefined) child.maxOutputTokens = session.maxOutputTokens;
    child.mcpTools = [...session.mcpTools];
    child.extensionsLoaded = session.extensionsLoaded;
    if (session.hooks !== undefined) child.hooks = [...session.hooks];
    if (session.loadedPluginTools !== undefined) {
      child.loadedPluginTools = [...session.loadedPluginTools];
      child.pluginTools = this.bindPluginTools(child.loadedPluginTools, child);
    }
  }

  private subagentResultPreview(entry: ManagedSubagent): string | undefined {
    const raw =
      entry.status === "failed"
        ? entry.error
        : entry.status === "running"
          ? this.lastSubagentAssistantText(entry.session, entry.runTranscriptStart)
          : entry.result;
    if (raw === undefined) return undefined;
    const normalized = raw.replace(/\s+/gu, " ").trim();
    return normalized.length === 0 ? undefined : truncateMiddle(normalized, 180);
  }

  private async persistSubagentState(
    parentSession: AgentSession,
    entry: ManagedSubagent,
    undone?: boolean,
    options?: { requireExisting?: boolean },
  ): Promise<void> {
    if (parentSession.deleted === true || entry.session.deleted === true) return;
    const preview = this.subagentResultPreview(entry);
    const isUndone = undone ?? parentSession.undoneSubagentIds?.has(entry.id) ?? false;
    entry.session.subagentState = {
      status: entry.status,
      turns: entry.turnCount,
      startedAt: entry.startedAt,
      ...(entry.finishedAt === undefined ? {} : { finishedAt: entry.finishedAt }),
      ...(entry.stopReason === undefined ? {} : { stopReason: entry.stopReason }),
      ...(entry.error === undefined ? {} : { error: entry.error }),
      ...(entry.unread ? { unread: true } : {}),
      ...(isUndone ? { undone: true } : {}),
      ...(preview === undefined ? {} : { resultPreview: preview }),
    };
    await this.persistSessionAsync(
      entry.session,
      undefined,
      options?.requireExisting === false ? undefined : { requireExisting: true },
    ).catch(() => {
      // Best-effort metadata persistence; active run continues.
    });
  }

  private persistedStatusFromSaved(
    saved: PersistedSubagentState | undefined,
    fallbackCreatedAt: string,
    fallbackUpdatedAt: string,
    fallbackTurns: number,
  ): {
    status: SubagentRunStatus;
    turns: number;
    startedAt: string;
    finishedAt?: string;
    stopReason?: StopReason | "error";
    error?: string;
    unread: boolean;
    resultPreview?: string;
    reloadedFromRunning: boolean;
  } {
    if (saved === undefined) {
      return {
        status: "completed",
        turns: fallbackTurns,
        startedAt: fallbackCreatedAt,
        finishedAt: fallbackUpdatedAt,
        stopReason: "end_turn",
        unread: false,
        reloadedFromRunning: false,
      };
    }
    const reloadedFromRunning = saved.status === "running";
    const normalizedStatus: SubagentRunStatus = reloadedFromRunning ? "cancelled" : saved.status;
    const stopReason =
      normalizedStatus === "cancelled"
        ? "cancelled"
        : (saved.stopReason as StopReason | "error" | undefined);
    return {
      status: normalizedStatus,
      turns: saved.turns,
      startedAt: saved.startedAt,
      finishedAt: saved.finishedAt ?? fallbackUpdatedAt,
      ...(stopReason === undefined ? {} : { stopReason }),
      ...(saved.error === undefined ? {} : { error: saved.error }),
      unread: reloadedFromRunning ? true : saved.unread === true,
      ...(saved.resultPreview === undefined ? {} : { resultPreview: saved.resultPreview }),
      reloadedFromRunning,
    };
  }

  private async resolveManagedSubagent(session: AgentSession, subagentId: string): Promise<ManagedSubagent | undefined> {
    if (session.undoneSubagentIds?.has(subagentId)) return undefined;
    const existing = session.subagents?.get(subagentId);
    if (existing !== undefined) return existing;
    const pending = session.loadingSubagents?.get(subagentId);
    if (pending !== undefined) return await pending;
    const loadPromise = (async (): Promise<ManagedSubagent | undefined> => {
      try {
        const summary = await this.store.getSummaryAsync(subagentId);
        if (summary.subagentParentSessionId !== session.id) return undefined;
        if (summary.subagentState?.undone === true) return undefined;
        const loaded = await this.loadSessionAsync(
          subagentId,
          session.cwd,
          session.additionalDirectories,
          session.clientSystemPrompt,
          {
            config: this.configForSession(session),
            ...(session.configGeneration === undefined ? {} : { configGeneration: session.configGeneration }),
          },
        );
        if (loaded.subagentParentSessionId !== session.id) return undefined;
        const alreadyLoaded = session.subagents?.get(subagentId);
        if (alreadyLoaded !== undefined) return alreadyLoaded;
        this.syncChildFromParent(session, loaded);
        const effectiveEfficientMode = this.effectiveEfficientMode(loaded);
        loaded.systemPrompt = buildSystemPrompt(loaded.workspace, session.clientSystemPrompt, {
          disabledTools: loaded.disabledTools,
          fullAccess: loaded.fullAccess === true,
          efficientMode: effectiveEfficientMode,
          debug: this.performanceLogger(this.configForSession(loaded)),
          onSkills: (skills) => {
            loaded.discoveredSkills = skills;
          },
        });
        loaded.efficientModeInjected = effectiveEfficientMode;
        const fallbackTurns = loaded.transcript.filter((entry) => entry.role === "user").length;
        const restored = this.persistedStatusFromSaved(
          loaded.subagentState,
          loaded.createdAt,
          loaded.updatedAt,
          fallbackTurns,
        );
        const result = restored.status === "completed" ? this.lastSubagentTurnAssistantText(loaded) : undefined;
        const entry: ManagedSubagent = {
          id: loaded.id,
          title: loaded.title ?? "Subagent",
          session: loaded,
          status: restored.status,
          startedAt: restored.startedAt,
          ...(restored.finishedAt === undefined ? {} : { finishedAt: restored.finishedAt }),
          ...(restored.stopReason === undefined ? {} : { stopReason: restored.stopReason }),
          ...(restored.error === undefined ? {} : { error: restored.error }),
          ...(result === undefined ? {} : { result }),
          turnCount: restored.turns,
          background: false,
          cancelRequested: restored.status === "cancelled",
          unread: restored.unread,
          stepCount: 0,
          runTranscriptStart: loaded.transcript.length,
          ...(restored.reloadedFromRunning ? { reloadedFromRunning: true } : {}),
          runId: 0,
          waiters: new Set(),
        };
        if (!this.runningSubagentIds.has(entry.id)) {
          (session.subagents ??= new Map()).set(entry.id, entry);
        }
        return entry;
      } catch {
        return undefined;
      }
    })();
    (session.loadingSubagents ??= new Map()).set(subagentId, loadPromise);
    try {
      return await loadPromise;
    } finally {
      if (session.loadingSubagents?.get(subagentId) === loadPromise) {
        session.loadingSubagents.delete(subagentId);
      }
    }
  }

  private listSubagentSnapshots(
    session: AgentSession,
  ): Array<{
    id: string;
    title: string;
    status: SubagentRunStatus;
    turns: number;
    startedAt: string;
    finishedAt?: string;
    stopReason?: StopReason | "error";
    background: boolean;
    unread: boolean;
    cancelling?: boolean;
    resultPreview?: string;
    reloadedFromRunning?: boolean;
  }> {
    const byId = new Map<
      string,
      {
        id: string;
        title: string;
        status: SubagentRunStatus;
        turns: number;
        startedAt: string;
        finishedAt?: string;
        stopReason?: StopReason | "error";
        background: boolean;
        unread: boolean;
        cancelling?: boolean;
        resultPreview?: string;
        reloadedFromRunning?: boolean;
      }
    >();
    const storedSummaries = session.storedSubagentSummaries ?? new Map<string, SessionSummary>();
    for (const summary of storedSummaries.values()) {
      if (summary.subagentState?.undone === true) continue;
      const restored = this.persistedStatusFromSaved(
        summary.subagentState,
        summary.createdAt,
        summary.updatedAt,
        1,
      );
      byId.set(summary.id, {
        id: summary.id,
        title: summary.title ?? "Subagent",
        status: restored.status,
        turns: restored.turns,
        startedAt: restored.startedAt,
        ...(restored.finishedAt === undefined ? {} : { finishedAt: restored.finishedAt }),
        ...(restored.stopReason === undefined ? {} : { stopReason: restored.stopReason }),
        background: false,
        unread: restored.unread,
        ...(restored.resultPreview === undefined ? {} : { resultPreview: restored.resultPreview }),
        ...(restored.reloadedFromRunning ? { reloadedFromRunning: true } : {}),
      });
    }
    for (const entry of session.subagents?.values() ?? []) {
      const preview = this.subagentResultPreview(entry);
      const displayStatus = entry.status === "running" && entry.cancelRequested ? "cancelling" : entry.status;
      byId.set(entry.id, {
        id: entry.id,
        title: entry.title,
        status: entry.status,
        turns: entry.turnCount,
        startedAt: entry.startedAt,
        ...(entry.finishedAt === undefined ? {} : { finishedAt: entry.finishedAt }),
        ...(entry.stopReason === undefined ? {} : { stopReason: entry.stopReason }),
        background: entry.background,
        unread: entry.unread,
        ...(displayStatus === "cancelling" ? { cancelling: true } : {}),
        ...(preview === undefined ? {} : { resultPreview: preview }),
        ...(entry.reloadedFromRunning ? { reloadedFromRunning: true } : {}),
      });
    }
    for (const id of session.undoneSubagentIds ?? []) {
      byId.delete(id);
    }
    return [...byId.values()].sort((left, right) => left.startedAt.localeCompare(right.startedAt));
  }

  private formatAccessModeLiveState(session: AgentSession): string | undefined {
    if (session.planMode) return "Plan mode is read only. Inspect the project and propose a plan. Do not make changes, run commands, or delegate.";
    if (session.fullAccessToggledMidSession !== true) return undefined;
    return session.fullAccess === true
      ? "Access mode update (supersedes the opening system prompt): Full access mode is now active. File tools can access paths outside the workspace roots, and automatic harness permission prompts are disabled for mutating file calls, shell calls, script runs, and plugin tools. This only turns off automatic harness prompts and does not override user, skill, or AGENTS.md instructions that require asking before acting."
      : `Access mode update (supersedes the opening system prompt): Full access mode is now off. File tools are restricted to the workspace roots (${session.workspace.roots.join(", ")}), and mutating file calls, shell calls, script runs, and plugin tools that require approval will request permission.`;
  }

  private formatUnreadSubagentNotice(
    session: AgentSession,
    snapshots?: readonly {
      id: string;
      title: string;
      status: string;
      turns: number;
      unread?: boolean;
      resultPreview?: string;
      reloadedFromRunning?: boolean;
    }[],
  ): string | undefined {
    if (session.subagentParentSessionId !== undefined) return undefined;
    const allUnread = (snapshots ?? this.listSubagentSnapshots(session)).filter(
      (item) => item.status !== "running" && item.unread === true,
    );
    if (allUnread.length === 0) return undefined;
    const selected = allUnread.slice(-MAX_UNREAD_NOTICE_SUBAGENTS);
    const omitted = allUnread.length - selected.length;
    const lines = selected.map((item) => {
      const note = item.reloadedFromRunning
        ? " (was running before session reload and is now cancelled)"
        : item.resultPreview !== undefined
          ? ` — ${truncateMiddle(item.resultPreview, 160)}`
          : "";
      return `- subagent_id: ${item.id} [${item.status}, unread, turns=${item.turns}]: ${item.title}${note}`;
    });
    const header =
      omitted > 0
        ? `Background subagent updates (showing ${selected.length} of ${allUnread.length} uncollected results, ${omitted} omitted — call subagent_list to view all or subagent_status to read full output):`
        : "Background subagent updates (uncollected results — call subagent_status to read full output):";
    return `${header}\n${lines.join("\n")}`;
  }

  private formatUnreadJobNotice(
    jobs?: readonly {
      id: string;
      command: string;
      status: string;
      exitCode: number | null;
      finishedAt?: string;
      unread?: boolean;
      stdoutBytes?: number;
      stderrBytes?: number;
    }[],
  ): string | undefined {
    if (jobs === undefined || jobs.length === 0) return undefined;
    const allUnread = jobs
      .map((job, index) => ({ job, index }))
      .filter(({ job }) => job.status !== "running" && job.unread === true)
      .sort((left, right) => {
        const leftTime = left.job.finishedAt ?? "";
        const rightTime = right.job.finishedAt ?? "";
        if (leftTime !== rightTime) return leftTime.localeCompare(rightTime);
        return left.index - right.index;
      })
      .map(({ job }) => job);
    if (allUnread.length === 0) return undefined;
    const selected = allUnread.slice(-MAX_UNREAD_NOTICE_SUBAGENTS);
    const omitted = allUnread.length - selected.length;
    const lines = selected.map((job) => {
      const statusLabel =
        job.exitCode !== null ? `${job.status}, exit ${job.exitCode}` : job.status;
      const command = truncateMiddle(job.command.replace(/\s+/gu, " ").trim(), 120);
      const streamNote =
        job.stdoutBytes !== undefined || job.stderrBytes !== undefined
          ? ` (stdout ${job.stdoutBytes ?? 0}B, stderr ${job.stderrBytes ?? 0}B)`
          : "";
      return `- job_id: ${job.id} [${statusLabel}, unread]: ${command}${streamNote}`;
    });
    const header =
      omitted > 0
        ? `Finished background shell jobs with unread output (showing ${selected.length} of ${allUnread.length}; call job_list to view all and job_output to read full output):`
        : "Finished background shell jobs with unread output (call job_output to read full output):";
    return `${header}\n${lines.join("\n")}`;
  }

  private formatSubagentSnapshot(
    entry: ManagedSubagent,
    options?: { waitTimedOutMs?: number },
  ): {
    output: string;
    rawOutput: Record<string, unknown>;
  } {
    const displayStatus = entry.status === "running" && entry.cancelRequested ? "cancelling" : entry.status;
    const lines = [
      `subagent_id: ${entry.id}`,
      `Title: ${entry.title}`,
      `Status: ${displayStatus}`,
      `Turns: ${entry.turnCount}`,
      `Started: ${entry.startedAt}`,
    ];
    if (entry.finishedAt !== undefined) lines.push(`Finished: ${entry.finishedAt}`);
    if (entry.stopReason !== undefined) lines.push(`Stop reason: ${entry.stopReason}`);
    const latestText =
      entry.status === "running"
        ? this.lastSubagentAssistantText(entry.session, entry.runTranscriptStart)
        : entry.result;
    if (entry.status === "running") {
      lines.push(`Steps: ${entry.stepCount}`);
      if (entry.activeTool !== undefined) lines.push(`Current activity: ${entry.activeTool}`);
      else if (entry.lastTool !== undefined) lines.push(`Last activity: ${entry.lastTool}`);
      if (options?.waitTimedOutMs !== undefined) {
        lines.push(`Wait timed out after ${options.waitTimedOutMs} ms; subagent is still running in background.`);
      } else if (entry.cancelRequested) {
        lines.push("Note: Cancellation requested; subagent is still unwinding.");
      } else {
        lines.push("Note: Still running in background.");
      }
      if (latestText !== undefined) {
        lines.push("", "Latest output:", latestText);
      }
    } else if (entry.status === "completed") {
      lines.push("", "Result:", latestText ?? "(subagent returned no final text)");
    } else if (entry.status === "failed") {
      lines.push("", `Error: ${entry.error ?? "Subagent failed."}`);
      if (latestText !== undefined) {
        lines.push("", "Last output:", latestText);
      }
    } else {
      lines.push(
        "",
        entry.reloadedFromRunning
          ? "Note: Subagent was running before session reload and is now cancelled."
          : "Note: Subagent was cancelled.",
      );
      if (latestText !== undefined) {
        lines.push("", "Last output:", latestText);
      }
    }
    const rawOutput: Record<string, unknown> = {
      session_id: entry.id,
      subagent_id: entry.id,
      title: entry.title,
      status: displayStatus,
      ...(displayStatus === "cancelling" ? { cancelling: true } : {}),
      turns: entry.turnCount,
      unread: entry.unread,
      started_at: entry.startedAt,
      ...(entry.finishedAt === undefined ? {} : { finished_at: entry.finishedAt }),
      ...(entry.stopReason === undefined ? {} : { stop_reason: entry.stopReason }),
      ...(entry.status === "running"
        ? {
            steps: entry.stepCount,
            ...(entry.activeTool === undefined ? {} : { current_activity: entry.activeTool }),
            ...(entry.lastTool === undefined ? {} : { last_activity: entry.lastTool }),
          }
        : {}),
      ...(options?.waitTimedOutMs === undefined
        ? {}
        : { wait_timed_out: true, timeout_ms: options.waitTimedOutMs }),
      ...(latestText === undefined ? {} : { result: latestText }),
      ...(entry.error === undefined ? {} : { error: entry.error }),
    };
    return { output: lines.join("\n"), rawOutput };
  }

  private async waitForManagedSubagent(
    entry: ManagedSubagent,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<{ timedOut: boolean }> {
    if (signal.aborted) throw abortError();
    if (entry.status !== "running") return { timedOut: false };
    return await new Promise<{ timedOut: boolean }>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        entry.waiters.delete(onDone);
      };
      const finish = (timedOut: boolean) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ timedOut });
      };
      const onDone = () => finish(false);
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(abortError());
      };
      entry.waiters.add(onDone);
      signal.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs > 0) {
        timer = setTimeout(() => finish(entry.status === "running"), timeoutMs);
        timer.unref?.();
      }
    });
  }

  private async executeSubagentTurn(
    session: AgentSession,
    entry: ManagedSubagent,
    promptText: string,
    call: LlmToolCall,
    host: AgentHost,
    signal: AbortSignal,
    reservedImages: ToolAttachment[],
    options: { background: boolean; isFollowUp: boolean },
  ): Promise<{ output: string; status: "completed" | "failed"; rawOutput?: unknown }> {
    const child = entry.session;
    const runController = new AbortController();
    const onParentAbort = () => runController.abort();
    if (!options.background) {
      if (signal.aborted) runController.abort();
      else signal.addEventListener("abort", onParentAbort, { once: true });
    }

    entry.runId += 1;
    const runId = entry.runId;
    const runTranscriptStart = child.transcript.length;
    let resolveRunDone!: () => void;
    const runDone = new Promise<void>((resolve) => {
      resolveRunDone = resolve;
    });
    const prevEntryState = options.isFollowUp
      ? {
          status: entry.status,
          background: entry.background,
          stopReason: entry.stopReason,
          error: entry.error,
          result: entry.result,
          unread: entry.unread,
          finishedAt: entry.finishedAt,
          turnCount: entry.turnCount,
        }
      : undefined;
    entry.status = "running";
    entry.background = options.background;
    entry.cancelRequested = false;
    entry.unread = false;
    entry.reloadedFromRunning = false;
    entry.stepCount = 0;
    entry.runTranscriptStart = runTranscriptStart;
    entry.activeTool = undefined;
    entry.lastTool = undefined;
    entry.finishedAt = undefined;
    entry.stopReason = undefined;
    entry.error = undefined;
    entry.result = undefined;
    entry.turnCount += 1;
    entry.controller = runController;
    entry.runPromise = runDone;
    this.runningSubagentIds.set(child.id, runDone);
    this.turnSubagentsBySignal.get(signal)?.add(child.id);
    child.isBackgroundSubagent = options.background === true;
    child.waitForTurnWork = session.waitForTurnWork === true;
    if (session.workspace.t3AttachmentsDir !== undefined) child.workspace.t3AttachmentsDir = session.workspace.t3AttachmentsDir;
    (session.activeSubagents ??= new Set()).add(child);
    await this.persistSubagentState(session, entry);
    if (
      signal.aborted ||
      Boolean(session.deleted) ||
      Boolean(session.backgroundWorkCancelled) ||
      Boolean(child.deleted) ||
      runController.signal.aborted
    ) {
      if (!options.background) signal.removeEventListener("abort", onParentAbort);
      if (entry.runId === runId) {
        entry.controller = undefined;
        if (prevEntryState !== undefined) {
          entry.status = prevEntryState.status;
          entry.background = prevEntryState.background;
          entry.stopReason = prevEntryState.stopReason;
          entry.error = prevEntryState.error;
          entry.result = prevEntryState.result;
          entry.unread = prevEntryState.unread;
          entry.finishedAt = prevEntryState.finishedAt;
          entry.turnCount = prevEntryState.turnCount;
        } else {
          entry.turnCount = Math.max(0, entry.turnCount - 1);
          entry.status = "cancelled";
          entry.stopReason = "cancelled";
          entry.finishedAt = new Date().toISOString();
        }
        session.activeSubagents?.delete(child);
        await this.persistSubagentState(session, entry);
        if (entry.runId === runId) {
          if (entry.runPromise === runDone) entry.runPromise = undefined;
          if (this.runningSubagentIds.get(child.id) === runDone) {
            this.runningSubagentIds.delete(child.id);
          }
          this.resolveSubagentWaiters(entry);
        }
      }
      resolveRunDone();
      if (signal.aborted) throw abortError();
      return { output: "Error: Subagent was cancelled.", status: "failed" };
    }

    let exposedChild: Awaited<ReturnType<NonNullable<AgentHost["startSubagent"]>>> | undefined;
    let childFinished = false;
    const safeHostEmit = async (event: AgentEvent): Promise<void> => {
      if (session.deleted === true || session.backgroundWorkCancelled === true || child.deleted === true) return;
      try {
        await host.emit(event);
      } catch {
        if (!options.background) throw new Error("Failed to emit subagent event.");
      }
    };

    try {
      exposedChild = await host.startSubagent?.({
        sessionId: child.id,
        title: child.title ?? entry.title,
        prompt: promptText,
      });
    } catch (error) {
      if (!options.background) signal.removeEventListener("abort", onParentAbort);
      if (entry.runId === runId) {
        entry.controller = undefined;
        if (entry.runPromise === runDone) entry.runPromise = undefined;
        if (this.runningSubagentIds.get(child.id) === runDone) {
          this.runningSubagentIds.delete(child.id);
        }
        entry.status = "failed";
        entry.stopReason = "error";
        entry.error = errorMessage(error);
        entry.finishedAt = new Date().toISOString();
        session.activeSubagents?.delete(child);
        await this.persistSubagentState(session, entry);
        this.resolveSubagentWaiters(entry);
      }
      resolveRunDone();
      return { output: `Error: Subagent failed: ${entry.error}`, status: "failed" };
    }

    const subagentLabel = `[subagent: ${child.title ?? entry.title}] `;
    const forwardingHost: AgentHost =
      exposedChild?.host !== undefined
        ? {
            ...exposedChild.host,
            emit: async (event) => {
              if (session.deleted === true || session.backgroundWorkCancelled === true || child.deleted === true) return;
              try {
                await exposedChild!.host.emit(
                  options.background && event.type === "token_usage"
                    ? { ...event, background: true }
                    : event,
                );
              } catch {
                if (!options.background) throw new Error("Failed to emit subagent event.");
              }
            },
          }
        : {
            emit: async (event) => {
              if (event.type === "tool_call") {
                const title = event.title.startsWith(subagentLabel)
                  ? event.title
                  : `${subagentLabel}${event.title}`;
                await safeHostEmit({ ...event, title });
              } else if (event.type === "tool_call_update") {
                await safeHostEmit(event);
              }
            },
            requestPermission: (request, permissionSignal) =>
              host.requestPermission(request, permissionSignal),
            ...(host.elicit === undefined
              ? {}
              : {
                  elicit: (request, elicitSignal, toolCallId) =>
                    host.elicit!(request, elicitSignal, toolCallId),
                }),
            ...(host.debug === undefined ? {} : { debug: (message) => host.debug!(message) }),
          };

    const imageBudget = options.background ? [] : reservedImages;
    const childHost: AgentHost = {
      ...forwardingHost,
      emit: async (event) => {
        if (entry.runId === runId) {
          if (event.type === "tool_call") {
            entry.stepCount += 1;
            const cleanTitle = event.title.startsWith(subagentLabel)
              ? event.title.slice(subagentLabel.length)
              : event.title;
            entry.activeTool = cleanTitle;
            entry.lastTool = cleanTitle;
          } else if (
            event.type === "tool_call_update" &&
            (event.status === "completed" || event.status === "failed")
          ) {
            entry.activeTool = undefined;
          }
        }
        if (event.type !== "tool_call_update" || event.content === undefined) {
          await forwardingHost.emit(event);
          return;
        }
        const candidates = event.content.flatMap((block) =>
          block.type === "content" && block.content.type === "image" ? [block.content] : [],
        );
        const { acceptedData, omitted } = await this.reserveSessionImages(session, imageBudget, candidates);
        if (!omitted) {
          await forwardingHost.emit(event);
          return;
        }
        const content = event.content.filter(
          (block) =>
            block.type !== "content" ||
            block.content.type !== "image" ||
            acceptedData.has(block.content.data),
        );
        content.push({ type: "content", content: { type: "text", text: TOOL_IMAGE_QUOTA_OMISSION } });
        await forwardingHost.emit({ ...event, content });
      },
    };

    let run!: Promise<void>;
    run = (async () => {
      try {
        const stop = await this.prompt(child, { text: promptText }, childHost, runController.signal);
        if (
          exposedChild !== undefined &&
          !childFinished &&
          session.deleted !== true &&
          session.backgroundWorkCancelled !== true &&
          child.deleted !== true
        ) {
          childFinished = true;
          try {
            await exposedChild.finish(stop);
          } catch {
            // Ignore late ACP notification failures after session close/disconnect.
          }
        }
        if (entry.runId !== runId) return;
        const latestText = this.lastSubagentAssistantText(child, runTranscriptStart);
        if (entry.cancelRequested || runController.signal.aborted || stop === "cancelled") {
          entry.status = "cancelled";
          entry.stopReason = "cancelled";
          if (latestText !== undefined) entry.result = latestText;
        } else {
          entry.status = "completed";
          entry.stopReason = stop;
          entry.result = latestText ?? "(subagent returned no final text)";
        }
        entry.activeTool = undefined;
        entry.unread = options.background && !entry.cancelRequested;
        entry.finishedAt = new Date().toISOString();
        await this.persistSubagentState(session, entry);
        if (
          options.background &&
          session.deleted !== true &&
          session.backgroundWorkCancelled !== true
        ) {
          try {
            await this.persistSessionAsync(session);
          } catch {
            // Best-effort parent persistence for background ACP transcript updates.
          }
        }
      } catch (error) {
        if (
          exposedChild !== undefined &&
          !childFinished &&
          session.deleted !== true &&
          session.backgroundWorkCancelled !== true &&
          child.deleted !== true
        ) {
          childFinished = true;
          try {
            await exposedChild.finish(runController.signal.aborted ? "cancelled" : "error");
          } catch {
            // Ignore late ACP notification failures.
          }
        }
        if (entry.runId !== runId) return;
        const latestText = this.lastSubagentAssistantText(child, runTranscriptStart);
        if (latestText !== undefined) entry.result = latestText;
        if (entry.cancelRequested || runController.signal.aborted) {
          entry.status = "cancelled";
          entry.stopReason = "cancelled";
        } else {
          entry.status = "failed";
          entry.stopReason = "error";
          entry.error = errorMessage(error);
        }
        entry.activeTool = undefined;
        entry.unread = options.background && !entry.cancelRequested;
        entry.finishedAt = new Date().toISOString();
        await this.persistSubagentState(session, entry);
        if (
          options.background &&
          session.deleted !== true &&
          session.backgroundWorkCancelled !== true
        ) {
          try {
            await this.persistSessionAsync(session);
          } catch {
            // Best-effort parent persistence for background ACP transcript updates.
          }
        }
      } finally {
        if (!options.background) signal.removeEventListener("abort", onParentAbort);
        if (this.runningSubagentIds.get(child.id) === runDone) {
          this.runningSubagentIds.delete(child.id);
        }
        if (entry.runId === runId) {
          if (entry.controller === runController) entry.controller = undefined;
          if (entry.runPromise === runDone) entry.runPromise = undefined;
          session.activeSubagents?.delete(child);
          this.cancelBackgroundWork(child);
          this.resolveSubagentWaiters(entry);
        }
        resolveRunDone();
      }
    })();

    void run.catch(() => {});

    if (options.background) {
      const action = options.isFollowUp
        ? `Sent background follow-up to subagent ${child.id} (${entry.title}).`
        : `Started background subagent ${child.id} (${entry.title}).`;
      return {
        output: `${action}\nsubagent_id: ${child.id}\nUse subagent_wait to collect the result, subagent_status to check progress, subagent_cancel to stop it, and subagent_send after it finishes.`,
        status: "completed",
        rawOutput: {
          session_id: child.id,
          subagent_id: child.id,
          title: entry.title,
          status: entry.status,
          background: true,
          turns: entry.turnCount,
        },
      };
    }

    await run;
    if (signal.aborted) {
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status: "failed",
        content: textUpdate("Cancelled."),
      });
      throw abortError();
    }
    const finalStatus = entry.status as SubagentRunStatus;
    if (finalStatus === "cancelled") {
      if (!entry.cancelRequested) {
        await host.emit({
          type: "tool_call_update",
          toolCallId: call.id,
          status: "failed",
          content: textUpdate("Cancelled."),
        });
        throw new CancelledWithOutputError("Error: Subagent was cancelled.");
      }
      return { output: "Error: Subagent was cancelled.", status: "failed" };
    }
    if (finalStatus === "failed") {
      return { output: `Error: Subagent failed: ${entry.error ?? "Unknown error"}`, status: "failed" };
    }
    const resultText = entry.result ?? "(subagent returned no final text)";
    return {
      output: `Subagent ${child.id} finished:\n\n${resultText}`,
      status: "completed",
      rawOutput: {
        session_id: child.id,
        subagent_id: child.id,
        status: "completed",
        stop_reason: entry.stopReason,
        result: resultText,
      },
    };
  }

  private async runSubagentToolCall(
    session: AgentSession,
    call: LlmToolCall,
    args: Record<string, unknown>,
    host: AgentHost,
    signal: AbortSignal,
    reservedImages: ToolAttachment[],
  ): Promise<{ output: string; status: "completed" | "failed"; rawOutput?: unknown }> {
    const description = typeof args.description === "string" ? args.description.trim() : "";
    const promptText = typeof args.prompt === "string" ? args.prompt.trim() : "";
    const background = args.background === true;
    await host.emit({
      type: "tool_call_update",
      toolCallId: call.id,
      status: "in_progress",
    });
    try {
      throwIfAborted(signal);
      if (session.deleted === true) throw abortError();
      const childDisabledTools = [
        ...new Set([...(session.disabledTools ?? []), ...SUBAGENT_TOOL_NAMES]),
      ];
      const child = await this.newSession(
        session.cwd,
        session.additionalDirectories,
        session.clientSystemPrompt,
        {
          disabledTools: childDisabledTools,
          fullAccess: session.fullAccess === true,
          ...(session.efficientMode === undefined ? {} : { efficientMode: session.efficientMode }),
          subagentParentSessionId: session.id,
          config: this.configForSession(session),
          ...(session.configGeneration === undefined ? {} : { configGeneration: session.configGeneration }),
        },
      );
      if (signal.aborted || Boolean(session.deleted)) {
        child.deleted = true;
        await this.store.deleteAsync(child.id).catch(() => {});
        throw abortError();
      }
      this.syncChildFromParent(session, child);
      child.title =
        description.length > 100 ? `${description.slice(0, 97)}...` : description || "Subagent";
      if ((session.loadedSkills ?? []).length > 0 && !childDisabledTools.includes("skill")) {
        const availablePaths = new Set((child.discoveredSkills ?? []).map((skill) => skill.path));
        const skillIds = [
          ...new Set(
            session.loadedSkills!
              .filter((skill) => availablePaths.has(skill.path))
              .map((skill) => skill.id),
          ),
        ];
        if (skillIds.length > 0) {
          child.systemPrompt = `${child.systemPrompt}\n\nSkills enabled for this session (not yet loaded — load with the skill tool when needed for your task): ${skillIds.join(", ")}`;
        }
      }
      const entry: ManagedSubagent = {
        id: child.id,
        title: child.title,
        session: child,
        status: "running",
        startedAt: new Date().toISOString(),
        turnCount: 0,
        background,
        cancelRequested: false,
        unread: false,
        stepCount: 0,
        runTranscriptStart: 0,
        runId: 0,
        waiters: new Set(),
      };
      (session.subagents ??= new Map()).set(entry.id, entry);
      return await this.executeSubagentTurn(session, entry, promptText, call, host, signal, reservedImages, {
        background,
        isFollowUp: false,
      });
    } catch (error) {
      if (error instanceof CancelledWithOutputError) {
        throw error;
      }
      if (signal.aborted) {
        const detailedAbort =
          isAbortError(error) && error.message.length > 0 && error.message !== "Aborted";
        await host.emit({
          type: "tool_call_update",
          toolCallId: call.id,
          status: "failed",
          content: textUpdate(detailedAbort ? `Cancelled. ${error.message}` : "Cancelled."),
        });
        throw abortError(detailedAbort ? error.message : "Aborted");
      }
      return { output: `Error: Subagent failed: ${errorMessage(error)}`, status: "failed" };
    }
  }

  private async runSubagentStatusToolCall(
    session: AgentSession,
    call: LlmToolCall,
    args: Record<string, unknown>,
    host: AgentHost,
  ): Promise<{ output: string; status: "completed" | "failed"; rawOutput?: unknown }> {
    const subagentId = typeof args.subagent_id === "string" ? args.subagent_id.trim() : "";
    await host.emit({
      type: "tool_call_update",
      toolCallId: call.id,
      status: "in_progress",
    });
    const entry = await this.resolveManagedSubagent(session, subagentId);
    if (entry === undefined) {
      return { output: `Error: Unknown subagent: ${subagentId}.`, status: "failed" };
    }
    if (entry.status !== "running" && entry.unread) {
      entry.unread = false;
      await this.persistSubagentState(session, entry);
    }
    const snapshot = this.formatSubagentSnapshot(entry);
    return { output: snapshot.output, status: "completed", rawOutput: snapshot.rawOutput };
  }

  private async runSubagentWaitToolCall(
    session: AgentSession,
    call: LlmToolCall,
    args: Record<string, unknown>,
    host: AgentHost,
    signal: AbortSignal,
  ): Promise<{ output: string; status: "completed" | "failed"; rawOutput?: unknown }> {
    const subagentId = typeof args.subagent_id === "string" ? args.subagent_id.trim() : "";
    const timeoutMs =
      typeof args.timeout_ms === "number" && Number.isInteger(args.timeout_ms)
        ? args.timeout_ms
        : this.configForSession(session).shellTimeoutMs;
    await host.emit({
      type: "tool_call_update",
      toolCallId: call.id,
      status: "in_progress",
    });
    const entry = await this.resolveManagedSubagent(session, subagentId);
    if (entry === undefined) {
      return { output: `Error: Unknown subagent: ${subagentId}.`, status: "failed" };
    }
    let timedOut = false;
    try {
      const waitResult = await this.waitForManagedSubagent(entry, timeoutMs, signal);
      timedOut = waitResult.timedOut;
    } catch (error) {
      if (signal.aborted) {
        const detailedAbort =
          isAbortError(error) && error.message.length > 0 && error.message !== "Aborted";
        await host.emit({
          type: "tool_call_update",
          toolCallId: call.id,
          status: "failed",
          content: textUpdate(detailedAbort ? `Cancelled. ${error.message}` : "Cancelled."),
        });
        throw abortError(detailedAbort ? error.message : "Aborted");
      }
      return { output: `Error: ${errorMessage(error)}`, status: "failed" };
    }
    if (entry.status !== "running" && entry.unread) {
      entry.unread = false;
      await this.persistSubagentState(session, entry);
    }
    const snapshot = this.formatSubagentSnapshot(
      entry,
      timedOut && entry.status === "running" ? { waitTimedOutMs: timeoutMs } : undefined,
    );
    return { output: snapshot.output, status: "completed", rawOutput: snapshot.rawOutput };
  }

  private async runSubagentSendToolCall(
    session: AgentSession,
    call: LlmToolCall,
    args: Record<string, unknown>,
    host: AgentHost,
    signal: AbortSignal,
    reservedImages: ToolAttachment[],
  ): Promise<{ output: string; status: "completed" | "failed"; rawOutput?: unknown }> {
    const subagentId = typeof args.subagent_id === "string" ? args.subagent_id.trim() : "";
    const promptText = typeof args.prompt === "string" ? args.prompt.trim() : "";
    const background = args.background === true;
    await host.emit({
      type: "tool_call_update",
      toolCallId: call.id,
      status: "in_progress",
    });
    try {
      throwIfAborted(signal);
      if (session.deleted === true) throw abortError();
      const entry = await this.resolveManagedSubagent(session, subagentId);
      throwIfAborted(signal);
      if (Boolean(session.deleted)) throw abortError();
      if (entry === undefined) {
        return { output: `Error: Unknown subagent: ${subagentId}.`, status: "failed" };
      }
      if (entry.status === "running" || entry.runPromise !== undefined || this.runningSubagentIds.has(entry.id)) {
        return {
          output: `Error: Subagent ${subagentId} is currently running. Wait for it with subagent_wait or cancel it with subagent_cancel before sending a follow-up.`,
          status: "failed",
        };
      }
      this.syncChildFromParent(session, entry.session);
      return await this.executeSubagentTurn(session, entry, promptText, call, host, signal, reservedImages, {
        background,
        isFollowUp: true,
      });
    } catch (error) {
      if (error instanceof CancelledWithOutputError) {
        throw error;
      }
      if (signal.aborted) {
        const detailedAbort =
          isAbortError(error) && error.message.length > 0 && error.message !== "Aborted";
        await host.emit({
          type: "tool_call_update",
          toolCallId: call.id,
          status: "failed",
          content: textUpdate(detailedAbort ? `Cancelled. ${error.message}` : "Cancelled."),
        });
        throw abortError(detailedAbort ? error.message : "Aborted");
      }
      return { output: `Error: Subagent follow-up failed: ${errorMessage(error)}`, status: "failed" };
    }
  }

  private async runSubagentCancelToolCall(
    session: AgentSession,
    call: LlmToolCall,
    args: Record<string, unknown>,
    host: AgentHost,
    signal: AbortSignal,
  ): Promise<{ output: string; status: "completed" | "failed"; rawOutput?: unknown }> {
    const subagentId = typeof args.subagent_id === "string" ? args.subagent_id.trim() : "";
    const timeoutMs =
      typeof args.timeout_ms === "number" && Number.isInteger(args.timeout_ms)
        ? args.timeout_ms
        : 10_000;
    await host.emit({
      type: "tool_call_update",
      toolCallId: call.id,
      status: "in_progress",
    });
    const entry = await this.resolveManagedSubagent(session, subagentId);
    if (entry === undefined) {
      return { output: `Error: Unknown subagent: ${subagentId}.`, status: "failed" };
    }
    if (entry.status !== "running" && entry.runPromise === undefined) {
      return {
        output: `subagent_id: ${entry.id}\nSubagent ${subagentId} is not running (status ${entry.status}).`,
        status: "completed",
        rawOutput: { session_id: entry.id, subagent_id: entry.id, status: entry.status, cancelled: false },
      };
    }
    entry.cancelRequested = true;
    entry.controller?.abort();
    this.cancelBackgroundWork(entry.session);
    const pendingRun = entry.runPromise;
    let timedOut = false;
    if (pendingRun !== undefined) {
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        const finish = (didTimeout: boolean) => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          timedOut = didTimeout;
          resolve();
        };
        const onAbort = () => finish(false);
        signal.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => finish(true), timeoutMs);
        timer.unref?.();
        void pendingRun.finally(() => finish(false));
      });
    }
    if (signal.aborted) {
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status: "failed",
        content: textUpdate("Cancelled."),
      });
      throw abortError();
    }
    if (entry.runPromise !== undefined) {
      return {
        output: timedOut
          ? `subagent_id: ${entry.id}\nCancellation requested for subagent ${subagentId}, but it is still unwinding after ${timeoutMs} ms. Check subagent_status before sending a follow-up.`
          : `subagent_id: ${entry.id}\nCancellation requested for subagent ${subagentId}; it is still unwinding. Check subagent_status before sending a follow-up.`,
        status: "completed",
        rawOutput: {
          session_id: entry.id,
          subagent_id: entry.id,
          status: "cancelling",
          cancelled: false,
          cancelling: true,
          timed_out: timedOut,
        },
      };
    }
    if (entry.status === "running") {
      entry.status = "cancelled";
      entry.stopReason = "cancelled";
      entry.finishedAt = new Date().toISOString();
      entry.controller = undefined;
      session.activeSubagents?.delete(entry.session);
      this.resolveSubagentWaiters(entry);
    }
    if (entry.unread) {
      entry.unread = false;
    }
    await this.persistSubagentState(session, entry);
    return {
      output: `subagent_id: ${entry.id}\nCancelled subagent ${subagentId}.`,
      status: "completed",
      rawOutput: { session_id: entry.id, subagent_id: entry.id, status: "cancelled", cancelled: true },
    };
  }

  private async runSubagentListToolCall(
    session: AgentSession,
    call: LlmToolCall,
    host: AgentHost,
  ): Promise<{ output: string; status: "completed" | "failed"; rawOutput?: unknown }> {
    await host.emit({
      type: "tool_call_update",
      toolCallId: call.id,
      status: "in_progress",
    });
    const snapshots = this.listSubagentSnapshots(session);
    if (snapshots.length === 0) {
      return { output: "No subagents.", status: "completed", rawOutput: { subagents: [] } };
    }
    const lines = snapshots.map((item) => {
      const displayStatus = item.cancelling ? "cancelling" : item.status;
      const unreadTag = item.status !== "running" && item.unread ? ", unread" : "";
      const suffix = item.finishedAt === undefined ? "" : ` finished=${item.finishedAt}`;
      const preview =
        item.status !== "running" && item.unread && item.resultPreview !== undefined
          ? ` — ${truncateMiddle(item.resultPreview, 120)}`
          : "";
      return `subagent_id: ${item.id} [${displayStatus}${unreadTag}] turns=${item.turns} ${item.title}${suffix}${preview}`;
    });
    return {
      output: lines.join("\n"),
      status: "completed",
      rawOutput: { subagents: snapshots },
    };
  }

  private async runAskUserToolCall(
    call: LlmToolCall,
    args: Record<string, unknown>,
    host: AgentHost,
    signal: AbortSignal,
  ): Promise<{ output: string; status: "completed" | "failed"; rawOutput?: unknown }> {
    const input = parseAskUserArgs(args);
    const request: ElicitationRequest =
      input.choices === undefined
        ? {
            mode: "form",
            message: input.question,
            requestedSchema: {
              type: "object",
              properties: {
                answer: { type: "string", title: "Answer" },
              },
              required: ["answer"],
            },
          }
        : {
            mode: "form",
            message: input.question,
            requestedSchema: {
              type: "object",
              properties: {
                answer: {
                  type: "string",
                  title: "Answer",
                  oneOf: input.choices.map((choice) => ({ const: choice, title: choice })),
                },
                answer_other: {
                  type: "string",
                  title: "Other",
                  description: "Type a custom answer.",
                },
              },
            },
          };
    await host.emit({
      type: "tool_call_update",
      toolCallId: call.id,
      status: "in_progress",
    });
    if (host.elicit === undefined) {
      const message = "Interactive questions are not available in this client.";
      return { output: `Error: ${message}`, status: "failed" };
    }
    try {
      throwIfAborted(signal);
      const outcome = await host.elicit(request, signal, call.id);
      throwIfAborted(signal);
      if (outcome.action === "accept") {
        const rawOther =
          input.choices === undefined ? undefined : outcome.content?.answer_other;
        const rawAnswer = outcome.content?.answer;
        const resolvedAnswer =
          typeof rawOther === "string" && rawOther.trim().length > 0
            ? rawOther
            : typeof rawAnswer === "string" && rawAnswer.trim().length > 0
              ? rawAnswer
              : rawAnswer !== undefined && rawAnswer !== null && typeof rawAnswer !== "string"
                ? rawAnswer
                : rawOther !== undefined && rawOther !== null && typeof rawOther !== "string"
                  ? rawOther
                  : undefined;
        let output: string;
        if (typeof resolvedAnswer === "string") {
          output = `User answered: ${resolvedAnswer}`;
        } else if (resolvedAnswer !== undefined) {
          output = `User answered: ${String(resolvedAnswer)}`;
        } else {
          output = "The user accepted the question but did not provide an answer.";
        }
        return {
          output,
          status: "completed",
          rawOutput: {
            action: outcome.action,
            ...(outcome.content === undefined ? {} : { content: outcome.content }),
          },
        };
      }
      const declined = outcome.action === "decline";
      const message = declined
        ? "The user declined to answer the question."
        : "The user cancelled the question.";
      const output = `Error: ${message}`;
      return {
        output,
        status: "failed",
        rawOutput: {
          action: outcome.action,
          ...(outcome.content === undefined ? {} : { content: outcome.content }),
        },
      };
    } catch (error) {
      if (signal.aborted) {
        const detailedAbort =
          isAbortError(error) && error.message.length > 0 && error.message !== "Aborted";
        await host.emit({
          type: "tool_call_update",
          toolCallId: call.id,
          status: "failed",
          content: textUpdate(detailedAbort ? `Cancelled. ${error.message}` : "Cancelled."),
        });
        throw abortError(detailedAbort ? error.message : "Aborted");
      }
      const message = errorMessage(error);
      return { output: `Error: ${message}`, status: "failed" };
    }
  }

  private async runToolCall(
    session: AgentSession,
    call: LlmToolCall,
    host: AgentHost,
    signal: AbortSignal,
    pendingImages: ToolAttachment[],
    reservedImages: ToolAttachment[],
    stepBindings?: readonly McpToolBinding[],
    toolMetadata?: ToolCallMetadata,
  ): Promise<string> {
    const isBuiltinTool = TOOL_DEFINITIONS.some((tool) => tool.function.name === call.name);
    const mcpBinding = isBuiltinTool
      ? undefined
      : (stepBindings ?? this.sessionBindings(session)).find(
          (binding) => binding.modelName === call.name,
        );
    let args: Record<string, unknown>;
    try {
      args = parseToolArguments(call.arguments);
    } catch (error) {
      const message = errorMessage(error);
      const title = `Invalid ${mcpBinding?.title ?? (call.name || "tool")} call`;
      const kind = mcpBinding?.kind ?? toolKindForName(call.name);
      await host.emit({
        type: "tool_call",
        toolCallId: call.id,
        name: mcpBinding?.mcpName ?? call.name,
        title,
        kind,
        rawInput: { arguments: call.arguments.slice(0, 500) },
      });
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status: "failed",
        content: textUpdate(`Error: ${message}`),
      });
      return `Error: ${message}`;
    }

    const emitBlockedCall = async (output: string): Promise<string> => {
      await host.emit({
        type: "tool_call",
        toolCallId: call.id,
        name: mcpBinding?.mcpName ?? call.name,
        title: mcpBinding?.title ?? (call.name || "tool"),
        kind: mcpBinding?.kind ?? toolKindForName(call.name),
        rawInput: args,
      });
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status: "failed",
        content: textUpdate(output),
      });
      return output;
    };

    if (session.planMode && !PLAN_TOOLS.has(call.name)) {
      return await emitBlockedCall(`Error: Plan mode is read only. Tool "${call.name}" is unavailable.`);
    }
    if ((session.disabledTools ?? []).includes(call.name)) {
      return await emitBlockedCall(`Error: Tool "${call.name}" is not available in this subagent.`);
    }

    const toolHookPayload = {
      tool_name: call.name,
      tool_input: args,
    };
    const beforeHook = await this.runHooks(session, "beforeTool", toolHookPayload, signal);
    if (beforeHook.denied) {
      return await emitBlockedCall(
        `Error: Blocked by beforeTool hook: ${beforeHook.reason ?? "no reason given"}`,
      );
    }

    if (mcpBinding !== undefined) {
      let output = await this.runMcpToolCall(session, call, args, mcpBinding, host, signal, pendingImages, reservedImages);
      const afterHook = await this.runHooks(
        session,
        "afterTool",
        { ...toolHookPayload, tool_output: output },
        signal,
      );
      const extras = [beforeHook.output, afterHook.output || afterHook.reason || ""]
        .filter((entry) => entry.trim().length > 0)
        .join("\n\n");
      if (extras.length > 0) output = `${output}\n\n${extras}`;
      return output;
    }

    let descriptor: ToolDescriptor;
    let edit: Awaited<ReturnType<typeof prepareEdit>> | undefined;
    let editPreview: ToolContent[] | undefined;
    try {
      const fileOperation = FILE_OPERATION_TOOLS.has(call.name);
      const checkpointTool = call.name === "diff_turn" || call.name === "restore_turn";
      const initialDescriptor = fileOperation || checkpointTool ? undefined : describeToolCall(call.name, args, session.workspace);
      const context = { workspace: session.workspace, config: this.configForSession(session), signal };
      if (call.name === "diff_turn" || call.name === "restore_turn") {
        edit = await prepareTurnFileTool(call.name, args, context, (id) =>
          this.store.loadTurnFiles(session.id, id, toolMetadata?.turnFiles?.id));
      } else if (fileOperation || (session.fullAccess !== true && PARALLEL_EDIT_BUILTIN_TOOLS.has(call.name))) {
        edit = await prepareEdit(call.name, args, context);
      }
      editPreview = edit?.preview ?? (checkpointTool ? undefined : edit?.result.acpContent);
      descriptor = edit?.descriptor ?? initialDescriptor ?? describeToolCall(call.name, args, session.workspace);
      if (editPreview !== undefined) {
        const missing = editPreview.some((block) => block.type === "content" && block.content.type === "text" &&
          block.content.text.startsWith("Overwrite without diff:"));
        const partial = editPreview.some((block) => block.type === "content" && block.content.type === "text" &&
          block.content.text.startsWith("Partial preview:"));
        if (missing || partial) {
          descriptor.title = (missing ? "Overwrite existing file without original preview: " : "Partial preview, changes omitted: ") + descriptor.title;
        }
      }
    } catch (error) {
      const message = errorMessage(error);
      const kind = toolKindForName(call.name);
      const rawInput = { arguments: call.arguments.slice(0, 500) };
      await host.emit({
        type: "tool_call",
        toolCallId: call.id,
        name: call.name,
        title: `Invalid ${call.name || "tool"} call`,
        kind,
        rawInput,
      });
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status: "failed",
        content: textUpdate(`Error: ${message}`),
      });
      return `Error: ${message}`;
    }

    const locations = descriptor.locations;
    await host.emit({
      type: "tool_call",
      toolCallId: call.id,
      name: descriptor.name,
      title: descriptor.title,
      kind: descriptor.kind,
      rawInput: descriptor.rawInput,
      ...(editPreview === undefined ? {} : { content: editPreview }),
      ...(locations === undefined ? {} : { locations }),
    });

    if ((PARALLEL_EDIT_BUILTIN_TOOLS.has(descriptor.name) || FILE_OPERATION_TOOLS.has(descriptor.name) ||
      descriptor.name === "restore_turn") && toolMetadata?.beforeEdit !== undefined) {
      const guidance = toolMetadata.beforeEdit(descriptor);
      if (guidance.paths.length > 0) {
        toolMetadata.loadedInstructionPaths = guidance.paths;
        await host.emit({ type: "tool_call_update", toolCallId: call.id, status: "failed", content: textUpdate("Instructions loaded. Review them before retrying this edit.") });
        return `Instructions must be considered before this edit. Review them and retry the tool call.\n\n${guidance.text}`;
      }
    }

    if (
      descriptor.name === "ask_user" ||
      descriptor.name === "update_todos" ||
      SUBAGENT_TOOL_NAME_SET.has(descriptor.name)
    ) {
      const outcome =
        descriptor.name === "ask_user"
          ? await this.runAskUserToolCall(call, args, host, signal)
          : descriptor.name === "update_todos"
            ? await this.runTodoToolCall(session, call, args, host)
            : descriptor.name === "subagent"
              ? await this.runSubagentToolCall(session, call, args, host, signal, reservedImages)
              : descriptor.name === "subagent_status"
                ? await this.runSubagentStatusToolCall(session, call, args, host)
                : descriptor.name === "subagent_wait"
                  ? await this.runSubagentWaitToolCall(session, call, args, host, signal)
                  : descriptor.name === "subagent_send"
                    ? await this.runSubagentSendToolCall(session, call, args, host, signal, reservedImages)
                    : descriptor.name === "subagent_cancel"
                      ? await this.runSubagentCancelToolCall(session, call, args, host, signal)
                      : await this.runSubagentListToolCall(session, call, host);
      let afterHook: HookOutcome;
      try {
        afterHook = await this.runHooks(
          session,
          "afterTool",
          { tool_name: descriptor.name, tool_input: args, tool_output: outcome.output },
          signal,
        );
      } catch (error) {
        if (signal.aborted) {
          const note = [beforeHook.output, "[afterTool hook cancelled]"]
            .filter((entry) => entry.trim().length > 0)
            .join("\n\n");
          const preservedOutput = `${outcome.output}\n\n${note}`;
          await host.emit({
            type: "tool_call_update",
            toolCallId: call.id,
            status: outcome.status,
            content: textUpdate(preservedOutput),
            ...(outcome.rawOutput === undefined ? {} : { rawOutput: outcome.rawOutput }),
          });
          throw new CancelledWithOutputError(preservedOutput);
        }
        const message = errorMessage(error);
        const note = [beforeHook.output, `[afterTool hook failed: ${message}]`]
          .filter((entry) => entry.trim().length > 0)
          .join("\n\n");
        const preservedOutput = `${outcome.output}\n\n${note}`;
        await host.emit({
          type: "tool_call_update",
          toolCallId: call.id,
          status: outcome.status,
          content: textUpdate(preservedOutput),
          ...(outcome.rawOutput === undefined ? {} : { rawOutput: outcome.rawOutput }),
        });
        return preservedOutput;
      }
      const extras = [beforeHook.output, afterHook.output || afterHook.reason || ""]
        .filter((entry) => entry.trim().length > 0)
        .join("\n\n");
      const finalOutput = extras.length > 0 ? `${outcome.output}\n\n${extras}` : outcome.output;
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status: outcome.status,
        content: textUpdate(finalOutput),
        ...(outcome.rawOutput === undefined ? {} : { rawOutput: outcome.rawOutput }),
      });
      return finalOutput;
    }

    const isForegroundCommand =
      (descriptor.name === "shell" && args.background !== true) ||
      descriptor.name === "run_snippet";
    let preSpawnCancelled = false;
    const preSpawnAbort = isForegroundCommand ? new AbortController() : undefined;
    if (isForegroundCommand) {
      session.shellJobs.registerForeground(call.id, () => {
        if (preSpawnCancelled) {
          return { cancelled: false, commandId: call.id, status: "cancelling" };
        }
        preSpawnCancelled = true;
        preSpawnAbort!.abort();
        return { cancelled: true, commandId: call.id, status: "cancelling" };
      });
    }
    const finishPreSpawnCancel = async (): Promise<string> => {
      session.shellJobs.finishForeground(call.id, "cancelled");
      const output = "Error: Command cancelled before execution started.\nstatus: cancelled";
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status: "failed",
        content: textUpdate(output),
        rawOutput: {
          commandId: call.id,
          status: "cancelled",
          cancelled: true,
          exitCode: null,
          timedOut: false,
          stdout: "",
          stderr: "",
          stdoutBytes: 0,
          stderrBytes: 0,
          stderrNonEmpty: false,
        },
      });
      return output;
    };

    const permissionSignal =
      preSpawnAbort === undefined ? signal : AbortSignal.any([signal, preSpawnAbort.signal]);
    const permissionRequest: PermissionRequest = {
      toolCallId: call.id,
      name: descriptor.name,
      title: descriptor.title,
      kind: descriptor.kind,
      rawInput: descriptor.rawInput,
      ...(editPreview === undefined ? {} : { content: editPreview }),
      ...(locations === undefined ? {} : { locations }),
      ...(descriptor.explicitApproval ? { explicitApproval: true } : {}),
    };
    const requestPermissionWithPreSpawn = async (): Promise<string | undefined> => {
      try {
        const denied = await this.requestToolPermission(
          permissionRequest,
          host,
          permissionSignal,
          { suppressCancelUpdate: () => preSpawnCancelled && !signal.aborted },
        );
        if (preSpawnCancelled && !signal.aborted) return await finishPreSpawnCancel();
        if (denied !== undefined && isForegroundCommand) {
          session.shellJobs.unregisterForeground(call.id);
        }
        return denied;
      } catch (error) {
        if (
          preSpawnCancelled &&
          !signal.aborted &&
          (isAbortError(error) || error instanceof CancelledWithOutputError)
        ) {
          return await finishPreSpawnCancel();
        }
        if (isForegroundCommand) {
          session.shellJobs.unregisterForeground(call.id);
        }
        throw error;
      }
    };
    const needsPermission = (): boolean =>
      descriptor.requiresPermission && (descriptor.explicitApproval === true || session.fullAccess !== true);
    let explicitlyApproved = false;
    if (needsPermission()) {
      const denied = await requestPermissionWithPreSpawn();
      if (denied !== undefined) return denied;
      explicitlyApproved = true;
    }

    if (preSpawnCancelled && !signal.aborted) return await finishPreSpawnCancel();
    await host.emit({
      type: "tool_call_update",
      toolCallId: call.id,
      status: "in_progress",
    });
    if (!explicitlyApproved && needsPermission()) {
      const denied = await requestPermissionWithPreSpawn();
      if (denied !== undefined) return denied;
    }
    if (preSpawnCancelled && !signal.aborted) return await finishPreSpawnCancel();

    let pendingOutput: Promise<void> = Promise.resolve();
    let checkpointWarning: string | undefined;
    // Clients replace a tool call's content on every update, so each one carries the recent output
    // so far. They are grouped because PowerShell writes one line at a time.
    let recentOutput = "";
    let unsentOutput = "";
    let unsentStdout = "";
    let unsentStderr = "";
    let outputTimer: NodeJS.Timeout | undefined;
    const sendOutput = (): void => {
      clearTimeout(outputTimer);
      outputTimer = undefined;
      if (unsentOutput.length === 0 && unsentStdout.length === 0 && unsentStderr.length === 0) return;
      const content = textUpdate(recentOutput);
      const delta = unsentOutput;
      const stdoutDelta = unsentStdout;
      const stderrDelta = unsentStderr;
      unsentOutput = "";
      unsentStdout = "";
      unsentStderr = "";
      pendingOutput = pendingOutput
        .then(() =>
          host.emit({
            type: "tool_call_update",
            toolCallId: call.id,
            status: "in_progress",
            content,
            rawOutput: {
              commandId: call.id,
              delta,
              ...(stdoutDelta.length > 0 ? { stdoutDelta } : {}),
              ...(stderrDelta.length > 0 ? { stderrDelta } : {}),
            },
          }),
        )
        .catch(() => {
          // Streaming progress updates are best effort.
        });
    };
    try {
      throwIfAborted(signal);
      let executionArgs = args;
      if (
        descriptor.name === "run_snippet" &&
        descriptor.rawInput !== null &&
        typeof descriptor.rawInput === "object" &&
        typeof (descriptor.rawInput as { path?: unknown }).path === "string"
      ) {
        const approvedPath = (descriptor.rawInput as { path: string }).path;
        const currentResolved = session.workspace.resolve(approvedPath, "read");
        const same =
          process.platform === "win32"
            ? currentResolved.toLowerCase() === approvedPath.toLowerCase()
            : currentResolved === approvedPath;
        if (!same) {
          throw new Error(
            `Aborted run_snippet: approved path ${approvedPath} now resolves to a different location.`,
          );
        }
        executionArgs = { ...args, path: approvedPath };
      }
      const recorder = toolMetadata?.turnFiles;
      const commitFileEdit = recorder === undefined ? undefined :
        (paths: readonly string[], commit: () => Promise<void>) => recorder.record(paths, signal, commit, (warning) => {
          checkpointWarning = warning;
          host.debug?.(warning);
        });
      if (edit !== undefined) {
        if (edit.paths !== undefined && commitFileEdit !== undefined) {
          await commitFileEdit(edit.paths, edit.commit);
        } else {
          await edit.commit();
        }
      }
      const usesSavedShellOutput = descriptor.name === "shell" || descriptor.name === "run_snippet" || descriptor.name === "shell_output";
      const requestConfig = this.sessionConfig(session);
      let result = edit?.result ?? await executeTool(descriptor.name, executionArgs, {
        workspace: session.workspace,
        config: this.configForSession(session),
        supportsImages: modelSupportsImages(requestConfig, sentRequestModel(requestConfig)),
        signal,
        commitFileEdit,
        jobs: session.shellJobs,
        commandId: call.id,
        ...(preSpawnAbort === undefined ? {} : { commandSignal: preSpawnAbort.signal }),
        shellOutputDirectory: usesSavedShellOutput ? this.store.shellOutputDirectory(session.id) : undefined,
        loadedSkills: session.loadedSkills ?? [],
        onOutput: (stream, text) => {
          let offset = 0;
          while (offset < text.length) {
            const remaining = LIVE_OUTPUT_DELTA_CHARS - unsentOutput.length;
            if (remaining <= 0) {
              sendOutput();
              continue;
            }
            const piece = text.slice(offset, offset + remaining);
            offset += piece.length;
            recentOutput = sliceTailChars(recentOutput + piece, LIVE_OUTPUT_CHARS);
            unsentOutput += piece;
            if (stream === "stdout") unsentStdout += piece;
            else unsentStderr += piece;
            if (unsentOutput.length >= LIVE_OUTPUT_DELTA_CHARS) {
              sendOutput();
            } else {
              outputTimer ??= setTimeout(sendOutput, LIVE_OUTPUT_INTERVAL_MS);
            }
          }
        },
      });
      sendOutput();
      await pendingOutput;
      throwIfAborted(signal);
      const skillOutputLength = descriptor.name === "skill" && !result.isError ? result.output.length : undefined;
      const afterHook = await this.runHooks(
        session,
        "afterTool",
        { tool_name: descriptor.name, tool_input: args, tool_output: result.output },
        signal,
      );
      const extras = [beforeHook.output, afterHook.output || afterHook.reason || "", checkpointWarning ?? ""]
        .filter((entry) => entry.trim().length > 0)
        .join("\n\n");
      if (extras.length > 0) {
        result = {
          ...result,
          output: `${result.output}\n\n${extras}`,
          acpContent:
            result.acpContent === undefined
              ? undefined
              : [...result.acpContent, { type: "content", content: { type: "text", text: extras } }],
        };
      }
      const imageCandidates: ToolAttachment[] = [...(result.images ?? [])];
      if (result.file !== undefined) imageCandidates.push(result.file);
      for (const block of result.acpContent ?? []) {
        if (block.type === "content" && block.content.type === "image") {
          imageCandidates.push(block.content);
        }
      }
      if (imageCandidates.length > 0) {
        const { acceptedData, omitted } = await this.reserveSessionImages(session, reservedImages, imageCandidates);
        if (result.file !== undefined && acceptedData.has(result.file.data)) pendingImages.push(result.file);
        const acceptedImages = result.images?.filter((image) => acceptedData.has(image.data));
        if (acceptedImages !== undefined) {
          pendingImages.push(...acceptedImages);
        }
        const filteredAcpContent = result.acpContent?.filter(
          (block) =>
            block.type !== "content" ||
            block.content.type !== "image" ||
            acceptedData.has(block.content.data),
        );
        if (omitted) {
          if (filteredAcpContent !== undefined) {
            filteredAcpContent.push({
              type: "content",
              content: { type: "text", text: TOOL_IMAGE_QUOTA_OMISSION },
            });
          }
          const updatedOutput = truncateMiddle(`${result.output}\n${TOOL_IMAGE_QUOTA_OMISSION}`, MAX_MODEL_OUTPUT_CHARS);
          const updatedRawOutput =
            result.rawOutput !== null &&
            typeof result.rawOutput === "object" &&
            !Array.isArray(result.rawOutput) &&
            "output" in result.rawOutput
              ? { ...(result.rawOutput as Record<string, unknown>), output: updatedOutput }
              : result.rawOutput;
          result = {
            ...result,
            output: updatedOutput,
            ...(acceptedImages === undefined ? {} : { images: acceptedImages }),
            ...(updatedRawOutput === undefined ? {} : { rawOutput: updatedRawOutput }),
            ...(filteredAcpContent === undefined ? {} : { acpContent: filteredAcpContent }),
          };
        } else if (filteredAcpContent !== undefined) {
          result = { ...result, acpContent: filteredAcpContent };
        }
      }
      const status = result.isError ? "failed" : "completed";
      if (toolMetadata !== undefined && !result.isError) {
        toolMetadata.success = true;
        toolMetadata.instructionTargets = result.instructionTargets;
      }
      if (descriptor.name === "skill" && !result.isError) {
        const raw = result.rawOutput as { id?: unknown; path?: unknown } | undefined;
        if (typeof raw?.id === "string" && typeof raw?.path === "string") {
          this.recordLoadedSkill(session, raw.id, raw.path);
          if (toolMetadata !== undefined && skillOutputLength !== undefined) {
            toolMetadata.skillOutputLength = skillOutputLength;
          }
        }
      }
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status,
        content: toolResultForAcp(result),
        rawOutput: result.rawOutput ?? { output: result.output },
        ...(locations === undefined ? {} : { locations }),
      });
      return result.output;
    } catch (error) {
      sendOutput();
      await pendingOutput;
      if (isForegroundCommand && session.shellJobs.listForegroundIds().includes(call.id)) {
        session.shellJobs.finishForeground(call.id, signal.aborted ? "cancelled" : "failed");
      }
      if (signal.aborted) {
        const detailedAbort =
          error instanceof PartialRollbackError ||
          (isAbortError(error) && error.message.length > 0 && error.message !== "Aborted");
        await host.emit({
          type: "tool_call_update",
          toolCallId: call.id,
          status: "failed",
          content: textUpdate(detailedAbort ? `Cancelled. ${error.message}` : "Cancelled."),
        });
        throw abortError(detailedAbort ? error.message : "Aborted");
      }
      const message = [errorMessage(error), checkpointWarning].filter(Boolean).join("\n\n");
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status: "failed",
        content: textUpdate(`Error: ${message}`),
      });
      return `Error: ${message}`;
    }
  }
}
