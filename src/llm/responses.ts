import { abortError } from "../abort.js";
import { shouldUseResponsesChaining, type HarnessConfig } from "../config.js";
import { applyThinkingOptions, providerProfile } from "../providerProfile.js";
import type { ToolDefinition, WireContentPart, WireMessage } from "../types.js";
import { LlmError } from "./errors.js";
import { errorMessage, finalizeResult, getOrCreateCallEntry, isRecord, isTransientStreamError, type LlmDelta, type LlmResult, parseJsonPayload, parseUsage, type PartialToolCall, readStreamErrorStatus, recordAccumulatedChars, registerCallItemId, type RetryGuard, type StreamAccumulator } from "./stream.js";
import { applyProviderFields, mergeExtraBody, type ModelRequestTrace, openModelResponse, sentRequestModel } from "./request.js";
import { createIdleTimeout, MAX_NON_STREAM_BODY_CHARS, MAX_TOOL_CALL_ENTRIES, readResponseTextWithIdleTimeout, readSse } from "./sse.js";
import { formatFileDataMime, normalizeAudioMime, normalizeMimeType } from "./chat.js";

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

function incompleteResponsesFinishReason(response: Record<string, unknown> | undefined, finishReason: string | null): string {
  const details = response?.incomplete_details;
  const reason = isRecord(details) ? details.reason : undefined;
  if (reason === "max_output_tokens") return "length";
  if (reason === "content_filter" || finishReason === "content_filter") return "content_filter";
  // Some compatible providers signal truncation with only an incomplete event.
  if (reason === undefined || reason === null) return "length";
  throw new LlmError("The provider ended the response with an unrecognized incomplete reason.", {
    code: "response_incomplete",
  });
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
    if (response.status === "incomplete") {
      accumulator.finishReason = incompleteResponsesFinishReason(response, refused ? "content_filter" : accumulator.finishReason);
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
    const response = isRecord(payload.response) ? payload.response : undefined;
    if (response !== undefined) {
      const streamedText = accumulator.content;
      await applyCompletedResponsesOutput(response, accumulator, onDelta, undefined, retryGuard);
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
    if (response?.status !== "incomplete") {
      accumulator.finishReason = incompleteResponsesFinishReason(response, accumulator.finishReason);
    }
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

export async function runResponsesOnce(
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
