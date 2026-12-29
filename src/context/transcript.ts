import * as NodeCrypto from "node:crypto";
import {
  classifyReadFileInstructionCall,
  redactInstructionReadOutput,
  type InstructionReadCallInfo,
} from "../instructions.js";
import { truncateMiddle } from "../tools.js";
import type { PlanItem, ToolDefinition, WireContentPart, WireMessage } from "../types.js";
import { type CompactBuffer, COMPACTION_SYSTEM_PROMPT, type CompactionJobSummary, type CompactionMetadata, type CompactionSkillSummary, type CompactionSubagentSummary, type CompactionTranscriptLevel, type CompactionTrigger, type ConversationSummaryContext, DEFAULT_CONTEXT_WINDOW, effectiveInputBudget, estimateMessageBytes, estimateMessageTokens, estimateTokens, MAX_ARCHIVED_IMAGE_CHARS, MAX_ARCHIVED_IMAGE_TOTAL_CHARS, type PostCompactionLiveState, TRANSCRIPT_CLIP_CHARS, TRANSCRIPT_LEVELS, wireContentImages, wireContentText } from "./compactionPolicy.js";

const MAX_SUMMARY_JOBS = 20;

const MAX_SUMMARY_JOB_COMMAND_CHARS = 200;

const MAX_SUMMARY_SKILL_DESCRIPTION_CHARS = 200;

export const SUMMARY_SKILLS_TOTAL_SHARE = 0.08;

export const SUMMARY_SKILL_PER_SKILL_SHARE = 0.04;

const MAX_SUMMARY_INSTRUCTION_PATHS = 10;

export function resolveSummarySkillBudgets(
  contextWindow?: number,
  configuredTotal?: CompactBuffer,
  configuredPerSkill?: CompactBuffer,
): {
  perSkillChars: number;
  totalChars: number;
} {
  const effectiveWindow =
    typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0
      ? Math.floor(contextWindow)
      : DEFAULT_CONTEXT_WINDOW;
  const resolveTokens = (configured: CompactBuffer | undefined, defaultShare: number): number => {
    if (typeof configured === "number") {
      return Math.max(0, Math.floor(configured));
    }
    if (typeof configured === "string") {
      const percent = Number(configured.replace(/%$/u, ""));
      if (Number.isFinite(percent)) {
        return Math.max(0, Math.floor((effectiveWindow * percent) / 100));
      }
    }
    return Math.floor(effectiveWindow * defaultShare);
  };
  return {
    perSkillChars: resolveTokens(configuredPerSkill, SUMMARY_SKILL_PER_SKILL_SHARE) * 4,
    totalChars: resolveTokens(configuredTotal, SUMMARY_SKILLS_TOTAL_SHARE) * 4,
  };
}

function formatCompactionTrigger(trigger: CompactionTrigger): string {
  if (trigger === "manual") return "manual";
  if (trigger === "overflow") return "overflow recovery";
  return "automatic";
}

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function formatSummaryTodos(todos: readonly PlanItem[] | undefined): string | undefined {
  if (todos === undefined) return undefined;
  if (todos.length === 0) return "Current todo list:\n(none)";
  const lines = todos.map((todo) => `- [${todo.status}] (${todo.priority}) ${todo.content}`);
  return `Current todo list:\n${lines.join("\n")}`;
}

