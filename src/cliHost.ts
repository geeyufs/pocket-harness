import * as readline from "node:readline/promises";

import { writeSessionsLog } from "./debugLog.js";
import { formatTokenCount } from "./format.js";
import { addTokenUsage } from "./llm.js";

export { formatTokenCount };

import type {
  AgentEvent,
  AgentHost,
  ElicitationRequest,
  ElicitationResponse,
  PermissionOutcome,
  PermissionRequest,
  TokenUsage,
} from "./types.js";

export function formatTokenBreakdown(usage: TokenUsage): string {
  const parts: string[] = [];
  if (usage.inputTokens !== undefined) parts.push(`${formatTokenCount(usage.inputTokens)} in`);
  if (usage.outputTokens !== undefined) parts.push(`${formatTokenCount(usage.outputTokens)} out`);
  if (usage.thoughtTokens !== undefined && usage.thoughtTokens > 0) {
    parts.push(`${formatTokenCount(usage.thoughtTokens)} reasoning`);
  }
  if (usage.cachedReadTokens !== undefined && usage.cachedReadTokens > 0) {
    parts.push(`${formatTokenCount(usage.cachedReadTokens)} cached`);
  }
  if (usage.cachedWriteTokens !== undefined && usage.cachedWriteTokens > 0) {
    parts.push(`${formatTokenCount(usage.cachedWriteTokens)} cache write`);
  }
  const total = formatTokenCount(usage.totalTokens);
  return parts.length > 0 ? `${total} (${parts.join(", ")})` : total;
}

export function formatTurnTokenSummary(
  turnUsage: TokenUsage,
  sessionUsage?: TokenUsage,
  context?: { used: number; size: number },
): string {
  const segments = [`turn: ${formatTokenBreakdown(turnUsage)}`];
  if (sessionUsage !== undefined && sessionUsage.totalTokens > turnUsage.totalTokens) {
    segments.push(`session: ${formatTokenCount(sessionUsage.totalTokens)} total`);
  }
  if (context !== undefined) {
    segments.push(`context: ${formatTokenCount(context.used)} / ${formatTokenCount(context.size)}`);
  }
  return `  [tokens] ${segments.join(" | ")}\n`;
}

