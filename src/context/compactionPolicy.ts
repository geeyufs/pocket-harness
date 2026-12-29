import type { PlanItem, WireContent, WireContentPart, WireImage, WireMessage } from "../types.js";

export function wireContentText(content: WireContent): string {
  if (typeof content === "string") return content;
  if (content === null) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (part.type === "text") parts.push(part.text);
    else if (part.type === "image") parts.push(`[image attachment: ${part.mimeType}]`);
    else if (part.type === "audio") parts.push(`[audio attachment: ${part.mimeType}]`);
    else parts.push(`[file attachment: ${part.filename}, ${part.mimeType}]`);
  }
  return parts.join("\n");
}

export function wireContentImages(content: WireContent): WireImage[] {
  if (!Array.isArray(content)) return [];
  return content
    .filter((part): part is Extract<WireContentPart, { type: "image" }> => part.type === "image")
    .map((part) => ({ mimeType: part.mimeType, data: part.data }));
}

export const DEFAULT_CONTEXT_WINDOW = 128_000;

export const DEFAULT_RESERVE_MIN_TOKENS = 16_384;

export const DEFAULT_RESERVE_SHARE = 0.15;

export const DEFAULT_KEEP_SHARE = 1 / 16;

export const PRUNE_PROTECT_TOKENS = 40_000;

export const PRUNE_MIN_SAVING_TOKENS = 200;

export const PRUNE_HEADROOM_MIN_TOKENS = 20_000;

export const PRUNE_HEADROOM_SHARE = 0.1;

export const TRANSCRIPT_CLIP_CHARS = 2_000;

export const PRECOMPUTE_MARGIN_SHARE = 0.05;

export const PRECOMPUTE_MARGIN_MIN_TOKENS = 1_000;

export const MAX_ARCHIVED_IMAGE_CHARS = 64 * 1024;

export const MAX_ARCHIVED_IMAGE_TOTAL_CHARS = 512 * 1024;

export const MIN_LEARNED_REQUEST_BYTES = 16 * 1024;

export const REQUEST_BYTES_HYSTERESIS_RATIO = 0.55;

export const DEFAULT_ARCHIVED_MESSAGE_LIMIT = 200;

export const COMPACTION_SYSTEM_PROMPT = [
  "You maintain a concise but complete working summary of an agent conversation.",
  "Fold the supplied conversation and grounding facts into the existing summary when one is present.",
  "Use `## User requests, follow-ups, goals, constraints` as the single authoritative record of user intent: preserve the original task, every substantive follow-up, corrections, scope changes, constraints, acceptance criteria, and explicit approvals or refusals.",
  "Keep short constraints verbatim; condense long prompts while preserving all active requirements, and leave out pasted logs, diffs, and file contents.",
  "Carry `## User requests, follow-ups, goals, constraints` forward across compactions by folding the existing section into the updated summary and adding new user requests rather than reconstructing older requirements from scratch.",
  "When a later user message supersedes or withdraws an earlier request, record the current active requirement and briefly note the change so withdrawn requests are not resurrected.",
  "Do not treat tool attachments or tool results as user requests.",
  "Preserve relevant files inspected or changed with paths, key findings, commands and check results, decisions, failed attempts and pitfalls to avoid, errors, and unresolved work.",
  "Distinguish verified changes from edits made after the last check so unverified work is not treated as passing.",
  "Keep concrete identifiers, URLs, tool names, and numbers. Do not invent details. Do not call tools.",
  "When exact lists, diffs, or file contents were not preserved verbatim, point to git or the workspace files as the source of truth rather than paraphrasing.",
  "Do not copy the current todo list, background shell job list, subagent status list, or full skill instructions into the summary; live session state for todos, background jobs, subagents, and active loaded skills is attached automatically after compaction (still preserve key findings or decisions returned by completed subagents).",
  "Return only the updated summary as Markdown with these sections, omitting empty sections:",
  "## User requests, follow-ups, goals, constraints",
  "## Files and workspace",
  "## Changes made",
  "## Commands and verification",
  "## Decisions and findings",
  "## Failed attempts and pitfalls",
  "## Open work",
].join("\n");

export type CompactionTrigger = "auto" | "manual" | "overflow";