function formatSummaryJobs(jobs: readonly CompactionJobSummary[] | undefined): string | undefined {
  if (jobs === undefined) return undefined;
  if (jobs.length === 0) return "Background shell jobs:\n(none)";
  const running = jobs.filter((job) => job.status === "running");
  const sortFinished = (items: readonly CompactionJobSummary[]) =>
    items
      .map((job, index) => ({ job, index }))
      .sort((left, right) => {
        const leftTime = left.job.finishedAt ?? "";
        const rightTime = right.job.finishedAt ?? "";
        if (leftTime !== rightTime) return leftTime.localeCompare(rightTime);
        return left.index - right.index;
      })
      .map(({ job }) => job);
  const unreadFinished = sortFinished(jobs.filter((job) => job.status !== "running" && job.unread === true));
  const readFinished = sortFinished(jobs.filter((job) => job.status !== "running" && job.unread !== true));
  const selectedUnread = unreadFinished.slice(-MAX_SUMMARY_JOBS);
  const remainingAfterUnread = Math.max(0, MAX_SUMMARY_JOBS - selectedUnread.length);
  const selectedRunning = remainingAfterUnread > 0 ? running.slice(-remainingAfterUnread) : [];
  const remainingAfterRunning = Math.max(0, remainingAfterUnread - selectedRunning.length);
  const selectedRead = remainingAfterRunning > 0 ? readFinished.slice(-remainingAfterRunning) : [];
  const selected = [...selectedRunning, ...selectedUnread, ...selectedRead];
  const omittedRunning = running.length - selectedRunning.length;
  const omittedUnread = unreadFinished.length - selectedUnread.length;
  const omittedRead = readFinished.length - selectedRead.length;
  const lines = selected.map((job) => {
    const statusLabel =
      job.status !== "running" && job.exitCode !== null
        ? `${job.status}, exit ${job.exitCode}`
        : job.status;
    const unreadTag = job.unread === true ? ", unread" : "";
    const command = truncateMiddle(
      job.command.replace(/\s+/gu, " ").trim(),
      MAX_SUMMARY_JOB_COMMAND_CHARS,
    );
    const streamNote =
      job.unread === true && (job.stdoutBytes !== undefined || job.stderrBytes !== undefined)
        ? ` (stdout ${job.stdoutBytes ?? 0}B, stderr ${job.stderrBytes ?? 0}B)`
        : "";
    return `- ${job.id} [${statusLabel}${unreadTag}]: ${command}${streamNote}`;
  });
  let header = "Background shell jobs:";
  if (omittedRunning > 0 || omittedUnread > 0 || omittedRead > 0) {
    const omittedParts: string[] = [];
    if (omittedRunning > 0) omittedParts.push(`${omittedRunning} running`);
    if (omittedUnread > 0) omittedParts.push(`${omittedUnread} unread`);
    if (omittedRead > 0) omittedParts.push(`${omittedRead} older finished`);
    const suffix = omittedUnread > 0 ? "; call job_list to view all" : "";
    header = `Background shell jobs (showing ${selected.length} of ${jobs.length}, ${omittedParts.join(" and ")} omitted${suffix}):`;
  }
  return `${header}\n${lines.join("\n")}`;
}

const MAX_SUMMARY_READ_FINISHED_SUBAGENTS = 5;

function formatSummarySubagents(
  subagents: readonly CompactionSubagentSummary[] | undefined,
): string | undefined {
  if (subagents === undefined || subagents.length === 0) return undefined;
  const running = subagents.filter((item) => item.status === "running");
  const unreadFinished = subagents.filter((item) => item.status !== "running" && item.unread === true);
  const readFinished = subagents.filter((item) => item.status !== "running" && item.unread !== true);
  const selectedUnread = unreadFinished.slice(-MAX_SUMMARY_JOBS);
  const remainingAfterUnread = Math.max(0, MAX_SUMMARY_JOBS - selectedUnread.length);
  const selectedRunning = remainingAfterUnread > 0 ? running.slice(-remainingAfterUnread) : [];
  const remainingAfterRunning = Math.max(0, remainingAfterUnread - selectedRunning.length);
  const readCap = Math.min(remainingAfterRunning, MAX_SUMMARY_READ_FINISHED_SUBAGENTS);
  const selectedRead = readCap > 0 ? readFinished.slice(-readCap) : [];
  const selected = [...selectedRunning, ...selectedUnread, ...selectedRead];
  const omittedRunning = running.length - selectedRunning.length;
  const omittedUnread = unreadFinished.length - selectedUnread.length;
  const omittedRead = readFinished.length - selectedRead.length;
  const lines = selected.map((item) => {
    const title = truncateMiddle(item.title.replace(/\s+/gu, " ").trim(), MAX_SUMMARY_JOB_COMMAND_CHARS);
    const unreadTag = item.unread === true ? ", unread" : "";
    const preview =
      item.unread === true && item.resultPreview !== undefined && item.resultPreview.trim().length > 0
        ? ` — ${truncateMiddle(item.resultPreview.replace(/\s+/gu, " ").trim(), 160)}`
        : "";
    return `- ${item.id} [${item.status}${unreadTag}, turns=${item.turns}]: ${title}${preview}`;
  });
  let header = "Subagents:";
  if (omittedRunning > 0 || omittedUnread > 0 || omittedRead > 0) {
    const omittedParts: string[] = [];
    if (omittedRunning > 0) omittedParts.push(`${omittedRunning} running`);
    if (omittedUnread > 0) omittedParts.push(`${omittedUnread} unread`);
    if (omittedRead > 0) omittedParts.push(`${omittedRead} older finished`);
    const suffix = omittedUnread > 0 ? "; call subagent_list to view all" : "";
    header = `Subagents (showing ${selected.length} of ${subagents.length}, ${omittedParts.join(" and ")} omitted${suffix}):`;
  }
  return `${header}\n${lines.join("\n")}`;
}

