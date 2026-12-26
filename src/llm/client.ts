import * as NodeCrypto from "node:crypto";
import { abortError } from "../abort.js";
import type { HarnessConfig } from "../config.js";
import { writeSessionsLog } from "../debugLog.js";
import { modelSupportsImages } from "../providerProfile.js";
import type { ToolDefinition, WireContentPart, WireMessage, WireToolCall } from "../types.js";
import { LlmError } from "./errors.js";
import { delay, isRetryableError, type LlmDelta, type LlmResult, type LlmToolCall, type LlmUsage, type RetryGuard } from "./stream.js";
import { type ModelRequestTrace, sentRequestModel } from "./request.js";
import { MAX_RETRY_AFTER_MS } from "./sse.js";
import { runChatOnce } from "./chat.js";
import { runResponsesOnce } from "./responses.js";
export { sentRequestModel };

export function omitUnsupportedImages(config: HarnessConfig, messages: WireMessage[]): WireMessage[] {
  if (modelSupportsImages(config, sentRequestModel(config)) !== false) return messages;
  return messages.map((message) => Array.isArray(message.content) && message.content.some((part) => part.type === "image")
    ? {
        ...message,
        content: message.content.map((part): WireContentPart => part.type === "image"
          ? { type: "text", text: "[An image was omitted because the selected model does not support image input.]" }
          : part),
      }
    : message);
}

export async function streamChatCompletion(
  config: HarnessConfig,
  messages: WireMessage[],
  tools: ToolDefinition[],
  signal: AbortSignal,
  onDelta: (delta: LlmDelta) => void | Promise<void>,
): Promise<LlmResult> {
  const requestMessages = omitUnsupportedImages(config, messages);
  const style = config.apiStyle ?? "chat";
  const retries = config.requestRetries ?? 0;
  const baseDelay = config.requestRetryDelayMs ?? 500;
  const requestPrefix = config.sessionsLog ? NodeCrypto.randomBytes(6).toString("hex") : undefined;
  for (let attempt = 0; ; attempt++) {
    const trace: ModelRequestTrace | undefined = requestPrefix === undefined ? undefined : { id: `${requestPrefix}.${attempt + 1}` };
    const retryGuard: RetryGuard = { unsafe: false };
    const wrappedOnDelta = async (delta: LlmDelta): Promise<void> => {
      if (delta.type === "text" && delta.text.length > 0) retryGuard.unsafe = true;
      await onDelta(delta);
    };
    try {
      return style === "responses"
        ? await runResponsesOnce(config, requestMessages, tools, signal, wrappedOnDelta, retryGuard, trace)
        : await runChatOnce(config, requestMessages, tools, signal, wrappedOnDelta, retryGuard, trace);
    } catch (error) {
      if (signal.aborted) throw abortError();
      if (attempt >= retries || retryGuard.unsafe || !isRetryableError(error)) throw error;
      const waitMs =
        error instanceof LlmError && error.retryAfterMs !== undefined
          ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, error.retryAfterMs))
          : Math.min(8000, baseDelay * 2 ** attempt);
      if (trace !== undefined) writeSessionsLog(config.dataDir, `Performance: model retry session=${config.logSessionId ?? config.sessionId ?? "none"} attempt=${attempt + 1} wait_ms=${waitMs} request_id=${trace.id}`);
      await delay(waitMs, signal);
    }
  }
}

export function formatModelUsageLog(params: {
  sessionId: string;
  scope: "main" | "subagent" | "compaction" | "sampling" | "suggestions" | "test";
  model: string;
  step?: number;
  usage: LlmUsage;
}): string {
  const { sessionId, scope, model, step, usage } = params;
  const promptTokens = usage.promptTokens;
  const cachedTokens = usage.cachedPromptTokens;
  let displayInputTokens: number | undefined = promptTokens;
  let uncachedTokens: number | undefined;
  let cacheHitPct = "unknown";
  if (usage.cachedTokensExcludedFromPrompt === true) {
    displayInputTokens = undefined;
    if (
      promptTokens !== undefined &&
      cachedTokens !== undefined &&
      usage.cacheCreationTokens !== undefined
    ) {
      uncachedTokens = promptTokens + usage.cacheCreationTokens;
      const totalInput = uncachedTokens + cachedTokens;
      displayInputTokens = totalInput;
      cacheHitPct = totalInput > 0 ? ((cachedTokens / totalInput) * 100).toFixed(1) : "unknown";
    }
  } else if (usage.promptCacheHitTokens !== undefined && usage.promptCacheMissTokens !== undefined) {
    uncachedTokens = usage.promptCacheMissTokens;
    const totalInput = usage.promptCacheHitTokens + usage.promptCacheMissTokens;
    cacheHitPct = totalInput > 0 ? ((usage.promptCacheHitTokens / totalInput) * 100).toFixed(1) : "unknown";
  } else if (promptTokens !== undefined && cachedTokens !== undefined && cachedTokens <= promptTokens) {
    uncachedTokens = promptTokens - cachedTokens;
    cacheHitPct = promptTokens > 0 ? ((cachedTokens / promptTokens) * 100).toFixed(1) : "unknown";
  }
  const hitSummary = cacheHitPct === "unknown" ? "unknown" : `${cacheHitPct}%`;
  return [
    `hit=${hitSummary}`,
    `in=${displayInputTokens ?? "unknown"}`,
    `cached=${cachedTokens ?? "unknown"}`,
    `uncached=${uncachedTokens ?? "unknown"}`,
    `out=${usage.completionTokens ?? "unknown"}`,
    "|",
    "Performance: model usage",
    `session=${sessionId}`,
    `scope=${scope}`,
    `model=${model}`,
    ...(step === undefined ? [] : [`step=${step}`]),
    `prompt_tokens=${promptTokens ?? "unknown"}`,
    `cached_prompt_tokens=${cachedTokens ?? "unknown"}`,
    `uncached_prompt_tokens=${uncachedTokens ?? "unknown"}`,
    `cache_hit_pct=${cacheHitPct}`,
    `cache_creation_tokens=${usage.cacheCreationTokens ?? "unknown"}`,
    ...(usage.promptCacheHitTokens === undefined ? [] : [`prompt_cache_hit_tokens=${usage.promptCacheHitTokens}`]),
    ...(usage.promptCacheMissTokens === undefined ? [] : [`prompt_cache_miss_tokens=${usage.promptCacheMissTokens}`]),
    `completion_tokens=${usage.completionTokens ?? "unknown"}`,
    `reasoning_tokens=${usage.reasoningTokens ?? "unknown"}`,
    `total_tokens=${usage.totalTokens ?? "unknown"}`,
  ].join(" ");
}

export function toolCallsToWire(
  toolCalls: LlmToolCall[],
): WireToolCall[] {
  return toolCalls.map((call) => ({
    id: call.id,
    type: "function",
    function: { name: call.name, arguments: call.arguments },
    ...(call.googleThoughtSignature === undefined ? {} : { googleThoughtSignature: call.googleThoughtSignature }),
  }));
}
