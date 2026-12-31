import type { HarnessConfig, ReasoningEffort } from "../config.js";
import type { CompactionMetadata, LoadedSkillRef } from "../context.js";
import type { HookDefinition, PluginTool, RemoteSkillCatalogEntry, RemoteSkillCatalogOutcome, SkillInfo } from "../extensibility.js";
import type { InstructionFile } from "../instructions.js";
import { LlmError, isContextOverflowError, isOutputLimitError, type LlmToolCall } from "../llm.js";
import { RequestBodyLimitError } from "../llm/errors.js";
import type { CacheUsage, PersistedSubagentState, SessionSummary, StoredCursor, TranscriptEntry } from "../sessionStore.js";
import type { PendingGitPreview, ShellJobManager } from "../tools.js";
import { TurnFileRecorder } from "../turnFiles.js";
import type { AgentHost, ClientSystemPrompt, McpToolBinding, PlanItem, PromptContent, StopReason, TokenUsage, ToolDescriptor, WireContentPart, WireImage, WireMessage } from "../types.js";
import { Workspace } from "../workspace.js";

export class HarnessError extends Error {
  override readonly name = "HarnessError";
}

export class CancelledWithOutputError extends Error {
  override readonly name = "CancelledWithOutputError";
  constructor(readonly output: string) {
  super("Cancelled");
  }
}

export class MediaCompactionError extends Error {
  override readonly name = "MediaCompactionError";
  constructor(error: unknown) {
  super(errorMessage(error), { cause: error });
  }
}

export const MAX_COMPACTION_OUTPUT_RETRIES = 2;

export const MAX_AUTOMATIC_COMPACTION_FAILURES = 2;

export const MIN_ACTIVE_COMPACTION_BATCH_TOKENS = 2_000;

export const ACTIVE_TURN_COMPACTION_INSTRUCTIONS = [
  "Summarize completed work inside the current turn. The original user request and the most recent work remain in the conversation.",
  "Carry forward relevant facts from the previous summary. Preserve verified values, units, decision precedence, corrections, failures, and source paths or commands needed to resume.",
  "Preserve relevant facts from transient tool output that cannot be recovered by rereading a file. Distinguish current decisions from superseded or unverified ones.",
].join(" ");

export const LIVE_OUTPUT_CHARS = 8_000;

/** Far above what a command normally prints between two updates; bounds one that floods its output. */
export const LIVE_OUTPUT_DELTA_CHARS = 64_000;

export const LIVE_OUTPUT_INTERVAL_MS = 100;

export const MIN_COMPACTION_OUTPUT_TOKENS = 64;