function formatSummarySkills(
  skills: readonly CompactionSkillSummary[] | undefined,
  contextWindow?: number,
  configuredTotal?: CompactBuffer,
  configuredPerSkill?: CompactBuffer,
): string | undefined {
  if (skills === undefined || skills.length === 0) return undefined;
  const { perSkillChars, totalChars } = resolveSummarySkillBudgets(
    contextWindow,
    configuredTotal,
    configuredPerSkill,
  );
  let remainingChars = totalChars;
  const entries: string[] = [];
  for (let index = skills.length - 1; index >= 0; index--) {
    const skill = skills[index]!;
    const body = skill.body?.trim();
    const rawDescription = skill.description?.replace(/\s+/gu, " ").trim();
    const description =
      rawDescription !== undefined && rawDescription.length > 0
        ? rawDescription.length <= MAX_SUMMARY_SKILL_DESCRIPTION_CHARS
          ? rawDescription
          : `${rawDescription.slice(0, MAX_SUMMARY_SKILL_DESCRIPTION_CHARS - 1).trimEnd()}…`
        : undefined;
    const descriptionPart = description !== undefined ? ` — ${description}` : "";
    const location = skill.path === undefined ? "" : ` (${skill.path})`;
    if (body === undefined || body.length === 0) {
      entries.push(`- ${skill.id}${location}: (skill no longer available on disk; reload if restored)`);
      continue;
    }
    if (body.length <= perSkillChars && body.length <= remainingChars) {
      remainingChars -= body.length;
      entries.push(`### Skill ${skill.id}${location}\n${body}`);
    } else if (skill.inRecentMessages === true) {
      entries.push(
        `- ${skill.id}${descriptionPart}${location}: Already loaded in the recent messages above.`,
      );
    } else {
      const selector = `id ${JSON.stringify(skill.id)}${skill.path === undefined ? "" : ` and path ${JSON.stringify(skill.path)}`}`;
      entries.push(
        `- ${skill.id}${descriptionPart}${location}: Full text was cut for space. Call the skill tool with ${selector} before your next step if you are still on the same task or working on the same files/topic.`,
      );
    }
  }
  return `Active loaded skills (re-read before your next step — do not rely on memory):\n${entries.join("\n\n")}`;
}

function formatSummaryInstructionReminder(
  paths: readonly string[] | undefined,
): string | undefined {
  if (paths === undefined || paths.length === 0) return undefined;
  const shown = paths.slice(0, MAX_SUMMARY_INSTRUCTION_PATHS);
  const remaining = paths.length - shown.length;
  const list = remaining > 0 ? `${shown.join(", ")}, +${remaining} more` : shown.join(", ");
  return `Repository instructions reminder: continue following the AGENTS.md instructions from the opening system prompt (${list}).`;
}

