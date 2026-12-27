import { abortError } from "../abort.js";
import type { LlmToolCall } from "../llm.js";
import { registerProjectWork } from "../recycleBin/activity.js";
import type { AgentEvent, AgentHost } from "../types.js";
import { errorMessage, textUpdate } from "./helpers.js";
import { type AgentSession, CancelledWithOutputError, type ManagedSubagent, type SubagentRunStatus, TOOL_IMAGE_QUOTA_OMISSION, type ToolAttachment } from "./types.js";
import type { AgentRuntime } from "./runtime.js";
import { setRecycleBinParent } from "./recycleBinFlow.js";

export class SubagentExecManager {
  constructor(private readonly rt: AgentRuntime) {}

  async executeSubagentTurn(
    session: AgentSession,
    entry: ManagedSubagent,
    promptText: string,
    call: LlmToolCall,
    host: AgentHost,
    signal: AbortSignal,
    reservedImages: ToolAttachment[],
    options: { background: boolean; isFollowUp: boolean },
  ): Promise<{ output: string; status: "completed" | "failed"; rawOutput?: unknown }> {
    const child = entry.session;
    setRecycleBinParent(child, session);
    const runController = new AbortController();
    const onParentAbort = () => runController.abort();
    if (!options.background) {
      if (signal.aborted) runController.abort();
      else signal.addEventListener("abort", onParentAbort, { once: true });
    }

    entry.runId += 1;
    const runId = entry.runId;
    const runTranscriptStart = child.transcript.length;
    let resolveRunDone!: () => void;
    const runDone = new Promise<void>((resolve) => {
      resolveRunDone = resolve;
    });
    const prevEntryState = options.isFollowUp
      ? {
          status: entry.status,
          background: entry.background,
          stopReason: entry.stopReason,
          error: entry.error,
          result: entry.result,
          unread: entry.unread,
          finishedAt: entry.finishedAt,
          turnCount: entry.turnCount,
        }
      : undefined;
    entry.status = "running";
    entry.background = options.background;
    entry.cancelRequested = false;
    entry.unread = false;
    entry.reloadedFromRunning = false;
    entry.stepCount = 0;
    entry.runTranscriptStart = runTranscriptStart;
    entry.activeTool = undefined;
    entry.lastTool = undefined;
    entry.finishedAt = undefined;
    entry.stopReason = undefined;
    entry.error = undefined;
    entry.result = undefined;
    entry.turnCount += 1;
    entry.controller = runController;
    entry.runPromise = runDone;
    this.rt.runningSubagentIds.set(child.id, runDone);
    this.rt.turnSubagentsBySignal.get(signal)?.add(child.id);
    child.isBackgroundSubagent = options.background === true;
    child.waitForTurnWork = session.waitForTurnWork === true;
    if (session.workspace.t3AttachmentsDir !== undefined) child.workspace.t3AttachmentsDir = session.workspace.t3AttachmentsDir;
    (session.activeSubagents ??= new Set()).add(child);
    await this.rt.subagentState.persistSubagentState(session, entry);
    if (
      signal.aborted ||
      Boolean(session.deleted) ||
      Boolean(session.backgroundWorkCancelled) ||
      Boolean(child.deleted) ||
      runController.signal.aborted
    ) {
      if (!options.background) signal.removeEventListener("abort", onParentAbort);
      if (entry.runId === runId) {
        entry.controller = undefined;
        if (prevEntryState !== undefined) {
          entry.status = prevEntryState.status;
          entry.background = prevEntryState.background;
          entry.stopReason = prevEntryState.stopReason;
          entry.error = prevEntryState.error;
          entry.result = prevEntryState.result;
          entry.unread = prevEntryState.unread;
          entry.finishedAt = prevEntryState.finishedAt;
          entry.turnCount = prevEntryState.turnCount;
        } else {
          entry.turnCount = Math.max(0, entry.turnCount - 1);
          entry.status = "cancelled";
          entry.stopReason = "cancelled";
          entry.finishedAt = new Date().toISOString();
        }
        session.activeSubagents?.delete(child);
        await this.rt.subagentState.persistSubagentState(session, entry);
        if (entry.runId === runId) {
          if (entry.runPromise === runDone) entry.runPromise = undefined;
          if (this.rt.runningSubagentIds.get(child.id) === runDone) {
            this.rt.runningSubagentIds.delete(child.id);
          }
          this.rt.subagentState.resolveSubagentWaiters(entry);
        }
      }
      resolveRunDone();
      if (signal.aborted) throw abortError();
      return { output: "Error: Subagent was cancelled.", status: "failed" };
    }

    let exposedChild: Awaited<ReturnType<NonNullable<AgentHost["startSubagent"]>>> | undefined;
    let childFinished = false;
    const safeHostEmit = async (event: AgentEvent): Promise<void> => {
      if (session.deleted === true || session.backgroundWorkCancelled === true || child.deleted === true) return;
      try {
        await host.emit(event);
      } catch {
        if (!options.background) throw new Error("Failed to emit subagent event.");
      }
    };

    try {
      exposedChild = await host.startSubagent?.({
        sessionId: child.id,
        title: child.title ?? entry.title,
        prompt: promptText,
      });
    } catch (error) {
      if (!options.background) signal.removeEventListener("abort", onParentAbort);
      if (entry.runId === runId) {
        entry.controller = undefined;
        if (entry.runPromise === runDone) entry.runPromise = undefined;
        if (this.rt.runningSubagentIds.get(child.id) === runDone) {
          this.rt.runningSubagentIds.delete(child.id);
        }
        entry.status = "failed";
        entry.stopReason = "error";
        entry.error = errorMessage(error);
        entry.finishedAt = new Date().toISOString();
        session.activeSubagents?.delete(child);
        await this.rt.subagentState.persistSubagentState(session, entry);
        this.rt.subagentState.resolveSubagentWaiters(entry);
      }
      resolveRunDone();
      return { output: `Error: Subagent failed: ${entry.error}`, status: "failed" };
    }

    const subagentLabel = `[subagent: ${child.title ?? entry.title}] `;
    const forwardingHost: AgentHost =
      exposedChild?.host !== undefined
        ? {
            ...exposedChild.host,
            emit: async (event) => {
              if (session.deleted === true || session.backgroundWorkCancelled === true || child.deleted === true) return;
              try {
                await exposedChild!.host.emit(
                  options.background && event.type === "token_usage"
                    ? { ...event, background: true }
                    : event,
                );
              } catch {
                if (!options.background) throw new Error("Failed to emit subagent event.");
              }
            },
          }
        : {
            emit: async (event) => {
              if (event.type === "tool_call") {
                const title = event.title.startsWith(subagentLabel)
                  ? event.title
                  : `${subagentLabel}${event.title}`;
                await safeHostEmit({ ...event, title });
              } else if (event.type === "tool_call_update") {
                await safeHostEmit(event);
              }
            },
            requestPermission: (request, permissionSignal) =>
              host.requestPermission(request, permissionSignal),
            ...(host.elicit === undefined
              ? {}
              : {
                  elicit: (request, elicitSignal, toolCallId) =>
                    host.elicit!(request, elicitSignal, toolCallId),
                }),
            ...(host.debug === undefined ? {} : { debug: (message) => host.debug!(message) }),
          };

    const imageBudget = options.background ? [] : reservedImages;
    const childHost: AgentHost = {
      ...forwardingHost,
      emit: async (event) => {
        if (entry.runId === runId) {
          if (event.type === "tool_call") {
            entry.stepCount += 1;
            const cleanTitle = event.title.startsWith(subagentLabel)
              ? event.title.slice(subagentLabel.length)
              : event.title;
            entry.activeTool = cleanTitle;
            entry.lastTool = cleanTitle;
          } else if (
            event.type === "tool_call_update" &&
            (event.status === "completed" || event.status === "failed")
          ) {
            entry.activeTool = undefined;
          }
        }
        if (event.type !== "tool_call_update" || event.content === undefined) {
          await forwardingHost.emit(event);
          return;
        }
        const candidates = event.content.flatMap((block) =>
          block.type === "content" && block.content.type === "image" ? [block.content] : [],
        );
        const { acceptedData, omitted } = await this.rt.toolPermissions.reserveSessionImages(session, imageBudget, candidates);
        if (!omitted) {
          await forwardingHost.emit(event);
          return;
        }
        const content = event.content.filter(
          (block) =>
            block.type !== "content" ||
            block.content.type !== "image" ||
            acceptedData.has(block.content.data),
        );
        content.push({ type: "content", content: { type: "text", text: TOOL_IMAGE_QUOTA_OMISSION } });
        await forwardingHost.emit({ ...event, content });
      },
    };

    let run!: Promise<void>;
    run = (async () => {
      let release: (() => void) | undefined;
      try {
        release = await registerProjectWork([...session.workspace.roots, ...child.workspace.roots], runController.signal);
        const stop = await this.rt.promptRunner.prompt(child, { text: promptText }, childHost, runController.signal);
        if (
          exposedChild !== undefined &&
          !childFinished &&
          session.deleted !== true &&
          session.backgroundWorkCancelled !== true &&
          child.deleted !== true
        ) {
          childFinished = true;
          try {
            await exposedChild.finish(stop);
          } catch {
            // Ignore late ACP notification failures after session close/disconnect.
          }
        }
        if (entry.runId !== runId) return;
        const latestText = this.rt.subagentState.lastSubagentAssistantText(child, runTranscriptStart);
        if (entry.cancelRequested || runController.signal.aborted || stop === "cancelled") {
          entry.status = "cancelled";
          entry.stopReason = "cancelled";
          if (latestText !== undefined) entry.result = latestText;
        } else {
          entry.status = "completed";
          entry.stopReason = stop;
          entry.result = latestText ?? "(subagent returned no final text)";
        }
        entry.activeTool = undefined;
        entry.unread = options.background && !entry.cancelRequested;
        entry.finishedAt = new Date().toISOString();
        await this.rt.subagentState.persistSubagentState(session, entry);
        if (
          options.background &&
          session.deleted !== true &&
          session.backgroundWorkCancelled !== true
        ) {
          try {
            await this.rt.core.persistSessionAsync(session);
          } catch {
            // Best-effort parent persistence for background ACP transcript updates.
          }
        }
      } catch (error) {
        if (
          exposedChild !== undefined &&
          !childFinished &&
          session.deleted !== true &&
          session.backgroundWorkCancelled !== true &&
          child.deleted !== true
        ) {
          childFinished = true;
          try {
            await exposedChild.finish(runController.signal.aborted ? "cancelled" : "error");
          } catch {
            // Ignore late ACP notification failures.
          }
        }
        if (entry.runId !== runId) return;
        const latestText = this.rt.subagentState.lastSubagentAssistantText(child, runTranscriptStart);
        if (latestText !== undefined) entry.result = latestText;
        if (entry.cancelRequested || runController.signal.aborted) {
          entry.status = "cancelled";
          entry.stopReason = "cancelled";
        } else {
          entry.status = "failed";
          entry.stopReason = "error";
          entry.error = errorMessage(error);
        }
        entry.activeTool = undefined;
        entry.unread = options.background && !entry.cancelRequested;
        entry.finishedAt = new Date().toISOString();
        await this.rt.subagentState.persistSubagentState(session, entry);
        if (
          options.background &&
          session.deleted !== true &&
          session.backgroundWorkCancelled !== true
        ) {
          try {
            await this.rt.core.persistSessionAsync(session);
          } catch {
            // Best-effort parent persistence for background ACP transcript updates.
          }
        }
      } finally {
        release?.();
        if (!options.background) signal.removeEventListener("abort", onParentAbort);
        if (this.rt.runningSubagentIds.get(child.id) === runDone) {
          this.rt.runningSubagentIds.delete(child.id);
        }
        if (entry.runId === runId) {
          if (entry.controller === runController) entry.controller = undefined;
          if (entry.runPromise === runDone) entry.runPromise = undefined;
          session.activeSubagents?.delete(child);
          this.rt.compaction.cancelBackgroundWork(child);
          this.rt.subagentState.resolveSubagentWaiters(entry);
        }
        resolveRunDone();
      }
    })();

    void run.catch(() => {});

    if (options.background) {
      const action = options.isFollowUp
        ? `Sent background follow-up to subagent ${child.id} (${entry.title}).`
        : `Started background subagent ${child.id} (${entry.title}).`;
      return {
        output: `${action}\nsubagent_id: ${child.id}\nUse subagent_wait to collect the result, subagent_status to check progress, subagent_cancel to stop it, and subagent_send after it finishes.`,
        status: "completed",
        rawOutput: {
          session_id: child.id,
          subagent_id: child.id,
          title: entry.title,
          status: entry.status,
          background: true,
          turns: entry.turnCount,
        },
      };
    }

    await run;
    if (signal.aborted) {
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status: "failed",
        content: textUpdate("Cancelled."),
      });
      throw abortError();
    }
    const finalStatus = entry.status as SubagentRunStatus;
    if (finalStatus === "cancelled") {
      if (!entry.cancelRequested) {
        await host.emit({
          type: "tool_call_update",
          toolCallId: call.id,
          status: "failed",
          content: textUpdate("Cancelled."),
        });
        throw new CancelledWithOutputError("Error: Subagent was cancelled.");
      }
      return { output: "Error: Subagent was cancelled.", status: "failed" };
    }
    if (finalStatus === "failed") {
      return { output: `Error: Subagent failed: ${entry.error ?? "Unknown error"}`, status: "failed" };
    }
    const resultText = entry.result ?? "(subagent returned no final text)";
    return {
      output: `Subagent ${child.id} finished:\n\n${resultText}`,
      status: "completed",
      rawOutput: {
        session_id: child.id,
        subagent_id: child.id,
        status: "completed",
        stop_reason: entry.stopReason,
        result: resultText,
      },
    };
  }
}
