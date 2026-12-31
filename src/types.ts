import type { HarnessConfig } from "./config/types.js";
import type { RemoteSkillCatalogEntry, RemoteSkillCatalogOutcome } from "./extensibility/remoteSkills.js";
import type { ShellJobManager } from "./tools/shell/jobs.js";
import type { Workspace } from "./workspace.js";

export interface WireToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
  googleThoughtSignature?: string;
}

export interface ChatContinuation {
  endpoint: string;
  model: string;
  reasoningContent?: string;
  reasoningDetails?: Record<string, unknown>[];
  googleThoughtSignature?: string;
}

export interface WireImage {
  mimeType: string;
  data: string;
  /** Local path for an attachment that will be read at prompt time. */
  sourcePath?: string;
  /** Raw file size at the time a deferred attachment was selected. */
  rawBytes?: number;
}

export type WireContentPart =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "audio"; data: string; mimeType: string; uri?: string }
  | { type: "file"; data: string; mimeType: string; uri: string; filename: string };

export type WireContent = string | WireContentPart[] | null;

export interface WireMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: WireContent;
  /** Internal provenance for tool images represented as user messages to providers. */
  origin?: "tool";
  /** Internal marker for a summary positioned inside a user turn. */
  activeTurnSummary?: true;
  /** Internal marker for an incremental live instruction update; never sent to a model provider. */
  instructionUpdate?: true;
  /** Internal instruction provenance; never sent to a model provider. */
  loadedInstructionPaths?: string[];
  /** Internal marker for instruction paths explicitly removed by a live update; never sent to a model provider. */
  removedInstructionPaths?: string[];
  /** Internal provenance for subfolder skill index notes; never sent to a model provider. */
  discoveredSkillPaths?: string[];
  /** Length of the original skill output, before hook text was appended. */
  skillOutputLength?: number;
  tool_calls?: WireToolCall[];
  tool_call_id?: string;
  reasoning_items?: unknown[];
  chatContinuation?: ChatContinuation;
}

export interface ClientSystemPrompt {
  mode: "append" | "override";
  text: string;
}

export interface PlanItem {
  content: string;
  status: "pending" | "in_progress" | "completed";
  priority: "high" | "medium" | "low";
}

/** Provider-measured tokens from one completed model call. */
export interface TokenUsage {
  totalTokens: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
}

export type ToolKind = "read" | "edit" | "execute" | "search" | "fetch" | "other";

export type ToolContent =
  | {
      type: "content";
      content:
        | { type: "text"; text: string }
        | { type: "image"; data: string; mimeType: string };
    }
  | {
      type: "diff";
      path: string;
      oldText?: string | null;
      newText: string;
    };

export interface ToolLocation {
  path: string;
  line?: number | null;
}

export interface ToolDescriptor {
  name: string;
  title: string;
  kind: ToolKind;
  rawInput: unknown;
  locations?: ToolLocation[];
  requiresPermission: boolean;
  explicitApproval?: boolean;
}

export interface ToolResult {
  output: string;
  isError: boolean;
  /** Workspace paths for skill discovery and, on reads and listings, instruction discovery. */
  instructionTargets?: string[];
  rawOutput?: unknown;
  acpContent?: ToolContent[];
  images?: WireImage[];
  file?: Extract<WireContentPart, { type: "file" }>;
}

export interface ToolContext {
  deletionProtection?: import("./recycleBin/deletion.js").DeletionProtection;
  workspace: Workspace;
  config: HarnessConfig;
  signal: AbortSignal;
  supportsImages?: boolean;
  supportsPdf?: boolean;
  supportsAudio?: boolean;
  jobs?: ShellJobManager;
  commandId?: string;
  commandSignal?: AbortSignal;
  shellOutputDirectory?: string;
  loadedSkills?: readonly { id: string; path: string }[];
  discoveredSkills?: readonly { id: string; name: string; path: string }[];
  remoteSkillCatalogs?: readonly RemoteSkillCatalogEntry[];
  remoteSkillCatalogStatus?: Readonly<Record<string, RemoteSkillCatalogOutcome>>;
  onOutput?: (stream: "stdout" | "stderr", text: string) => void;
  commitFileEdit?: (paths: readonly string[], commit: () => Promise<void>, unrestorablePaths?: readonly string[]) => Promise<void>;
  isWebSiteApproved?: (siteKey: string) => boolean;
  searchTimeBudgetMs?: number;
  searchMaxVisitedFiles?: number;
  expectedGitCommitSnapshot?: import("./tools/git/write.js").GitCommitApprovalSnapshot;
}

