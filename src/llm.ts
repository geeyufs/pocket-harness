import { AsyncLocalStorage } from "node:async_hooks";
import * as NodeCrypto from "node:crypto";
import { channel } from "node:diagnostics_channel";

import { abortError } from "./abort.js";
import { shouldUseResponsesChaining, type HarnessConfig } from "./config.js";
import { writeSessionsLog, writeTokenLog } from "./debugLog.js";
import { applyThinkingOptions, modelSupportsImages, providerEndpoint, providerProfile } from "./providerProfile.js";
import type {
  ChatContinuation,
  ToolDefinition,
  TokenUsage,
  WireContentPart,
  WireMessage,
  WireToolCall,
} from "./types.js";

export class LlmError extends Error {
  override readonly name = "LlmError";
  readonly status: number | undefined;
  readonly code: string | undefined;
  readonly retryAfterMs: number | undefined;
  readonly retryable: boolean;
  readonly classificationText: string | undefined;

  constructor(
    message: string,
    options: {
      status?: number;
      code?: string;
      retryAfterMs?: number;
      retryable?: boolean;
      classificationText?: string;
    } = {},
  ) {
    super(message);
    this.status = options.status;
    this.code = options.code;
    this.retryAfterMs = options.retryAfterMs;
    this.retryable = options.retryable === true;
    this.classificationText = options.classificationText;
  }
}

function errorClassificationMessage(error: LlmError): string {
  return error.classificationText ?? error.message;
}

function matchesOutputLimit(error: LlmError): boolean {
  if (error.status !== undefined && error.status !== 400 && error.status !== 422) {
    return false;
  }
  const text = `${error.code ?? ""} ${errorClassificationMessage(error)}`;
  const mentionsOutput =
    /max[_ -]?(?:output[_ -]|completion[_ -])?tokens?|maximum (?:number of )?output tokens?|output[_ -]?tokens?[_ -]?limit|output[_ -]?tokens?|output limit|max output|completion[_ -]?tokens?/i.test(
      text,
    );
  const mentionsBound =
    /<=|less than|at most|maximum|limit|too (?:large|big|high)|exceed|invalid|unsupported|must be|not supported|reduce/i.test(
      text,
    );
  return mentionsOutput && mentionsBound;
}

const CONTEXT_OVERFLOW_MESSAGE =
  /context[_ -]?(?:length|window)|too many tokens|prompt (?:is )?too long|maximum context|exceeds?[^.]*context|request_too_large|input[^.]*too large|(?<!(?:output|completion)[_ -])token[_ -]?limit|(?<!(?:output|completion)[_ -])tokens[^.]*exceed|input length/i;

export function isContextOverflowError(error: unknown): boolean {
  if (!(error instanceof LlmError)) return false;
  if (error.status === 413) return true;
  if (error.status === 401 || error.status === 403) return false;
  if (
    error.code !== undefined &&
    /(?:invalid|expired|missing|revoked)[_ -]?token|token[_ -]?(?:expired|invalid|missing|revoked)/i.test(
      error.code,
    )
  ) {
    return false;
  }
  const text = `${error.code ?? ""} ${errorClassificationMessage(error)}`;
  const mentionsContextOrPrompt =
    /context[_ -]?(?:length|window)|prompt (?:is )?too long|prompt[_ -]?tokens?|maximum context|exceeds?[^.]*context|request_too_large|input[^.]*too (?:large|long)|input length/i.test(
      text,
    );
  if (mentionsContextOrPrompt) return true;
  if (
    error.code !== undefined &&
    /(?:max|output|completion)[_ -]?tokens?/i.test(error.code)
  ) {
    return false;
  }
  if (matchesOutputLimit(error)) {
    return false;
  }
  if (
    error.code !== undefined &&
    /context|too_large|too_long|payload|too_many_tokens|(?:prompt|input)[_ -]?tokens?|token[_ -]?limit/i.test(
      error.code,
    )
  ) {
    return true;
  }
  return CONTEXT_OVERFLOW_MESSAGE.test(text);
}

export function isOutputLimitError(error: unknown): boolean {
  if (!(error instanceof LlmError)) return false;
  if (isContextOverflowError(error)) return false;
  return matchesOutputLimit(error);
}

export function isExplicitPreviousResponseIdError(error: unknown): boolean {
  if (!(error instanceof LlmError)) return false;
  if (
    error.status !== undefined &&
    ![400, 404, 409, 410, 422].includes(error.status)
  ) {
    return false;
  }
  const code = error.code ?? "";
  if (
    /previous[_ ]?response[_ ]?(?:id[_ ]?)?(?:not[_ ]?found|expired|invalid|unknown|missing)|invalid[_ ]?previous[_ ]?response|response[_ ]?not[_ ]?found|response[_ ]?expired/iu.test(
      code,
    )
  ) {
    return true;
  }
  const message = errorClassificationMessage(error);
  const text = `${code} ${message}`;
  if (
    /previous[_ ]?response(?:[_ ]?id)?/iu.test(text) &&
    /(?:not[_ ]?found|does not exist|doesn't exist|not exist|no such|expired|invalid|unknown|missing|stale|deleted|not stored|was not stored|cannot be found|could not be found|belongs to another|mismatch|unsupported|not supported|unrecognized|not allowed|unexpected)/iu.test(
      text,
    )
  ) {
    return true;
  }
  if (
    /\bprevious_response\./iu.test(message) &&
    /\b(?:not found|expired|invalid|does not exist)\b/iu.test(message)
  ) {
    return true;
  }
  return false;
}

export function isExplicitTrailingSystemRejectionError(error: unknown): boolean {
  if (!(error instanceof LlmError)) return false;
  if (isContextOverflowError(error) || isOutputLimitError(error) || isModelUnavailableError(error)) {
    return false;
  }
  if (error.status !== 400 && error.status !== 422) return false;
  const text = `${error.code ?? ""} ${error.message}`.toLowerCase();
  return /(?:system|developer)\s+(?:message|role|prompt)|role\s*['"`]?(?:system|developer)['"`]?|must be (?:at the )?(?:beginning|first|start)|roles?\s+must\s+alternate|unexpected\s+role|invalid\s+role|after\s+['"`]?tool['"`]?/u.test(
    text,
  );
}

export function isTrailingSystemRejectionError(error: unknown): boolean {
  if (isExplicitTrailingSystemRejectionError(error)) return true;
  if (!(error instanceof LlmError)) return false;
  if (isContextOverflowError(error) || isOutputLimitError(error) || isModelUnavailableError(error)) {
    return false;
  }
  if (error.status !== 400 && error.status !== 422) return false;
  return isGenericProviderRejectionError(error, error.code ?? "");
}

export function isExplicitPromptCacheKeyRejectionError(error: unknown): boolean {
  if (!(error instanceof LlmError)) return false;
  if (isContextOverflowError(error) || isOutputLimitError(error) || isModelUnavailableError(error)) {
    return false;
  }
  if (error.status !== undefined && error.status !== 400 && error.status !== 422) return false;
  const text = `${error.code ?? ""} ${errorClassificationMessage(error)}`;
  return /\bprompt[_ -]?cache[_ -]?key\b/iu.test(text);
}

export function isPromptCacheKeyRejectionError(error: unknown): boolean {
  if (isExplicitPromptCacheKeyRejectionError(error)) return true;
  if (!(error instanceof LlmError)) return false;
  if (isContextOverflowError(error) || isOutputLimitError(error) || isModelUnavailableError(error)) {
    return false;
  }
  if (error.status !== undefined && error.status !== 400 && error.status !== 422) return false;
  return isGenericProviderRejectionError(error, error.code ?? "");
}

export function isExplicitReasoningIncludeRejectionError(error: unknown): boolean {
  if (!(error instanceof LlmError)) return false;
  if (isContextOverflowError(error) || isOutputLimitError(error) || isModelUnavailableError(error)) {
    return false;
  }
  if (error.status !== undefined && error.status !== 400 && error.status !== 422) return false;
  const text = `${error.code ?? ""} ${errorClassificationMessage(error)}`;
  return /\breasoning\.encrypted_content\b/iu.test(text) ||
    (/\binclude\b/iu.test(text) && /(?:unsupported|not supported|unrecognized|unknown|invalid|unexpected|not allowed)/iu.test(text));
}

export function isReasoningIncludeRejectionError(error: unknown): boolean {
  if (isExplicitReasoningIncludeRejectionError(error)) return true;
  if (!(error instanceof LlmError)) return false;
  if (isContextOverflowError(error) || isOutputLimitError(error) || isModelUnavailableError(error)) {
    return false;
  }
  if (error.status !== undefined && error.status !== 400 && error.status !== 422) return false;
  return isGenericProviderRejectionError(error, error.code ?? "");
}

export function isPreviousResponseIdError(error: unknown): boolean {
  if (isExplicitPreviousResponseIdError(error)) return true;
  if (!(error instanceof LlmError)) return false;
  if (
    error.status !== undefined &&
    ![400, 404, 409, 410, 422].includes(error.status)
  ) {
    return false;
  }
  return isGenericProviderRejectionError(error, error.code ?? "");
}

