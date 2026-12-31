import * as path from "node:path";
import { abortError, isAbortError, throwIfAborted } from "../abort.js";
import { loadSkillsByPaths, mergeDiscoveredSkills, remoteSkillCacheDir, skillPathKey, type SkillInfo } from "../extensibility.js";
import type { LlmToolCall } from "../llm.js";
import { effectiveToolTimeoutMax, MAX_SUBAGENT_WAIT_TIMEOUT_MS, truncateMiddle } from "../tools.js";
import type { AgentHost } from "../types.js";
import { errorMessage, textUpdate } from "./helpers.js";
import { type AgentSession, CancelledWithOutputError, type ManagedSubagent, SUBAGENT_TOOL_NAMES, type ToolAttachment } from "./types.js";
import type { AgentRuntime } from "./runtime.js";

export class SubagentToolsManager {
  constructor(private readonly rt: AgentRuntime) {}

  async runSubagentToolCall(
    session: AgentSession,
    call: LlmToolCall,
    args: Record<string, unknown>,
    host: AgentHost,
    signal: AbortSignal,
    reservedImages: ToolAttachment[],
  ): Promise<{ output: string; status: "completed" | "failed"; rawOutput?: unknown }> {
    const description = typeof args.description === "string" ? args.description.trim() : "";
    const promptText = typeof args.prompt === "string" ? args.prompt.trim() : "";
    await host.emit({
      type: "tool_call_update",
      toolCallId: call.id,
      status: "in_progress",
    });
    try {
      throwIfAborted(signal);
      if (session.deleted === true) throw abortError();
      const childDisabledTools = [
        ...new Set([...(session.disabledTools ?? []), ...SUBAGENT_TOOL_NAMES, "restore_git", "ask_user"]),
      ];
      const child = await this.rt.sessions.newSession(
        session.cwd,
        session.additionalDirectories,
        session.clientSystemPrompt,
        {
          disabledTools: childDisabledTools,
          fullAccess: session.fullAccess === true,
          ...(session.efficientMode === undefined ? {} : { efficientMode: session.efficientMode }),
          ...(session.operatorMode === undefined ? {} : { operatorMode: session.operatorMode }),
          ...(session.yapMode === undefined ? {} : { yapMode: session.yapMode }),
          subagentParentSessionId: session.id,
          config: this.rt.context.configForSession(session),
          ...(session.configGeneration === undefined ? {} : { configGeneration: session.configGeneration }),
        },
      );
      if (signal.aborted || Boolean(session.deleted)) {
        child.deleted = true;
        await this.rt.store.deleteAsync(child.id).catch(() => {});
        throw abortError();
      }
      this.rt.subagentState.syncChildFromParent(session, child);
      child.title = description.length > 100 ? `${description.slice(0, 97)}...` : description;
      child.titleManuallySet = true;
      if ((session.loadedSkills ?? []).length > 0 && !childDisabledTools.includes("skill")) {
        const childCfg = this.rt.context.configForSession(child);
        const childSkillOpts = {
          metadataOnly: true,
          ...(childCfg.skills === undefined ? {} : { configuredSkills: childCfg.skills }),
          dataDir: childCfg.dataDir,
          ...(child.remoteSkillCatalogs === undefined
            ? {}
            : { remoteSkillCatalogs: child.remoteSkillCatalogs }),
          ...(child.remoteSkillCatalogStatus === undefined
            ? {}
            : { remoteSkillCatalogStatus: child.remoteSkillCatalogStatus }),
        };
        const parentManualOnlyCacheKeys = new Set<string>();
        if (childCfg.dataDir !== undefined) {
          for (const remote of session.remoteSkillCatalogs ?? []) {
            if (!remote.disableModelInvocation) continue;
            const expectedCachedPath = path.join(
              remoteSkillCacheDir(childCfg.dataDir, remote.catalogUrl, remote.skillDirName),
              "SKILL.md",
            );
            parentManualOnlyCacheKeys.add(skillPathKey(expectedCachedPath));
          }
        }
        const applyParentManualOnly = (skill: SkillInfo): SkillInfo =>
          !skill.disableModelInvocation && parentManualOnlyCacheKeys.has(skillPathKey(skill.path))
            ? { ...skill, disableModelInvocation: true }
            : skill;
        const parentValidSkills =
          (session.discoveredSkills ?? []).length > 0
            ? [
                ...loadSkillsByPaths(
                  child.workspace.roots,
                  session.discoveredSkills!.map((skill) => skill.path),
                  undefined,
                  undefined,
                  childSkillOpts,
                ).values(),
              ].map(applyParentManualOnly)
            : [];
        const loadedValidSkills = [
          ...loadSkillsByPaths(
            child.workspace.roots,
            session.loadedSkills!.map((skill) => skill.path),
            undefined,
            undefined,
            childSkillOpts,
          ).values(),
        ].map(applyParentManualOnly);
        const childSkillIds = new Set((child.discoveredSkills ?? []).map((skill) => skill.id.toLowerCase()));
        const loadedExtra = loadedValidSkills.filter((skill) => {
          const alreadyHasRemote =
            childSkillIds.has(skill.id.toLowerCase()) &&
            (child.discoveredSkills ?? []).some(
              (existing) =>
                existing.id.toLowerCase() === skill.id.toLowerCase() &&
                /^https?:\/\//iu.test(existing.path),
            );
          return !alreadyHasRemote;
        });
        if (parentValidSkills.length > 0 || loadedExtra.length > 0) {
          child.discoveredSkills = mergeDiscoveredSkills(
            child.discoveredSkills ?? [],
            [...parentValidSkills, ...loadedExtra],
          );
        }
        const availablePaths = new Set((child.discoveredSkills ?? []).map((skill) => skill.path));
        const availableRemoteIds = new Set(
          (child.remoteSkillCatalogs ?? []).map((entry) => entry.id.toLowerCase()),
        );
        const cachedRemoteToVirtual = new Map<string, string>();
        if (childCfg.dataDir !== undefined) {
          for (const remote of child.remoteSkillCatalogs ?? []) {
            const expectedCachedPath = path.join(
              remoteSkillCacheDir(childCfg.dataDir, remote.catalogUrl, remote.skillDirName),
              "SKILL.md",
            );
            cachedRemoteToVirtual.set(skillPathKey(expectedCachedPath), remote.virtualPath);
          }
        }
        const idCounts = new Map<string, number>();
        for (const skill of child.discoveredSkills ?? []) {
          const key = skill.id.toLowerCase();
          idCounts.set(key, (idCounts.get(key) ?? 0) + 1);
        }
        const startupKeys = new Set((child.startupSkillPaths ?? []).map(skillPathKey));
        const discoveredByPathKey = new Map(
          (child.discoveredSkills ?? []).map((skill) => [skillPathKey(skill.path), skill]),
        );
        const skillRefs = [
          ...new Set(
            session.loadedSkills!
              .filter(
                (skill) =>
                  availablePaths.has(skill.path) || availableRemoteIds.has(skill.id.toLowerCase()),
              )
              .map((skill) => {
                const refPath = cachedRemoteToVirtual.get(skillPathKey(skill.path)) ?? skill.path;
                const discoveredEntry =
                  discoveredByPathKey.get(skillPathKey(refPath)) ??
                  discoveredByPathKey.get(skillPathKey(skill.path));
                const manualNotInStartup =
                  discoveredEntry?.disableModelInvocation === true &&
                  !startupKeys.has(skillPathKey(refPath)) &&
                  !startupKeys.has(skillPathKey(skill.path));
                const baseRef =
                  (idCounts.get(skill.id.toLowerCase()) ?? 0) > 1
                    ? `${skill.id} (path: ${refPath})`
                    : skill.id;
                return manualNotInStartup ? `${baseRef} [manual-only]` : baseRef;
              }),
          ),
        ];
        if (skillRefs.length > 0) {
          child.systemPrompt = `${child.systemPrompt}\n\nSkills enabled for this session (not yet loaded — load with the skill tool when needed for your task): ${skillRefs.join(", ")}`;
        }
      }
      const entry: ManagedSubagent = {
        id: child.id,
        title: child.title,
        session: child,
        status: "running",
        startedAt: new Date().toISOString(),
        turnCount: 0,
        background: true,
        cancelRequested: false,
        unread: false,
        stepCount: 0,
        runTranscriptStart: 0,
        runId: 0,
        waiters: new Set(),
      };
      child.subagentParentSession = session;
      child.subagentEntry = entry;
      (session.subagents ??= new Map()).set(entry.id, entry);
      return await this.rt.subagentExec.executeSubagentTurn(session, entry, promptText, call, host, signal, reservedImages, {
        isFollowUp: false,
      });
    } catch (error) {
      if (error instanceof CancelledWithOutputError) {
        throw error;
      }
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
      return { output: `Error: Subagent failed: ${errorMessage(error)}`, status: "failed" };
    }
  }