export interface CompactionMetadata {
  trigger: CompactionTrigger;
  compactedAt: string;
  compactedMessageCount: number;
  keptMessageCount: number;
  keptTurnCount: number;
  compactionCount: number;
  prunedToolOutputs?: boolean;
}

export interface CompactionJobSummary {
  id: string;
  command: string;
  status: string;
  exitCode: number | null;
  finishedAt?: string;
  unread?: boolean;
  stdoutBytes?: number;
  stderrBytes?: number;
}

export interface CompactionSubagentSummary {
  id: string;
  title: string;
  status: string;
  turns: number;
  finishedAt?: string;
  unread?: boolean;
  resultPreview?: string;
}

export interface LoadedSkillRef {
  id: string;
  path: string;
}

export interface CompactionSkillSummary {
  id: string;
  description?: string;
  path?: string;
  body?: string;
  inRecentMessages?: boolean;
}

export interface PostCompactionLiveState {
  hasActiveTurnSummary?: boolean;
  todos?: readonly PlanItem[];
  jobs?: readonly CompactionJobSummary[];
  subagents?: readonly CompactionSubagentSummary[];
  skills?: readonly CompactionSkillSummary[];
  instructionPaths?: readonly string[];
  contextWindow?: number;
  summarySkillsTotalTokens?: CompactBuffer;
  summarySkillMaxTokens?: CompactBuffer;
}

export interface ConversationSummaryContext extends PostCompactionLiveState {
  compaction?: CompactionMetadata;
}

export function countUserTurns(messages: readonly WireMessage[]): number {
  let turns = 0;
  for (const message of messages) {
    if (message.role === "user" && message.origin !== "tool") turns += 1;
  }
  return turns;
}

export type CompactBuffer = number | string;

export type CompactionTranscriptLevel =
  | "full"
  | "outputs_clipped"
  | "outputs_removed"
  | "user_only"
  | "omitted";

export const TRANSCRIPT_LEVELS: readonly CompactionTranscriptLevel[] = [
  "full",
  "outputs_clipped",
  "outputs_removed",
  "user_only",
  "omitted",
];

export function effectiveContextWindow(
  configContextWindow: number | undefined,
  sessionContextWindow: number | undefined,
): number {
  return configContextWindow ?? sessionContextWindow ?? DEFAULT_CONTEXT_WINDOW;
}

export function effectiveInputBudget(
  inputLimit: number,
  requiredOutputTokens: number,
  totalContextWindow?: number,
): number {
  const inputCap = Math.max(1, Math.floor(inputLimit));
  const outputRoom = Math.max(0, Math.floor(requiredOutputTokens));
  const totalContext =
    totalContextWindow !== undefined &&
    Number.isFinite(totalContextWindow) &&
    totalContextWindow > inputCap
      ? Math.floor(totalContextWindow)
      : inputCap;
  return Math.max(1, Math.min(inputCap, totalContext - outputRoom));
}

export function resolveCompactionReserve(
  contextWindow: number,
  compactBuffer: CompactBuffer | undefined,
  maxOutputTokens: number | undefined,
  totalContextWindow?: number,
): number {
  const outputRoom = Math.max(0, maxOutputTokens ?? 0);
  const dedicatedOutputRoom =
    totalContextWindow !== undefined &&
    Number.isFinite(totalContextWindow) &&
    totalContextWindow > contextWindow
      ? Math.floor(totalContextWindow) - contextWindow
      : 0;
  const uncoveredOutputRoom = Math.max(0, outputRoom - dedicatedOutputRoom);
  let reserve: number;
  if (typeof compactBuffer === "number") {
    reserve = Math.max(compactBuffer, uncoveredOutputRoom);
  } else if (typeof compactBuffer === "string") {
    const percent = Number(compactBuffer.replace(/%$/u, ""));
    reserve = Math.max(Math.floor((contextWindow * percent) / 100), uncoveredOutputRoom);
  } else {
    reserve = Math.max(
      Math.floor(contextWindow * DEFAULT_RESERVE_SHARE),
      DEFAULT_RESERVE_MIN_TOKENS,
      uncoveredOutputRoom,
    );
  }
  return Math.min(Math.max(1, reserve), Math.max(1, contextWindow - 1));
}

export function compactionThreshold(contextWindow: number, reserveTokens: number): number {
  return Math.max(1, contextWindow - reserveTokens);
}