function isGenericProviderRejectionError(error: LlmError, code: string): boolean {
  if (
    !/\bthe provider rejected this request(?:\s*\(type:\s*invalid_request_error\))?\.?(?:["}]|\s*$)/iu.test(
      errorClassificationMessage(error),
    )
  ) {
    return false;
  }
  if (code !== "" && code !== "invalid_request_error") return false;
  if (
    isContextOverflowError(error) ||
    isOutputLimitError(error) ||
    isModelUnavailableError(error)
  ) {
    return false;
  }
  const jsonStart = error.message.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const parsed: unknown = JSON.parse(error.message.slice(jsonStart));
      if (isRecord(parsed)) {
        const errorRecord = isRecord(parsed.error) ? parsed.error : parsed;
        if (
          (errorRecord.param !== undefined && errorRecord.param !== null) ||
          (errorRecord.details !== undefined && errorRecord.details !== null)
        ) {
          return false;
        }
      }
    } catch {
      // Ignore non-JSON trailing text.
    }
  }
  return true;
}

export function isModelUnavailableError(error: unknown): boolean {
  if (!(error instanceof LlmError)) return false;
  if (error.status !== undefined && ![400, 403, 404, 422].includes(error.status)) {
    return false;
  }
  if (
    error.code !== undefined &&
    /unsupported[_ ]model|model[_ ]not[_ ]found|model[_ ]unavailable|unknown[_ ]model|model[_ ]region[_ ]unavailable|model[_ ]temporarily[_ ]unavailable/i.test(
      error.code,
    )
  ) {
    return true;
  }
  const text = `${error.code ?? ""} ${errorClassificationMessage(error)}`;
  return /\b(?:unsupported|unknown|invalid|unavailable|missing)\s+model\b|\bmodel\b[^.]{0,80}\b(?:not found|not available|not supported|unsupported|does not exist|doesn't exist|not exist|unavailable|not allowed|unknown)\b|no such model|model_region_unavailable|model_temporarily_unavailable|unsupported_model/i.test(
    text,
  );
}

export function extractMaxOutputLimit(error: unknown): number | undefined {
  if (!(error instanceof LlmError)) return undefined;
  const text = errorClassificationMessage(error);
  const patterns = [
    /(?:max_tokens|max_completion_tokens|max_output_tokens|max output tokens?|maximum (?:number of )?output tokens?|output token limit|output limit)[^0-9]{0,60}(\d[\d,]*)/iu,
    /(?:<=?|at most|maximum of|limit of|max(?:imum)? is|must be at most)[^0-9]{0,30}(\d[\d,]*)\s*(?:output\s+)?tokens?/iu,
    /(\d[\d,]*)\s+(?:is the\s+)?(?:max(?:imum)?|allowed)\s+(?:output\s+)?tokens?/iu,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match === null) continue;
    const limit = Number(match[1]!.replace(/,/gu, ""));
    if (Number.isFinite(limit) && limit > 0 && limit <= 10_000_000) {
      return Math.floor(limit);
    }
  }
  return undefined;
}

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

interface PartialToolCall {
  id: string;
  name: string;
  arguments: string;
  googleThoughtSignature?: string;
}

interface RetryGuard {
  unsafe: boolean;
}

