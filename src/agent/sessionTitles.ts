import { clampCompactionEffort, resolveModelRefs } from "../compaction.js";
import { DEFAULT_TITLE_EFFORT } from "../config.js";
import { sentRequestModel, streamChatCompletion } from "../llm.js";
import { OPERATOR_MODE_INSTRUCTION } from "../prompt.js";
import { modelReasoningEfforts } from "../providerProfile.js";
import type { AgentHost, WireMessage } from "../types.js";
import { userRequest } from "./helpers.js";
import type { AgentRuntime } from "./runtime.js";
import type { AgentSession } from "./types.js";

const TITLE_INSTRUCTION = "Write a plain session title in 3 to 7 words based on the text below. Return only the title, without quotes, formatting, a final period, or emojis.";
export type SessionTitleOutcome = "updated" | "failed" | "timed_out" | "cancelled";

interface SessionTitleJob {
  controller: AbortController;
  completion: Promise<SessionTitleOutcome>;
}

export function titleInput(text: string, limit = 1_000): string {
  return text.trimStart().slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "").trimEnd();
}

function cleanTitle(text: string): string | undefined {
  const line = text.slice(0, 1_024).split(/\r?\n/u).map((part) => part.trim())
    .find((part) => part.length > 0 && !/^(?:```|~~~)[\w-]*$/u.test(part));
  if (line === undefined) return undefined;
  const title = line
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]|\p{Cc}|\p{Bidi_Control}/gu, "")
    .replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\uFE0F\u200D]|[#*0-9]\uFE0F?\u20E3/gu, "")
    .replace(/^\s*(?:#{1,6}\s+|[-*>]\s+|\d+[.)]\s+)/u, "")
    .replace(/^title:\s*/iu, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
    .replace(/["“”`*]|<[^>]*>/gu, "")
    .replace(/^[\s'‘’_~]+|[\s'‘’_~.。…]+$/gu, "")
    .split(/\s+/u).slice(0, 7).join(" ");
  const shortTitle = Array.from(title).slice(0, 100).join("").replace(/[.。…\s]+$/u, "");
  return /[\p{L}\p{N}]/u.test(shortTitle) ? shortTitle : undefined;
}