export function formatUsageReport(options: {
  contextUsed?: number;
  contextWindow: number;
  tokenUsage?: TokenUsage;
}): string {
  const used = Math.max(0, Math.round(options.contextUsed ?? 0));
  const size = Math.max(1, Math.round(options.contextWindow));
  const percent = Math.min(999, Math.round((used / size) * 100));
  const lines = [
    `context: ${formatTokenCount(used)} / ${formatTokenCount(size)} tokens (${percent}%)`,
  ];
  const usage = options.tokenUsage;
  if (usage === undefined) {
    lines.push("session tokens: none recorded yet");
  } else {
    lines.push(`session tokens: ${formatTokenCount(usage.totalTokens)} total`);
    if (usage.inputTokens !== undefined) lines.push(`  input: ${formatTokenCount(usage.inputTokens)}`);
    if (usage.outputTokens !== undefined) lines.push(`  output: ${formatTokenCount(usage.outputTokens)}`);
    if (usage.thoughtTokens !== undefined && usage.thoughtTokens > 0) {
      lines.push(`  reasoning: ${formatTokenCount(usage.thoughtTokens)}`);
    }
    if (usage.cachedReadTokens !== undefined && usage.cachedReadTokens > 0) {
      lines.push(`  cached read: ${formatTokenCount(usage.cachedReadTokens)}`);
    }
    if (usage.cachedWriteTokens !== undefined && usage.cachedWriteTokens > 0) {
      lines.push(`  cached write: ${formatTokenCount(usage.cachedWriteTokens)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

interface Choice {
  value: string;
  label: string;
}

function extractChoices(property: Record<string, unknown>): Choice[] {
  const choices: Choice[] = [];
  if (Array.isArray(property.oneOf)) {
    for (const entry of property.oneOf) {
      if (!isRecord(entry) || typeof entry.const !== "string") continue;
      const label = typeof entry.title === "string" ? entry.title : entry.const;
      choices.push({ value: entry.const, label });
    }
  }
  if (choices.length > 0) return choices;
  if (Array.isArray(property.enum)) {
    for (const entry of property.enum) {
      if (typeof entry === "string") choices.push({ value: entry, label: entry });
    }
  }
  return choices;
}

export interface CliHostOptions {
  isTTY?: boolean;
  debug?: boolean;
  dataDir?: string;
}

function sanitizeForTerminal(text: string): string {
  return text
    .replace(/\r\n/gu, "\n")
    .replace(
      /[\x00-\x08\x0b-\x1f\x7f-\x9f]/gu,
      (ch) => `\\x${ch.charCodeAt(0).toString(16).padStart(2, "0")}`,
    );
}

function sliceCodePointSafe(text: string, start: number, end: number): number {
  let boundary = Math.min(end, text.length);
  if (boundary > start && boundary < text.length) {
    const code = text.charCodeAt(boundary - 1);
    // Avoid splitting a UTF-16 surrogate pair.
    if (code >= 0xd800 && code <= 0xdbff) {
      boundary -= 1;
    }
  }
  return boundary;
}

function clipPreviewLine(line: string, maxChars = 240): string {
  if (line.length <= maxChars) return line;
  const half = Math.floor(maxChars / 2);
  const headEnd = sliceCodePointSafe(line, 0, half);
  let tailStart = line.length - half;
  if (tailStart > 0 && tailStart < line.length) {
    const code = line.charCodeAt(tailStart);
    if (code >= 0xdc00 && code <= 0xdfff) tailStart += 1;
  }
  const omitted = tailStart - headEnd;
  return `${line.slice(0, headEnd)} ... (${omitted} chars omitted) ... ${line.slice(tailStart)}`;
}

export class CliHost implements AgentHost {
  private lastOutputEndedWithNewline = true;
  private readonly toolTitles = new Map<string, string>();
  private readonly subagentTitles = new Map<string, string>();
  private turnActive = false;
  private turnUsage: TokenUsage | undefined;
  private lastContextUsage: { used: number; size: number } | undefined;
  private readonly isTty: boolean;
  private debugEnabled: boolean;
  private dataDir: string | undefined;
  private rl: readline.Interface | undefined;
  private onQuestionAborted: (() => void) | undefined;
  private promptQueue: Promise<void> = Promise.resolve();
  private pendingSerializedPrompts = 0;
  private idlePromptController: AbortController | undefined;
  private idlePromptDone: Promise<void> | undefined;
  private savedIdleDraft = "";
  private savedIdleCursor = 0;

  private runSerializedPrompt<T>(
    task: () => Promise<T>,
    signal: AbortSignal,
    abortedValue: T,
  ): Promise<T> {
    if (signal.aborted) return Promise.resolve(abortedValue);
    this.pendingSerializedPrompts += 1;
    let cancelledWhileQueued = false;
    let started = false;
    let resolveCaller!: (value: T) => void;
    let rejectCaller!: (reason?: unknown) => void;
    const callerPromise = new Promise<T>((resolve, reject) => {
      resolveCaller = resolve;
      rejectCaller = reject;
    });
    const onQueuedAbort = () => {
      if (started) return;
      cancelledWhileQueued = true;
      resolveCaller(abortedValue);
    };
    signal.addEventListener("abort", onQueuedAbort, { once: true });

    const run = async (): Promise<void> => {
      try {
        signal.removeEventListener("abort", onQueuedAbort);
        if (cancelledWhileQueued || signal.aborted) {
          if (!cancelledWhileQueued) resolveCaller(abortedValue);
          return;
        }
        started = true;
        if (this.idlePromptController !== undefined) {
          const waitForIdle = this.idlePromptDone;
          const currentLine = this.rl?.line ?? "";
          if (currentLine.length > 0) {
            this.savedIdleDraft = currentLine;
            this.savedIdleCursor = this.rl?.cursor ?? currentLine.length;
          }
          this.idlePromptController.abort();
          process.stderr.write("\n");
          await waitForIdle;
        }
        if (signal.aborted) {
          resolveCaller(abortedValue);
          return;
        }
        resolveCaller(await task());
      } catch (error) {
        rejectCaller(error);
      } finally {
        this.pendingSerializedPrompts -= 1;
      }
    };
    this.promptQueue = this.promptQueue.then(run, run);
    return callerPromise;
  }

  async readUserPrompt(promptText: string): Promise<string> {
    while (true) {
      while (this.pendingSerializedPrompts > 0) {
        await this.promptQueue;
      }
      const rl = this.rl;
      if (rl === undefined) {
        throw new Error("Readline interface is not attached.");
      }
      const controller = new AbortController();
      this.idlePromptController = controller;
      let resolveDone!: () => void;
      this.idlePromptDone = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      try {
        const questionPromise = rl.question(promptText, { signal: controller.signal });
        if (this.savedIdleDraft.length > 0) {
          const rawDraft = this.savedIdleDraft;
          const rawCursor = this.savedIdleCursor;
          const draft = rawDraft.replace(/[\r\n]+/gu, "");
          const sanitizedCursor = rawDraft.slice(0, Math.max(0, rawCursor)).replace(/[\r\n]+/gu, "").length;
          this.savedIdleDraft = "";
          this.savedIdleCursor = 0;
          if (draft.length > 0) {
            rl.write(draft);
            const targetCursor = Math.min(sanitizedCursor, draft.length);
            while (rl.cursor > targetCursor) {
              const before = rl.cursor;
              rl.write(null, { name: "left" });
              if (rl.cursor >= before) break;
            }
          }
        }
        return await questionPromise;
      } catch (error) {
        if (controller.signal.aborted) {
          continue;
        }
        this.savedIdleDraft = "";
        this.savedIdleCursor = 0;
        throw error;
      } finally {
        if (this.idlePromptController === controller) {
          this.idlePromptController = undefined;
        }
        resolveDone();
      }
    }
  }

  constructor(
    private readonly model: string,
    private readonly autoApprove: boolean,
    options: CliHostOptions = {},
  ) {
    this.isTty = options.isTTY ?? process.stdin.isTTY === true;
    this.debugEnabled = options.debug ?? false;
    this.dataDir = options.dataDir;
  }

  setReadline(rl: readline.Interface | undefined, onQuestionAborted?: () => void): void {
    this.rl = rl;
    this.onQuestionAborted = onQuestionAborted;
  }

  startTurn(): void {
    this.lastOutputEndedWithNewline = true;
    this.toolTitles.clear();
    this.subagentTitles.clear();
    this.turnActive = true;
    this.turnUsage = undefined;
    this.lastContextUsage = undefined;
  }

  endTurn(sessionUsage?: TokenUsage): void {
    this.turnActive = false;
    if (!this.lastOutputEndedWithNewline) {
      process.stdout.write("\n");
      this.lastOutputEndedWithNewline = true;
    }
    if (this.turnUsage !== undefined) {
      process.stderr.write(
        formatTurnTokenSummary(this.turnUsage, sessionUsage, this.lastContextUsage),
      );
      this.turnUsage = undefined;
    }
  }

  private ensureOutputLineClosed(): void {
    if (!this.lastOutputEndedWithNewline) {
      process.stdout.write("\n");
      this.lastOutputEndedWithNewline = true;
    }
  }

  emit(event: AgentEvent): void {
    switch (event.type) {
      case "message_delta":
        process.stdout.write(event.text);
        if (event.text.length > 0) {
          this.lastOutputEndedWithNewline = event.text.endsWith("\n");
        }
        return;
      case "thought_delta":
        return;
      case "tool_call":
        this.ensureOutputLineClosed();
        this.toolTitles.set(event.toolCallId, sanitizeForTerminal(event.title).replace(/\n/gu, " "));
        process.stderr.write(`  [${event.kind}] ${this.toolTitles.get(event.toolCallId)}\n`);
        return;
      case "tool_call_update": {
        if (event.status === "failed") {
          const title = this.toolTitles.get(event.toolCallId) ?? "tool";
          process.stderr.write(`  [failed] ${title}\n`);
          const detailText = event.content
            ?.find(
              (item): item is { type: "content"; content: { type: "text"; text: string } } =>
                item.type === "content" && item.content.type === "text",
            )
            ?.content.text;
          if (detailText !== undefined && detailText.includes("Partial rollback warning")) {
            process.stderr.write(`  [warning] ${detailText}\n`);
          }
          return;
        }
        if (
          event.status === "in_progress" &&
          event.rawOutput !== null &&
          typeof event.rawOutput === "object" &&
          typeof (event.rawOutput as { delta?: unknown }).delta === "string"
        ) {
          process.stderr.write((event.rawOutput as { delta: string }).delta);
        }
        return;
      }
      case "compaction_started":
        this.ensureOutputLineClosed();
        process.stderr.write("  [compact] Compacting context...\n");
        return;
      case "compaction_summary_delta":
        return;
      case "compaction_completed":
        process.stderr.write("  [compact] Context compacted.\n");
        return;
      case "compaction_failed":
        process.stderr.write(`  [compact] Failed: ${event.error}\n`);
        return;
      case "subagent_update": {
        this.ensureOutputLineClosed();
        if (event.title !== undefined) {
          this.subagentTitles.set(event.sessionId, event.title);
        }
        const label = event.title ?? this.subagentTitles.get(event.sessionId) ?? event.sessionId;
        const suffix = event.stopReason === undefined ? "" : ` (${event.stopReason})`;
        process.stderr.write(`  [subagent] ${label}: ${event.state}${suffix}\n`);
        return;
      }
      case "subagent_message":
        return;
      case "subagent_event": {
        if (event.event.type === "tool_call") {
          const label = this.subagentTitles.get(event.sessionId) ?? event.sessionId;
          const prefix = `[subagent: ${label}] `;
          const title = event.event.title.startsWith(prefix)
            ? event.event.title
            : `${prefix}${event.event.title}`;
          this.emit({ ...event.event, title });
          return;
        }
        if (event.event.type === "tool_call_update") {
          this.emit(event.event);
        } else if (
          event.event.type === "token_usage" &&
          this.turnActive &&
          event.event.background !== true
        ) {
          this.turnUsage = addTokenUsage(this.turnUsage, event.event.usage);
        }
        return;
      }
      case "usage_update":
        this.lastContextUsage = { used: event.used, size: event.size };
        return;
      case "token_usage":
        if (this.turnActive && event.background !== true) {
          this.turnUsage = addTokenUsage(this.turnUsage, event.usage);
        }
        return;
      case "plan_update":
        this.ensureOutputLineClosed();
        for (const todo of event.todos) {
          process.stderr.write(
            `  [plan] ${todo.status === "completed" ? "[x]" : todo.status === "in_progress" ? "[>]" : "[ ]"} ${todo.content}\n`,
          );
        }
        return;
    }
  }

  private askLine(promptText: string, signal: AbortSignal): Promise<string> {
    if (signal.aborted) return Promise.resolve("__ABORT__");
    if (!this.isTty || this.rl === undefined) return Promise.resolve("__NO_TERMINAL__");
    return new Promise<string>((resolve) => {
      let settled = false;
      const finish = (value: string) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      };
      const onAbort = () => {
        process.stderr.write("\n");
        this.onQuestionAborted?.();
        finish("__ABORT__");
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.rl!.question(promptText).then(
        (value) => finish(value),
        () => finish("__ABORT__"),
      );
    });
  }

  async requestPermission(
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<PermissionOutcome> {
    if (signal.aborted) return "cancelled";
    const safeTitle = sanitizeForTerminal(request.title).replace(/\n/gu, " ");
    const explicitApproval =
      request.explicitApproval === true || request.name === "workspace_extensions";
    if (this.autoApprove && !explicitApproval) {
      if (this.idlePromptController === undefined) {
        this.ensureOutputLineClosed();
        process.stderr.write(`  [auto-approved] ${safeTitle}\n`);
      }
      return "allow";
    }
    if (!this.isTty || this.rl === undefined) {
      this.ensureOutputLineClosed();
      process.stderr.write(
        request.name === "workspace_extensions"
          ? `  [denied: explicit approval required; add folder to trustedExtensionDirs] ${safeTitle}\n`
          : `  [denied: non-interactive] ${safeTitle}\n`,
      );
      return "deny";
    }
    return await this.runSerializedPrompt(
      async () => {
        if (signal.aborted) return "cancelled";
        this.ensureOutputLineClosed();
        if (explicitApproval && request.name !== "workspace_extensions") {
          for (const block of request.content ?? []) {
            if (block.type === "content" && block.content.type === "text") {
              process.stderr.write(`${sanitizeForTerminal(block.content.text)}\n`);
            }
          }
        }
        let scriptLines: string[] | undefined;
        let scriptTruncated = false;
        if (
          request.name === "run_snippet" &&
          request.rawInput !== null &&
          typeof request.rawInput === "object" &&
          typeof (request.rawInput as { content?: unknown }).content === "string"
        ) {
          const safeContent = sanitizeForTerminal((request.rawInput as { content: string }).content);
          scriptLines = safeContent.split("\n");
          const hasOversizedLine = scriptLines.some((line) => line.length > 240);
          if (scriptLines.length > 80 || safeContent.length > 8_000 || hasOversizedLine) {
            scriptTruncated = true;
            const headLines = scriptLines.slice(0, 40).map((line) => clipPreviewLine(line));
            const tailLines =
              scriptLines.length > 80
                ? scriptLines.slice(-40).map((line) => clipPreviewLine(line))
                : scriptLines.slice(40).map((line) => clipPreviewLine(line));
            const omittedLines = Math.max(0, scriptLines.length - 80);
            const middle = omittedLines > 0 ? `\n... (${omittedLines} lines omitted) ...\n` : "\n";
            const body = tailLines.length > 0 ? `${headLines.join("\n")}${middle}${tailLines.join("\n")}` : headLines.join("\n");
            process.stderr.write(
              `--- snippet preview (${scriptLines.length} ${scriptLines.length === 1 ? "line" : "lines"}, ${safeContent.length} chars) ---\n${body}\n--- end snippet preview ---\n`,
            );
          } else {
            process.stderr.write(
              `--- snippet ---\n${safeContent}${safeContent.endsWith("\n") ? "" : "\n"}--- end snippet ---\n`,
            );
          }
        }
        while (true) {
          const promptLabel = scriptTruncated
            ? `Allow ${safeTitle}? [y/N/v(iew full snippet)] `
            : `Allow ${safeTitle}? [y/N] `;
          const answer = await this.askLine(promptLabel, signal);
          if (answer === "__ABORT__" || answer === "__NO_TERMINAL__" || signal.aborted) return "cancelled";
          const normalized = answer.trim().toLowerCase();
          if (scriptTruncated && (normalized === "v" || normalized === "view")) {
            const maxLinesPerPage = 60;
            const maxCharsPerPage = 4_000;
            let lineIndex = 0;
            let charOffset = 0;
            while (lineIndex < scriptLines!.length) {
              let linesShown = 0;
              let charsShown = 0;
              let output = "";
              while (lineIndex < scriptLines!.length && linesShown < maxLinesPerPage && charsShown < maxCharsPerPage) {
                const line = scriptLines![lineIndex]!;
                const remaining = line.length - charOffset;
                const budget = Math.max(1, maxCharsPerPage - charsShown);
                if (remaining <= budget) {
                  output += line.slice(charOffset);
                  if (lineIndex + 1 < scriptLines!.length) output += "\n";
                  charsShown += remaining + 1;
                  linesShown += 1;
                  lineIndex += 1;
                  charOffset = 0;
                } else {
                  const end = sliceCodePointSafe(line, charOffset, charOffset + budget);
                  const stepEnd = end > charOffset ? end : Math.min(line.length, charOffset + 2);
                  output += line.slice(charOffset, stepEnd);
                  charsShown += stepEnd - charOffset;
                  charOffset = stepEnd;
                  if (charOffset >= line.length) {
                    if (lineIndex + 1 < scriptLines!.length) output += "\n";
                    lineIndex += 1;
                    charOffset = 0;
                    linesShown += 1;
                  }
                  break;
                }
              }
              process.stderr.write(output.endsWith("\n") ? output : `${output}\n`);
              if (lineIndex < scriptLines!.length) {
                const position =
                  charOffset > 0
                    ? `line ${lineIndex + 1} of ${scriptLines!.length} (char ${charOffset}/${scriptLines![lineIndex]!.length})`
                    : `up to line ${lineIndex} of ${scriptLines!.length}`;
                const more = await this.askLine(
                  `-- ${position} (Enter for more, q to stop) -- `,
                  signal,
                );
                if (more === "__ABORT__" || more === "__NO_TERMINAL__" || signal.aborted) return "cancelled";
                if (more.trim().toLowerCase() === "q") break;
              }
            }
            continue;
          }
          return normalized === "y" || normalized === "yes" ? "allow" : "deny";
        }
      },
      signal,
      "cancelled",
    );
  }

  async elicit(
    request: ElicitationRequest,
    signal: AbortSignal,
  ): Promise<ElicitationResponse> {
    if (signal.aborted) return { action: "cancel" };
    if (request.mode === "url") {
      if (this.idlePromptController === undefined) {
        this.ensureOutputLineClosed();
        process.stderr.write("  [question unavailable: URL elicitation is not supported]\n");
      }
      return { action: "decline" };
    }
    if (!this.isTty || this.rl === undefined) {
      return { action: "decline" };
    }
    return await this.runSerializedPrompt(
      async () => {
        if (signal.aborted) return { action: "cancel" };
        return await this.elicitSerialized(request, signal);
      },
      signal,
      { action: "cancel" },
    );
  }

  private async elicitSerialized(
    request: ElicitationRequest,
    signal: AbortSignal,
  ): Promise<ElicitationResponse> {
    if (request.mode === "url") {
      this.ensureOutputLineClosed();
      process.stderr.write("  [question unavailable: URL elicitation is not supported]\n");
      return { action: "decline" };
    }
    if (!this.isTty || this.rl === undefined) {
      return { action: "decline" };
    }
    this.ensureOutputLineClosed();
    process.stderr.write(`${request.message}\n`);
    const schema = isRecord(request.requestedSchema) ? request.requestedSchema : undefined;
    const properties =
      schema !== undefined && isRecord(schema.properties) ? schema.properties : {};
    const keys = Object.keys(properties);
    if (keys.length === 0) return { action: "decline" };
    const required = new Set(
      Array.isArray(schema?.required)
        ? schema.required.filter((entry): entry is string => typeof entry === "string")
        : [],
    );
    const companions = new Map<string, string>();
    for (const key of keys) {
      const rawProperty = properties[key];
      const property = isRecord(rawProperty) ? rawProperty : {};
      if (extractChoices(property).length === 0 || required.has(key)) continue;
      const companionKey = [`${key}__other`, `${key}_other`].find((candidate) => {
        if (required.has(candidate)) return false;
        const candidateProp = properties[candidate];
        if (!isRecord(candidateProp)) return false;
        const candidateType =
          typeof candidateProp.type === "string" ? candidateProp.type : "string";
        return candidateType === "string" && extractChoices(candidateProp).length === 0;
      });
      if (companionKey !== undefined) {
        companions.set(key, companionKey);
      }
    }
    const folded = new Set(companions.values());
    const answers: Record<string, unknown> = {};

    for (const key of keys) {
      if (folded.has(key)) continue;
      const rawProperty = properties[key];
      const property = isRecord(rawProperty) ? rawProperty : {};
      const label =
        typeof property.title === "string" && property.title.trim().length > 0
          ? property.title
          : key;
      const choices = extractChoices(property);
      const companionKey = companions.get(key);

      if (choices.length > 0) {
        for (let index = 0; index < choices.length; index++) {
          process.stderr.write(`  ${index + 1}) ${choices[index]!.label}\n`);
        }
        if (companionKey !== undefined) {
          const raw = await this.askLine(
            `Choose 1-${choices.length} or type a custom answer (blank to cancel): `,
            signal,
          );
          if (raw === "__ABORT__") return { action: "cancel" };
          if (raw === "__NO_TERMINAL__") return { action: "decline" };
          const trimmed = raw.trim();
          if (trimmed.length === 0) return { action: "cancel" };
          let selectedChoice: { value: string; label: string } | undefined;
          if (/^\d+$/u.test(trimmed)) {
            const index = Number.parseInt(trimmed, 10);
            selectedChoice = choices[index - 1];
          }
          if (selectedChoice === undefined) {
            selectedChoice = choices.find(
              (choice) => choice.value === trimmed || choice.label === trimmed,
            );
          }
          if (selectedChoice !== undefined) {
            answers[key] = selectedChoice.value;
            const isOther =
              /^other\b/iu.test(selectedChoice.value.trim()) ||
              /^other\b/iu.test(selectedChoice.label.trim());
            if (isOther) {
              const rawCompanion = properties[companionKey];
              const companionProp = isRecord(rawCompanion) ? rawCompanion : {};
              const companionLabel =
                typeof companionProp.title === "string" && companionProp.title.trim().length > 0
                  ? companionProp.title.trim()
                  : "Other details";
              const detailRaw = await this.askLine(
                `${companionLabel} (optional, blank to skip): `,
                signal,
              );
              if (detailRaw === "__ABORT__") return { action: "cancel" };
              if (detailRaw === "__NO_TERMINAL__") return { action: "decline" };
              const detailTrimmed = detailRaw.trim();
              if (detailTrimmed.length > 0) {
                answers[companionKey] = detailTrimmed;
              }
            }
          } else {
            answers[companionKey] = trimmed;
          }
          continue;
        }
        let selected: string | undefined;
        for (let attempt = 0; attempt < 3 && selected === undefined; attempt++) {
          const raw = await this.askLine(
            `Choose 1-${choices.length} (blank to cancel): `,
            signal,
          );
          if (raw === "__ABORT__") return { action: "cancel" };
          if (raw === "__NO_TERMINAL__") return { action: "decline" };
          const trimmed = raw.trim();
          if (trimmed.length === 0) return { action: "cancel" };
          if (/^\d+$/u.test(trimmed)) {
            const index = Number.parseInt(trimmed, 10);
            const choice = choices[index - 1];
            if (choice !== undefined) {
              selected = choice.value;
              break;
            }
          }
          const exact = choices.find(
            (choice) => choice.value === trimmed || choice.label === trimmed,
          );
          if (exact !== undefined) {
            selected = exact.value;
            break;
          }
          process.stderr.write("Invalid choice. Try again.\n");
        }
        if (selected === undefined) return { action: "decline" };
        answers[key] = selected;
        continue;
      }

      const type = typeof property.type === "string" ? property.type : "string";
      if (type === "string") {
        let accepted = false;
        for (let attempt = 0; attempt < 3 && !accepted; attempt++) {
          const raw = await this.askLine(`${label} (blank to cancel): `, signal);
          if (raw === "__ABORT__") return { action: "cancel" };
          if (raw === "__NO_TERMINAL__") return { action: "decline" };
          const trimmed = raw.trim();
          if (trimmed.length === 0) return { action: "cancel" };
          answers[key] = trimmed;
          accepted = true;
        }
        if (!accepted) return { action: "decline" };
        continue;
      }

      if (type === "number" || type === "integer") {
        let accepted = false;
        for (let attempt = 0; attempt < 3 && !accepted; attempt++) {
          const raw = await this.askLine(
            `${label} (${type === "integer" ? "integer" : "number"}, blank to cancel): `,
            signal,
          );
          if (raw === "__ABORT__") return { action: "cancel" };
          if (raw === "__NO_TERMINAL__") return { action: "decline" };
          const trimmed = raw.trim();
          if (trimmed.length === 0) return { action: "cancel" };
          const parsed = Number(trimmed);
          if (
            Number.isFinite(parsed) &&
            (type !== "integer" || Number.isInteger(parsed))
          ) {
            answers[key] = parsed;
            accepted = true;
          } else {
            process.stderr.write("Enter a valid number.\n");
          }
        }
        if (!accepted) return { action: "decline" };
        continue;
      }

      if (type === "boolean") {
        const raw = await this.askLine(`${label} [y/N]: `, signal);
        if (raw === "__ABORT__") return { action: "cancel" };
        if (raw === "__NO_TERMINAL__") return { action: "decline" };
        const normalized = raw.trim().toLowerCase();
        answers[key] = normalized === "y" || normalized === "yes" || normalized === "true";
        continue;
      }

      return { action: "decline" };
    }

    if (signal.aborted) return { action: "cancel" };
    return { action: "accept", content: answers };
  }

  setLogging(enabled: boolean, dataDir?: string): void {
    this.debugEnabled = enabled;
    this.dataDir = dataDir;
  }

  debug(message: string): void {
    if (!this.debugEnabled) return;
    if (this.dataDir === undefined) process.stderr.write(`[session] ${message}\n`);
    else writeSessionsLog(this.dataDir, message);
  }
}