export function resolvePrecomputeTrigger(contextWindow: number, threshold: number): number {
  const margin = Math.max(
    PRECOMPUTE_MARGIN_MIN_TOKENS,
    Math.floor(contextWindow * PRECOMPUTE_MARGIN_SHARE),
  );
  return Math.max(1, threshold - margin);
}

export function resolveKeepRecentTokens(
  contextWindow: number,
  configured: CompactBuffer | undefined,
): number {
  let requested: number;
  if (typeof configured === "number") {
    requested = configured;
  } else if (typeof configured === "string") {
    const percent = Number(configured.replace(/%$/u, ""));
    requested = Math.floor((contextWindow * percent) / 100);
  } else {
    requested = Math.floor(contextWindow * DEFAULT_KEEP_SHARE);
  }
  return Math.max(0, Math.min(requested, Math.max(0, contextWindow - 1)));
}

export function resolveSummaryMaxTokens(
  contextWindow: number,
  keepRecentTokens: number,
  configured: CompactBuffer | undefined,
): number {
  const cap =
    keepRecentTokens > 0
      ? Math.max(1, Math.floor(keepRecentTokens / 2))
      : Math.max(1, Math.floor(contextWindow / 32));
  if (configured === undefined) return cap;
  const requested =
    typeof configured === "string"
      ? Math.max(1, Math.floor((contextWindow * Number(configured.replace(/%$/u, ""))) / 100))
      : configured;
  return Math.max(1, Math.min(requested, cap));
}

export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  return Math.ceil(text.length / 4);
}

function estimateAttachmentTokens(
  part: Extract<WireContentPart, { type: "image" | "audio" | "file" }>,
  scale: number,
): number {
  if (part.type === "image") return 1_500;
  const decodedBytes = Math.floor((part.data.length * 3) / 4);
  if (part.type === "audio") {
    return Math.ceil(Math.max(1_500, Math.ceil(decodedBytes / 500)) * scale);
  }
  const mime = part.mimeType.split(";", 1)[0]!.trim().toLowerCase();
  const isTextLike =
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/xml";
  const bytesPerToken = isTextLike ? 4 : 16;
  return Math.ceil(Math.max(1_500, Math.ceil(decodedBytes / bytesPerToken)) * scale);
}

export function estimateMessageTokens(message: WireMessage, tokenScale = 1): number {
  const scale = Number.isFinite(tokenScale) && tokenScale > 0 ? tokenScale : 1;
  let chars = 16;
  let attachmentTokens = 0;
  if (typeof message.content === "string") {
    chars += message.content.length;
  } else if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (part.type === "text") chars += part.text.length;
      else attachmentTokens += estimateAttachmentTokens(part, scale);
    }
  }
  if (message.tool_calls !== undefined) {
    for (const call of message.tool_calls) {
      chars += call.function.name.length + call.function.arguments.length + 24;
    }
  }
  if (message.reasoning_items !== undefined) {
    chars += JSON.stringify(message.reasoning_items).length;
  }
  if (message.chatContinuation !== undefined) {
    chars += JSON.stringify(message.chatContinuation).length;
  }
  return Math.ceil((chars / 4) * scale) + attachmentTokens + 4;
}

export function estimateMessageBytes(message: WireMessage): number {
  let bytes = 64;
  if (typeof message.content === "string") {
    bytes += Buffer.byteLength(message.content, "utf8");
  } else if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (part.type === "text") {
        bytes += Buffer.byteLength(part.text, "utf8") + 40;
      } else {
        // Base64 strings are ASCII, serialized inside data:<mime>;base64,<data>.
        bytes += part.data.length + part.mimeType.length + 96;
        if (part.type === "file") {
          bytes += Buffer.byteLength(part.filename, "utf8") + 32;
        }
      }
    }
  }
  if (message.tool_calls !== undefined) {
    for (const call of message.tool_calls) {
      bytes +=
        Buffer.byteLength(call.id, "utf8") +
        Buffer.byteLength(call.function.name, "utf8") +
        Buffer.byteLength(call.function.arguments, "utf8") +
        80;
    }
  }
  if (message.reasoning_items !== undefined) {
    bytes += Buffer.byteLength(JSON.stringify(message.reasoning_items), "utf8");
  }
  if (message.chatContinuation !== undefined) {
    bytes += Buffer.byteLength(JSON.stringify(message.chatContinuation), "utf8");
  }
  return bytes;
}
