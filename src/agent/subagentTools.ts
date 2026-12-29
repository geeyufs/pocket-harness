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
    const background = args.background === true;
    await host.emit({
      type: "tool_call_update",
      toolCallId: call.id,
      status: "in_progress",
    });
    try {
      throwIfAborted(signal);
      if (session.deleted === true) throw abortError();
      const childDisabledTools = [
        ...new Set([...(session.disabledTools ?? []), ...SUBAGENT_TOOL_NAMES, "restore_git"]),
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
        background,
        cancelRequested: false,
        unread: false,
        stepCount: 0,
        runTranscriptStart: 0,
        runId: 0,
        waiters: new Set(),
      };
      (session.subagents ??= new Map()).set(entry.id, entry);
      return await this.rt.subagentExec.executeSubagentTurn(session, entry, promptText, call, host, signal, reservedImages, {
        background,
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
    if (entry.status !== "running" && entry.unread) {
      entry.unread = false;
      await this.rt.subagentState.persistSubagentState(session, entry);
    }
    const snapshot = this.rt.subagentState.formatSubagentSnapshot(entry);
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
        ? Math.min(Math.max(1000, args.timeout_ms), maxTimeoutMs)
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
    try {
      const waitResult = await this.rt.subagentState.waitForManagedSubagent(entry, timeoutMs, signal);
      timedOut = waitResult.timedOut;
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
    }
    if (entry.status !== "running" && entry.unread) {
      entry.unread = false;
      await this.rt.subagentState.persistSubagentState(session, entry);
    }
    const snapshot = this.rt.subagentState.formatSubagentSnapshot(
      entry,
      timedOut && entry.status === "running" ? { waitTimedOutMs: timeoutMs } : undefined,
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
    const background = args.background === true;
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
        return {
          output: `Error: Subagent ${subagentId} is currently running. Wait for it with subagent_wait or cancel it with subagent_cancel before sending a follow-up.`,
          status: "failed",
        };
      }
      this.rt.subagentState.syncChildFromParent(session, entry.session);
      return await this.rt.subagentExec.executeSubagentTurn(session, entry, promptText, call, host, signal, reservedImages, {
        background,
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
    entry.cancelRequested = true;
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
    return {
      output: `subagent_id: ${entry.id}\nCancelled subagent ${subagentId}.`,
      status: "completed",
      rawOutput: { session_id: entry.id, subagent_id: entry.id, status: "cancelled", cancelled: true },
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
      const displayStatus = item.cancelling ? "cancelling" : item.status;
      const unreadTag = item.status !== "running" && item.unread ? ", unread" : "";
      const suffix = item.finishedAt === undefined ? "" : ` finished=${item.finishedAt}`;
      const preview =
        item.status !== "running" && item.unread && item.resultPreview !== undefined
          ? ` — ${truncateMiddle(item.resultPreview, 120)}`
          : "";
      return `subagent_id: ${item.id} [${displayStatus}${unreadTag}] turns=${item.turns} ${item.title}${suffix}${preview}`;
    });
    return {
      output: lines.join("\n"),
      status: "completed",
      rawOutput: { subagents: snapshots },
    };
  }
}