function legacyTitleText(text: string): string {
  // Older transcripts joined the request, attachment descriptions and hook output into one field.
  const prefix = text.split(/(?:^|\r?\n)[ \t]*(?:Additional context from hooks:|\[(?:Linked resource:|Embedded resource:|Image attachment\b|User uploaded an image\b))/u, 1)[0]!;
  const request = userRequest(prefix);
  // A truncated wrapper may still contain app instructions without a complete user request.
  return /^\s*<t3_code_instructions>/u.test(request) ? "" : request;
}

export interface SessionTitleInput {
  messageId: string;
  text: string;
}

export class SessionTitleManager {
  private readonly jobs = new WeakMap<AgentSession, SessionTitleJob>();

  constructor(private readonly rt: AgentRuntime) {}

  cancel(session: AgentSession): void {
    this.jobs.get(session)?.controller.abort();
    this.jobs.delete(session);
  }

  async waitFor(session: AgentSession, signal: AbortSignal): Promise<void> {
    const job = this.jobs.get(session);
    if (job === undefined) return;
    const abort = () => job.controller.abort();
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    try {
      await job.completion;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  markManual(session: AgentSession, title: string): void {
    this.cancel(session);
    session.title = title;
    session.titleManuallySet = true;
  }

  regenerate(session: AgentSession, host: AgentHost): Promise<SessionTitleOutcome> | undefined {
    let reply = "";
    for (let index = session.transcript.length - 1; index >= 0; index--) {
      const entry = session.transcript[index]!;
      if (entry.role === "assistant" && !reply) reply = titleInput(entry.text, 500);
      if (entry.role !== "user") continue;
      if (entry.titleText !== null) {
        const request = titleInput(entry.titleText ?? legacyTitleText(entry.text));
        const text = request && reply ? `User request:\n${request}\n\nAssistant reply:\n${reply}` : request || reply;
        if (text) return this.generate(session, host, { messageId: entry.id, text }, { explicit: true });
      }
      reply = "";
    }
    return undefined;
  }

  generate(
    session: AgentSession,
    host: AgentHost,
    input: SessionTitleInput,
    options: { explicit?: boolean; signal?: AbortSignal } = {},
  ): Promise<SessionTitleOutcome> {
    if (!input.text || options.signal?.aborted || session.deleted || session.backgroundWorkCancelled) return Promise.resolve("cancelled");
    if (session.subagentParentSessionId !== undefined) return Promise.resolve("failed");
    if (!options.explicit && (session.titleManuallySet || this.jobs.has(session))) return Promise.resolve("cancelled");
    this.cancel(session);
    const controller = new AbortController();
    const signal = options.signal === undefined ? controller.signal : AbortSignal.any([controller.signal, options.signal]);
    const completion = this.requestTitle(session, host, input, signal).finally(() => {
      if (this.jobs.get(session)?.controller === controller) this.jobs.delete(session);
    });
    this.jobs.set(session, { controller, completion });
    return completion;
  }

  private async requestTitle(session: AgentSession, host: AgentHost, input: SessionTitleInput, cancellation: AbortSignal): Promise<SessionTitleOutcome> {
    const previousTitle = session.title;
    const previousManual = session.titleManuallySet;
    try {
      const active = this.rt.context.sessionConfig(session);
      const timeout = AbortSignal.timeout(active.requestTimeoutMs);
      const signal = AbortSignal.any([cancellation, timeout]);
      const failureOutcome = () => cancellation.aborted ? "cancelled" : timeout.aborted ? "timed_out" : "failed";
      const refs = active.titleModel ?? [];
      const models = refs.length > 0 ? resolveModelRefs(refs, active.modelRoles ?? {}) : [sentRequestModel(active)];
      const instruction = this.rt.context.effectiveOperatorMode(session)
        ? `${OPERATOR_MODE_INSTRUCTION}\n${TITLE_INSTRUCTION}` : TITLE_INSTRUCTION;
      const messages: WireMessage[] = [
        { role: "system", content: instruction },
        { role: "user", content: input.text },
      ];
      for (const model of models) {
        if (signal.aborted) return failureOutcome();
        const modelConfig = { ...active, model, requestSupportedEfforts: model === session.model ? active.requestSupportedEfforts : undefined };
        const supportedEfforts = modelReasoningEfforts(modelConfig, model);
        const setting = active.titleEffort ?? DEFAULT_TITLE_EFFORT;
        const effort = clampCompactionEffort(setting === "inherit" ? (active.reasoningEffort ?? "off") : setting, supportedEfforts);
        let title: string | undefined;
        const streamController = new AbortController();
        const onAbort = () => streamController.abort();
        if (signal.aborted) {
          streamController.abort();
        } else {
          signal.addEventListener("abort", onAbort, { once: true });
        }
        let streamedTitleText = "";
        let stoppedForLength = false;
        try {
          const result = await streamChatCompletion({
            ...modelConfig,
            bareRequest: true,
            requestRetries: 0,
            reasoningEffort: supportedEfforts?.length === 0 ? undefined : effort,
            maxTokens: undefined,
            temperature: undefined,
            sessionId: session.id,
            sendPromptCacheKey: false,
            logSessionId: session.id,
            previousResponseId: undefined,
            responsesPreviousResponseId: false,
            replayReasoningItems: false,
            includeStreamUsage: false,
            extraBody: {},
            serviceTier: undefined,
          }, messages, [], streamController.signal, (delta) => {
            if (delta.type !== "text") return;
            streamedTitleText += delta.text;
            if (streamedTitleText.length > 512) {
              stoppedForLength = true;
              streamController.abort();
            }
          });
          if (!stoppedForLength && result.toolCalls.length === 0 && !result.refusal &&
              result.finishReason !== "content_filter" && result.finishReason !== "length") {
            title = cleanTitle(result.content);
          }
        } catch {
          // A failed, aborted, or runaway candidate leaves the placeholder available while trying the next one.
        } finally {
          signal.removeEventListener("abort", onAbort);
        }
        if (title === undefined) continue;
        if (signal.aborted) return failureOutcome();
        if (session.deleted || session.title !== previousTitle || session.titleManuallySet !== previousManual ||
            !session.transcript.some((entry) => entry.id === input.messageId && entry.role === "user")) return "cancelled";
        session.title = title;
        session.titleManuallySet = undefined;
        // Undo may restore an older checkpoint for a turn that still includes the title's source.
        const checkpoints = [...(session.undoStack ?? []), ...(session.redoStack ?? [])]
          .filter((checkpoint) => checkpoint.transcript.some((entry) => entry.id === input.messageId && entry.role === "user"))
          .map((checkpoint) => ({ checkpoint, previous: checkpoint.title }));
        for (const { checkpoint } of checkpoints) checkpoint.title = title;
        try {
          await this.rt.core.persistSessionAsync(session, undefined, { requireExisting: true });
        } catch {
          for (const { checkpoint, previous } of checkpoints) {
            if (checkpoint.title === title) checkpoint.title = previous;
          }
          if (!cancellation.aborted && session.title === title) {
            session.title = previousTitle;
            session.titleManuallySet = previousManual;
          }
          return failureOutcome();
        }
        if (cancellation.aborted || session.deleted || session.title !== title) return "cancelled";
        await host.sessionTitleChanged?.(title);
        return "updated";
      }
      return failureOutcome();
    } catch {
      return cancellation.aborted ? "cancelled" : "failed";
    }
  }
}