interface StreamAccumulator {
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

function recordAccumulatedChars(accumulator: StreamAccumulator, deltaChars: number): void {
  const next = (accumulator.totalAccumulatedChars ?? 0) + deltaChars;
  if (next > MAX_NON_STREAM_BODY_CHARS) {
    throw new LlmError(`Model stream exceeded the ${MAX_NON_STREAM_BODY_CHARS} character accumulation limit.`);
  }
  accumulator.totalAccumulatedChars = next;
}

function getOrCreateCallEntry(accumulator: StreamAccumulator, index: number): PartialToolCall {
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

function registerCallItemId(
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

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message && !error.message.includes(cause.message)) {
      return `${error.message} (${cause.message})`;
    }
    return error.message;
  }
  return String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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

function parseUsage(raw: unknown): LlmUsage | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const promptTokens = readNumber(record, "prompt_tokens", "input_tokens");
  const completionTokens = readNumber(record, "completion_tokens", "output_tokens");
  const totalTokens =
    readNumber(record, "total_tokens") ??
    (promptTokens !== undefined && completionTokens !== undefined
      ? promptTokens + completionTokens
      : undefined);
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
  const cachedTokensExcludedFromPrompt =
    cachedFromDetails === undefined &&
    deepSeekHit === undefined &&
    cacheReadInputTokens !== undefined;
  const cacheCreationTokens =
    readNumber(record, "cache_creation_input_tokens", "cache_creation_tokens", "cache_write_tokens") ??
    (promptDetails === undefined
      ? undefined
      : readNumber(promptDetails, "cache_creation_tokens", "cache_creation_input_tokens")) ??
    (inputDetails === undefined
      ? undefined
      : readNumber(inputDetails, "cache_creation_tokens", "cache_creation_input_tokens"));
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
    ...(promptTokens === undefined ? {} : { promptTokens }),
    ...(completionTokens === undefined ? {} : { completionTokens }),
    ...(totalTokens === undefined ? {} : { totalTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    ...(cachedPromptTokens === undefined ? {} : { cachedPromptTokens }),
    ...(cacheCreationTokens === undefined ? {} : { cacheCreationTokens }),
    ...(deepSeekHit === undefined ? {} : { promptCacheHitTokens: deepSeekHit }),
    ...(promptCacheMissTokens === undefined ? {} : { promptCacheMissTokens }),
    ...(cachedTokensExcludedFromPrompt ? { cachedTokensExcludedFromPrompt: true } : {}),
  };
}

/** Map measured provider counts to the ACP token-usage draft. */
export function toTokenUsage(usage: LlmUsage | undefined): TokenUsage | undefined {
  if (usage === undefined) return undefined;
  const count = (value: number | undefined): number | undefined =>
    value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const inputTokens = count(usage.promptTokens);
  const outputTokens = count(usage.completionTokens);
  const totalTokens = inputTokens !== undefined && outputTokens !== undefined
    ? inputTokens + outputTokens
    : count(usage.totalTokens);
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

function readStreamErrorStatus(record: Record<string, unknown>): number | undefined {
  if (typeof record.status === "number" && Number.isInteger(record.status)) return record.status;
  if (typeof record.status_code === "number" && Number.isInteger(record.status_code)) return record.status_code;
  return undefined;
}

function isQuotaOrBillingError(code: string | undefined, message: string): boolean {
  return /insufficient_quota|exceeded your current quota|\bbilling\b/i.test(
    `${code ?? ""} ${message}`,
  );
}

function isTransientStreamError(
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

async function processChatStreamPayload(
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

function finalizeResult(accumulator: StreamAccumulator): LlmResult {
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

function parseJsonPayload(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new LlmError(`Model response was not valid JSON: ${errorMessage(error)}`);
  }
}

function parseRetryAfter(value: string | null): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(trimmed);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return undefined;
}

function isRetryableError(error: unknown): boolean {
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

function delay(ms: number, signal: AbortSignal): Promise<void> {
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

const DEFAULT_SESSION_ID_HEADERS = [
  "CommandCode-Session-Id",
  "x-session-id",
  "x-opencode-session",
];

function templateValue(
  value: unknown,
  context: { sessionId?: string; model?: string },
): unknown {
  if (typeof value === "string") {
    return value
      .replace(/\{sessionId\}/gu, context.sessionId ?? "")
      .replace(/\{model\}/gu, context.model ?? "");
  }
  if (Array.isArray(value)) return value.map((entry) => templateValue(entry, context));
  if (isRecord(value)) {
    const mapped: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      mapped[key] = templateValue(entry, context);
    }
    return mapped;
  }
  return value;
}

function mergeExtraBody(
  body: Record<string, unknown>,
  extra: Record<string, unknown> | undefined,
  config: HarnessConfig,
): void {
  if (extra === undefined) return;
  const context = { sessionId: config.sessionId, model: config.model };
  for (const [key, value] of Object.entries(extra)) {
    body[key] = templateValue(value, context);
  }
}

function applyProviderFields(
  body: Record<string, unknown>,
  config: HarnessConfig,
): void {
  const context = { sessionId: config.sessionId, model: config.model };
  if (
    config.sendPromptCacheKey !== false &&
    typeof config.sessionId === "string" &&
    config.sessionId.trim().length > 0
  ) {
    body.prompt_cache_key = config.sessionId;
  }
  if (config.serviceTier !== undefined) body.service_tier = config.serviceTier;
  if (config.providerRouting !== undefined) {
    body.provider = templateValue(config.providerRouting, context);
  }
}

export function providerUrl(config: HarnessConfig, pathOrUrl: string): string {
  const base = config.baseUrl.replace(/\/+$/u, "");
  let url = /^https?:\/\//iu.test(pathOrUrl) ? pathOrUrl : `${base}${pathOrUrl}`;
  if (
    config.apiKeyQueryParam !== undefined &&
    config.apiKeyQueryParam.trim().length > 0 &&
    config.apiKey.length > 0
  ) {
    try {
      const parsed = new URL(url);
      parsed.searchParams.set(config.apiKeyQueryParam.trim(), config.apiKey);
      url = parsed.toString();
    } catch {
      // Leave the URL as-is when it cannot be parsed.
    }
  }
  return url;
}

function setHeader(headers: Record<string, string>, name: string, value: string): void {
  const normalized = name.toLowerCase();
  for (const existing of Object.keys(headers)) {
    if (existing.toLowerCase() === normalized) delete headers[existing];
  }
  headers[name] = value;
}

export function providerRequestHeaders(
  config: HarnessConfig,
  accept: string,
  contentType?: string,
): Record<string, string> {
  const headers: Record<string, string> = {};
  setHeader(headers, "Accept", accept);
  if (contentType !== undefined) setHeader(headers, "Content-Type", contentType);
  const apiKeyHeader = config.apiKeyHeader?.trim() || "Authorization";
  const apiKeyPrefix =
    config.apiKeyPrefix ??
    (apiKeyHeader.toLowerCase() === "authorization" ? "Bearer " : "");
  if (config.apiKey.length > 0) {
    setHeader(headers, apiKeyHeader, `${apiKeyPrefix}${config.apiKey}`);
  }
  const sessionId = config.sessionId;
  if (sessionId !== undefined && sessionId.length > 0) {
    for (const headerName of config.sessionIdHeaders ?? DEFAULT_SESSION_ID_HEADERS) {
      if (headerName.trim().length > 0) setHeader(headers, headerName, sessionId);
    }
  }
  const context = { sessionId: config.sessionId, model: config.model };
  for (const [name, value] of Object.entries(config.extraHeaders ?? {})) {
    if (name.trim().length === 0) continue;
    setHeader(headers, name, String(templateValue(value, context)));
  }
  return headers;
}

function modelHeaders(config: HarnessConfig): Record<string, string> {
  return providerRequestHeaders(
    config,
    "text/event-stream, application/json",
    "application/json",
  );
}

// Fingerprint the request as sent, without putting prompt or tool contents in the log.
// Checkpoints let later, longer requests be compared with an earlier shared prefix.
function logRequestFingerprints(config: HarnessConfig, path: string, body: Record<string, unknown>, requestId: string): void {
  const fingerprint = (value: unknown): string =>
    NodeCrypto.createHash("sha256").update(JSON.stringify(value) ?? "null").digest("hex").slice(0, 16);
  const input = Array.isArray(body.messages) ? body.messages : Array.isArray(body.input) ? body.input : [];
  const historyHash = NodeCrypto.createHash("sha256");
  const checkpoints: string[] = [];
  for (let i = 0; i < input.length; i++) {
    const serialized = JSON.stringify(input[i]) ?? "null";
    historyHash.update(`${serialized.length}:`).update(serialized);
    const count = i + 1;
    if (count === 1 || count % 128 === 0 || count === input.length) {
      checkpoints.push(`${count}:${historyHash.copy().digest("hex").slice(0, 16)}`);
    }
  }
  const options = Object.fromEntries(Object.entries(body).filter(([key]) =>
    key !== "messages" && key !== "input" && key !== "instructions" && key !== "tools",
  ));
  const logSession = config.logSessionId ?? config.sessionId ?? "none";
  const sentModel = typeof body.model === "string" && body.model.length > 0 ? body.model : config.model;
  const sentReasoningEffort =
    typeof body.reasoning_effort === "string" && body.reasoning_effort.length > 0
      ? body.reasoning_effort
      : isRecord(body.reasoning) && typeof body.reasoning.effort === "string" && body.reasoning.effort.length > 0
        ? body.reasoning.effort
        : "none";
  const hasPromptCacheKey = typeof body.prompt_cache_key === "string" && body.prompt_cache_key.length > 0;
  const hasPreviousResponseId = typeof body.previous_response_id === "string" && body.previous_response_id.length > 0;
  writeTokenLog(config.dataDir, `Performance: model request fingerprints session=${logSession} model=${sentModel} api=${path} prompt_cache_key=${hasPromptCacheKey ? "set" : "none"} chaining=${hasPreviousResponseId ? "true" : "false"} reasoning_effort=${sentReasoningEffort} options=${fingerprint(options)} instructions=${fingerprint(body.instructions)} tools=${fingerprint(body.tools)} input_items=${input.length} checkpoints=${checkpoints.join(",") || "none"} request_id=${requestId}`);
}

interface RequestUpload {
  sentAt?: number;
}

interface ModelRequestTrace {
  id: string;
  upload?: RequestUpload | null;
}

const fetchTrace = new AsyncLocalStorage<ModelRequestTrace>();
const requestUploads = new WeakMap<object, RequestUpload>();
const requestCreated = channel("undici:request:create");
const requestBodySent = channel("undici:request:bodySent");
let tracedFetchCount = 0;

function recordRequestCreated(event: unknown): void {
  const trace = fetchTrace.getStore();
  if (trace === undefined || !isRecord(event) || !isRecord(event.request)) return;
  // Multiple requests make the single-upload timing ambiguous, even if fetch later fails.
  if (trace.upload !== undefined) {
    trace.upload = null;
    return;
  }
  // Use the transport's request identity, since upload callbacks can run outside the fetch context.
  const upload: RequestUpload = {};
  trace.upload = upload;
  requestUploads.set(event.request, upload);
}

function recordRequestBodySent(event: unknown): void {
  if (!isRecord(event) || !isRecord(event.request)) return;
  const upload = requestUploads.get(event.request);
  if (upload !== undefined) upload.sentAt = performance.now();
}

async function fetchWithUploadTiming(url: string, init: RequestInit, trace: ModelRequestTrace): Promise<Response> {
  if (tracedFetchCount++ === 0) {
    requestCreated.subscribe(recordRequestCreated);
    requestBodySent.subscribe(recordRequestBodySent);
  }
  try {
    const response = await fetchTrace.run(trace, () => fetch(url, init));
    if (response.redirected) trace.upload = null;
    return response;
  } finally {
    if (--tracedFetchCount === 0) {
      requestCreated.unsubscribe(recordRequestCreated);
      requestBodySent.unsubscribe(recordRequestBodySent);
    }
  }
}

function uploadTimingFields(trace: ModelRequestTrace, started: number, finished: number): string {
  const sent = trace.upload?.sentAt;
  if (sent === undefined || sent < started || sent > finished) return "";
  return ` body_sent_ms=${Math.round(sent - started)} after_send_ms=${Math.round(finished - sent)}`;
}

function fetchErrorCode(error: unknown): string | undefined {
  // Fetch wraps transport errors in a TypeError, sometimes with an aggregate cause.
  for (let depth = 0; depth < 4 && error instanceof Error; depth++) {
    const code = "code" in error ? error.code : undefined;
    if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/u.test(code)) return code;
    error = error.cause ?? (error instanceof AggregateError ? error.errors[0] : undefined);
  }
  return undefined;
}

function serverTotalMs(headers: Headers): number | undefined {
  // Descriptions can contain commas and semicolons inside quotes.
  const timing = headers.get("server-timing")?.replace(/"(?:[^"\\]|\\.)*"/gu, (value) =>
    /^"\d+(?:\.\d+)?"$/u.test(value) ? value.slice(1, -1) : '""',
  );
  const total = timing?.split(",").find((metric) => /^\s*total\s*(?:;|$)/iu.test(metric));
  const duration = Number(total?.match(/;\s*dur\s*=\s*(\d+(?:\.\d+)?)\s*(?=;|$)/iu)?.[1]);
  return Number.isFinite(duration) ? duration : undefined;
}

async function openModelResponse(
  config: HarnessConfig,
  path: string,
  body: Record<string, unknown>,
  signal: AbortSignal,
  idle: IdleTimeout,
  trace: ModelRequestTrace | undefined,
): Promise<Response> {
  const timeoutSignal = idle.signal;
  const requestSignal = AbortSignal.any([signal, timeoutSignal]);
  const url = providerUrl(config, path);
  const started = performance.now();
  if (trace !== undefined) logRequestFingerprints(config, path, body, trace.id);
  let response: Response;
  try {
    const init: RequestInit = {
      method: "POST",
      headers: modelHeaders(config),
      body: JSON.stringify(body),
      signal: requestSignal,
    };
    response = trace === undefined ? await fetch(url, init) : await fetchWithUploadTiming(url, init, trace);
  } catch (error) {
    if (trace !== undefined) {
      const finished = performance.now();
      const failure = signal.aborted ? "cancelled" : timeoutSignal.aborted ? "timeout" : "transport";
      const code = failure === "transport" ? fetchErrorCode(error) : undefined;
      const codeField = code === undefined ? "" : ` error_code=${code}`;
      writeSessionsLog(config.dataDir, `Performance: model HTTP headers session=${config.logSessionId ?? config.sessionId ?? "none"} status=${signal.aborted ? "cancelled" : "failed"} duration_ms=${Math.round(finished - started)} failure=${failure}${codeField} request_id=${trace.id}${uploadTimingFields(trace, started, finished)}`);
    }
    if (signal.aborted) throw abortError();
    if (timeoutSignal.aborted) {
      throw new LlmError(`Model request timed out after ${config.requestTimeoutMs} ms.`, {
        retryable: true,
      });
    }
    throw new LlmError(`Model request failed: ${errorMessage(error)}`, { retryable: true });
  }
  if (trace !== undefined) {
    const finished = performance.now();
    const totalMs = serverTotalMs(response.headers);
    const timingField = totalMs === undefined ? "" : ` server_total_ms=${totalMs}`;
    writeSessionsLog(config.dataDir, `Performance: model HTTP headers session=${config.logSessionId ?? config.sessionId ?? "none"} status=${response.status} duration_ms=${Math.round(finished - started)}${timingField} request_id=${trace.id}${uploadTimingFields(trace, started, finished)}`);
  }
  idle.touch();

  if (!response.ok) {
    let text: string;
    try {
      text = await readResponseTextWithIdleTimeout(
        response,
        signal,
        timeoutSignal,
        config,
        idle,
        MAX_ERROR_BODY_PARSE_CHARS,
        true,
      );
    } catch (error) {
      if (signal.aborted) throw abortError();
      if (timeoutSignal.aborted) {
        throw new LlmError(`Model request timed out after ${config.requestTimeoutMs} ms.`, {
          retryable: true,
        });
      }
      throw new LlmError(
        `Model request failed while reading HTTP ${response.status} response: ${errorMessage(error)}`,
        { status: response.status, retryable: true },
      );
    }
    const { message, code, classificationText } = parseHttpErrorBody(text, response.status);
    const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
    throw new LlmError(message, {
      status: response.status,
      ...(code === undefined ? {} : { code }),
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      ...(classificationText === undefined ? {} : { classificationText }),
    });
  }
  return response;
}

const MAX_RETRY_AFTER_MS = 60_000;
const MAX_ERROR_MESSAGE_CHARS = 4_000;
const MAX_ERROR_BODY_PARSE_CHARS = 256 * 1024;
const MAX_SSE_BUFFER_CHARS = 4 * 1024 * 1024;
const MAX_NON_STREAM_BODY_CHARS = 16 * 1024 * 1024;
const MAX_TOOL_CALL_ENTRIES = 1_024;

function truncatePreservingEnds(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = "\n... (truncated) ...\n";
  const available = Math.max(0, maxChars - marker.length);
  const headChars = Math.ceil(available * 0.6);
  const tailChars = Math.max(0, available - headChars);
  return `${text.slice(0, headChars)}${marker}${tailChars > 0 ? text.slice(-tailChars) : ""}`;
}

function extractJsonStringField(text: string, field: string): string | undefined {
  const pattern = new RegExp(`"${field}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`);
  const match = pattern.exec(text);
  if (match === null) return undefined;
  try {
    const decoded: unknown = JSON.parse(`"${match[1]}"`);
    return typeof decoded === "string" && decoded.length > 0 ? decoded : undefined;
  } catch {
    return match[1]!.length > 0 ? match[1] : undefined;
  }
}

function parseHttpErrorBody(
  rawText: string,
  status: number,
): { message: string; code?: string; classificationText?: string } {
  const trimmed = rawText.trim();
  const prefix = `Model request failed with HTTP ${status}`;
  if (trimmed.length === 0) return { message: prefix };

  let code: string | undefined;
  let detailMessage: string | undefined;
  let hasParam = false;
  let paramValue: string | boolean | undefined;
  let hasDetails = false;

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed)) {
      const errorRecord = isRecord(parsed.error) ? parsed.error : undefined;
      const source = errorRecord ?? parsed;
      if (typeof errorRecord?.code === "string" && errorRecord.code.length > 0) code = errorRecord.code;
      else if (typeof errorRecord?.type === "string" && errorRecord.type.length > 0) code = errorRecord.type;
      else if (typeof parsed.code === "string" && parsed.code.length > 0) code = parsed.code;
      else if (typeof parsed.type === "string" && parsed.type.length > 0) code = parsed.type;

      if (typeof errorRecord?.message === "string" && errorRecord.message.length > 0) {
        detailMessage = errorRecord.message;
      } else if (typeof parsed.message === "string" && parsed.message.length > 0) {
        detailMessage = parsed.message;
      }

      if (source.param !== undefined && source.param !== null) {
        hasParam = true;
        paramValue = typeof source.param === "string" ? source.param.slice(0, 200) : true;
      }
      if (source.details !== undefined && source.details !== null) {
        hasDetails = true;
      }
    }
  } catch {
    // Error body was not valid JSON (or was truncated at MAX_ERROR_BODY_PARSE_CHARS).
    if (trimmed.startsWith("{")) {
      const errorKeyMatch = /"error"\s*:\s*\{/u.exec(trimmed);
      const primary = errorKeyMatch !== null ? trimmed.slice(errorKeyMatch.index) : trimmed;
      code =
        extractJsonStringField(primary, "code") ??
        extractJsonStringField(primary, "type") ??
        (primary !== trimmed
          ? (extractJsonStringField(trimmed, "code") ?? extractJsonStringField(trimmed, "type"))
          : undefined);
      detailMessage =
        extractJsonStringField(primary, "message") ??
        (primary !== trimmed ? extractJsonStringField(trimmed, "message") : undefined);
      const paramField = extractJsonStringField(primary, "param");
      if (paramField !== undefined) {
        hasParam = true;
        paramValue = paramField.slice(0, 200);
      } else if (/"param"\s*:\s*(?!null\b|undefined\b)[^\s,}\]]/u.test(primary)) {
        hasParam = true;
        paramValue = true;
      }
      if (/"details"\s*:\s*(?!null\b|undefined\b)[^\s,}\]]/u.test(primary)) {
        hasDetails = true;
      }
    }
  }

  if (trimmed.length <= MAX_ERROR_MESSAGE_CHARS) {
    return {
      message: `${prefix}: ${trimmed}`,
      ...(code === undefined ? {} : { code }),
    };
  }

  const classificationText = trimmed.slice(0, MAX_ERROR_BODY_PARSE_CHARS);

  if (detailMessage !== undefined || code !== undefined || hasParam || hasDetails) {
    const buildCompact = (msgLimit: number): string => {
      const summary: Record<string, unknown> = {};
      if (code !== undefined) summary.code = code.slice(0, 200);
      if (detailMessage !== undefined) {
        summary.message = truncatePreservingEnds(detailMessage, msgLimit);
      }
      if (hasParam) summary.param = paramValue;
      if (hasDetails) summary.details = true;
      return JSON.stringify({ error: summary });
    };
    let compact = buildCompact(2_800);
    if (compact.length > MAX_ERROR_MESSAGE_CHARS) compact = buildCompact(1_600);
    if (compact.length > MAX_ERROR_MESSAGE_CHARS) compact = buildCompact(800);
    if (compact.length > MAX_ERROR_MESSAGE_CHARS) compact = truncatePreservingEnds(compact, MAX_ERROR_MESSAGE_CHARS);
    return {
      message: `${prefix}: ${compact}`,
      ...(code === undefined ? {} : { code }),
      classificationText,
    };
  }

  return {
    message: `${prefix}: ${truncatePreservingEnds(trimmed, MAX_ERROR_MESSAGE_CHARS)}`,
    ...(code === undefined ? {} : { code }),
    classificationText,
  };
}