  async runSubagentStatusToolCall(
    session: AgentSession,
    call: LlmToolCall,
    args: Record<string, unknown>,
    host: AgentHost,
  ): Promise<{ output: string; status: "completed" | "failed"; rawOutput?: unknown }> {
    const subagentId = typeof args.subagent_id === "string" ? args.subagent_id.trim() : "";
    await host.emit({
      type: "tool_call_update",
      toolCallId: call.id,
      status: "in_progress",
    });
    const entry = await this.rt.subagentState.resolveManagedSubagent(session, subagentId);
    if (entry === undefined) {
      return { output: `Error: Unknown subagent: ${subagentId}.`, status: "failed" };
    }
    const canReadToolResult =
      session.activeTurnSteer !== undefined &&
      session.activeTurnSteer.atMaxSteps !== true;
    const unreadMessages = canReadToolResult
      ? (entry.unreadChildMessages?.splice(0) ?? [])
      : [...(entry.unreadChildMessages ?? [])];
    if (canReadToolResult) {
      if (unreadMessages.length > 0) {
        const readIds = (entry.readByToolMessageIds ??= new Set());
        for (const msg of unreadMessages) readIds.add(msg.id);
      }
      if (entry.pendingReply !== undefined) {
        entry.pendingReply.deliveredToParent = true;
      }
    }
    if (entry.status !== "running" && entry.unread && canReadToolResult) {
      entry.unread = false;
      await this.rt.subagentState.persistSubagentState(session, entry);
    }
    const snapshot = this.rt.subagentState.formatSubagentSnapshot(entry, { unreadMessages });
    return { output: snapshot.output, status: "completed", rawOutput: snapshot.rawOutput };
  }