export function formatPostCompactionLiveState(
  historySummary: string | undefined,
  state?: PostCompactionLiveState,
): string | undefined {
  const summary = historySummary?.trim();
  if (state === undefined || (!summary && state.hasActiveTurnSummary !== true)) return undefined;
  const sections: string[] = [];
  const instructionReminder = formatSummaryInstructionReminder(state.instructionPaths);
  if (instructionReminder !== undefined) sections.push(instructionReminder);
  const todosSection = formatSummaryTodos(state.todos);
  if (todosSection !== undefined) sections.push(todosSection);
  const jobsSection = formatSummaryJobs(state.jobs);
  if (jobsSection !== undefined) sections.push(jobsSection);
  const subagentsSection = formatSummarySubagents(state.subagents);
  if (subagentsSection !== undefined) sections.push(subagentsSection);
  const skillsSection = formatSummarySkills(
    state.skills,
    state.contextWindow,
    state.summarySkillsTotalTokens,
    state.summarySkillMaxTokens,
  );
  if (skillsSection !== undefined) sections.push(skillsSection);
  if (sections.length === 0) return undefined;
  return `Current session state (overrides any earlier session state in this conversation):\n\n${sections.join("\n\n")}`;
}

export function withConversationSummary(
  systemPrompt: string,
  historySummary: string | undefined,
  compaction?: CompactionMetadata,
): string {
  const summary = historySummary?.trim();
  if (summary === undefined || summary.length === 0 || compaction === undefined) return systemPrompt;
  const prunedNote =
    compaction.prunedToolOutputs === true ? "; some retained tool outputs have been pruned" : "";
  const header = `Summary of earlier conversation (${formatCompactionTrigger(compaction.trigger)} compaction #${compaction.compactionCount} at ${compaction.compactedAt} (ISO-8601 UTC): ${pluralize(compaction.compactedMessageCount, "message")} summarized, ${pluralize(compaction.keptTurnCount, "turn")} / ${pluralize(compaction.keptMessageCount, "message")} retained${prunedNote}; re-check git or workspace files when you need exact details):`;
  return `${systemPrompt}\n\n${header}\n${summary}`;
}

export function estimateRequestTokens(
  systemPrompt: string,
  historySummary: string | undefined,
  messages: readonly WireMessage[],
  tools: readonly ToolDefinition[],
  summaryContext?: ConversationSummaryContext,
): number {
  const liveState = formatPostCompactionLiveState(historySummary, summaryContext);
  let tokens =
    estimateTokens(withConversationSummary(systemPrompt, historySummary, summaryContext?.compaction)) +
    (liveState === undefined ? 0 : estimateTokens(liveState) + 8) +
    estimateTokens(JSON.stringify(tools)) +
    16;
  for (const message of messages) {
    tokens += estimateMessageTokens(message);
  }
  return tokens;
}

export function estimateRequestBytes(
  systemPrompt: string,
  historySummary: string | undefined,
  messages: readonly WireMessage[],
  tools: readonly ToolDefinition[],
  summaryContext?: ConversationSummaryContext,
): number {
  const liveState = formatPostCompactionLiveState(historySummary, summaryContext);
  let bytes =
    Buffer.byteLength(
      withConversationSummary(systemPrompt, historySummary, summaryContext?.compaction),
      "utf8",
    ) +
    (liveState === undefined ? 0 : Buffer.byteLength(liveState, "utf8") + 64) +
    Buffer.byteLength(JSON.stringify(tools), "utf8") +
    256;
  for (const message of messages) {
    bytes += estimateMessageBytes(message);
  }
  return bytes;
}

function archivedImageMarker(mimeType: string, data: string, kind: "image" | "audio" | "file"): string {
  const bytes = Math.floor((data.length * 3) / 4);
  const digest = NodeCrypto.createHash("sha256").update(data).digest("hex").slice(0, 16);
  return `[Archived ${kind} omitted to bound session file size: ${mimeType}, ${data.length} base64 chars (about ${bytes} bytes), sha256: ${digest}]`;
}

