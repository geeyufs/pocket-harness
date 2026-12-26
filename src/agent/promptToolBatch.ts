import { isAbortError } from "../abort.js";
import { discoverNestedInstructions, instructionPathKey } from "../prompt.js";
import type { HarnessConfig } from "../config.js";
import type { LlmToolCall } from "../llm.js";
import { MAX_MODEL_OUTPUT_CHARS, parseToolArguments, truncateMiddle } from "../tools.js";
import type { TurnFileRecorder } from "../turnFiles.js";
import type { AgentHost, McpToolBinding, WireMessage } from "../types.js";
import {
  attachmentPart,
  type AgentSession,
  CancelledWithOutputError,
  MAX_PARALLEL_TOOL_CALLS,
  READ_TOOL_CHECKPOINT_WINDOW_MS,
  type ToolAttachment,
  type ToolBatchKind,
  type ToolCallMetadata,
  type ToolCallOutcome,
  toolOutcomeMessage,
} from "./types.js";
import { editPathsOverlap, errorMessage, toolBatchInfo } from "./helpers.js";
import type { AgentRuntime } from "./runtime.js";

export class PromptToolBatchManager {
  constructor(private readonly rt: AgentRuntime) {}

  async executePromptToolBatch(
    session: AgentSession,
    host: AgentHost,
    signal: AbortSignal,
    requestConfig: HarnessConfig,
    stepBindings: readonly McpToolBinding[],
    toolCalls: LlmToolCall[],
    turnFiles: TurnFileRecorder,
    turnSubagents: Set<string>,
  ): Promise<boolean> {
    // Only suppress instructions that are still present in model-visible history.
    // A later access reloads them after compaction removes the original result.
    const seenInstructions = new Set((session.instructionPaths ?? []).map(instructionPathKey));
    for (const message of session.messages) {
      if (message.role !== "tool") continue;
      if (!Array.isArray(message.loadedInstructionPaths)) continue;
      for (const instruction of message.loadedInstructionPaths) {
        if (typeof instruction === "string") seenInstructions.add(instructionPathKey(instruction));
      }
    }
    const collectInstructions = (targets: readonly string[], includeTarget = false): { text: string; paths: string[] } => {
      const sections: string[] = [];
      const paths: string[] = [];
      const candidates: Array<{ path: string; text: string }> = [];
      const pending = new Set(seenInstructions);
      let remaining = 24_000;
      for (const target of targets) {
        for (const item of discoverNestedInstructions(session.workspace, target, true, includeTarget, pending)) {
          const key = instructionPathKey(item.path);
          if (pending.has(key)) continue;
          pending.add(key);
          candidates.push(item);
        }
      }
      for (const item of candidates) {
        const heading = `Instructions from ${item.path}:\n`;
        const available = remaining - heading.length - 2;
        if (item.text.length > available) continue;
        sections.push(`${heading}${item.text}`);
        remaining -= heading.length + item.text.length + 2;
        paths.push(item.path);
        seenInstructions.add(instructionPathKey(item.path));
      }
      // A single oversized instruction cannot fit in any future result; show a
      // bounded prefix rather than repeatedly deferring the same operation.
      if (sections.length === 0 && candidates.length > 0) {
        const item = candidates[0]!;
        const heading = `Instructions from ${item.path}:\n`;
        const note = "\n...(instructions truncated to fit the context budget)";
        const available = Math.max(0, remaining - heading.length - note.length - 2);
        sections.push(`${heading}${item.text.slice(0, available)}${note}`);
        paths.push(item.path);
        seenInstructions.add(instructionPathKey(item.path));
      }
      return { text: sections.join("\n\n"), paths };
    };
    let cancelledDuringTools = false;
    const returnedImages: Array<{ toolName: string; images: ToolAttachment[] }> = [];
    const imageMessage = (entries: Array<{ toolName: string; images: ToolAttachment[] }>): WireMessage | undefined => {
      const allImages = entries.flatMap((entry) => entry.images);
      if (allImages.length === 0) return undefined;
      const names = [...new Set(entries.map((entry) => entry.toolName))].join(", ");
      return { role: "user", origin: "tool", content: [
        { type: "text", text: allImages.some((item) => "type" in item && item.type === "file")
          ? `Attachments returned by tool ${names}` : `Images returned by tool ${names} (${allImages.length} image(s)):` },
        ...allImages.map(attachmentPart),
      ] };
    };
    const enrichedOutcomes = new WeakSet<ToolCallOutcome>();
    const enrichOutcome = (call: LlmToolCall, outcome: ToolCallOutcome) => {
      if (enrichedOutcomes.has(outcome)) return;
      enrichedOutcomes.add(outcome);
      if (!outcome.cancelled && outcome.instructionTargets !== undefined && ["read_file", "list_dir"].includes(call.name)) {
        try {
          const args = parseToolArguments(call.arguments);
          const target = typeof args.path === "string" ? args.path : ".";
          const guidance = collectInstructions([target, ...outcome.instructionTargets]);
          if (guidance.paths.length > 0) {
            const budget = Math.max(0, MAX_MODEL_OUTPUT_CHARS - guidance.text.length - 2);
            outcome.output = `${truncateMiddle(outcome.output, budget)}\n\n${guidance.text}`;
            outcome.loadedInstructionPaths = guidance.paths;
          }
        } catch (error) {
          host.debug?.(`Could not discover nested instructions: ${errorMessage(error)}`);
        }
      }
    };
    // Reserve images as parallel calls finish, before any of them can emit
    // or persist their results, so their combined size obeys the quota.
    const reservedToolImages: ToolAttachment[] = [];
    const batches: Array<{ kind: ToolBatchKind; calls: LlmToolCall[]; editPaths?: Set<string> }> = [];
    for (const call of toolCalls) {
      const info = toolBatchInfo(session, call, stepBindings);
      const previous = batches.at(-1);
      if (
        info.kind === "edit" &&
        previous?.kind === "edit" &&
        previous.editPaths !== undefined &&
        info.editPaths !== undefined &&
        !editPathsOverlap(previous.editPaths, info.editPaths)
      ) {
        previous.calls.push(call);
        for (const target of info.editPaths) previous.editPaths.add(target);
      } else if (
        info.kind !== "sequential" &&
        info.kind !== "edit" &&
        previous?.kind === info.kind
      ) {
        previous.calls.push(call);
      } else {
        batches.push({
          kind: info.kind,
          calls: [call],
          ...(info.editPaths === undefined ? {} : { editPaths: new Set(info.editPaths) }),
        });
      }
    }
    const executeOneToolCall = async (
      call: LlmToolCall,
      callSignal: AbortSignal,
    ): Promise<ToolCallOutcome> => {
      if (callSignal.aborted) {
        return {
          output: "Error: Cancelled by the user before this tool ran.",
          images: [],
          cancelled: true,
        };
      }
      const pendingImages: ToolAttachment[] = [];
      const toolStarted = performance.now();
      let toolOutcome = "returned";
      if (requestConfig.sessionsLog) host.debug?.(`Performance: tool started session=${session.id} tool=${call.name} call=${call.id}`);
      try {
        const toolMetadata: ToolCallMetadata = {
          beforeEdit: (descriptor) => collectInstructions((descriptor.locations ?? []).map((location) => location.path), true),
          turnFiles,
        };
        const output = await this.rt.toolRunner.runToolCall(
          session,
          call,
          host,
          callSignal,
          pendingImages,
          reservedToolImages,
          stepBindings,
          toolMetadata,
        );
        return {
          output,
          images: pendingImages,
          cancelled: false,
          ...(toolMetadata.pausedForPreview ? { pausedForPreview: true } : {}),
          ...(toolMetadata.success ? { instructionTargets: toolMetadata.instructionTargets ?? [] } : {}),
          ...(toolMetadata.loadedInstructionPaths === undefined ? {} : { loadedInstructionPaths: toolMetadata.loadedInstructionPaths }),
          ...(toolMetadata.skillOutputLength === undefined ? {} : { skillOutputLength: toolMetadata.skillOutputLength }),
        };
      } catch (error) {
        toolOutcome = callSignal.aborted || error instanceof CancelledWithOutputError ? "cancelled" : "failed";
        if (error instanceof CancelledWithOutputError) {
          return { output: error.output, images: [], cancelled: true };
        }
        if (callSignal.aborted) {
          const detail =
            isAbortError(error) && error.message.length > 0 && error.message !== "Aborted"
              ? ` ${error.message}`
              : "";
          return {
            output: `Error: The user stopped the turn before a tool result was available.${detail} The tool may have taken effect. Check the current state before retrying.`,
            images: [],
            cancelled: true,
          };
        }
        return {
          output: `Error: ${errorMessage(error)}`,
          images: [],
          cancelled: false,
        };
      } finally {
        if (requestConfig.sessionsLog) host.debug?.(`Performance: tool finished session=${session.id} tool=${call.name} call=${call.id} status=${toolOutcome} duration_ms=${Math.round(performance.now() - toolStarted)}`);
      }
    };

    for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
      const batch = batches[batchIndex]!;
      if (signal.aborted) {
        for (let remainingBatch = batchIndex; remainingBatch < batches.length; remainingBatch++) {
          for (const skipped of batches[remainingBatch]!.calls) {
            session.messages.push({
              role: "tool",
              tool_call_id: skipped.id,
              content: "Error: Cancelled by the user before this tool ran.",
            });
          }
        }
        cancelledDuringTools = true;
        break;
      }

      const batchMessageStart = session.messages.length;
      let outcomes: ToolCallOutcome[];
      if (batch.kind !== "sequential" && batch.calls.length > 1) {
        outcomes = new Array(batch.calls.length);
        const batchController = new AbortController();
        this.rt.turnSubagentsBySignal.set(batchController.signal, turnSubagents);
        const onParentAbort = () => batchController.abort();
        if (signal.aborted) {
          batchController.abort();
        } else {
          signal.addEventListener("abort", onParentAbort, { once: true });
        }
        const savedSlots: number[] = [];
        let readCheckpointTimer: NodeJS.Timeout | undefined;
        let readCheckpointSave: Promise<void> | undefined;
        let readCheckpointFailure: { error: unknown } | undefined;
        let readCheckpointDue: number | undefined;
        let workersFinished = false;
        const scheduleReadCheckpoint = () => {
          if (workersFinished || readCheckpointFailure !== undefined ||
              readCheckpointTimer !== undefined || readCheckpointSave !== undefined ||
              readCheckpointDue === undefined) return;
          readCheckpointTimer = setTimeout(() => {
            readCheckpointTimer = undefined;
            readCheckpointDue = undefined;
            readCheckpointSave = this.rt.core.persistSessionAsync(session, host).catch((error: unknown) => {
              readCheckpointFailure = { error };
              batchController.abort();
            }).finally(() => {
              readCheckpointSave = undefined;
              scheduleReadCheckpoint();
            });
          }, Math.max(0, readCheckpointDue - performance.now()));
        };
        try {
          let nextSlot = 0;
          const workerCount = Math.min(MAX_PARALLEL_TOOL_CALLS, batch.calls.length);
          const workers = Array.from({ length: workerCount }, async () => {
            while (true) {
              const slot = nextSlot++;
              if (slot >= batch.calls.length) return;
              if (batchController.signal.aborted) {
                outcomes[slot] = {
                  output: "Error: Cancelled by the user before this tool ran.",
                  images: [],
                  cancelled: true,
                };
                continue;
              }
              const call = batch.calls[slot]!;
              const outcome = await executeOneToolCall(call, batchController.signal);
              enrichOutcome(call, outcome);
              outcomes[slot] = outcome;
              if (outcome.cancelled) {
                batchController.abort();
              }
              // Checkpoint completed calls even while an earlier call is waiting for approval.
              const nextSaved = savedSlots.findIndex((savedSlot) => savedSlot > slot);
              const offset = nextSaved === -1 ? savedSlots.length : nextSaved;
              savedSlots.splice(offset, 0, slot);
              session.messages.length = batchMessageStart;
              for (const savedSlot of savedSlots) session.messages.push(toolOutcomeMessage(batch.calls[savedSlot]!, outcomes[savedSlot]!));
              const checkpointImages = imageMessage([
                ...returnedImages,
                ...savedSlots.map((savedSlot) => ({ toolName: batch.calls[savedSlot]!.name, images: outcomes[savedSlot]!.images })),
              ]);
              if (checkpointImages !== undefined) session.messages.push(checkpointImages);
              if (batch.kind === "read") {
                readCheckpointDue ??= performance.now() + READ_TOOL_CHECKPOINT_WINDOW_MS;
                scheduleReadCheckpoint();
                continue;
              }
              try {
                await this.rt.core.persistSessionAsync(session, host);
              } catch (error) {
                batchController.abort();
                throw error;
              }
            }
          });
          const settled = await Promise.allSettled(workers);
          // The batch's normal save covers any reads still inside the window.
          workersFinished = true;
          if (readCheckpointTimer !== undefined) clearTimeout(readCheckpointTimer);
          if (readCheckpointSave !== undefined) await readCheckpointSave;
          if (readCheckpointFailure !== undefined) throw readCheckpointFailure.error;
          const failure = settled.find((worker) => worker.status === "rejected");
          if (failure !== undefined) throw failure.reason;
        } finally {
          signal.removeEventListener("abort", onParentAbort);
          this.rt.turnSubagentsBySignal.delete(batchController.signal);
        }
        // Finalize the checkpointed results in call order, including any nested instructions.
        session.messages.length = batchMessageStart;
      } else {
        outcomes = [await executeOneToolCall(batch.calls[0]!, signal)];
      }

      let batchCancelled = false;
      let batchPausedForPreview = false;
      for (let index = 0; index < batch.calls.length; index++) {
        const call = batch.calls[index]!;
        const outcome = outcomes[index]!;
        enrichOutcome(call, outcome);
        session.messages.push(toolOutcomeMessage(call, outcome));
        if (outcome.images.length > 0) {
          returnedImages.push({ toolName: call.name, images: outcome.images });
        }
        if (outcome.cancelled) batchCancelled = true;
        if (outcome.pausedForPreview) batchPausedForPreview = true;
      }

      if (batchCancelled || signal.aborted) {
        for (let remainingBatch = batchIndex + 1; remainingBatch < batches.length; remainingBatch++) {
          for (const skipped of batches[remainingBatch]!.calls) {
            session.messages.push({
              role: "tool",
              tool_call_id: skipped.id,
              content: "Error: Cancelled by the user before this tool ran.",
            });
          }
        }
        cancelledDuringTools = true;
        break;
      }
      if (batchPausedForPreview) {
        for (let remainingBatch = batchIndex + 1; remainingBatch < batches.length; remainingBatch++) {
          for (const skipped of batches[remainingBatch]!.calls) {
            session.messages.push({
              role: "tool",
              tool_call_id: skipped.id,
              content:
                "Deferred: Not executed because an earlier Git command in this turn paused for a consequence preview. Review the preview, confirm or adjust the Git command, and then retry this action if still needed.",
            });
          }
        }
        break;
      }
      if (batchIndex < batches.length - 1) {
        const checkpointImages = imageMessage(returnedImages);
        if (checkpointImages !== undefined) session.messages.push(checkpointImages);
        await this.rt.core.persistSessionAsync(session, host);
        if (checkpointImages !== undefined) session.messages.pop();
      }
    }
    const finalImages = imageMessage(returnedImages);
    if (finalImages !== undefined) session.messages.push(finalImages);
    await this.rt.core.persistSessionAsync(session, host);
    return cancelledDuringTools || signal.aborted;
  }
}