export function sliceTailChars(text: string, maxChars: number): string {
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

export interface PrecomputeInFlight {
  messages: WireMessage[];
  historySummary: string | undefined;
  controller: AbortController;
  promise: Promise<string | undefined>;
  waiters: number;
}

export interface AutomaticCompactionAttempt {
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
  providerPromptToolsFingerprint?: string;
  providerPromptToolsUnverified?: boolean;
  tokenEstimateRatio?: number;
  learnedRequestByteLimit?: number;
  title?: string;
  todos?: PlanItem[];
  loadedSkills?: LoadedSkillRef[];
  discoveredSkillPaths?: string[];
  /** Legacy checkpoints saved full SkillInfo objects; kept optional for restore compatibility only. */
  discoveredSkills?: SkillInfo[];
  openingAmbientInstructions?: InstructionFile[];
  ambientInstructions?: InstructionFile[];
  loadedNestedInstructions?: Array<[string, { directory: string; file: InstructionFile | undefined }]>;
}

export interface HookOutcome {
  denied: boolean;
  reason?: string;
  output: string;
}

export type ToolAttachment =
  | WireImage
  | Extract<WireContentPart, { type: "audio" | "file" }>;

export function attachmentPart(item: ToolAttachment): WireContentPart {
  return "type" in item && (item.type === "file" || item.type === "audio")
    ? item
    : { type: "image", data: item.data, mimeType: item.mimeType };
}

export const PLAN_TOOLS = new Set([
  "read_file", "list_dir", "search_files", "glob", "inspect_git", "diff_turn", "web_search", "web_fetch", "ask_user",
  "job_list", "job_output", "shell_output", "subagent_list", "subagent_status", "message_parent", "skill",
]);

export interface ToolCallMetadata {
  success?: boolean;
  instructionTargets?: string[];
  loadedInstructionPaths?: string[];
  skillOutputLength?: number;
  pausedForPreview?: boolean;
  turnFiles?: TurnFileRecorder;
}

export interface ToolCallOutcome {
  output: string;
  images: ToolAttachment[];
  cancelled: boolean;
  pausedForPreview?: boolean;
  instructionTargets?: string[];
  loadedInstructionPaths?: string[];
  discoveredInstructions?: Array<{ path: string; directory: string; text: string; content: string }>;
  discoveredSkills?: SkillInfo[];
  skillOutputLength?: number;
}

export function toolOutcomeMessage(call: LlmToolCall, outcome: ToolCallOutcome): WireMessage {
  return {
    role: "tool",
    tool_call_id: call.id,
    content: outcome.output,
    ...(outcome.loadedInstructionPaths === undefined ? {} : { loadedInstructionPaths: outcome.loadedInstructionPaths }),
    ...(outcome.skillOutputLength === undefined ? {} : { skillOutputLength: outcome.skillOutputLength }),
  };
}

export function isPrunedToolOutput(content: string): boolean {
  return (
    content.startsWith("[Earlier tool output omitted") ||
    content.startsWith("[Tool output omitted")
  );
}

export function isCompactionSizeFailure(error: unknown): boolean {
  return error instanceof RequestBodyLimitError ||
    (error instanceof LlmError && (error.code === "compaction_summary_truncated" ||
      error.code === "compaction_summary_too_long" ||
      error.code === "compaction_transcript_unavailable")) ||
    isContextOverflowError(error) || isOutputLimitError(error);
}

export interface PendingSteerEntry {
  prompt: PromptContent;
  expandedText?: string;
  rewindEligible?: boolean;
  hookPromise?: Promise<HookOutcome>;
  attachmentPrepPromise?: Promise<{
    ok: true;
    processed: import("./promptSetup.js").ProcessedPromptAttachments;
  } | {
    ok: false;
    error: unknown;
  }>;
  onConsumed?: () => void;
  shouldDeliver?: () => boolean;
}

export interface PendingSubagentWakeMessage {
  text: string;
  onConsumed?: () => void;
  shouldDeliver?: () => boolean;
}

export interface ActiveTurnSteerState {
  pending: PendingSteerEntry[];
  turnSignal: AbortSignal;
  modelStepController?: AbortController;
  rewindRequested: boolean;
  atMaxSteps?: boolean;
}

export interface SteerSessionResult {
  accepted: boolean;
  rewinding: boolean;
  reason?: "disabled" | "not_active" | "empty" | "unsupported_attachment" | "unsupported_command";
  error?: string;
}

export interface AgentSession {
  id: string;
  cwd: string;
  additionalDirectories: string[];
  workspace: Workspace;
  systemPrompt: string;
  instructionPaths?: string[];
  openingAmbientInstructions?: InstructionFile[];
  ambientInstructions?: InstructionFile[];
  loadedNestedInstructions?: Map<string, { directory: string; file: InstructionFile | undefined }>;
  remoteInstructionCache?: Map<string, InstructionFile>;
  remoteInstructionUrlsKey?: string;
  createdAt: string;
  updatedAt: string;
  title?: string;
  titleManuallySet?: boolean;
  acpTitleNoticeSent?: boolean;
  archived?: boolean;
  clientSystemPrompt?: ClientSystemPrompt;
  model: string;
  reasoningEffort: ReasoningEffort | "default";
  fullAccess?: boolean;
  planMode?: boolean;
  waitForTurnWork?: boolean;
  efficientMode?: boolean;
  efficientModeInjected?: boolean;
  operatorMode?: boolean;
  operatorModeInjected?: boolean;
  yapMode?: boolean;
  yapModeInjected?: boolean;
  contextWindow?: number;
  totalContextWindow?: number;
  maxOutputTokens?: number;
  supportsImages?: boolean;
  supportsPdf?: boolean;
  supportsAudio?: boolean;
  inputModalities?: readonly string[];
  supportedEfforts?: readonly ReasoningEffort[];
  compactionOutputCap?: { model: string; tokens: number };
  learnedMaxOutputTokens?: { model: string; tokens?: number; disabled?: boolean };
  historySummary?: string;
  lastCompaction?: CompactionMetadata;
  contextUsedTokens?: number;
  providerPromptTokens?: number;
  providerPromptMessageCount?: number;
  providerPromptToolsFingerprint?: string;
  providerPromptToolsUnverified?: boolean;
  tokenEstimateRatio?: number;
  learnedRequestByteLimit?: number;
  precomputedCompaction?: PrecomputedCompaction;
  precomputeInFlight?: PrecomputeInFlight;
  automaticCompactionAttempts?: Map<number, AutomaticCompactionAttempt>;
  messages: WireMessage[];
  archivedMessages: WireMessage[];
  transcript: TranscriptEntry[];
  mcpTools: McpToolBinding[];
  shellJobs: ShellJobManager;
  gitPreviews?: Map<string, PendingGitPreview>;
  todos?: PlanItem[];
  loadedSkills?: LoadedSkillRef[];
  startupSkillPaths?: string[];
  discoveredSkills?: SkillInfo[];
  remoteSkillCatalogs?: RemoteSkillCatalogEntry[];
  remoteSkillCatalogStatus?: Record<string, RemoteSkillCatalogOutcome>;
  parentSessionId?: string;
  subagentParentSessionId?: string;
  subagentParentSession?: AgentSession;
  subagentEntry?: ManagedSubagent;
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
  lastActiveHost?: AgentHost;
  pendingSubagentWakeMessages?: PendingSubagentWakeMessage[];
  autoWakePromise?: Promise<void>;
  autoWakeController?: AbortController;
  subagentWakeWaiters?: Set<() => void>;
  activeSubagentWaiters?: Set<() => void>;
  onSubagentWake?: (
    session: AgentSession,
    prompt: PromptContent,
  ) => Promise<"delivered" | "retry" | "cancelled"> | "delivered" | "retry" | "cancelled";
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
  pendingTranscriptSnapshotCompaction?: boolean;
  approvedWebSites?: Set<string>;
  approvedWebSitesOwner?: AgentSession;
  lastCacheUsage?: CacheUsage;
  tokenUsage?: TokenUsage;
  activePrompts?: number;
  activeTurnSteer?: ActiveTurnSteerState;
  pendingTokenUsagePersist?: boolean;
  isBackgroundSubagent?: boolean;
  config?: HarnessConfig;
  configGeneration?: number;
  deleted?: boolean;
}

export const SUBAGENT_TOOL_NAMES = [
  "subagent",
  "subagent_status",
  "subagent_wait",
  "subagent_send",
  "subagent_cancel",
  "subagent_list",
] as const;

export const SUBAGENT_TOOL_NAME_SET = new Set<string>(SUBAGENT_TOOL_NAMES);

export type SubagentRunStatus = "running" | "completed" | "failed" | "cancelled";

export interface SubagentMessageRecord {
  id: string;
  from: "subagent" | "parent";
  text: string;
  at: string;
  waitForReply?: boolean;
}

export interface PendingParentReply {
  messageId: string;
  question: string;
  requestedAt: string;
  deliveredToParent?: boolean;
  wakeEnqueued?: boolean;
  resolve: (reply: string) => void;
  reject: (error: Error) => void;
}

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
  subagentWaitCount?: number;
  turnStarted?: boolean;
  pendingInboundSteers?: PromptContent[];
  pendingReply?: PendingParentReply;
  unreadChildMessages?: SubagentMessageRecord[];
  readByToolMessageIds?: Set<string>;
  recentMessages?: SubagentMessageRecord[];
  lastMessage?: { from: "subagent" | "parent"; text: string; at: string };
}