function compactMessageArchivedImages(
  message: WireMessage,
  budget: { remainingChars: number },
  cloneUnchanged: boolean,
): { message: WireMessage; changed: boolean } {
  const content = message.content;
  if (!Array.isArray(content)) {
    return { message: cloneUnchanged ? { ...message } : message, changed: false };
  }
  let changed = false;
  const parts: WireContentPart[] = content.map((part) => {
    if (part.type === "text") return part;
    if (
      part.data.length <= MAX_ARCHIVED_IMAGE_CHARS &&
      part.data.length <= budget.remainingChars
    ) {
      budget.remainingChars -= part.data.length;
      return part;
    }
    changed = true;
    return {
      type: "text" as const,
      text: archivedImageMarker(part.mimeType, part.data, part.type),
    };
  });
  if (!changed && !cloneUnchanged) return { message, changed: false };
  return { message: { ...message, content: parts }, changed };
}

export function archivedImageChars(messages: readonly WireMessage[]): number {
  let total = 0;
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type !== "text") total += part.data.length;
    }
  }
  return total;
}

export function archiveMessagesForStorage(
  existing: readonly WireMessage[],
  incoming: readonly WireMessage[],
): WireMessage[] {
  const budget = {
    remainingChars: Math.max(0, MAX_ARCHIVED_IMAGE_TOTAL_CHARS - archivedImageChars(existing)),
  };
  return incoming.map(
    (message) => compactMessageArchivedImages(message, budget, true).message,
  );
}

export function trimArchivedMessages(messages: WireMessage[], limit: number): boolean {
  const maximum = Math.max(1, Math.floor(limit));
  if (messages.length <= maximum) return false;
  messages.splice(0, messages.length - maximum);
  return true;
}

export function splitCompletedHistory(
  messages: readonly WireMessage[],
  keepRecentTokens: number,
  tokenScale = 1,
): { older: WireMessage[]; recent: WireMessage[] } {
  if (messages.length === 0) return { older: [], recent: [] };
  const turnStarts: number[] = [];
  for (let index = 0; index < messages.length; index++) {
    if (messages[index]!.role === "user" && messages[index]!.origin !== "tool") turnStarts.push(index);
  }
  if (turnStarts.length === 0 || keepRecentTokens <= 0) {
    return { older: [...messages], recent: [] };
  }
  let recentStart = messages.length;
  let tailTokens = 0;
  for (let turn = turnStarts.length - 1; turn >= 0; turn--) {
    const start = turnStarts[turn]!;
    const end = turn + 1 < turnStarts.length ? turnStarts[turn + 1]! : messages.length;
    let turnTokens = 0;
    for (let index = start; index < end; index++) {
      turnTokens += estimateMessageTokens(messages[index]!, tokenScale);
    }
    if (tailTokens + turnTokens <= keepRecentTokens) {
      tailTokens += turnTokens;
      recentStart = start;
    } else {
      break;
    }
  }
  return {
    older: messages.slice(0, recentStart),
    recent: messages.slice(recentStart),
  };
}