interface IdleTimeout {
  signal: AbortSignal;
  touch(): void;
  pause(): void;
  dispose(): void;
}

function createIdleTimeout(timeoutMs: number): IdleTimeout {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let disposed = false;
  const clear = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const reset = (): void => {
    if (disposed || controller.signal.aborted) return;
    clear();
    timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
    timer.unref?.();
  };
  reset();
  return {
    signal: controller.signal,
    touch: reset,
    pause: clear,
    dispose: () => {
      disposed = true;
      clear();
    },
  };
}

async function readResponseTextWithIdleTimeout(
  response: Response,
  signal: AbortSignal,
  timeoutSignal: AbortSignal,
  config: HarnessConfig,
  idle: IdleTimeout,
  maxChars?: number,
  truncateAtLimit = false,
): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      idle.touch();
      text += decoder.decode(value, { stream: true });
      if (maxChars !== undefined && (truncateAtLimit ? text.length >= maxChars : text.length > maxChars)) {
        if (truncateAtLimit) {
          text = text.slice(0, maxChars);
          try { await reader.cancel(); } catch { /* Already closed. */ }
          return text;
        }
        try { await reader.cancel(); } catch { /* Already closed. */ }
        throw new LlmError(`Model response exceeded the ${maxChars} character limit.`);
      }
    }
    text += decoder.decode();
    if (maxChars !== undefined && text.length > maxChars) {
      if (truncateAtLimit) return text.slice(0, maxChars);
      throw new LlmError(`Model response exceeded the ${maxChars} character limit.`);
    }
    return text;
  } catch (error) {
    if (signal.aborted) throw abortError();
    if (timeoutSignal.aborted) {
      throw new LlmError(`Model request timed out after ${config.requestTimeoutMs} ms.`, {
        retryable: true,
      });
    }
    if (error instanceof LlmError) throw error;
    throw new LlmError(`Model request failed: ${errorMessage(error)}`, { retryable: true });
  }
}

