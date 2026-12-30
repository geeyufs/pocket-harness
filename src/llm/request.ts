import { AsyncLocalStorage } from "node:async_hooks";
import * as NodeCrypto from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { abortError } from "../abort.js";
import type { HarnessConfig } from "../config.js";
import { writeSessionsLog, writeTokenLog } from "../debugLog.js";
import { LlmError, RequestBodyLimitError } from "./errors.js";
import { errorMessage, isRecord, parseRetryAfter } from "./stream.js";
import { type IdleTimeout, MAX_ERROR_BODY_PARSE_CHARS, parseHttpErrorBody, readResponseTextWithIdleTimeout } from "./sse.js";

const DEFAULT_SESSION_ID_HEADERS = [
  "CommandCode-Session-Id",
  "x-session-id",
  "x-opencode-session",
];

export function templateValue(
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

const EXTRA_BODY_MAX_OUTPUT_KEYS = [
  "max_output_tokens",
  "max_completion_tokens",
  "max_tokens",
] as const;

export function hasExplicitExtraBodyOutputLimit(
  extraBody: Record<string, unknown> | undefined,
): boolean {
  if (extraBody === undefined) return false;
  for (const key of EXTRA_BODY_MAX_OUTPUT_KEYS) {
    if (Object.hasOwn(extraBody, key) && extraBody[key] !== undefined) {
      return true;
    }
  }
  return false;
}

export function effectiveRequestMaxOutputTokens(
  config: Pick<HarnessConfig, "apiStyle" | "maxTokens" | "extraBody">,
): number | undefined {
  const extra = config.extraBody;
  const keys =
    (config.apiStyle ?? "chat") === "responses"
      ? (["max_output_tokens", "max_completion_tokens", "max_tokens"] as const)
      : (["max_completion_tokens", "max_tokens", "max_output_tokens"] as const);
  if (extra !== undefined) {
    for (const key of keys) {
      const value = extra[key];
      if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
        return Math.floor(value);
      }
    }
  }
  if (
    typeof config.maxTokens === "number" &&
    Number.isFinite(config.maxTokens) &&
    config.maxTokens >= 1
  ) {
    return Math.floor(config.maxTokens);
  }
  return undefined;
}

export function stripExtraBodyOutputLimits(
  extraBody: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (extraBody === undefined) return undefined;
  let hasOutputKey = false;
  for (const key of EXTRA_BODY_MAX_OUTPUT_KEYS) {
    if (Object.hasOwn(extraBody, key)) {
      hasOutputKey = true;
      break;
    }
  }
  if (!hasOutputKey) return extraBody;
  const sanitized = { ...extraBody };
  for (const key of EXTRA_BODY_MAX_OUTPUT_KEYS) delete sanitized[key];
  return sanitized;
}

export function mergeExtraBody(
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

export function applyProviderFields(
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

export interface ModelRequestTrace {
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

export async function openModelResponse(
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
  const serializedBody = JSON.stringify(body);
  const limit = config.maxRequestBytes;
  const requestBytes = limit === undefined ? undefined : Buffer.byteLength(serializedBody, "utf8");
  if (limit !== undefined && requestBytes !== undefined && requestBytes > limit) {
    throw new RequestBodyLimitError(requestBytes, limit);
  }
  if (trace !== undefined) logRequestFingerprints(config, path, body, trace.id);
  let response: Response;
  try {
    const init: RequestInit = {
      method: "POST",
      headers: modelHeaders(config),
      body: serializedBody,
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
    const rejectedRequestBytes = response.status === 413
      ? requestBytes ?? Buffer.byteLength(serializedBody, "utf8")
      : undefined;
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
        { status: response.status, retryable: response.status !== 413, requestBytes: rejectedRequestBytes },
      );
    }
    const { message, code, classificationText } = parseHttpErrorBody(text, response.status);
    const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
    throw new LlmError(message, {
      status: response.status,
      requestBytes: rejectedRequestBytes,
      ...(code === undefined ? {} : { code }),
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      ...(classificationText === undefined ? {} : { classificationText }),
    });
  }
  return response;
}

export function sentRequestModel(config: HarnessConfig): string {
  const override = config.extraBody?.model;
  if (typeof override === "string" && override.length > 0) {
    const resolved = templateValue(override, { sessionId: config.sessionId, model: config.model });
    if (typeof resolved === "string" && resolved.length > 0) return resolved;
  }
  return config.model;
}
