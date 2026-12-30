import { abortError, isAbortError, throwIfAborted } from "../abort.js";
import { sentRequestModel, type LlmToolCall } from "../llm.js";
import { modelSupportsAudio, modelSupportsImages, modelSupportsPdf } from "../providerProfile.js";
import { SessionAttachmentLimitError } from "../sessionStore.js";
import { MAX_MODEL_OUTPUT_CHARS, parseAskUserArgs, truncateMiddle } from "../tools.js";
import type { AgentHost, ElicitationRequest, McpToolBinding, PermissionOutcome, PermissionRequest, PlanItem, WireContentPart } from "../types.js";
import { errorMessage, isPlainRecord, textUpdate } from "./helpers.js";
import { type AgentSession, attachmentPart, CancelledWithOutputError, TOOL_ATTACHMENT_QUOTA_OMISSION, TOOL_IMAGE_QUOTA_OMISSION, type ToolAttachment } from "./types.js";
import type { AgentRuntime } from "./runtime.js";

const MAX_MCP_APPROVAL_ARGS_CHARS = 2_000;
const MAX_MCP_APPROVAL_VALUE_CHARS = 120;
const MAX_MCP_APPROVAL_FINAL_CHARS = 4_000;

function compactApprovalValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    const clean = value.replace(/\s+/gu, " ").trim();
    if (clean.length <= MAX_MCP_APPROVAL_VALUE_CHARS) return clean;
    const omitted = clean.length - MAX_MCP_APPROVAL_VALUE_CHARS;
    return `${clean.slice(0, MAX_MCP_APPROVAL_VALUE_CHARS)}...(+${omitted} chars)`;
  }
  if (depth >= 4) return "[nested]";
  if (Array.isArray(value)) {
    const shown = value.slice(0, 8).map((item) => compactApprovalValue(item, depth + 1));
    if (value.length > 8) shown.push(`...(+${value.length - 8} items)`);
    return shown;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = compactApprovalValue(entry, depth + 1);
    }
    return out;
  }
  return value;
}

function formatMcpApprovalTitle(binding: McpToolBinding, args: Record<string, unknown>): string {
  const target = `${binding.serverName}/${binding.mcpName}`;
  if (Object.keys(args).length === 0) return target;
  let serialized: string;
  try {
    serialized = JSON.stringify(args);
  } catch {
    serialized = String(args);
  }
  let compact = serialized.replace(/\s+/gu, " ").trim();
  if (compact.length === 0) return target;
  if (compact.length > MAX_MCP_APPROVAL_ARGS_CHARS) {
    try {
      compact = JSON.stringify(compactApprovalValue(args)).replace(/\s+/gu, " ").trim();
    } catch {
      // Fall back to direct bounding below.
    }
  }
  const shown =
    compact.length <= MAX_MCP_APPROVAL_FINAL_CHARS
      ? compact
      : `${compact.slice(0, MAX_MCP_APPROVAL_FINAL_CHARS - 16)}... (truncated)`;
  return `${target} ${shown}`;
}

export class ToolPermissionsManager {
  constructor(private readonly rt: AgentRuntime) {}

  async requestToolPermission(
    request: PermissionRequest,
    host: AgentHost,
    signal: AbortSignal,
    options?: { suppressCancelUpdate?: () => boolean },
  ): Promise<string | undefined> {
    let outcome: PermissionOutcome;
    try {
      outcome = await host.requestPermission(request, signal);
    } catch (error) {
      if (signal.aborted) {
        if (!options?.suppressCancelUpdate?.()) {
          await host.emit({
            type: "tool_call_update",
            toolCallId: request.toolCallId,
            status: "failed",
            content: textUpdate("Cancelled."),
          });
        }
        throw abortError();
      }
      const message = `Permission request failed: ${errorMessage(error)}`;
      await host.emit({
        type: "tool_call_update",
        toolCallId: request.toolCallId,
        status: "failed",
        content: textUpdate(`Error: ${message}`),
      });
      return `Error: ${message}`;
    }
    if (outcome === "cancelled" || signal.aborted) {
      if (!options?.suppressCancelUpdate?.()) {
        await host.emit({
          type: "tool_call_update",
          toolCallId: request.toolCallId,
          status: "failed",
          content: textUpdate("Permission request cancelled."),
        });
      }
      throw new CancelledWithOutputError("Error: Cancelled by the user before this tool ran.");
    }
    if (outcome !== "allow") {
      await host.emit({
        type: "tool_call_update",
        toolCallId: request.toolCallId,
        status: "failed",
        content: textUpdate("Permission denied by the user."),
      });
      return "Error: Permission denied by the user. Do not retry this exact action unless the user changes their mind; choose another approach or explain what is blocked.";
    }
    return undefined;
  }

