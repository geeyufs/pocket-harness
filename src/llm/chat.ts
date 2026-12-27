import { abortError } from "../abort.js";
import type { HarnessConfig } from "../config.js";
import { applyThinkingOptions, providerEndpoint, providerProfile } from "../providerProfile.js";
import type { ToolDefinition, WireContentPart, WireMessage } from "../types.js";
import { LlmError } from "./errors.js";
import { errorMessage, finalizeResult, isRecord, type LlmDelta, type LlmResult, parseJsonPayload, processChatStreamPayload, type RetryGuard, type StreamAccumulator } from "./stream.js";
import { applyProviderFields, mergeExtraBody, type ModelRequestTrace, openModelResponse, sentRequestModel } from "./request.js";
import { createIdleTimeout, MAX_NON_STREAM_BODY_CHARS, readResponseTextWithIdleTimeout, readSse } from "./sse.js";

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

export function formatFileDataMime(mimeType: string): string {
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
  if (profile.cacheControl && config.bareRequest !== true) body.cache_control = { type: "ephemeral" };
  if (config.temperature !== undefined) body.temperature = config.temperature;
  if (config.includeStreamUsage !== false) body.stream_options = { include_usage: true };
  applyProviderFields(body, config);
  mergeExtraBody(body, config.extraBody, config);
  return body;
}

export async function runChatOnce(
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
