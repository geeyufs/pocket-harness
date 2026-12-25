import { abortError } from "../abort.js";
import type { HarnessConfig } from "../config.js";
import { writeSessionsLog } from "../debugLog.js";
import { LlmError, MAX_NON_STREAM_BODY_CHARS, MAX_TOOL_CALL_ENTRIES } from "./errors.js";
export { MAX_NON_STREAM_BODY_CHARS, MAX_TOOL_CALL_ENTRIES };
import { errorMessage, isRecord } from "./stream.js";

export const MAX_RETRY_AFTER_MS = 60_000;

const MAX_ERROR_MESSAGE_CHARS = 4_000;

export const MAX_ERROR_BODY_PARSE_CHARS = 256 * 1024;

const MAX_SSE_BUFFER_CHARS = 4 * 1024 * 1024;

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

export function parseHttpErrorBody(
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

export interface IdleTimeout {
  signal: AbortSignal;
  touch(): void;
  pause(): void;
  dispose(): void;
}

export function createIdleTimeout(timeoutMs: number): IdleTimeout {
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

export async function readResponseTextWithIdleTimeout(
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

export async function readSse(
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