  async reserveSessionImages(
    session: AgentSession,
    reservedImages: ToolAttachment[],
    candidates: readonly ToolAttachment[],
  ): Promise<{ acceptedData: Set<string>; omitted: boolean }> {
    const previous = session.imageReserveChain ?? Promise.resolve();
    const run = previous.then(async () => {
      const unique = [...new Map(candidates.map((image) => [image.data, image])).values()];
      const toParts = (images: readonly ToolAttachment[]): WireContentPart[] => images.map(attachmentPart);
      const accepted: ToolAttachment[] = [];
      if (unique.length > 0) {
        try {
          await this.rt.store.assertAttachmentCapacityAsync(session.id, session, toParts([...reservedImages, ...unique]));
          accepted.push(...unique);
        } catch (error) {
          if (!(error instanceof SessionAttachmentLimitError)) throw error;
          for (const image of unique) {
            try {
              await this.rt.store.assertAttachmentCapacityAsync(session.id, session, toParts([...reservedImages, ...accepted, image]));
              accepted.push(image);
            } catch (candidateError) {
              if (!(candidateError instanceof SessionAttachmentLimitError)) throw candidateError;
            }
          }
        }
      }
      reservedImages.push(...accepted);
      return { acceptedData: new Set(accepted.map((image) => image.data)), omitted: accepted.length < unique.length };
    });
    const settled = run.then(() => undefined, () => undefined);
    session.imageReserveChain = settled;
    void settled.finally(() => {
      if (session.imageReserveChain === settled) session.imageReserveChain = undefined;
    });
    return await run;
  }