  async runSubagentWaitToolCall(
    session: AgentSession,
    call: LlmToolCall,
    args: Record<string, unknown>,
    host: AgentHost,
    signal: AbortSignal,
  ): Promise<{ output: string; status: "completed" | "failed"; rawOutput?: unknown }> {
    const subagentId = typeof args.subagent_id === "string" ? args.subagent_id.trim() : "";
    const shellTimeoutMs = this.rt.context.configForSession(session).shellTimeoutMs;
    const maxTimeoutMs = effectiveToolTimeoutMax(MAX_SUBAGENT_WAIT_TIMEOUT_MS, shellTimeoutMs);
    const timeoutMs =
      typeof args.timeout_ms === "number" && Number.isInteger(args.timeout_ms)
        ? args.timeout_ms === 0
          ? 0
          : Math.min(Math.max(1000, args.timeout_ms), maxTimeoutMs)
        : shellTimeoutMs;
    await host.emit({
      type: "tool_call_update",
      toolCallId: call.id,
      status: "in_progress",
    });
    const entry = await this.rt.subagentState.resolveManagedSubagent(session, subagentId);
    if (entry === undefined) {
      return { output: `Error: Unknown subagent: ${subagentId}.`, status: "failed" };
    }
    let timedOut = false;
    let interruptedBySiblingQuestion = false;
    const siblingInterruptWaiters = (session.activeSubagentWaiters ??= new Set());
    const hasPendingSiblingQuestion = () =>
      [...(session.subagents?.values() ?? [])].some(
        (other) => other.id !== entry.id && other.status === "running" && other.pendingReply !== undefined,
      );
    entry.subagentWaitCount = (entry.subagentWaitCount ?? 0) + 1;
    try {
      if (entry.status === "running" && entry.pendingReply === undefined && hasPendingSiblingQuestion()) {
        interruptedBySiblingQuestion = true;
      } else {
        const waitResult = await this.rt.subagentState.waitForManagedSubagent(entry, timeoutMs, signal, {
          siblingInterruptWaiters,
        });
        timedOut = waitResult.timedOut;
        interruptedBySiblingQuestion = waitResult.interruptedBySiblingQuestion === true;
      }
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
      return { output: `Error: ${errorMessage(error)}`, status: "failed" };
    } finally {
      entry.subagentWaitCount = Math.max(0, (entry.subagentWaitCount ?? 1) - 1);
    }
    const canReadToolResult =
      session.activeTurnSteer !== undefined &&
      session.activeTurnSteer.atMaxSteps !== true;
    if (entry.pendingReply !== undefined) {
      const pending = entry.pendingReply;
      // Wake any sibling parallel subagent_wait calls so the tool batch completes immediately.
      for (const wakeSibling of [...siblingInterruptWaiters]) wakeSibling();
      // If the parent is already at maxSteps (activeTurnSteer cleared or atMaxSteps), it will not get another
      // model step to read this tool result; enqueue a wake message so a fresh turn handles the pending question.
      if (!canReadToolResult) {
        if (pending.wakeEnqueued !== true) {
          pending.wakeEnqueued = true;
          const noticeText = `[Subagent ${entry.id} (${entry.title}) is waiting for your reply]\n${pending.question}\n\nReply to this subagent using subagent_send with subagent_id: "${entry.id}".`;
          (session.pendingSubagentWakeMessages ??= []).push({
            text: noticeText,
            shouldDeliver: () => entry.pendingReply?.messageId === pending.messageId,
            onConsumed: () => {
              if (entry.unreadChildMessages === undefined) return;
              entry.unreadChildMessages = entry.unreadChildMessages.filter((item) => item.id !== pending.messageId);
              if (entry.unreadChildMessages.length === 0) entry.unreadChildMessages = undefined;
            },
          });
        }
      } else {
        pending.deliveredToParent = true;
      }
    }
    const unreadMessages = canReadToolResult
      ? (entry.unreadChildMessages?.splice(0) ?? [])
      : [...(entry.unreadChildMessages ?? [])];
    if (canReadToolResult && unreadMessages.length > 0) {
      const readIds = (entry.readByToolMessageIds ??= new Set());
      for (const msg of unreadMessages) readIds.add(msg.id);
    }
    if (entry.status !== "running" && entry.unread && canReadToolResult) {
      entry.unread = false;
      await this.rt.subagentState.persistSubagentState(session, entry);
    }
    const snapshot = this.rt.subagentState.formatSubagentSnapshot(
      entry,
      {
        ...(timedOut && entry.status === "running" && entry.pendingReply === undefined
          ? { waitTimedOutMs: timeoutMs }
          : {}),
        ...(interruptedBySiblingQuestion ? { interruptedBySiblingQuestion: true } : {}),
        unreadMessages,
      },
    );
    return { output: snapshot.output, status: "completed", rawOutput: snapshot.rawOutput };
  }