export function serializeTranscriptLevel(
  messages: readonly WireMessage[],
  level: CompactionTranscriptLevel,
): string {
  if (level === "omitted") return "[Earlier conversation omitted from the summary request.]";
  const parts: string[] = [];
  const toolNames = new Map<string, string>();
  const instructionReadCalls = new Map<string, InstructionReadCallInfo>();
  for (const message of messages) {
    if (
      message.instructionUpdate === true ||
      (message.role === "user" &&
        message.origin === "tool" &&
        (Array.isArray(message.loadedInstructionPaths) ||
          Array.isArray(message.removedInstructionPaths) ||
          Array.isArray(message.discoveredSkillPaths)))
    ) {
      continue;
    }
    const textContent = wireContentText(message.content);
    const imageCount = wireContentImages(message.content).length;
    const withImageNote =
      imageCount > 0 ? `${textContent}${textContent.length > 0 ? "\n" : ""}[${imageCount} image attachment(s)]` : textContent;
    if (message.role === "user") {
      if (message.origin === "tool") {
        if (level === "user_only") continue;
        if (level === "outputs_removed") {
          parts.push("Tool attachment: [tool output omitted]");
          continue;
        }
        const attachmentText =
          level === "full"
            ? withImageNote
            : truncateMiddle(withImageNote, TRANSCRIPT_CLIP_CHARS);
        parts.push(`Tool attachment:\n${attachmentText}`);
        continue;
      }
      if (level === "user_only") {
        // Media labels and image compression notes cannot stand in for a user request.
        const hasUserText = Array.isArray(message.content)
          ? message.content.some((part) =>
              part.type === "text" &&
              part.text.trim().length > 0 &&
              !(imageCount > 0 && part.text.startsWith("[Image note: ")),
            )
          : textContent.trim().length > 0;
        if (!hasUserText) continue;
      }
      const text =
        level === "user_only"
          ? truncateMiddle(withImageNote, TRANSCRIPT_CLIP_CHARS)
          : withImageNote;
      parts.push(`User:\n${text}`);
      continue;
    }
    if (message.role === "assistant") {
      if (level === "user_only") continue;
      const content = textContent.trim();
      const calls: string[] = [];
      for (const call of message.tool_calls ?? []) {
        toolNames.set(call.id, call.function.name);
        if (call.function.name === "read_file") {
          const info = classifyReadFileInstructionCall(call.function.arguments);
          if (info.hasInstruction) {
            instructionReadCalls.set(call.id, info);
          }
        }
        const args =
          level === "full"
            ? call.function.arguments
            : truncateMiddle(call.function.arguments, TRANSCRIPT_CLIP_CHARS);
        calls.push(`${call.function.name}(${args})`);
      }
      const sections: string[] = [];
      if (content.length > 0) sections.push(content);
      if (calls.length > 0) sections.push(`[called tools]\n${calls.join("\n")}`);
      if (sections.length > 0) parts.push(`Assistant:\n${sections.join("\n")}`);
      continue;
    }
    if (message.role === "tool") {
      if (level === "user_only") continue;
      const callInfo =
        message.tool_call_id !== undefined ? instructionReadCalls.get(message.tool_call_id) : undefined;
      if (callInfo !== undefined) {
        const toolName =
          message.tool_call_id !== undefined ? toolNames.get(message.tool_call_id) : undefined;
        const label = toolName ? `Tool (${toolName})` : "Tool";
        if (callInfo.allInstruction) {
          parts.push(`${label}: [instruction file output omitted]`);
          continue;
        }
        if (level === "outputs_removed") {
          parts.push(`${label}: [tool output omitted]`);
          continue;
        }
        const redacted = redactInstructionReadOutput(
          withImageNote,
          callInfo,
          "[instruction file output omitted]",
        );
        const body =
          level === "full" ? redacted : truncateMiddle(redacted, TRANSCRIPT_CLIP_CHARS);
        parts.push(`${label}:\n${body}`);
        continue;
      }
      if (Array.isArray(message.loadedInstructionPaths) && message.loadedInstructionPaths.length > 0) {
        const toolName =
          message.tool_call_id !== undefined ? toolNames.get(message.tool_call_id) : undefined;
        const label = toolName ? `Tool (${toolName})` : "Tool";
        parts.push(`${label}: [instruction file output omitted]`);
        continue;
      }
      const toolName =
        message.tool_call_id === undefined
          ? "unknown"
          : (toolNames.get(message.tool_call_id) ?? message.tool_call_id);
      if (level === "outputs_removed") {
        parts.push(`Tool result (${toolName}): [tool output omitted]`);
        continue;
      }
      const output =
        level === "full"
          ? withImageNote
          : truncateMiddle(withImageNote, TRANSCRIPT_CLIP_CHARS);
      parts.push(`Tool result (${toolName}):\n${output}`);
    }
  }
  return parts.join("\n\n");
}