async function readSse(
  response: Response,
  signal: AbortSignal,
  timeoutSignal: AbortSignal,
  config: HarnessConfig,
  onData: (data: string) => Promise<boolean | void>,
  idle?: IdleTimeout,
  requestId?: string,
): Promise<boolean> {
  if (response.body === null) throw new LlmError("Model response had an empty body.");
  const reader = response.body.getReader();
  const started = performance.now();
  let firstByteMs: number | undefined;
  let chunks = 0;
  let bytes = 0;
  let outcome = "failed";
  let eventCount = 0;
  let commentCount = 0;
  const observedEvents = new Set<string>();
  const decoder = new TextDecoder();
  let buffer = "";
  let eventData: string[] = [];
  let eventDataChars = 0;
  let done = false;
  let doneMarker = false;
  const progressTimer = requestId === undefined ? undefined : setInterval(() => {
    writeSessionsLog(config.dataDir, `Performance: model stream progress session=${config.logSessionId ?? config.sessionId ?? "none"} elapsed_ms=${Math.round(performance.now() - started)} chunks=${chunks} bytes=${bytes} events=${eventCount} comments=${commentCount} request_id=${requestId}`);
  }, 15_000);
  progressTimer?.unref();

  const flush = async (): Promise<void> => {
    if (eventData.length === 0) return;
    const data = eventData.join("\n");
    eventData = [];
    eventDataChars = 0;
    if (data.trim().length === 0) return;
    if (data.trim() === "[DONE]") {
      done = true;
      doneMarker = true;
      return;
    }
    eventCount++;
    if (requestId !== undefined) {
      const recordEvent = (kind: string): void => {
        if (observedEvents.has(kind)) return;
        observedEvents.add(kind);
        writeSessionsLog(config.dataDir, `Performance: model stream first event session=${config.logSessionId ?? config.sessionId ?? "none"} kind=${kind} after_headers_ms=${Math.round(performance.now() - started)} request_id=${requestId}`);
      };
      recordEvent("data");
      try {
        const payload: unknown = JSON.parse(data);
        if (isRecord(payload)) {
          const choice = Array.isArray(payload.choices) ? payload.choices[0] : undefined;
          const delta = isRecord(choice) && isRecord(choice.delta) ? choice.delta : undefined;
          const type = typeof payload.type === "string" ? payload.type : "";
          if (typeof delta?.content === "string" && delta.content.length > 0 || type === "response.output_text.delta") recordEvent("text");
          if (typeof delta?.reasoning_content === "string" && delta.reasoning_content.length > 0 || typeof delta?.reasoning === "string" && delta.reasoning.length > 0 || type.includes("reasoning") && type.endsWith(".delta")) recordEvent("reasoning");
          if (Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0 || type === "response.function_call_arguments.delta" || type === "response.output_item.added" && isRecord(payload.item) && payload.item.type === "function_call") recordEvent("tool");
        }
      } catch {
        // The normal parser handles malformed payloads.
      }
    }
    idle?.pause();
    let stop: boolean | void;
    try {
      stop = await onData(data);
    } finally {
      idle?.touch();
    }
    if (stop === true) done = true;
  };

  const handleLine = async (rawLine: string): Promise<void> => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) {
      await flush();
      return;
    }
    if (line.startsWith(":")) { commentCount++; return; }
    if (line.startsWith("data:")) {
      const piece = line.slice(5).trimStart();
      eventDataChars += piece.length + 1;
      if (eventDataChars > MAX_SSE_BUFFER_CHARS) {
        throw new LlmError("Model stream exceeded the maximum event buffer size.");
      }
      eventData.push(piece);
      return;
    }
    // Named events and other SSE fields are carried in the JSON payload itself.
  };

  let streamEnded = false;
  try {
    while (!done) {
      const { value, done: readDone } = await reader.read();
      if (readDone) {
        streamEnded = true;
        break;
      }
      if (firstByteMs === undefined) firstByteMs = Math.round(performance.now() - started);
      chunks++;
      bytes += value.byteLength;
      idle?.touch();
      const decoded = decoder.decode(value, { stream: true });
      if (decoded.length === 0) continue;
      const firstNewlineInDecoded = decoded.indexOf("\n");
      const prevLength = buffer.length;
      buffer += decoded;
      if (buffer.length > MAX_SSE_BUFFER_CHARS) {
        throw new LlmError("Model stream exceeded the maximum line buffer size.");
      }
      // Large SSE lines can arrive across many chunks without a newline; avoid rescanning the buffer until one arrives.
      if (firstNewlineInDecoded < 0) continue;
      let lineStart = 0;
      let newlineAt = prevLength + firstNewlineInDecoded;
      while (!done && newlineAt >= 0) {
        const line = buffer.slice(lineStart, newlineAt);
        lineStart = newlineAt + 1;
        await handleLine(line);
        if (!done) {
          newlineAt = buffer.indexOf("\n", lineStart);
        }
      }
      buffer = lineStart > 0 ? buffer.slice(lineStart) : buffer;
    }
    buffer += decoder.decode();
    if (!done && buffer.length > 0) {
      for (const line of buffer.split(/\r?\n/u)) await handleLine(line);
    }
    if (!done) await flush();
    outcome = "completed";
    return doneMarker;
  } catch (error) {
    if (signal.aborted) throw abortError();
    if (timeoutSignal.aborted) {
      throw new LlmError(`Model request timed out after ${config.requestTimeoutMs} ms.`, {
        retryable: true,
      });
    }
    if (error instanceof LlmError) throw error;
    throw new LlmError(`Model request failed: ${errorMessage(error)}`, { retryable: true });
  } finally {
    if (progressTimer !== undefined) clearInterval(progressTimer);
    if (requestId !== undefined) writeSessionsLog(config.dataDir, `Performance: model stream session=${config.logSessionId ?? config.sessionId ?? "none"} status=${signal.aborted ? "cancelled" : outcome} duration_ms=${Math.round(performance.now() - started)} first_byte_after_headers_ms=${firstByteMs ?? "none"} chunks=${chunks} bytes=${bytes} request_id=${requestId}`);
    if (!streamEnded) {
      try {
        await reader.cancel();
      } catch {
        // The stream may already be closed.
      }
    }
  }
}

export function hasVisibleWireContent(content: WireMessage["content"]): boolean {
  if (typeof content === "string") return content.trim().length > 0;
  return content?.some((part) => part.type === "text" ? part.text.trim().length > 0 : part.data.length > 0) ?? false;
}

function chatContentForModel(content: WireMessage["content"]): unknown {
  if (typeof content !== "string") {
    if (!Array.isArray(content)) return null;
    return content.map((part) => chatContentPart(part));
  }
  return content;
}

function chatContentPart(part: WireContentPart): Record<string, unknown> {
  if (part.type === "image") {
    return {
      type: "image_url",
      image_url: { url: `data:${normalizeMimeType(part.mimeType)};base64,${part.data}` },
    };
  }
  if (part.type === "audio") {
    const mime = normalizeAudioMime(part.mimeType);
    if (mime !== "audio/wav" && mime !== "audio/mpeg") {
      throw new LlmError("Chat Completions supports only WAV and MP3 audio attachments.");
    }
    return { type: "input_audio", input_audio: { data: part.data, format: mime === "audio/wav" ? "wav" : "mp3" } };
  }
  if (part.type === "file") {
    const mime = normalizeMimeType(part.mimeType);
    if (mime !== "application/pdf") throw new LlmError("Chat Completions supports only PDF file attachments.");
    return { type: "file", file: { filename: part.filename, file_data: `data:${mime};base64,${part.data}` } };
  }
  return { type: "text", text: part.text };
}

export function normalizeMimeType(mimeType: string): string {
  return mimeType.split(";", 1)[0]!.trim().toLowerCase();
}