  async runSubagentSendToolCall(
    session: AgentSession,
    call: LlmToolCall,
    args: Record<string, unknown>,
    host: AgentHost,
    signal: AbortSignal,
    reservedImages: ToolAttachment[],
  ): Promise<{ output: string; status: "completed" | "failed"; rawOutput?: unknown }> {
    const subagentId = typeof args.subagent_id === "string" ? args.subagent_id.trim() : "";
    const promptText = typeof args.prompt === "string" ? args.prompt.trim() : "";
    await host.emit({
      type: "tool_call_update",
      toolCallId: call.id,
      status: "in_progress",
    });
    try {
      throwIfAborted(signal);
      if (session.deleted === true) throw abortError();
      const entry = await this.rt.subagentState.resolveManagedSubagent(session, subagentId);
      throwIfAborted(signal);
      if (Boolean(session.deleted)) throw abortError();
      if (entry === undefined) {
        return { output: `Error: Unknown subagent: ${subagentId}.`, status: "failed" };
      }
      if (entry.status === "running" || entry.runPromise !== undefined || this.rt.runningSubagentIds.has(entry.id)) {
        if (entry.cancelRequested) {
          return {
            output: `Error: Subagent ${subagentId} is currently running (cancelling). Check subagent_status before sending a follow-up.`,
            status: "failed",
          };
        }
        if (entry.pendingReply !== undefined) {
          const pending = entry.pendingReply;
          entry.pendingReply = undefined;
          if (entry.unreadChildMessages !== undefined) {
            entry.unreadChildMessages = entry.unreadChildMessages.filter((item) => item.id !== pending.messageId);
            if (entry.unreadChildMessages.length === 0) entry.unreadChildMessages = undefined;
          }
          this.rt.subagentState.recordSubagentMessage(entry, "parent", promptText, { markUnread: false });
          pending.resolve(promptText);
          await this.rt.subagentState.persistSubagentState(session, entry);
          return {
            output: `Delivered reply to subagent ${entry.id} (${entry.title}).\nsubagent_id: ${entry.id}\nThe subagent has resumed. Use subagent_wait to wait for completion or subagent_status to check progress.`,
            status: "completed",
            rawOutput: {
              session_id: entry.id,
              subagent_id: entry.id,
              title: entry.title,
              status: "running",
              delivered: true,
              mode: "reply",
              turns: entry.turnCount,
            },
          };
        }
        const steered = this.rt.promptRunner.steer(
          entry.session,
          { text: promptText },
          { force: true, noRewind: true, rejectAtMaxSteps: true },
        );
        if (steered.accepted) {
          this.rt.subagentState.recordSubagentMessage(entry, "parent", promptText, { markUnread: false });
          await this.rt.subagentState.persistSubagentState(session, entry);
          return {
            output: `Delivered live message to running subagent ${entry.id} (${entry.title}) via steering.\nsubagent_id: ${entry.id}\nThe subagent will incorporate it on its next step. Use subagent_wait to wait for completion or subagent_status to check progress.`,
            status: "completed",
            rawOutput: {
              session_id: entry.id,
              subagent_id: entry.id,
              title: entry.title,
              status: "running",
              delivered: true,
              mode: "steer",
              rewinding: steered.rewinding,
              turns: entry.turnCount,
            },
          };
        }
        if (entry.session.activeTurnSteer?.atMaxSteps === true) {
          return {
            output: `Error: Subagent ${subagentId} is on its final step and cannot accept a live steer right now. Wait for it with subagent_wait or cancel it with subagent_cancel.`,
            status: "failed",
          };
        }
        if (!entry.turnStarted && entry.status === "running") {
          (entry.pendingInboundSteers ??= []).push({ text: promptText });
          this.rt.subagentState.recordSubagentMessage(entry, "parent", promptText, { markUnread: false });
          await this.rt.subagentState.persistSubagentState(session, entry);
          return {
            output: `Queued live message for starting subagent ${entry.id} (${entry.title}).\nsubagent_id: ${entry.id}\nThe subagent will incorporate it as soon as its turn begins. Use subagent_wait to wait for completion or subagent_status to check progress.`,
            status: "completed",
            rawOutput: {
              session_id: entry.id,
              subagent_id: entry.id,
              title: entry.title,
              status: "running",
              delivered: true,
              mode: "steer",
              rewinding: false,
              turns: entry.turnCount,
            },
          };
        }
        if (entry.status === "running") {
          return {
            output: `Error: Subagent ${subagentId} is currently running its final step and cannot accept a live steer right now. Wait for it with subagent_wait or cancel it with subagent_cancel.`,
            status: "failed",
          };
        }
        if (entry.runPromise !== undefined) {
          await entry.runPromise;
          throwIfAborted(signal);
          if (Boolean(session.deleted)) throw abortError();
        }
        if (
          (entry as ManagedSubagent).status === "running" ||
          entry.runPromise !== undefined ||
          this.rt.runningSubagentIds.has(entry.id)
        ) {
          return {
            output: `Error: Subagent ${subagentId} is currently busy and could not accept the message. Check subagent_status and try again.`,
            status: "failed",
          };
        }
      }
      entry.unreadChildMessages = undefined;
      this.rt.subagentState.syncChildFromParent(session, entry.session);
      return await this.rt.subagentExec.executeSubagentTurn(session, entry, promptText, call, host, signal, reservedImages, {
        isFollowUp: true,
      });
    } catch (error) {
      if (error instanceof CancelledWithOutputError) {
        throw error;
      }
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
      return { output: `Error: Subagent follow-up failed: ${errorMessage(error)}`, status: "failed" };
    }
  }

