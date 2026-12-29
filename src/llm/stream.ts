import * as NodeCrypto from "node:crypto";
import { abortError } from "../abort.js";
import { providerProfile } from "../providerProfile.js";
import type { ChatContinuation, TokenUsage } from "../types.js";
import { errorClassificationMessage, isRecord, LlmError, MAX_NON_STREAM_BODY_CHARS, MAX_TOOL_CALL_ENTRIES } from "./errors.js";
export { isRecord };

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: string;
  googleThoughtSignature?: string;
}

export interface LlmUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  reasoningTokens?: number;
  cachedPromptTokens?: number;
  cacheCreationTokens?: number;
  promptCacheHitTokens?: number;
  promptCacheMissTokens?: number;
  cachedTokensExcludedFromPrompt?: boolean;
}

export interface LlmResult {
  content: string;
  toolCalls: LlmToolCall[];
  finishReason: string | null;
  refusal?: string;
  refusalEmitted?: boolean;
  usage?: LlmUsage;
  model?: string;
  responseId?: string;
  outputItems?: unknown[];
  chatContinuation?: ChatContinuation;
}

export interface LlmDelta {
  type: "text" | "thought";
  text: string;
}

export interface PartialToolCall {
  id: string;
  name: string;
  arguments: string;
  googleThoughtSignature?: string;
}

export interface RetryGuard {
  unsafe: boolean;
}

export interface StreamAccumulator {
  content: string;
  refusal?: string;
  refusalEmitted?: boolean;
  calls: Map<number, PartialToolCall>;
  finishReason: string | null;
  usage?: LlmUsage;
  model?: string;
  responseId?: string;
  outputItems?: unknown[];
  chatContinuation?: ChatContinuation;
  totalAccumulatedChars?: number;
}

export function recordAccumulatedChars(accumulator: StreamAccumulator, deltaChars: number): void {
  const next = (accumulator.totalAccumulatedChars ?? 0) + deltaChars;
  if (next > MAX_NON_STREAM_BODY_CHARS) {
    throw new LlmError(`Model stream exceeded the ${MAX_NON_STREAM_BODY_CHARS} character accumulation limit.`);
  }
  accumulator.totalAccumulatedChars = next;
}

export function getOrCreateCallEntry(accumulator: StreamAccumulator, index: number): PartialToolCall {
  let entry = accumulator.calls.get(index);
  if (entry === undefined) {
    if (accumulator.calls.size >= MAX_TOOL_CALL_ENTRIES) {
      throw new LlmError(`Model stream exceeded the maximum of ${MAX_TOOL_CALL_ENTRIES} tool calls.`);
    }
    recordAccumulatedChars(accumulator, 64);
    entry = { id: "", name: "", arguments: "" };
    accumulator.calls.set(index, entry);
  }
  return entry;
}

export function registerCallItemId(
  accumulator: StreamAccumulator,
  callsByItemId: Map<string, number>,
  id: unknown,
  outputIndex: number,
): void {
  if (typeof id !== "string" || id.length === 0 || callsByItemId.has(id)) return;
  if (callsByItemId.size >= MAX_TOOL_CALL_ENTRIES * 2) {
    throw new LlmError(`Model stream exceeded the maximum of ${MAX_TOOL_CALL_ENTRIES * 2} tool call IDs.`);
  }
  recordAccumulatedChars(accumulator, id.length + 64);
  callsByItemId.set(id, outputIndex);
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message && !error.message.includes(cause.message)) {
      return `${error.message} (${cause.message})`;
    }
    return error.message;
  }
  return String(error);
}

function normalizeTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === "string") {
        parts.push(part);
      } else if (part !== null && typeof part === "object") {
        const record = part as Record<string, unknown>;
        if (typeof record.text === "string") parts.push(record.text);
        else if (typeof record.content === "string") parts.push(record.content);
      }
    }
    return parts.join("");
  }
  return "";
}

function readNumber(record: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  }
  return undefined;
}