export type AgentEvent =
  | { type: "token_usage"; model?: string; usage: TokenUsage; background?: boolean }
  | { type: "subagent_update"; sessionId: string; title?: string; state: "running" | "idle" | "requires_action"; stopReason?: StopReason | "error" }
  | { type: "subagent_message"; sessionId: string; text: string; messageId: string }
  | { type: "subagent_event"; sessionId: string; event: AgentEvent }
  | { type: "message_delta"; messageId: string; text: string }
  | { type: "thought_delta"; messageId: string; text: string }
  | {
      type: "tool_call";
      toolCallId: string;
      name: string;
      title: string;
      kind: ToolKind;
      rawInput: unknown;
      content?: ToolContent[];
      locations?: ToolLocation[];
    }
  | {
      type: "tool_call_update";
      toolCallId: string;
      status: "in_progress" | "completed" | "failed";
      content?: ToolContent[];
      rawOutput?: unknown;
      locations?: ToolLocation[];
    }
  | { type: "compaction_started"; compactionId: string }
  | { type: "compaction_summary_delta"; compactionId: string; text: string }
  | { type: "compaction_completed"; compactionId: string; summary: string }
  | {
      type: "compaction_failed";
      compactionId: string;
      error: string;
      cancelled?: boolean;
    }
  | {
      type: "usage_update";
      used: number;
      size: number;
      inputLimit?: number;
      cachedPromptTokens?: number;
      cacheCreationTokens?: number;
      promptCacheHitTokens?: number;
      promptCacheMissTokens?: number;
    }
  | { type: "warning"; message: string }
  | { type: "plan_update"; todos: PlanItem[] };

export interface PermissionRequest {
  toolCallId: string;
  name: string;
  title: string;
  kind: ToolKind;
  rawInput: unknown;
  locations?: ToolLocation[];
  content?: ToolContent[];
  explicitApproval?: boolean;
  webSiteScope?: string;
}

export type PermissionOutcome = "allow" | "deny" | "cancelled";

export interface ElicitationRequest {
  mode?: string;
  message: string;
  requestedSchema?: unknown;
  url?: string;
  elicitationId?: string;
}

export type ElicitationAction = "accept" | "decline" | "cancel";

export interface ElicitationResponse {
  action: ElicitationAction;
  content?: Record<string, unknown>;
}

export interface AgentHost {
  /** ACP session used for tool attribution, when this session is exposed to the client. */
  mcpSessionId?: string;
  supportsFormElicitation?: boolean;
  emit(event: AgentEvent): void | Promise<void>;
  sessionTitleChanged?(title: string): void | Promise<void>;
  requestPermission(request: PermissionRequest, signal: AbortSignal): Promise<PermissionOutcome>;
  elicit?(
    request: ElicitationRequest,
    signal: AbortSignal,
    toolCallId?: string,
  ): Promise<ElicitationResponse>;
  debug?(message: string): void;
  startSubagent?(child: { sessionId: string; title: string; prompt: string }): Promise<{
    host: AgentHost;
    finish(reason: StopReason | "error"): Promise<void>;
  }>;
  cursorCreated?(cursor: { id: string; messageId: string; liveAnchorMessageId?: string; endAnchorMessageId?: string }, invalidated: string[]): Promise<void>;
  cursorsInvalidated?(ids: string[]): Promise<void>;
}

export type StopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";

export interface PromptContent {
  wrappedRequestText?: string;
  text: string;
  /** Marks internal harness-delivered prompts (e.g. subagent notices) so they are not treated as human messages. */
  origin?: "tool";
  /** Optional predicate checked right before committing an internal prompt to conversation history. */
  shouldDeliver?: () => boolean;
  /** Optional lazy resolver for internal prompts to filter out expired items right before commit. */
  resolveText?: () => string | undefined;
  /** Opt in to automatic title generation. ACP keeps a placeholder for custom commands. */
  generateTitle?: boolean | "acp";
  /** Original user text when the prompt includes synthesized attachment descriptions. */
  titleText?: string;
  images?: WireImage[];
  parts?: WireContentPart[];
}

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface McpCallOutcome {
  text: string;
  isError: boolean;
  rawOutput?: unknown;
  acpContent?: ToolContent[];
  images?: WireImage[];
  attachments?: Array<Extract<WireContentPart, { type: "audio" | "file" }>>;
}

export interface McpToolBinding {
  modelName: string;
  serverName: string;
  mcpName: string;
  title: string;
  kind: ToolKind;
  readOnly?: boolean;
  requiresPermission?: boolean;
  definition: ToolDefinition;
  call(
    args: Record<string, unknown>,
    signal: AbortSignal,
    elicit?: (request: ElicitationRequest, signal: AbortSignal) => Promise<ElicitationResponse>,
    scope?: { sessionId: string; toolCallId: string },
    callerSessionId?: string,
  ): Promise<McpCallOutcome>;
}