export const PARALLEL_READ_BUILTIN_TOOLS = new Set([
  "diff_turn",
  "read_file",
  "list_dir",
  "glob",
  "search_files",
  "inspect_git",
  "web_search",
  "job_list",
  "job_output",
  "shell_output",
  "subagent_list",
  "subagent_status",
  "skill",
]);

export const PARALLEL_EDIT_BUILTIN_TOOLS = new Set([
  "write_file",
  "edit_file",
  "edit_batch",
  "apply_patch",
  "resolve_conflicts",
]);

export const FILE_OPERATION_TOOLS = new Set(["delete_file", "move_file", "copy_file"]);

export const MAX_PARALLEL_TOOL_CALLS = 8;

export const READ_TOOL_CHECKPOINT_WINDOW_MS = 20;

export const MAX_UNREAD_NOTICE_SUBAGENTS = 20;

// Checkpoints kept per conversation for rewind, fork, and undo; older cursor files are deleted.
export const MAX_CHECKPOINTS = 50;

export const TOOL_IMAGE_QUOTA_OMISSION = "[Some tool images were omitted because the session attachment limit was reached.]";

export const TOOL_ATTACHMENT_QUOTA_OMISSION = "[Some tool attachments were omitted because the session attachment limit was reached.]";

export type ToolBatchKind = "read" | "edit" | "subagent" | "sequential";

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