  async runMcpToolCall(
    session: AgentSession,
    call: LlmToolCall,
    args: Record<string, unknown>,
    binding: McpToolBinding,
    host: AgentHost,
    signal: AbortSignal,
    pendingImages: ToolAttachment[],
    reservedImages: ToolAttachment[],
  ): Promise<string> {
    await host.emit({
      type: "tool_call",
      toolCallId: call.id,
      name: binding.mcpName,
      title: binding.title,
      kind: binding.kind,
      rawInput: args,
    });
    const permissionRequest: PermissionRequest = {
      toolCallId: call.id,
      name: binding.mcpName,
      title: formatMcpApprovalTitle(binding, args),
      kind: binding.kind,
      rawInput: args,
    };
    let explicitlyApproved = false;
    if (binding.requiresPermission === true && session.fullAccess !== true) {
      const denied = await this.requestToolPermission(
        permissionRequest,
        host,
        signal,
      );
      if (denied !== undefined) return denied;
      explicitlyApproved = true;
    }
    await host.emit({
      type: "tool_call_update",
      toolCallId: call.id,
      status: "in_progress",
    });
    if (binding.requiresPermission === true && !explicitlyApproved && session.fullAccess !== true) {
      const denied = await this.requestToolPermission(permissionRequest, host, signal);
      if (denied !== undefined) return denied;
    }
    try {
      throwIfAborted(signal);
      const elicit =
        host.elicit === undefined
          ? undefined
          : (request: Parameters<NonNullable<AgentHost["elicit"]>>[0], elicitSignal: AbortSignal) =>
              host.elicit!(request, elicitSignal, call.id);
      const outcome = await binding.call(
        args,
        signal,
        elicit,
        host.mcpSessionId === undefined ? undefined : { sessionId: host.mcpSessionId, toolCallId: call.id },
        session.id,
      );
      throwIfAborted(signal);
      const requestConfig = this.rt.context.sessionConfig(session);
      const activeModel = sentRequestModel(requestConfig);
      const apiStyle = requestConfig.apiStyle ?? "chat";
      const canImage = modelSupportsImages(requestConfig, activeModel) !== false;
      const canPdf = modelSupportsPdf(requestConfig, activeModel) !== false;
      const canAudio = modelSupportsAudio(requestConfig, activeModel) !== false;
      const capabilityNotes: string[] = [];
      const eligibleImages = canImage ? (outcome.images ?? []) : [];
      if (!canImage && (outcome.images?.length ?? 0) > 0) {
        capabilityNotes.push(
          `[Images from this tool were omitted because model "${activeModel}" does not support image input.]`,
        );
      }
      const eligibleAttachments: Array<Extract<WireContentPart, { type: "audio" | "file" }>> = [];
      for (const att of outcome.attachments ?? []) {
        if (att.type === "file") {
          const mime = att.mimeType.split(";", 1)[0]!.trim().toLowerCase();
          if (mime === "application/pdf" && !canPdf) {
            capabilityNotes.push(
              `[PDF attachment "${att.filename}" was omitted because model "${activeModel}" does not support PDF input.]`,
            );
            continue;
          }
          if (apiStyle === "chat" && mime !== "application/pdf") {
            capabilityNotes.push(
              `[File attachment "${att.filename}" (${att.mimeType}) was omitted because Chat Completions only supports PDF file attachments.]`,
            );
            continue;
          }
          eligibleAttachments.push(att);
        } else if (att.type === "audio") {
          if (!canAudio) {
            capabilityNotes.push(
              `[Audio attachment (${att.mimeType}) was omitted because model "${activeModel}" does not support audio input.]`,
            );
            continue;
          }
          if (apiStyle === "chat" && att.mimeType !== "audio/wav" && att.mimeType !== "audio/mpeg") {
            capabilityNotes.push(
              `[Audio attachment (${att.mimeType}) was omitted because Chat Completions only supports WAV and MP3 audio.]`,
            );
            continue;
          }
          eligibleAttachments.push(att);
        }
      }
      const candidates: ToolAttachment[] = [...eligibleImages, ...eligibleAttachments];
      for (const block of outcome.acpContent ?? []) {
        if (block.type === "content" && block.content.type === "image") candidates.push(block.content);
      }
      const { acceptedData, omitted } = await this.reserveSessionImages(session, reservedImages, candidates);
      const acceptedImages = eligibleImages.filter((image) => acceptedData.has(image.data));
      const acceptedAttachments = eligibleAttachments.filter((att) => acceptedData.has(att.data));
      if (acceptedImages.length > 0) pendingImages.push(...acceptedImages);
      if (acceptedAttachments.length > 0) pendingImages.push(...acceptedAttachments);
      const omittedAttachment = acceptedAttachments.length < eligibleAttachments.length;
      const quotaNote = omitted
        ? omittedAttachment
          ? TOOL_ATTACHMENT_QUOTA_OMISSION
          : TOOL_IMAGE_QUOTA_OMISSION
        : undefined;
      const extraNotes = [...capabilityNotes, ...(quotaNote === undefined ? [] : [quotaNote])];
      const output = extraNotes.length > 0
        ? truncateMiddle(`${outcome.text}\n${extraNotes.join("\n")}`, MAX_MODEL_OUTPUT_CHARS)
        : outcome.text;
      const content = outcome.acpContent?.filter((block) =>
        block.type !== "content" || block.content.type !== "image" || acceptedData.has(block.content.data));
      if (extraNotes.length > 0 && content !== undefined) {
        for (const note of extraNotes) content.push({ type: "content", content: { type: "text", text: note } });
      }
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status: outcome.isError ? "failed" : "completed",
        content: content ?? textUpdate(output),
        rawOutput: outcome.rawOutput ?? { output },
      });
      return outcome.isError && !output.startsWith("Error:")
        ? `Error: ${output}`
        : output;
    } catch (error) {
      if (signal.aborted) {
        const detailedAbort =
          isAbortError(error) && error.message.length > 0 && error.message !== "Aborted";
        await host.emit({
          type: "tool_call_update",
          toolCallId: call.id,
          status: "failed",
          content: textUpdate(detailedAbort ? `Cancelled. ${error.message}` : "Cancelled."),
        });
        throw abortError(detailedAbort ? error.message : "Aborted");
      }
      const message = errorMessage(error);
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status: "failed",
        content: textUpdate(`Error: ${message}`),
      });
      return `Error: ${message}`;
    }
  }

  async runTodoToolCall(
    session: AgentSession,
    call: LlmToolCall,
    args: Record<string, unknown>,
    host: AgentHost,
  ): Promise<{ output: string; status: "completed" | "failed"; rawOutput?: unknown }> {
    const rawTodos = Array.isArray(args.todos) ? args.todos : [];
    const todos: PlanItem[] = rawTodos.map((entry) => {
      const record = isPlainRecord(entry) ? entry : {};
      const status = record.status === "in_progress" || record.status === "completed" ? record.status : "pending";
      const priority = record.priority === "high" || record.priority === "low" ? record.priority : "medium";
      return {
        content: typeof record.content === "string" ? record.content.trim() : "",
        status,
        priority,
      };
    });
    session.todos = todos;
    await host.emit({
      type: "tool_call_update",
      toolCallId: call.id,
      status: "in_progress",
    });
    await host.emit({ type: "plan_update", todos });
    const output = `Updated todo list with ${todos.length} item(s).`;
    await this.rt.core.persistSessionAsync(session, host);
    return { output, status: "completed", rawOutput: { todos } };
  }

  async runAskUserToolCall(
    call: LlmToolCall,
    args: Record<string, unknown>,
    host: AgentHost,
    signal: AbortSignal,
  ): Promise<{ output: string; status: "completed" | "failed"; rawOutput?: unknown }> {
    const input = parseAskUserArgs(args);
    const request: ElicitationRequest =
      input.choices === undefined
        ? {
            mode: "form",
            message: input.question,
            requestedSchema: {
              type: "object",
              properties: {
                answer: { type: "string", title: "Answer" },
              },
              required: ["answer"],
            },
          }
        : {
            mode: "form",
            message: input.question,
            requestedSchema: {
              type: "object",
              properties: {
                answer: {
                  type: "string",
                  title: "Answer",
                  oneOf: input.choices.map((choice) => ({ const: choice, title: choice })),
                },
                answer_other: {
                  type: "string",
                  title: "Other",
                  description: "Type a custom answer.",
                },
              },
            },
          };
    await host.emit({
      type: "tool_call_update",
      toolCallId: call.id,
      status: "in_progress",
    });
    if (host.elicit === undefined) {
      const message = "Interactive questions are not available in this client.";
      return { output: `Error: ${message}`, status: "failed" };
    }
    try {
      throwIfAborted(signal);
      const outcome = await host.elicit(request, signal, call.id);
      throwIfAborted(signal);
      if (outcome.action === "accept") {
        const rawOther =
          input.choices === undefined ? undefined : outcome.content?.answer_other;
        const rawAnswer = outcome.content?.answer;
        const resolvedAnswer =
          typeof rawOther === "string" && rawOther.trim().length > 0
            ? rawOther
            : typeof rawAnswer === "string" && rawAnswer.trim().length > 0
              ? rawAnswer
              : rawAnswer !== undefined && rawAnswer !== null && typeof rawAnswer !== "string"
                ? rawAnswer
                : rawOther !== undefined && rawOther !== null && typeof rawOther !== "string"
                  ? rawOther
                  : undefined;
        let output: string;
        if (typeof resolvedAnswer === "string") {
          output = `User answered: ${resolvedAnswer}`;
        } else if (resolvedAnswer !== undefined) {
          output = `User answered: ${String(resolvedAnswer)}`;
        } else {
          output = "The user accepted the question but did not provide an answer.";
        }
        return {
          output,
          status: "completed",
          rawOutput: {
            action: outcome.action,
            ...(outcome.content === undefined ? {} : { content: outcome.content }),
          },
        };
      }
      const declined = outcome.action === "decline";
      const message = declined
        ? "The user declined to answer the question."
        : "The user cancelled the question.";
      const output = `Error: ${message}`;
      return {
        output,
        status: "failed",
        rawOutput: {
          action: outcome.action,
          ...(outcome.content === undefined ? {} : { content: outcome.content }),
        },
      };
    } catch (error) {
      if (signal.aborted) {
        const detailedAbort =
          isAbortError(error) && error.message.length > 0 && error.message !== "Aborted";
        await host.emit({
          type: "tool_call_update",
          toolCallId: call.id,
          status: "failed",
          content: textUpdate(detailedAbort ? `Cancelled. ${error.message}` : "Cancelled."),
        });
        throw abortError(detailedAbort ? error.message : "Aborted");
      }
      const message = errorMessage(error);
      return { output: `Error: ${message}`, status: "failed" };
    }
  }
}