function readDetails(record: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const value = record[key];
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function parseUsage(raw: unknown): LlmUsage | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const promptTokens = readNumber(record, "prompt_tokens", "input_tokens");
  const completionTokens = readNumber(record, "completion_tokens", "output_tokens");
  const rawTotalTokens = readNumber(record, "total_tokens");
  const promptDetails = readDetails(record, "prompt_tokens_details");
  const inputDetails = readDetails(record, "input_tokens_details");
  const completionDetails = readDetails(record, "completion_tokens_details");
  const outputDetails = readDetails(record, "output_tokens_details");
  const reasoningTokens =
    readNumber(record, "reasoning_tokens") ??
    (completionDetails === undefined ? undefined : readNumber(completionDetails, "reasoning_tokens")) ??
    (outputDetails === undefined ? undefined : readNumber(outputDetails, "reasoning_tokens"));
  const deepSeekHit = readNumber(record, "prompt_cache_hit_tokens");
  const promptCacheMissTokens = readNumber(record, "prompt_cache_miss_tokens");
  const cachedFromDetails =
    (promptDetails === undefined ? undefined : readNumber(promptDetails, "cached_tokens", "cached_input_tokens")) ??
    (inputDetails === undefined ? undefined : readNumber(inputDetails, "cached_tokens", "cached_input_tokens"));
  const cacheReadInputTokens = readNumber(record, "cache_read_input_tokens");
  const cacheReadTokens = cacheReadInputTokens ?? readNumber(record, "cached_input_tokens");
  const cachedPromptTokens = cachedFromDetails ?? deepSeekHit ?? cacheReadTokens;
  const topLevelCacheCreationInputTokens = readNumber(record, "cache_creation_input_tokens");
  const cacheCreationTokens =
    topLevelCacheCreationInputTokens ??
    readNumber(record, "cache_creation_tokens", "cache_write_tokens") ??
    (promptDetails === undefined
      ? undefined
      : readNumber(promptDetails, "cache_creation_tokens", "cache_creation_input_tokens")) ??
    (inputDetails === undefined
      ? undefined
      : readNumber(inputDetails, "cache_creation_tokens", "cache_creation_input_tokens"));
  const cachedTokensExcludedFromPrompt =
    cachedFromDetails === undefined &&
    deepSeekHit === undefined &&
    (cacheReadInputTokens !== undefined ||
      (topLevelCacheCreationInputTokens !== undefined &&
        promptDetails === undefined &&
        inputDetails === undefined));
  const baseUsage: LlmUsage = {
    ...(promptTokens === undefined ? {} : { promptTokens }),
    ...(completionTokens === undefined ? {} : { completionTokens }),
    ...(rawTotalTokens === undefined ? {} : { totalTokens: rawTotalTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    ...(cachedPromptTokens === undefined ? {} : { cachedPromptTokens }),
    ...(cacheCreationTokens === undefined ? {} : { cacheCreationTokens }),
    ...(deepSeekHit === undefined ? {} : { promptCacheHitTokens: deepSeekHit }),
    ...(promptCacheMissTokens === undefined ? {} : { promptCacheMissTokens }),
    ...(cachedTokensExcludedFromPrompt ? { cachedTokensExcludedFromPrompt: true } : {}),
  };
  const totalTokens = totalUsageTokens(baseUsage);
  if (
    promptTokens === undefined &&
    completionTokens === undefined &&
    totalTokens === undefined &&
    reasoningTokens === undefined &&
    cachedPromptTokens === undefined &&
    cacheCreationTokens === undefined &&
    deepSeekHit === undefined &&
    promptCacheMissTokens === undefined
  ) {
    return undefined;
  }
  return {
    ...baseUsage,
    ...(totalTokens === undefined ? {} : { totalTokens }),
  };
}

export function totalPromptTokens(usage: LlmUsage | undefined): number | undefined {
  const prompt = usage?.promptTokens;
  if (typeof prompt !== "number" || !Number.isFinite(prompt) || prompt < 0) return undefined;
  if (usage?.cachedTokensExcludedFromPrompt !== true) return prompt;
  const cached =
    typeof usage.cachedPromptTokens === "number" &&
    Number.isFinite(usage.cachedPromptTokens) &&
    usage.cachedPromptTokens >= 0
      ? usage.cachedPromptTokens
      : 0;
  const created =
    typeof usage.cacheCreationTokens === "number" &&
    Number.isFinite(usage.cacheCreationTokens) &&
    usage.cacheCreationTokens >= 0
      ? usage.cacheCreationTokens
      : 0;
  const total = prompt + cached + created;
  return Number.isFinite(total) ? total : undefined;
}

export function totalUsageTokens(usage: LlmUsage | undefined): number | undefined {
  if (usage === undefined) return undefined;
  const input = totalPromptTokens(usage);
  const output =
    typeof usage.completionTokens === "number" &&
    Number.isFinite(usage.completionTokens) &&
    usage.completionTokens >= 0
      ? usage.completionTokens
      : undefined;
  const rawTotal =
    typeof usage.totalTokens === "number" &&
    Number.isFinite(usage.totalTokens) &&
    usage.totalTokens >= 0
      ? usage.totalTokens
      : undefined;
  if (usage.cachedTokensExcludedFromPrompt === true && input !== undefined) {
    if (output !== undefined) {
      const derived = input + output;
      const total = rawTotal !== undefined && rawTotal > derived ? rawTotal : derived;
      return Number.isFinite(total) ? total : undefined;
    }
    if (rawTotal === undefined) return undefined;
    if (rawTotal < input) {
      const rawPrompt =
        typeof usage.promptTokens === "number" &&
        Number.isFinite(usage.promptTokens) &&
        usage.promptTokens >= 0
          ? usage.promptTokens
          : 0;
      const adjusted = input + Math.max(0, rawTotal - rawPrompt);
      return Number.isFinite(adjusted) ? adjusted : undefined;
    }
    return rawTotal;
  }
  return rawTotal ?? (input !== undefined && output !== undefined ? input + output : undefined);
}

/** Map measured provider counts to the ACP token-usage draft. */
export function toTokenUsage(usage: LlmUsage | undefined): TokenUsage | undefined {
  if (usage === undefined) return undefined;
  const count = (value: number | undefined): number | undefined =>
    value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const inputTokens = count(totalPromptTokens(usage));
  const outputTokens = count(usage.completionTokens);
  const totalTokens = inputTokens !== undefined && outputTokens !== undefined
    ? inputTokens + outputTokens
    : count(totalUsageTokens(usage));
  if (totalTokens === undefined || !Number.isSafeInteger(totalTokens)) return undefined;
  const cachedReadTokens = count(usage.cachedPromptTokens);
  const cachedWriteTokens = count(usage.cacheCreationTokens);
  const thoughtTokens = count(usage.reasoningTokens);
  return {
    totalTokens,
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(cachedReadTokens === undefined ? {} : { cachedReadTokens }),
    ...(cachedWriteTokens === undefined ? {} : { cachedWriteTokens }),
    ...(thoughtTokens === undefined ? {} : { thoughtTokens }),
  };
}

/** Add one completed call's measured token usage into a running total. */
export function addTokenUsage(
  current: TokenUsage | undefined,
  delta: TokenUsage | undefined,
): TokenUsage | undefined {
  if (delta === undefined) return current;
  const safeCount = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const deltaTotal = safeCount(delta.totalTokens);
  if (deltaTotal === undefined) return current;
  const sum = (a: number, b: number): number =>
    a >= Number.MAX_SAFE_INTEGER - b ? Number.MAX_SAFE_INTEGER : a + b;
  const sumOptional = (a: unknown, b: unknown): number | undefined => {
    const left = safeCount(a);
    const right = safeCount(b);
    if (left === undefined && right === undefined) return undefined;
    return sum(left ?? 0, right ?? 0);
  };
  const totalTokens = sum(safeCount(current?.totalTokens) ?? 0, deltaTotal);
  const inputTokens = sumOptional(current?.inputTokens, delta.inputTokens);
  const outputTokens = sumOptional(current?.outputTokens, delta.outputTokens);
  const cachedReadTokens = sumOptional(current?.cachedReadTokens, delta.cachedReadTokens);
  const cachedWriteTokens = sumOptional(current?.cachedWriteTokens, delta.cachedWriteTokens);
  const thoughtTokens = sumOptional(current?.thoughtTokens, delta.thoughtTokens);
  return {
    totalTokens,
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(cachedReadTokens === undefined ? {} : { cachedReadTokens }),
    ...(cachedWriteTokens === undefined ? {} : { cachedWriteTokens }),
    ...(thoughtTokens === undefined ? {} : { thoughtTokens }),
  };
}

async function applyToolCallDeltas(
  accumulator: StreamAccumulator,
  rawToolCalls: unknown,
  retryGuard?: RetryGuard,
  thoughtSignatures = false,
): Promise<void> {
  if (!Array.isArray(rawToolCalls)) return;
  for (let position = 0; position < rawToolCalls.length; position++) {
    const raw = rawToolCalls[position];
    if (raw === null || typeof raw !== "object") continue;
    if (retryGuard !== undefined) retryGuard.unsafe = true;
    const record = raw as Record<string, unknown>;
    const index =
      typeof record.index === "number" && Number.isInteger(record.index)
        ? record.index
        : position;
    const entry = getOrCreateCallEntry(accumulator, index);
    if (thoughtSignatures) {
      entry.googleThoughtSignature = captureGoogleThoughtSignature(accumulator, record, entry.googleThoughtSignature);
    }
    if (typeof record.id === "string" && record.id.length > 0) {
      if (record.id.length > entry.id.length) {
        recordAccumulatedChars(accumulator, record.id.length - entry.id.length);
      }
      entry.id = record.id;
    }
    const fn = record.function;
    if (fn !== null && typeof fn === "object") {
      const fnRecord = fn as Record<string, unknown>;
      if (typeof fnRecord.name === "string") {
        recordAccumulatedChars(accumulator, fnRecord.name.length);
        entry.name += fnRecord.name;
      }
      if (typeof fnRecord.arguments === "string") {
        recordAccumulatedChars(accumulator, fnRecord.arguments.length);
        entry.arguments += fnRecord.arguments;
      }
    }
  }
}

function captureGoogleThoughtSignature(
  accumulator: StreamAccumulator,
  record: Record<string, unknown>,
  current?: string,
): string | undefined {
  const extra = record.extra_content;
  const google = isRecord(extra) ? extra.google : undefined;
  const signature = isRecord(google) ? google.thought_signature : undefined;
  if (typeof signature !== "string" || signature === current) return current;
  recordAccumulatedChars(accumulator, signature.length);
  return signature;
}

function captureChatContinuation(
  accumulator: StreamAccumulator,
  record: Record<string, unknown>,
  profile: ReturnType<typeof providerProfile>,
  streaming: boolean,
): void {
  const continuation = accumulator.chatContinuation;
  if (continuation === undefined) return;
  if (profile.thoughtSignatures) {
    continuation.googleThoughtSignature = captureGoogleThoughtSignature(accumulator, record, continuation.googleThoughtSignature);
  }
  if (profile.reasoningField === "reasoning_content" && typeof record.reasoning_content === "string") {
    continuation.reasoningContent = (continuation.reasoningContent ?? "") + record.reasoning_content;
  }
  if (profile.reasoningField !== "reasoning_details" || !Array.isArray(record.reasoning_details)) return;
  const details = record.reasoning_details.filter(isRecord);
  for (const detail of details) recordAccumulatedChars(accumulator, JSON.stringify(detail).length);
  if (!streaming) {
    continuation.reasoningDetails = details;
    return;
  }
  const saved = (continuation.reasoningDetails ??= []);
  for (const detail of details) {
    const index = detail.index;
    const previous = typeof index === "number" ? saved.find((entry) => entry.index === index) : undefined;
    if (previous === undefined) {
      saved.push({ ...detail });
      continue;
    }
    const merged = { ...previous, ...detail };
    for (const field of ["text", "summary", "data"] as const) {
      if (typeof previous[field] === "string" && typeof detail[field] === "string") {
        merged[field] = previous[field] + detail[field];
      }
    }
    Object.assign(previous, merged);
  }
}

export function readStreamErrorStatus(record: Record<string, unknown>): number | undefined {
  if (typeof record.status === "number" && Number.isInteger(record.status)) return record.status;
  if (typeof record.status_code === "number" && Number.isInteger(record.status_code)) return record.status_code;
  return undefined;
}

function isQuotaOrBillingError(code: string | undefined, message: string): boolean {
  return /insufficient_quota|exceeded your current quota|\bbilling\b/i.test(
    `${code ?? ""} ${message}`,
  );
}

export function isTransientStreamError(
  code: string | undefined,
  message: string,
  status: number | undefined,
): boolean {
  if (isQuotaOrBillingError(code, message)) {
    return false;
  }
  if (
    status !== undefined &&
    (status === 408 || status === 409 || status === 425 || status === 429 || status >= 500)
  ) {
    return true;
  }
  if (
    code !== undefined &&
    /^(?:server_error|internal(?:_server)?_error|rate_limit(?:_exceeded|_error)?|too_many_requests|overloaded(?:_error)?|service_unavailable|temporarily_unavailable|(?:request_|gateway_|upstream_)?timeout|bad_gateway|upstream_error|capacity_error|try_again)$/i.test(
      code.trim(),
    )
  ) {
    return true;
  }
  return /\b(?:overloaded|rate limit(?:ed)?|too many requests|temporarily unavailable|service unavailable|internal server error|bad gateway|gateway timeout|timed? out|please retry|try again(?: later)?|server (?:is )?busy|connection reset)\b/i.test(
    message,
  );
}

export async function processChatStreamPayload(
  payload: unknown,
  accumulator: StreamAccumulator,
  onDelta: (delta: LlmDelta) => void | Promise<void>,
  retryGuard?: RetryGuard,
  profile?: ReturnType<typeof providerProfile>,
): Promise<void> {
  if (payload === null || typeof payload !== "object") return;
  const record = payload as Record<string, unknown>;
  if (typeof record.model === "string" && record.model.length > 0) accumulator.model = record.model;
  const usage = parseUsage(record.usage);
  if (usage !== undefined) {
    accumulator.usage = usage;
  }
  if (record.error !== undefined && record.error !== null) {
    const errorRecord = isRecord(record.error) ? record.error : {};
    const message =
      typeof errorRecord.message === "string" ? errorRecord.message : JSON.stringify(record.error);
    const code =
      typeof errorRecord.code === "string"
        ? errorRecord.code
        : typeof errorRecord.type === "string"
          ? errorRecord.type
          : undefined;
    const status = readStreamErrorStatus(errorRecord);
    throw new LlmError(`Model stream error: ${message}`, {
      ...(status === undefined ? {} : { status }),
      ...(code === undefined ? {} : { code }),
      ...(isTransientStreamError(code, message, status) ? { retryable: true } : {}),
    });
  }
  const choices = record.choices;
  if (!Array.isArray(choices) || choices.length === 0) return;
  const choice = choices[0];
  if (choice === null || typeof choice !== "object") return;
  const choiceRecord = choice as Record<string, unknown>;
  if (typeof choiceRecord.finish_reason === "string") {
    accumulator.finishReason = choiceRecord.finish_reason;
    if (choiceRecord.finish_reason === "content_filter" && retryGuard !== undefined) {
      retryGuard.unsafe = true;
    }
  }
  const delta = choiceRecord.delta;
  if (delta !== null && typeof delta === "object") {
    const deltaRecord = delta as Record<string, unknown>;
    if (profile !== undefined) captureChatContinuation(accumulator, deltaRecord, profile, true);
    const reasoning =
      typeof deltaRecord.reasoning_content === "string"
        ? deltaRecord.reasoning_content
        : typeof deltaRecord.reasoning === "string"
          ? deltaRecord.reasoning
          : "";
    if (reasoning.length > 0) {
      recordAccumulatedChars(accumulator, reasoning.length);
      await onDelta({ type: "thought", text: reasoning });
    }
    const text = normalizeTextContent(deltaRecord.content);
    if (text.length > 0) {
      if (retryGuard !== undefined) retryGuard.unsafe = true;
      recordAccumulatedChars(accumulator, text.length);
      accumulator.content += text;
      await onDelta({ type: "text", text });
    }
    await applyToolCallDeltas(accumulator, deltaRecord.tool_calls, retryGuard, profile?.thoughtSignatures);
    return;
  }
  const message = choiceRecord.message;
  if (message !== null && typeof message === "object") {
    const messageRecord = message as Record<string, unknown>;
    if (profile !== undefined) captureChatContinuation(accumulator, messageRecord, profile, false);
    const reasoning =
      typeof messageRecord.reasoning_content === "string"
        ? messageRecord.reasoning_content
        : typeof messageRecord.reasoning === "string"
          ? messageRecord.reasoning
          : "";
    if (reasoning.length > 0) {
      recordAccumulatedChars(accumulator, reasoning.length);
      await onDelta({ type: "thought", text: reasoning });
    }
    const text = normalizeTextContent(messageRecord.content);
    if (text.length > 0) {
      if (retryGuard !== undefined) retryGuard.unsafe = true;
      recordAccumulatedChars(accumulator, text.length);
      accumulator.content += text;
      await onDelta({ type: "text", text });
    }
    await applyToolCallDeltas(accumulator, messageRecord.tool_calls, retryGuard, profile?.thoughtSignatures);
  }
}

export function finalizeResult(accumulator: StreamAccumulator): LlmResult {
  const ordered = [...accumulator.calls.entries()].sort(([left], [right]) => left - right);
  const toolCalls = ordered.map(([index, call]) => {
    const name = call.name.trim();
    if (name.length === 0 && accumulator.finishReason !== "length" && accumulator.finishReason !== "content_filter") {
      throw new LlmError("Model requested a tool call without a tool name.");
    }
    return {
      id: call.id || `call_${NodeCrypto.randomUUID().slice(0, 8)}_${index}`,
      name,
      arguments: call.arguments,
      ...(call.googleThoughtSignature === undefined ? {} : { googleThoughtSignature: call.googleThoughtSignature }),
    };
  });
  const refusal = accumulator.refusal !== undefined && accumulator.refusal.trim().length > 0
    ? accumulator.refusal
    : undefined;
  const content = accumulator.content.length > 0
    ? accumulator.content
    : refusal ?? "";
  const continuation = accumulator.chatContinuation;
  const hasContinuation = continuation !== undefined && (
    continuation.reasoningContent !== undefined || continuation.googleThoughtSignature !== undefined ||
    (continuation.reasoningDetails?.length ?? 0) > 0 || toolCalls.some((call) => call.googleThoughtSignature !== undefined)
  );
  return {
    content,
    toolCalls,
    finishReason: accumulator.finishReason,
    ...(refusal === undefined ? {} : { refusal }),
    ...(accumulator.refusalEmitted ? { refusalEmitted: true } : {}),
    ...(accumulator.usage === undefined ? {} : { usage: accumulator.usage }),
    ...(accumulator.model === undefined ? {} : { model: accumulator.model }),
    ...(accumulator.responseId === undefined ? {} : { responseId: accumulator.responseId }),
    ...(accumulator.outputItems === undefined ? {} : { outputItems: accumulator.outputItems }),
    ...(hasContinuation ? { chatContinuation: continuation } : {}),
  };
}

export function parseJsonPayload(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new LlmError(`Model response was not valid JSON: ${errorMessage(error)}`);
  }
}

export function parseRetryAfter(value: string | null): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(trimmed);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return undefined;
}

export function isRetryableError(error: unknown): boolean {
  if (!(error instanceof LlmError)) return false;
  if (isQuotaOrBillingError(error.code, errorClassificationMessage(error))) return false;
  if (error.retryable) return true;
  if (error.status === undefined) return false;
  return (
    error.status === 408 ||
    error.status === 409 ||
    error.status === 425 ||
    error.status === 429 ||
    error.status >= 500
  );
}

export function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