export function selectCompactionTranscript(
  messages: readonly WireMessage[],
  existingSummary: string | undefined,
  instructions: string | undefined,
  contextWindow: number,
  summaryMaxTokens: number,
  transcriptTokenLimit?: number,
  groundingFacts?: readonly string[],
  totalContextWindow?: number,
): { text: string; level: CompactionTranscriptLevel } {
  const groundingChars =
    groundingFacts !== undefined && groundingFacts.length > 0
      ? groundingFacts.reduce((sum, fact) => sum + fact.length + 3, 80)
      : 0;
  const fixedTokens =
    estimateTokens(COMPACTION_SYSTEM_PROMPT) +
    estimateTokens(existingSummary ?? "") +
    estimateTokens(instructions ?? "") +
    Math.ceil(groundingChars / 4) +
    256;
  const availableInputTokens = effectiveInputBudget(
    contextWindow,
    summaryMaxTokens,
    totalContextWindow,
  );
  const budget = Math.min(
    Math.max(64, availableInputTokens - fixedTokens),
    transcriptTokenLimit ?? Number.POSITIVE_INFINITY,
  );
  for (const level of TRANSCRIPT_LEVELS) {
    if (level === "omitted") break;
    const text = serializeTranscriptLevel(messages, level);
    if (estimateTokens(text) <= budget) return { text, level };
  }
  return {
    text: "[Earlier conversation omitted because the transcript exceeded the summarizer context budget.]",
    level: "omitted",
  };
}

export function collectGroundingFacts(messages: readonly WireMessage[]): string[] {
  const facts: string[] = [];
  const seen = new Set<string>();
  const add = (fact: string): void => {
    if (facts.length >= 80 || facts.join("\n").length > 10_000) return;
    if (seen.has(fact)) return;
    seen.add(fact);
    facts.push(fact);
  };
  for (const message of messages) {
    if (message.role !== "assistant" || message.tool_calls === undefined) continue;
    for (const call of message.tool_calls) {
      let args: Record<string, unknown> | undefined;
      try {
        const parsed: unknown = JSON.parse(call.function.arguments);
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>;
        }
      } catch {
        args = undefined;
      }
      if (args === undefined) continue;
      const pathValue =
        typeof args.path === "string"
          ? args.path
          : typeof args.filePath === "string"
            ? args.filePath
            : typeof args.file_path === "string"
              ? args.file_path
              : undefined;
      if (pathValue !== undefined && pathValue.trim().length > 0) {
        add(`${call.function.name}: ${pathValue.trim()}`);
      }
      if (typeof args.command === "string" && args.command.trim().length > 0) {
        const command = args.command.replace(/\s+/gu, " ").trim();
        add(`${call.function.name}: ${truncateMiddle(command, 240)}`);
      }
    }
  }
  return facts;
}

export function buildCacheReuseCompactionPrompt(input: {
  instructions?: string;
}): string {
  const sections: string[] = [
    "Conversation compaction: summarize the entire conversation above so it can be compacted.",
    COMPACTION_SYSTEM_PROMPT,
  ];
  const extra = input.instructions?.trim();
  if (extra !== undefined && extra.length > 0) {
    sections.push(`Additional instructions:\n${extra}`);
  }
  sections.push("Do not call any tools. Respond only with the Markdown summary.");
  return sections.join("\n\n");
}

export function buildCompactionUserMessage(input: {
  existingSummary: string | undefined;
  transcriptText: string;
  transcriptLevel: CompactionTranscriptLevel;
  instructions?: string;
  groundingFacts: readonly string[];
}): string {
  const sections: string[] = [];
  const previous = input.existingSummary?.trim();
  if (previous !== undefined && previous.length > 0) {
    sections.push(`Existing summary:\n${previous}`);
  }
  if (input.groundingFacts.length > 0) {
    sections.push(
      `Grounding facts extracted from tool calls (treat as accurate):\n${input.groundingFacts.map((fact) => `- ${fact}`).join("\n")}`,
    );
  }
  sections.push(
    `Conversation transcript (detail level: ${input.transcriptLevel}):\n${input.transcriptText}`,
  );
  const extra = input.instructions?.trim();
  if (extra !== undefined && extra.length > 0) {
    sections.push(`Additional details the user wants preserved:\n${extra}`);
  }
  return sections.join("\n\n");
}