  async runSubagentCancelToolCall(
    session: AgentSession,
    call: LlmToolCall,
    args: Record<string, unknown>,
    host: AgentHost,
    signal: AbortSignal,
  ): Promise<{ output: string; status: "completed" | "failed"; rawOutput?: unknown }> {
    const subagentId = typeof args.subagent_id === "string" ? args.subagent_id.trim() : "";
    const timeoutMs =
      typeof args.timeout_ms === "number" && Number.isInteger(args.timeout_ms)
        ? args.timeout_ms
        : 10_000;
    await host.emit({
      type: "tool_call_update",
      toolCallId: call.id,
      status: "in_progress",
    });
    const entry = await this.rt.subagentState.resolveManagedSubagent(session, subagentId);
    if (entry === undefined) {
      return { output: `Error: Unknown subagent: ${subagentId}.`, status: "failed" };
    }
    if (entry.status !== "running" && entry.runPromise === undefined) {
      return {
        output: `subagent_id: ${entry.id}\nSubagent ${subagentId} is not running (status ${entry.status}).`,
        status: "completed",
        rawOutput: { session_id: entry.id, subagent_id: entry.id, status: entry.status, cancelled: false },
      };
    }
    const cancelStarted = performance.now();
    entry.cancelRequested = true;
    this.rt.subagentState.rejectPendingReply(entry, abortError("Subagent was cancelled."));
    entry.controller?.abort();
    this.rt.compaction.cancelBackgroundWork(entry.session);
    const pendingRun = entry.runPromise;
    let timedOut = false;
    if (pendingRun !== undefined) {
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        const finish = (didTimeout: boolean) => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          timedOut = didTimeout;
          resolve();
        };
        const onAbort = () => finish(false);
        signal.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => finish(true), timeoutMs);
        timer.unref?.();
        void pendingRun.finally(() => finish(false));
      });
    }
    if (signal.aborted) {
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status: "failed",
        content: textUpdate("Cancelled."),
      });
      throw abortError();
    }
    if (entry.runPromise !== undefined) {
      return {
        output: timedOut
          ? `subagent_id: ${entry.id}\nCancellation requested for subagent ${subagentId}, but it is still unwinding after ${timeoutMs} ms. Check subagent_status before sending a follow-up.`
          : `subagent_id: ${entry.id}\nCancellation requested for subagent ${subagentId}; it is still unwinding. Check subagent_status before sending a follow-up.`,
        status: "completed",
        rawOutput: {
          session_id: entry.id,
          subagent_id: entry.id,
          status: "cancelling",
          cancelled: false,
          cancelling: true,
          timed_out: timedOut,
        },
      };
    }
    if (entry.status === "running") {
      entry.status = "cancelled";
      entry.stopReason = "cancelled";
      entry.finishedAt = new Date().toISOString();
      entry.controller = undefined;
      session.activeSubagents?.delete(entry.session);
      this.rt.subagentState.resolveSubagentWaiters(entry);
    }
    if (entry.unread) {
      entry.unread = false;
    }
    await this.rt.subagentState.persistSubagentState(session, entry);
    const durationMs = Math.round(performance.now() - cancelStarted);
    return {
      output: `subagent_id: ${entry.id}\nCancelled subagent ${subagentId} (${durationMs} ms).`,
      status: "completed",
      rawOutput: {
        session_id: entry.id,
        subagent_id: entry.id,
        status: "cancelled",
        cancelled: true,
        duration_ms: durationMs,
      },
    };
  }

  async runSubagentListToolCall(
    session: AgentSession,
    call: LlmToolCall,
    host: AgentHost,
  ): Promise<{ output: string; status: "completed" | "failed"; rawOutput?: unknown }> {
    await host.emit({
      type: "tool_call_update",
      toolCallId: call.id,
      status: "in_progress",
    });
    const snapshots = this.rt.subagentState.listSubagentSnapshots(session);
    if (snapshots.length === 0) {
      return { output: "No subagents.", status: "completed", rawOutput: { subagents: [] } };
    }
    const lines = snapshots.map((item) => {
      const displayStatus = item.cancelling
        ? "cancelling"
        : item.waitingForReply
          ? "waiting_for_reply"
          : item.status;
      const tags = [displayStatus];
      if (item.status !== "running" && item.unread) tags.push("unread");
      if ((item.unreadMessageCount ?? 0) > 0) {
        tags.push(`${item.unreadMessageCount} unread msg`);
      }
      const activity =
        item.status === "running"
          ? item.activeTool !== undefined
            ? ` (active: ${item.activeTool})`
            : item.lastTool !== undefined
              ? ` (last: ${item.lastTool})`
              : ""
          : "";
      const suffix = item.finishedAt === undefined ? "" : ` finished=${item.finishedAt}`;
      const preview =
        item.waitingForReply && item.pendingQuestion !== undefined
          ? ` — waiting for reply: "${truncateMiddle(item.pendingQuestion, 120)}"`
          : item.lastUnreadMessage !== undefined
            ? ` — unread (subagent): ${truncateMiddle(item.lastUnreadMessage, 120)}`
            : item.lastMessage !== undefined && item.lastMessageFrom === "subagent"
              ? ` — last (subagent): ${truncateMiddle(item.lastMessage, 120)}`
              : item.resultPreview !== undefined
                ? ` — ${truncateMiddle(item.resultPreview, 120)}`
                : item.lastMessage !== undefined
                  ? ` — last (${item.lastMessageFrom ?? "parent"}): ${truncateMiddle(item.lastMessage, 120)}`
                  : "";
      return `subagent_id: ${item.id} [${tags.join(", ")}] turns=${item.turns} ${item.title}${activity}${suffix}${preview}`;
    });
    return {
      output: lines.join("\n"),
      status: "completed",
      rawOutput: { subagents: snapshots },
    };
  }

  private notifyParentWakeWaiters(parentSession: AgentSession): void {
    const waiters = [...(parentSession.subagentWakeWaiters ?? [])];
    parentSession.subagentWakeWaiters?.clear();
    for (const waiter of waiters) waiter();
  }

  scheduleParentAutoWake(parentSession: AgentSession): void {
    if (parentSession.deleted === true || parentSession.backgroundWorkCancelled === true) return;
    if (parentSession.autoWakePromise !== undefined) return;
    let promise!: Promise<void>;
    const drainAndWake = async (): Promise<void> => {
      // Yield once so parentSession.autoWakePromise = promise is always assigned before finally can run.
      await Promise.resolve();
      let retryCount = 0;
      let stoppedByCancel = false;
      try {
        while (
          parentSession.deleted !== true &&
          parentSession.backgroundWorkCancelled !== true &&
          (parentSession.pendingSubagentWakeMessages?.length ?? 0) > 0
        ) {
          const rawPending = parentSession.pendingSubagentWakeMessages!.splice(0);
          const pending = rawPending.filter((item) => item.shouldDeliver === undefined || item.shouldDeliver());
          if (pending.length === 0) continue;
          if ((parentSession.activePrompts ?? 0) > 0) {
            let anyRejected = false;
            const remaining: typeof pending = [];
            for (const item of pending) {
              const steered = this.rt.promptRunner.steer(
                parentSession,
                { text: item.text, origin: "tool" },
                {
                  force: true,
                  noRewind: true,
                  rejectAtMaxSteps: true,
                  ...(item.onConsumed === undefined ? {} : { onConsumed: item.onConsumed }),
                  ...(item.shouldDeliver === undefined ? {} : { shouldDeliver: item.shouldDeliver }),
                },
              );
              if (!steered.accepted) {
                anyRejected = true;
                remaining.push(item);
              }
            }
            if (anyRejected) {
              parentSession.pendingSubagentWakeMessages!.unshift(...remaining);
              retryCount += 1;
              if (retryCount > 40) return;
              await new Promise((resolve) => setTimeout(resolve, 25));
              continue;
            }
            return;
          }
          const combined = pending.map((item) => item.text).join("\n\n");
          let deliveredItems: typeof pending = [];
          const wakePrompt = {
            text: combined,
            origin: "tool" as const,
            resolveText: () => {
              const live = pending.filter((item) => item.shouldDeliver === undefined || item.shouldDeliver());
              deliveredItems = live;
              return live.length === 0 ? undefined : live.map((item) => item.text).join("\n\n");
            },
          };
          if (parentSession.onSubagentWake !== undefined) {
            const outcome = await parentSession.onSubagentWake(parentSession, wakePrompt);
            if (outcome === "retry") {
              parentSession.pendingSubagentWakeMessages!.unshift(...pending);
              retryCount += 1;
              if (retryCount > 40) return;
              await new Promise((resolve) => setTimeout(resolve, 25));
              continue;
            }
            if (outcome === "cancelled") {
              stoppedByCancel = true;
              return;
            }
            for (const item of deliveredItems) item.onConsumed?.();
            retryCount = 0;
          } else if (parentSession.lastActiveHost !== undefined) {
            const controller = new AbortController();
            parentSession.autoWakeController = controller;
            retryCount = 0;
            try {
              const stopReason = await this.rt.promptRunner.prompt(
                parentSession,
                wakePrompt,
                parentSession.lastActiveHost,
                controller.signal,
              );
              if (stopReason === "cancelled") {
                stoppedByCancel = true;
                return;
              }
              for (const item of deliveredItems) item.onConsumed?.();
            } finally {
              if (parentSession.autoWakeController === controller) {
                parentSession.autoWakeController = undefined;
              }
            }
          } else {
            // No host attached to wake; keep unread messages recorded on the subagent for the next turn.
            return;
          }
        }
      } catch {
        stoppedByCancel = true;
        // Best-effort auto-wake; unread messages remain recorded on the subagent for the next turn.
      } finally {
        if (parentSession.autoWakePromise === promise) {
          parentSession.autoWakePromise = undefined;
        }
        if (
          !stoppedByCancel &&
          parentSession.deleted !== true &&
          parentSession.backgroundWorkCancelled !== true &&
          (parentSession.pendingSubagentWakeMessages?.length ?? 0) > 0 &&
          (parentSession.activePrompts ?? 0) === 0 &&
          retryCount <= 40 &&
          (parentSession.onSubagentWake !== undefined || parentSession.lastActiveHost !== undefined)
        ) {
          this.scheduleParentAutoWake(parentSession);
        }
      }
    };
    promise = drainAndWake();
    parentSession.autoWakePromise = promise;
    void promise.catch(() => {});
  }

  deliverSubagentCompletionToParent(
    parentSession: AgentSession,
    entry: ManagedSubagent,
    noticeText: string,
  ): "woke_wait" | "auto_wake" | "queued" {
    if (parentSession.deleted === true || parentSession.backgroundWorkCancelled === true) {
      return "queued";
    }
    const capturedRunId = entry.runId;
    const capturedUnreadIds = new Set((entry.unreadChildMessages ?? []).map((item) => item.id));
    const onConsumed = () => {
      if (entry.runId === capturedRunId) {
        entry.unread = false;
      }
      if (entry.unreadChildMessages !== undefined && capturedUnreadIds.size > 0) {
        entry.unreadChildMessages = entry.unreadChildMessages.filter((item) => !capturedUnreadIds.has(item.id));
        if (entry.unreadChildMessages.length === 0) entry.unreadChildMessages = undefined;
      }
      void this.rt.subagentState.persistSubagentState(parentSession, entry);
    };
    if ((parentSession.activePrompts ?? 0) > 0) {
      if (parentSession.subagentWakeWaiters !== undefined && parentSession.subagentWakeWaiters.size > 0) {
        (parentSession.pendingSubagentWakeMessages ??= []).push({ text: noticeText, onConsumed });
        this.notifyParentWakeWaiters(parentSession);
        return "woke_wait";
      }
      if (
        parentSession.activeTurnSteer === undefined &&
        (parentSession.onSubagentWake !== undefined || parentSession.lastActiveHost !== undefined)
      ) {
        // Parent is in final teardown/save; enqueue so prompt()'s finally block wakes it immediately.
        (parentSession.pendingSubagentWakeMessages ??= []).push({ text: noticeText, onConsumed });
        return "auto_wake";
      }
      // Parent is actively mid-step/mid-tool-batch; leave unread=true so liveState or subagent_wait
      // delivers it cleanly without interrupting tool-result ordering.
      return "queued";
    }
    if (parentSession.onSubagentWake !== undefined || parentSession.lastActiveHost !== undefined) {
      (parentSession.pendingSubagentWakeMessages ??= []).push({ text: noticeText, onConsumed });
      this.scheduleParentAutoWake(parentSession);
      return "auto_wake";
    }
    return "queued";
  }

  private deliverSubagentMessageToParent(
    parentSession: AgentSession,
    entry: ManagedSubagent,
    noticeText: string,
    options?: { messageId?: string; shouldDeliver?: () => boolean },
  ): "steered" | "woke_wait" | "auto_wake" | "queued" {
    if (parentSession.deleted === true || parentSession.backgroundWorkCancelled === true) {
      return "queued";
    }
    const onConsumed = () => {
      if (entry.unreadChildMessages === undefined) return;
      if (options?.messageId !== undefined) {
        entry.unreadChildMessages = entry.unreadChildMessages.filter((item) => item.id !== options.messageId);
        if (entry.unreadChildMessages.length === 0) entry.unreadChildMessages = undefined;
      } else {
        entry.unreadChildMessages = undefined;
      }
    };
    const shouldDeliver =
      options?.shouldDeliver ??
      (options?.messageId !== undefined
        ? () => !(entry.readByToolMessageIds?.has(options.messageId!) ?? false)
        : undefined);
    // 1. If the parent is currently in an active turn, try steering into it.
    if ((parentSession.activePrompts ?? 0) > 0) {
      if (parentSession.subagentWakeWaiters !== undefined && parentSession.subagentWakeWaiters.size > 0) {
        (parentSession.pendingSubagentWakeMessages ??= []).push({
          text: noticeText,
          onConsumed,
          ...(shouldDeliver === undefined ? {} : { shouldDeliver }),
        });
        this.notifyParentWakeWaiters(parentSession);
        return "woke_wait";
      }
      const steered = this.rt.promptRunner.steer(
        parentSession,
        { text: noticeText, origin: "tool" },
        {
          force: true,
          noRewind: true,
          rejectAtMaxSteps: true,
          onConsumed,
          ...(shouldDeliver === undefined ? {} : { shouldDeliver }),
        },
      );
      if (steered.accepted) {
        return "steered";
      }
      (parentSession.pendingSubagentWakeMessages ??= []).push({
        text: noticeText,
        onConsumed,
        ...(shouldDeliver === undefined ? {} : { shouldDeliver }),
      });
      this.notifyParentWakeWaiters(parentSession);
      return "queued";
    }
    // 2. Parent is idle: enqueue and automatically wake the main agent if a host/hook is available.
    (parentSession.pendingSubagentWakeMessages ??= []).push({
      text: noticeText,
      onConsumed,
      ...(shouldDeliver === undefined ? {} : { shouldDeliver }),
    });
    if (parentSession.onSubagentWake !== undefined || parentSession.lastActiveHost !== undefined) {
      this.scheduleParentAutoWake(parentSession);
      return "auto_wake";
    }
    return "queued";
  }

  async runMessageParentToolCall(
    session: AgentSession,
    call: LlmToolCall,
    args: Record<string, unknown>,
    host: AgentHost,
    signal: AbortSignal,
  ): Promise<{ output: string; status: "completed" | "failed"; rawOutput?: unknown }> {
    const message = typeof args.message === "string" ? args.message.trim() : "";
    const waitForReply = args.wait_for_reply === true;
    const shellTimeoutMs = this.rt.context.configForSession(session).shellTimeoutMs;
    const maxTimeoutMs = effectiveToolTimeoutMax(MAX_SUBAGENT_WAIT_TIMEOUT_MS, shellTimeoutMs);
    const timeoutMs =
      typeof args.timeout_ms === "number" && Number.isInteger(args.timeout_ms)
        ? Math.min(Math.max(1000, args.timeout_ms), maxTimeoutMs)
        : shellTimeoutMs;
    await host.emit({
      type: "tool_call_update",
      toolCallId: call.id,
      status: "in_progress",
    });
    const parentSession = session.subagentParentSession;
    const entry = session.subagentEntry;
    if (parentSession === undefined || entry === undefined) {
      return {
        output: "Error: message_parent is only available inside a subagent session.",
        status: "failed",
      };
    }
    if (message.length === 0) {
      return {
        output: 'Error: Argument "message" cannot be empty.',
        status: "failed",
      };
    }
    const record = this.rt.subagentState.recordSubagentMessage(entry, "subagent", message, { waitForReply });
    const noticeText = waitForReply
      ? `[Subagent ${entry.id} (${entry.title}) is waiting for your reply]\n${message}\n\nReply to this subagent using subagent_send with subagent_id: "${entry.id}".`
      : `[Message from subagent ${entry.id} (${entry.title})]\n${message}`;

    if (!waitForReply) {
      await this.rt.subagentState.persistSubagentState(parentSession, entry);
      const delivery = this.deliverSubagentMessageToParent(parentSession, entry, noticeText, {
        messageId: record.id,
      });
      return {
        output: "Message sent to main agent.",
        status: "completed",
        rawOutput: { delivered: true, wait_for_reply: false, delivery },
      };
    }

    if (signal.aborted) {
      throw abortError();
    }

    const replyPromise = new Promise<{ kind: "reply"; text: string } | { kind: "timeout" }>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (entry.pendingReply?.messageId === record.id) {
          entry.pendingReply = undefined;
        }
        reject(abortError());
      };
      entry.pendingReply = {
        messageId: record.id,
        question: message,
        requestedAt: record.at,
        resolve: (replyText: string) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({ kind: "reply", text: replyText });
        },
        reject: (error: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
      };
      signal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        if (entry.pendingReply?.messageId === record.id) {
          entry.pendingReply = undefined;
        }
        if (entry.unreadChildMessages !== undefined) {
          entry.unreadChildMessages = entry.unreadChildMessages.filter((item) => item.id !== record.id);
          if (entry.unreadChildMessages.length === 0) entry.unreadChildMessages = undefined;
        }
        resolve({ kind: "timeout" });
      }, timeoutMs);
      timer.unref?.();
    });
    // Prevent unhandledRejection if cancelled while persistSubagentState is still awaiting.
    void replyPromise.catch(() => {});

    await this.rt.subagentState.persistSubagentState(parentSession, entry);
    if (entry.pendingReply?.messageId === record.id) {
      if (parentSession.activeSubagentWaiters !== undefined) {
        for (const wakeSibling of [...parentSession.activeSubagentWaiters]) wakeSibling();
      }
      if ((entry.subagentWaitCount ?? 0) > 0) {
        this.rt.subagentState.resolveSubagentWaiters(entry);
      } else {
        entry.pendingReply.wakeEnqueued = true;
        this.deliverSubagentMessageToParent(parentSession, entry, noticeText, {
          messageId: record.id,
          shouldDeliver: () =>
            entry.pendingReply?.messageId === record.id &&
            entry.pendingReply.deliveredToParent !== true,
        });
        this.rt.subagentState.resolveSubagentWaiters(entry);
      }
    }

    try {
      const outcome = await replyPromise;
      await this.rt.subagentState.persistSubagentState(parentSession, entry);
      if (outcome.kind === "timeout") {
        return {
          output: `Timed out after ${timeoutMs} ms waiting for a reply from the main agent. Continue with your best judgment or finish and report what you need.`,
          status: "completed",
          rawOutput: { delivered: true, wait_for_reply: true, replied: false, timed_out: true, timeout_ms: timeoutMs },
        };
      }
      return {
        output: `Reply from main agent:\n\n${outcome.text}`,
        status: "completed",
        rawOutput: { delivered: true, wait_for_reply: true, replied: true, reply: outcome.text },
      };
    } catch (error) {
      if (signal.aborted || isAbortError(error)) {
        await host.emit({
          type: "tool_call_update",
          toolCallId: call.id,
          status: "failed",
          content: textUpdate("Cancelled."),
        });
        throw abortError();
      }
      return { output: `Error: ${errorMessage(error)}`, status: "failed" };
    }
  }
}