function splitMimeSegments(mimeType: string): string[] {
  const segments: string[] = [];
  let current = "";
  let inQuotes = false;
  let escaped = false;
  for (const ch of mimeType) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (inQuotes) {
      if (ch === "\\") {
        current += ch;
        escaped = true;
      } else {
        current += ch;
        if (ch === '"') inQuotes = false;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      current += ch;
    } else if (ch === ";") {
      segments.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  segments.push(current);
  return segments;
}

function unquoteMimeValue(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('"') || !trimmed.endsWith('"') || trimmed.length < 2) {
    return trimmed;
  }
  return trimmed.slice(1, -1).replace(/\\(.)/gu, "$1");
}

function formatFileDataMime(mimeType: string): string {
  const [rawBase, ...params] = splitMimeSegments(mimeType);
  const base = (rawBase ?? "").trim().toLowerCase();
  if (base === "application/pdf") return base;
  for (const param of params) {
    const eq = param.indexOf("=");
    if (eq < 0) continue;
    const key = param.slice(0, eq).trim().toLowerCase();
    if (key !== "charset") continue;
    const value = unquoteMimeValue(param.slice(eq + 1));
    // RFC 2978 mime-charset characters (plus ':' used by aliases like ISO_8859-1:1987).
    if (/^[A-Za-z0-9!#$%&+\-^_`{}~:.]+$/u.test(value)) {
      const encoded = encodeURIComponent(value.toLowerCase()).replace(/%3A/giu, ":");
      return `${base};charset=${encoded}`;
    }
  }
  return base;
}

export function normalizeAudioMime(mimeType: string): string | undefined {
  switch (normalizeMimeType(mimeType)) {
    case "audio/wav":
    case "audio/x-wav": return "audio/wav";
    case "audio/mpeg":
    case "audio/mp3": return "audio/mpeg";
    case "audio/mp4":
    case "audio/x-m4a": return "audio/mp4";
    case "audio/webm": return "audio/webm";
    case "audio/ogg": return "audio/ogg";
    default: return undefined;
  }
}

function buildChatBody(
  config: HarnessConfig,
  messages: WireMessage[],
  tools: ToolDefinition[],
): Record<string, unknown> {
  const model = sentRequestModel(config);
  const profile = providerProfile(config, model);
  const endpoint = providerEndpoint(config.baseUrl);
  const thinkingOverride = config.extraBody?.thinking;
  const deepseekThinkingWithTools = profile.thinking === "deepseek" && tools.length > 0 &&
    (isRecord(thinkingOverride) && typeof thinkingOverride.type === "string"
      ? thinkingOverride.type === "enabled" : config.reasoningEffort !== "off");
  const chatMessages: Array<Record<string, unknown>> = [];
  for (const message of messages) {
    const continuation = message.chatContinuation;
    const replay = message.role === "assistant" && continuation?.endpoint === endpoint && continuation.model === model
      ? continuation : undefined;
    if (message.role === "assistant" && replay === undefined && !message.tool_calls?.length && !hasVisibleWireContent(message.content)) {
      continue;
    }
    const entry: Record<string, unknown> = {
      role: message.role,
      content: Array.isArray(message.content)
        ? chatContentForModel(message.content)
        : message.content,
    };
    if (profile.reasoningField === "reasoning_content" && message.role === "assistant") {
      if (replay?.reasoningContent !== undefined || deepseekThinkingWithTools) {
        entry.reasoning_content = replay?.reasoningContent ?? "";
      }
    }
    if (profile.reasoningField === "reasoning_details" && replay?.reasoningDetails?.length) {
      entry.reasoning_details = replay.reasoningDetails;
    }
    if (profile.thoughtSignatures && replay?.googleThoughtSignature !== undefined) {
      entry.extra_content = { google: { thought_signature: replay.googleThoughtSignature } };
    }
    if (message.tool_calls !== undefined) {
      entry.tool_calls = message.tool_calls.map(({ googleThoughtSignature, ...call }) =>
        profile.thoughtSignatures && replay !== undefined && googleThoughtSignature !== undefined
          ? { ...call, extra_content: { google: { thought_signature: googleThoughtSignature } } }
          : call);
    }
    if (message.tool_call_id !== undefined) entry.tool_call_id = message.tool_call_id;
    chatMessages.push(entry);
  }
  const body: Record<string, unknown> = {
    model: config.model,
    messages: chatMessages,
    stream: true,
  };
  if (tools.length > 0) {
    body.tools = tools;
    body.tool_choice = "auto";
  }
  applyThinkingOptions(body, config, model, profile);
  if (config.maxTokens !== undefined) {
    body[profile.maxTokensField ?? "max_tokens"] = config.maxTokens;
  }
  if (profile.cacheControl) body.cache_control = { type: "ephemeral" };
  if (config.temperature !== undefined) body.temperature = config.temperature;
  if (config.includeStreamUsage !== false) body.stream_options = { include_usage: true };
  applyProviderFields(body, config);
  mergeExtraBody(body, config.extraBody, config);
  return body;
}

async function runChatOnce(
  config: HarnessConfig,
  messages: WireMessage[],
  tools: ToolDefinition[],
  signal: AbortSignal,
  onDelta: (delta: LlmDelta) => void | Promise<void>,
  retryGuard?: RetryGuard,
  trace?: ModelRequestTrace,
): Promise<LlmResult> {
  const idle = createIdleTimeout(config.requestTimeoutMs);
  const timeoutSignal = idle.signal;
  try {
    const response = await openModelResponse(
      config,
      "/chat/completions",
      buildChatBody(config, messages, tools),
      signal,
      idle,
      trace,
    );
    idle.touch();
    const model = sentRequestModel(config);
    const profile = providerProfile(config, model);
    const accumulator: StreamAccumulator = {
      content: "", calls: new Map(), finishReason: null,
      ...(profile.reasoningField || profile.thoughtSignatures
        ? { chatContinuation: { endpoint: providerEndpoint(config.baseUrl), model } } : {}),
    };
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (!contentType.includes("text/event-stream")) {
      try {
        const text = await readResponseTextWithIdleTimeout(
          response,
          signal,
          timeoutSignal,
          config,
          idle,
          MAX_NON_STREAM_BODY_CHARS,
        );
        const payload = parseJsonPayload(text);
        await processChatStreamPayload(payload, accumulator, onDelta, retryGuard, profile);
        return finalizeResult(accumulator);
      } catch (error) {
        if (signal.aborted) throw abortError();
        if (timeoutSignal.aborted) {
          throw new LlmError(`Model request timed out after ${config.requestTimeoutMs} ms.`, {
            retryable: true,
          });
        }
        throw error;
      }
    }
    const doneMarker = await readSse(
      response,
      signal,
      timeoutSignal,
      config,
      async (data) => {
        let payload: unknown;
        try {
          payload = JSON.parse(data);
        } catch (error) {
          throw new LlmError(`Model stream sent invalid JSON: ${errorMessage(error)}`);
        }
        await processChatStreamPayload(payload, accumulator, onDelta, retryGuard, profile);
      },
      idle,
      trace?.id,
    );
    if (accumulator.finishReason === null && !doneMarker) {
      throw new LlmError("Model stream ended before a completion marker was received.", {
        retryable: true,
      });
    }
    return finalizeResult(accumulator);
  } finally {
    idle.dispose();
  }
}

function responsesInputContent(content: WireMessage["content"]): unknown {
  if (content === null) return "";
  if (typeof content === "string") return content;
  return content.map((part) => {
    if (part.type === "image") return { type: "input_image", image_url: `data:${normalizeMimeType(part.mimeType)};base64,${part.data}` };
    if (part.type === "file") return { type: "input_file", filename: part.filename, file_data: `data:${formatFileDataMime(part.mimeType)};base64,${part.data}` };
    if (part.type === "audio") {
      const mime = normalizeAudioMime(part.mimeType);
      if (mime === undefined) throw new LlmError(`Unsupported audio type: ${part.mimeType}.`);
      return { type: "input_audio", audio_url: `data:${mime};base64,${part.data}` };
    }
    return { type: "input_text", text: part.text };
  });
}

function buildResponsesBody(
  config: HarnessConfig,
  messages: WireMessage[],
  tools: ToolDefinition[],
): Record<string, unknown> {
  const systemTexts: string[] = [];
  const input: Array<Record<string, unknown>> = [];
  for (const message of messages) {
    if (message.role === "system") {
      const text = typeof message.content === "string"
        ? message.content
        : responsesInputContent(message.content);
      if (typeof text === "string" && text.length > 0) {
        if (input.length === 0) systemTexts.push(text);
        else input.push({ role: "developer", content: text });
      }
      continue;
    }
    if (message.role === "user") {
      input.push({ role: "user", content: responsesInputContent(message.content) });
      continue;
    }
    if (message.role === "assistant") {
      if (config.replayReasoningItems !== false && Array.isArray(message.reasoning_items)) {
        for (const item of message.reasoning_items) {
          if (isRecord(item)) input.push({ ...item });
        }
      }
      const text =
        typeof message.content === "string"
          ? message.content
          : message.content === null
            ? ""
            : message.content
                .filter((part): part is Extract<WireContentPart, { type: "text" }> => part.type === "text")
                .map((part) => part.text)
                .join("\n");
      if (text.length > 0) input.push({ role: "assistant", content: text });
      for (const call of message.tool_calls ?? []) {
        input.push({
          type: "function_call",
          call_id: call.id,
          name: call.function.name,
          arguments: call.function.arguments,
        });
      }
      continue;
    }
    if (message.role === "tool") {
      const output =
        typeof message.content === "string"
          ? message.content
          : message.content === null
            ? ""
            : message.content
                .filter((part): part is Extract<WireContentPart, { type: "text" }> => part.type === "text")
                .map((part) => part.text)
                .join("\n");
      input.push({
        type: "function_call_output",
        call_id: message.tool_call_id ?? "",
        output,
      });
    }
  }

  const useChaining = shouldUseResponsesChaining(config);
  const body: Record<string, unknown> = {
    model: config.model,
    input,
    stream: true,
    store: useChaining,
  };
  if (
    typeof config.previousResponseId === "string" &&
    config.previousResponseId.length > 0
  ) {
    body.previous_response_id = config.previousResponseId;
  }
  if (systemTexts.length > 0) body.instructions = systemTexts.join("\n\n");
  if (tools.length > 0) {
    body.tools = tools.map((tool) => ({
      type: "function",
      name: tool.function.name,
      description: tool.function.description,
      parameters: tool.function.parameters,
      strict: false,
    }));
    body.tool_choice = "auto";
  }
  const model = sentRequestModel(config);
  applyThinkingOptions(body, config, model, providerProfile(config, model));
  if (config.replayReasoningItems !== false && config.includeEncryptedReasoning === true) {
    body.include = ["reasoning.encrypted_content"];
  }
  if (config.maxTokens !== undefined) body.max_output_tokens = config.maxTokens;
  if (config.temperature !== undefined) body.temperature = config.temperature;
  applyProviderFields(body, config);
  mergeExtraBody(body, config.extraBody, config);
  return body;
}

function responseOutputText(item: Record<string, unknown>): string {
  if (!Array.isArray(item.content)) return "";
  const parts: string[] = [];
  for (const part of item.content) {
    if (!isRecord(part)) continue;
    if ((part.type === "output_text" || part.type === "text") && typeof part.text === "string") {
      parts.push(part.text);
    }
  }
  return parts.join("");
}

function responseOutputHasRefusal(item: Record<string, unknown>): boolean {
  return Array.isArray(item.content) && item.content.some((part) => isRecord(part) && part.type === "refusal");
}

function responseOutputRefusalText(item: Record<string, unknown>): string {
  if (!Array.isArray(item.content)) return "";
  const parts: string[] = [];
  for (const part of item.content) {
    if (!isRecord(part) || part.type !== "refusal") continue;
    if (typeof part.refusal === "string" && part.refusal.length > 0) parts.push(part.refusal);
    else if (typeof part.text === "string" && part.text.length > 0) parts.push(part.text);
  }
  return parts.join("");
}

async function emitRefusalText(
  accumulator: StreamAccumulator,
  text: string,
  onDelta: (delta: LlmDelta) => void | Promise<void>,
  retryGuard?: RetryGuard,
): Promise<void> {
  if (text.length === 0) return;
  if (retryGuard !== undefined) retryGuard.unsafe = true;
  const separator = accumulator.content.length > 0 && !accumulator.refusalEmitted ? "\n\n" : "";
  accumulator.refusalEmitted = true;
  await onDelta({ type: "text", text: `${separator}${text}` });
}

function recordRefusalText(accumulator: StreamAccumulator, text: string, append: boolean): void {
  if (text.length === 0) return;
  if (append) {
    recordAccumulatedChars(accumulator, text.length);
    accumulator.refusal = (accumulator.refusal ?? "") + text;
    return;
  }
  if ((accumulator.refusal ?? "").length === 0) {
    recordAccumulatedChars(accumulator, text.length);
    accumulator.refusal = text;
  }
}

function responseOutputSummary(item: Record<string, unknown>): string {
  if (!Array.isArray(item.summary)) return "";
  const parts: string[] = [];
  for (const part of item.summary) {
    if (isRecord(part) && typeof part.text === "string") parts.push(part.text);
  }
  return parts.join("");
}

function applyCompletedResponsesOutput(
  response: Record<string, unknown>,
  accumulator: StreamAccumulator,
  onDelta: (delta: LlmDelta) => void | Promise<void>,
  options: { emitFinalText: boolean; emitFinalThought: boolean } = {
    emitFinalText: false,
    emitFinalThought: false,
  },
  retryGuard?: RetryGuard,
): Promise<void> {
  return (async () => {
    if (typeof response.model === "string" && response.model.length > 0) accumulator.model = response.model;
    if (isRecord(response.usage)) {
      const usage = parseUsage(response.usage);
      if (usage !== undefined) accumulator.usage = usage;
    }
    if (typeof response.id === "string" && response.id.length > 0) {
      accumulator.responseId = response.id;
    }
    if (Array.isArray(response.output)) {
      accumulator.outputItems = response.output;
    }
    if (isRecord(response.error) && typeof response.error.message === "string") {
      const code = typeof response.error.code === "string" ? response.error.code : undefined;
      const status = readStreamErrorStatus(response.error);
      throw new LlmError(`Model response error: ${response.error.message}`, {
        ...(status === undefined ? {} : { status }),
        ...(code === undefined ? {} : { code }),
        ...(isTransientStreamError(code, response.error.message, status) ? { retryable: true } : {}),
      });
    }
    const output = Array.isArray(response.output) ? response.output : [];
    const messages: string[] = [];
    const refusals: string[] = [];
    const calls: PartialToolCall[] = [];
    const orderedDeltas: LlmDelta[] = [];
    let refused = false;
    for (const rawItem of output) {
      if (!isRecord(rawItem)) continue;
      if (rawItem.type === "message") {
        if (responseOutputHasRefusal(rawItem)) {
          refused = true;
          const refusalText = responseOutputRefusalText(rawItem);
          if (refusalText.length > 0) refusals.push(refusalText);
        }
        const text = responseOutputText(rawItem);
        if (text.length > 0) {
          messages.push(text);
          orderedDeltas.push({ type: "text", text });
        }
      } else if (rawItem.type === "function_call") {
        if (retryGuard !== undefined) retryGuard.unsafe = true;
        const id =
          typeof rawItem.call_id === "string" && rawItem.call_id.length > 0
            ? rawItem.call_id
            : typeof rawItem.id === "string"
              ? rawItem.id
              : "";
        const name = typeof rawItem.name === "string" ? rawItem.name : "";
        const args =
          typeof rawItem.arguments === "string"
            ? rawItem.arguments
            : rawItem.arguments === undefined
              ? ""
              : JSON.stringify(rawItem.arguments);
        calls.push({ id, name, arguments: args });
      } else if (rawItem.type === "reasoning") {
        const summary = responseOutputSummary(rawItem);
        if (summary.length > 0) orderedDeltas.push({ type: "thought", text: summary });
      }
    }
    if (refused && retryGuard !== undefined) retryGuard.unsafe = true;
    const finalRefusal = refusals.join("");
    if (finalRefusal.length > 0) recordRefusalText(accumulator, finalRefusal, false);
    const finalText = messages.join("");
    if (finalText.length > 0) accumulator.content = finalText;
    if (calls.length > MAX_TOOL_CALL_ENTRIES) {
      throw new LlmError(`Model response exceeded the maximum of ${MAX_TOOL_CALL_ENTRIES} tool calls.`);
    }
    if (calls.length > 0) {
      accumulator.calls = new Map(
        calls.map((call, index) => [index, { ...call }] as const),
      );
    }
    for (const delta of orderedDeltas) {
      if (delta.type === "text" && !options.emitFinalText) continue;
      if (delta.type === "thought" && !options.emitFinalThought) continue;
      if (delta.type === "text" && retryGuard !== undefined) retryGuard.unsafe = true;
      await onDelta(delta);
    }
    if (
      options.emitFinalText &&
      !accumulator.refusalEmitted &&
      accumulator.refusal !== undefined &&
      accumulator.refusal.length > 0
    ) {
      await emitRefusalText(accumulator, accumulator.refusal, onDelta, retryGuard);
    }
    if (typeof response.status === "string" && response.status === "incomplete") {
      accumulator.finishReason = "length";
    } else if (refused || accumulator.finishReason === "content_filter") {
      accumulator.finishReason = "content_filter";
    } else if (accumulator.calls.size > 0) {
      accumulator.finishReason = "tool_calls";
    } else {
      accumulator.finishReason = accumulator.finishReason ?? "stop";
    }
  })();
}

async function processResponsesStreamEvent(
  payload: unknown,
  accumulator: StreamAccumulator,
  callsByItemId: Map<string, number>,
  nextCallIndex: { value: number },
  onDelta: (delta: LlmDelta) => void | Promise<void>,
  retryGuard?: RetryGuard,
): Promise<boolean> {
  if (!isRecord(payload)) return false;
  const type = typeof payload.type === "string" ? payload.type : "";
  if (type === "response.output_text.delta") {
    if (typeof payload.delta === "string" && payload.delta.length > 0) {
      if (retryGuard !== undefined) retryGuard.unsafe = true;
      recordAccumulatedChars(accumulator, payload.delta.length);
      accumulator.content += payload.delta;
      await onDelta({ type: "text", text: payload.delta });
    }
    return false;
  }
  if (type === "response.refusal.delta") {
    if (retryGuard !== undefined) retryGuard.unsafe = true;
    accumulator.finishReason = "content_filter";
    if (typeof payload.delta === "string" && payload.delta.length > 0) {
      recordRefusalText(accumulator, payload.delta, true);
      await emitRefusalText(accumulator, payload.delta, onDelta, retryGuard);
    }
    return false;
  }
  if (type === "response.refusal.done") {
    if (retryGuard !== undefined) retryGuard.unsafe = true;
    accumulator.finishReason = "content_filter";
    if (
      typeof payload.refusal === "string" &&
      payload.refusal.length > 0 &&
      (accumulator.refusal ?? "").length === 0
    ) {
      recordRefusalText(accumulator, payload.refusal, false);
      if (!accumulator.refusalEmitted) {
        await emitRefusalText(accumulator, payload.refusal, onDelta, retryGuard);
      }
    }
    return false;
  }
  if (
    type === "response.reasoning_summary_text.delta" ||
    type === "response.reasoning_text.delta"
  ) {
    if (typeof payload.delta === "string" && payload.delta.length > 0) {
      recordAccumulatedChars(accumulator, payload.delta.length);
      await onDelta({ type: "thought", text: payload.delta });
    }
    return false;
  }
  if (type === "response.output_item.added") {
    const item = isRecord(payload.item) ? payload.item : undefined;
    if (item !== undefined && item.type === "function_call") {
      if (retryGuard !== undefined) retryGuard.unsafe = true;
      const outputIndex =
        typeof payload.output_index === "number" ? payload.output_index : nextCallIndex.value++;
      const entry = getOrCreateCallEntry(accumulator, outputIndex);
      const nextId =
        typeof item.call_id === "string"
          ? item.call_id
          : typeof item.id === "string"
            ? item.id
            : "";
      const nextName = typeof item.name === "string" ? item.name : "";
      const nextArgs = typeof item.arguments === "string" ? item.arguments : "";
      if (nextId.length > entry.id.length) recordAccumulatedChars(accumulator, nextId.length - entry.id.length);
      if (nextName.length > entry.name.length) recordAccumulatedChars(accumulator, nextName.length - entry.name.length);
      if (nextArgs.length > entry.arguments.length) recordAccumulatedChars(accumulator, nextArgs.length - entry.arguments.length);
      entry.id = nextId;
      entry.name = nextName;
      entry.arguments = nextArgs;
      registerCallItemId(accumulator, callsByItemId, item.id, outputIndex);
      registerCallItemId(accumulator, callsByItemId, item.call_id, outputIndex);
    }
    return false;
  }
  if (type === "response.function_call_arguments.delta") {
    if (retryGuard !== undefined) retryGuard.unsafe = true;
    const outputIndex =
      typeof payload.item_id === "string" && callsByItemId.has(payload.item_id)
        ? callsByItemId.get(payload.item_id)!
        : typeof payload.output_index === "number"
          ? payload.output_index
          : undefined;
    if (outputIndex !== undefined && typeof payload.delta === "string") {
      recordAccumulatedChars(accumulator, payload.delta.length);
      const entry = getOrCreateCallEntry(accumulator, outputIndex);
      entry.arguments += payload.delta;
    }
    return false;
  }
  if (type === "response.function_call_arguments.done") {
    if (retryGuard !== undefined) retryGuard.unsafe = true;
    const outputIndex =
      typeof payload.item_id === "string" && callsByItemId.has(payload.item_id)
        ? callsByItemId.get(payload.item_id)!
        : typeof payload.output_index === "number"
          ? payload.output_index
          : undefined;
    if (outputIndex !== undefined && typeof payload.arguments === "string") {
      const entry = getOrCreateCallEntry(accumulator, outputIndex);
      if (payload.arguments.length > entry.arguments.length) {
        recordAccumulatedChars(accumulator, payload.arguments.length - entry.arguments.length);
      }
      entry.arguments = payload.arguments;
    }
    return false;
  }
  if (type === "response.output_item.done") {
    const item = isRecord(payload.item) ? payload.item : undefined;
    if (item?.type === "message" && responseOutputHasRefusal(item)) {
      if (retryGuard !== undefined) retryGuard.unsafe = true;
      accumulator.finishReason = "content_filter";
      const refusalText = responseOutputRefusalText(item);
      if (refusalText.length > 0 && (accumulator.refusal ?? "").length === 0) {
        recordRefusalText(accumulator, refusalText, false);
        if (!accumulator.refusalEmitted) {
          await emitRefusalText(accumulator, refusalText, onDelta, retryGuard);
        }
      }
    }
    if (item !== undefined && item.type === "function_call") {
      if (retryGuard !== undefined) retryGuard.unsafe = true;
      const outputIndex =
        typeof payload.output_index === "number"
          ? payload.output_index
          : typeof item.id === "string" && callsByItemId.has(item.id)
            ? callsByItemId.get(item.id)!
            : nextCallIndex.value++;
      const entry = getOrCreateCallEntry(accumulator, outputIndex);
      const nextId =
        typeof item.call_id === "string"
          ? item.call_id
          : entry.id ||
            (typeof item.id === "string" ? item.id : "");
      const nextName = typeof item.name === "string" ? item.name : entry.name;
      const nextArgs = typeof item.arguments === "string" ? item.arguments : entry.arguments;
      if (nextId.length > entry.id.length) {
        recordAccumulatedChars(accumulator, nextId.length - entry.id.length);
      }
      if (nextName.length > entry.name.length) {
        recordAccumulatedChars(accumulator, nextName.length - entry.name.length);
      }
      if (nextArgs.length > entry.arguments.length) {
        recordAccumulatedChars(accumulator, nextArgs.length - entry.arguments.length);
      }
      entry.id = nextId;
      entry.name = nextName;
      entry.arguments = nextArgs;
      registerCallItemId(accumulator, callsByItemId, item.id, outputIndex);
      registerCallItemId(accumulator, callsByItemId, item.call_id, outputIndex);
    }
    return false;
  }
  if (type === "response.completed") {
    if (isRecord(payload.response)) {
      const streamedText = accumulator.content;
      await applyCompletedResponsesOutput(payload.response, accumulator, onDelta, undefined, retryGuard);
      if (accumulator.content.startsWith(streamedText) && accumulator.content.length > streamedText.length) {
        if (retryGuard !== undefined) retryGuard.unsafe = true;
        recordAccumulatedChars(accumulator, accumulator.content.length - streamedText.length);
        await onDelta({ type: "text", text: accumulator.content.slice(streamedText.length) });
      }
    } else {
      accumulator.finishReason = accumulator.finishReason ?? "stop";
    }
    if (
      !accumulator.refusalEmitted &&
      accumulator.refusal !== undefined &&
      accumulator.refusal.length > 0
    ) {
      await emitRefusalText(accumulator, accumulator.refusal, onDelta, retryGuard);
    }
    return true;
  }
  if (type === "response.incomplete") {
    if (isRecord(payload.response)) {
      const streamedText = accumulator.content;
      await applyCompletedResponsesOutput(payload.response, accumulator, onDelta, undefined, retryGuard);
      if (accumulator.content.startsWith(streamedText) && accumulator.content.length > streamedText.length) {
        if (retryGuard !== undefined) retryGuard.unsafe = true;
        recordAccumulatedChars(accumulator, accumulator.content.length - streamedText.length);
        await onDelta({ type: "text", text: accumulator.content.slice(streamedText.length) });
      }
    }
    if (
      !accumulator.refusalEmitted &&
      accumulator.refusal !== undefined &&
      accumulator.refusal.length > 0
    ) {
      await emitRefusalText(accumulator, accumulator.refusal, onDelta, retryGuard);
    }
    accumulator.finishReason = "length";
    return true;
  }
  if (type === "response.failed") {
    const response = isRecord(payload.response) ? payload.response : undefined;
    const error = response !== undefined && isRecord(response.error) ? response.error : undefined;
    const message =
      error !== undefined && typeof error.message === "string"
        ? error.message
        : "Model response failed.";
    const code = error !== undefined && typeof error.code === "string" ? error.code : undefined;
    const status = error !== undefined ? readStreamErrorStatus(error) : undefined;
    throw new LlmError(`Model response error: ${message}`, {
      ...(status === undefined ? {} : { status }),
      ...(code === undefined ? {} : { code }),
      ...(isTransientStreamError(code, message, status) ? { retryable: true } : {}),
    });
  }
  if (type === "error") {
    const error = isRecord(payload.error) ? payload.error : payload;
    const message =
      typeof error.message === "string" ? error.message : "Model stream error.";
    const code =
      typeof error.code === "string"
        ? error.code
        : typeof error.type === "string"
          ? error.type
          : undefined;
    const status = readStreamErrorStatus(error);
    throw new LlmError(`Model stream error: ${message}`, {
      ...(status === undefined ? {} : { status }),
      ...(code === undefined ? {} : { code }),
      ...(isTransientStreamError(code, message, status) ? { retryable: true } : {}),
    });
  }
  return false;
}

async function runResponsesOnce(
  config: HarnessConfig,
  messages: WireMessage[],
  tools: ToolDefinition[],
  signal: AbortSignal,
  onDelta: (delta: LlmDelta) => void | Promise<void>,
  retryGuard?: RetryGuard,
  trace?: ModelRequestTrace,
): Promise<LlmResult> {
  const idle = createIdleTimeout(config.requestTimeoutMs);
  const timeoutSignal = idle.signal;
  try {
    const response = await openModelResponse(
      config,
      "/responses",
      buildResponsesBody(config, messages, tools),
      signal,
      idle,
      trace,
    );
    idle.touch();
    const accumulator: StreamAccumulator = { content: "", calls: new Map(), finishReason: null };
    const callsByItemId = new Map<string, number>();
    const nextCallIndex = { value: 0 };
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (!contentType.includes("text/event-stream")) {
      try {
        const text = await readResponseTextWithIdleTimeout(
          response,
          signal,
          timeoutSignal,
          config,
          idle,
          MAX_NON_STREAM_BODY_CHARS,
        );
        const payload = parseJsonPayload(text);
        const responseObject = isRecord(payload) && isRecord(payload.response) ? payload.response : payload;
        if (!isRecord(responseObject)) throw new LlmError("Model response was not an object.");
        await applyCompletedResponsesOutput(responseObject, accumulator, onDelta, {
          emitFinalText: true,
          emitFinalThought: true,
        }, retryGuard);
        return finalizeResult(accumulator);
      } catch (error) {
        if (signal.aborted) throw abortError();
        if (timeoutSignal.aborted) {
          throw new LlmError(`Model request timed out after ${config.requestTimeoutMs} ms.`, {
            retryable: true,
          });
        }
        throw error;
      }
    }
    const doneMarker = await readSse(
      response,
      signal,
      timeoutSignal,
      config,
      async (data) => {
        let payload: unknown;
        try {
          payload = JSON.parse(data);
        } catch (error) {
          throw new LlmError(`Model stream sent invalid JSON: ${errorMessage(error)}`);
        }
        return await processResponsesStreamEvent(
          payload,
          accumulator,
          callsByItemId,
          nextCallIndex,
          onDelta,
          retryGuard,
        );
      },
      idle,
      trace?.id,
    );
    if (accumulator.finishReason === null && !doneMarker) {
      throw new LlmError("Model stream ended before a completion marker was received.", {
        retryable: true,
      });
    }
    return finalizeResult(accumulator);
  } finally {
    idle.dispose();
  }
}

export async function streamChatCompletion(
  config: HarnessConfig,
  messages: WireMessage[],
  tools: ToolDefinition[],
  signal: AbortSignal,
  onDelta: (delta: LlmDelta) => void | Promise<void>,
): Promise<LlmResult> {
  const requestMessages = modelSupportsImages(config, sentRequestModel(config)) === false
    ? messages.map((message) => Array.isArray(message.content) && message.content.some((part) => part.type === "image")
      ? {
          ...message,
          content: message.content.map((part): WireContentPart => part.type === "image"
            ? { type: "text", text: "[An image was omitted because the selected model does not support image input.]" }
            : part),
        }
      : message)
    : messages;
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

export function sentRequestModel(config: HarnessConfig): string {
  const override = config.extraBody?.model;
  if (typeof override === "string" && override.length > 0) {
    const resolved = templateValue(override, { sessionId: config.sessionId, model: config.model });
    if (typeof resolved === "string" && resolved.length > 0) return resolved;
  }
  return config.model;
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
