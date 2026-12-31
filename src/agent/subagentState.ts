import { abortError } from "../abort.js";
import { mergeDiscoveredSkills, remoteSkillToCatalogSkillInfo } from "../extensibility.js";
import { applyEfficientModeToPrompt, applyOperatorModeToPrompt, applyYapModeToPrompt, buildSystemPrompt } from "../prompt.js";
import type { PersistedSubagentState, SessionSummary } from "../sessionStore.js";
import { truncateMiddle } from "../tools.js";
import type { StopReason } from "../types.js";
import { newId } from "./helpers.js";
import { type AgentSession, type ManagedSubagent, MAX_UNREAD_NOTICE_SUBAGENTS, SUBAGENT_TOOL_NAMES, type SubagentMessageRecord, type SubagentRunStatus } from "./types.js";
import type { AgentRuntime } from "./runtime.js";

const MAX_RECENT_SUBAGENT_MESSAGES = 20;

export class SubagentStateManager {
  constructor(private readonly rt: AgentRuntime) {}

  resolveSubagentWaiters(entry: ManagedSubagent): void {
    const waiters = [...entry.waiters];
    entry.waiters.clear();
    for (const waiter of waiters) waiter();
  }

  recordSubagentMessage(
    entry: ManagedSubagent,
    from: "subagent" | "parent",
    text: string,
    options?: { waitForReply?: boolean; markUnread?: boolean },
  ): SubagentMessageRecord {
    const normalized = text.trim();
    const record: SubagentMessageRecord = {
      id: newId("smsg"),
      from,
      text: normalized,
      at: new Date().toISOString(),
      ...(options?.waitForReply === true ? { waitForReply: true } : {}),
    };
    const recent = (entry.recentMessages ??= []);
    recent.push(record);
    if (recent.length > MAX_RECENT_SUBAGENT_MESSAGES) {
      recent.splice(0, recent.length - MAX_RECENT_SUBAGENT_MESSAGES);
    }
    entry.lastMessage = { from, text: normalized, at: record.at };
    if (from === "subagent" && options?.markUnread !== false) {
      const unread = (entry.unreadChildMessages ??= []);
      unread.push(record);
      if (unread.length > MAX_RECENT_SUBAGENT_MESSAGES) {
        unread.splice(0, unread.length - MAX_RECENT_SUBAGENT_MESSAGES);
      }
    }
    return record;
  }

  rejectPendingReply(entry: ManagedSubagent, error: Error): void {
    const pending = entry.pendingReply;
    if (pending === undefined) return;
    entry.pendingReply = undefined;
    pending.reject(error);
  }

  lastSubagentAssistantText(child: AgentSession, fromIndex = 0): string | undefined {
    const start = Math.max(0, Math.min(fromIndex, child.transcript.length));
    for (let index = child.transcript.length - 1; index >= start; index -= 1) {
      const entry = child.transcript[index]!;
      if (entry.role === "assistant") {
        const text = entry.text.trim();
        return text.length > 0 ? text : undefined;
      }
    }
    return undefined;
  }

  lastSubagentTurnAssistantText(child: AgentSession): string | undefined {
    let lastUserIndex = -1;
    for (let index = child.transcript.length - 1; index >= 0; index -= 1) {
      if (child.transcript[index]?.role === "user") {
        lastUserIndex = index;
        break;
      }
    }
    return this.lastSubagentAssistantText(child, lastUserIndex + 1);
  }

  /** Does the lookup for a reopened session without blocking other sessions in this process. */
  async loadStoredSubagents(session: AgentSession): Promise<void> {
    if (session.storedSubagentsLoaded === true) return;
    try {
      const summaries = await this.rt.store.listSubagentSessionsAsync(session.id);
      const { cache, orphanedUndoneIds } = this.partitionStoredSubagents(session, summaries);
      for (const id of orphanedUndoneIds) {
        try {
          await this.rt.store.deleteAsync(id);
        } catch {
          // Best-effort cleanup of orphaned undone subagents from earlier processes.
        }
      }
      session.storedSubagentSummaries = cache;
      session.storedSubagentsLoaded = true;
    } catch {
      // Ignore store listing failures; in-memory subagents remain authoritative.
    }
  }

  partitionStoredSubagents(
    session: AgentSession,
    summaries: readonly SessionSummary[],
  ): { cache: Map<string, SessionSummary>; orphanedUndoneIds: string[] } {
    const cache = new Map<string, SessionSummary>();
    const orphanedUndoneIds: string[] = [];
    for (const summary of summaries) {
      if (summary.subagentParentSessionId !== session.id) continue;
      if (summary.subagentState?.undone === true && !session.undoneSubagentIds?.has(summary.id)) {
        orphanedUndoneIds.push(summary.id);
        continue;
      }
      cache.set(summary.id, summary);
    }
    return { cache, orphanedUndoneIds };
  }

  syncChildFromParent(session: AgentSession, child: AgentSession): void {
    const childDisabledTools = [
      ...new Set([...(session.disabledTools ?? []), ...SUBAGENT_TOOL_NAMES, "restore_git", "ask_user"]),
    ];
    child.disabledTools = childDisabledTools;
    this.rt.sessions.setSessionFullAccess(child, session.fullAccess === true);
    const owner = session.approvedWebSitesOwner ?? session;
    owner.approvedWebSites ??= new Set();
    child.approvedWebSites = owner.approvedWebSites;
    child.approvedWebSitesOwner = owner;
    if (session.efficientMode !== undefined) {
      this.rt.sessions.setSessionEfficientMode(child, session.efficientMode);
    } else {
      child.efficientMode = undefined;
      const updated = applyEfficientModeToPrompt(
        child.systemPrompt,
        this.rt.context.effectiveEfficientMode(session),
        child.efficientModeInjected === true,
      );
      child.systemPrompt = updated.systemPrompt;
      child.efficientModeInjected = updated.injected;
    }
    if (session.operatorMode !== undefined) {
      this.rt.sessions.setSessionOperatorMode(child, session.operatorMode);
    } else {
      child.operatorMode = undefined;
      const updated = applyOperatorModeToPrompt(
        child.systemPrompt,
        this.rt.context.effectiveOperatorMode(session),
        child.operatorModeInjected === true,
        child.efficientModeInjected === true,
      );
      child.systemPrompt = updated.systemPrompt;
      child.operatorModeInjected = updated.injected;
    }
    if (session.yapMode !== undefined) {
      this.rt.sessions.setSessionYapMode(child, session.yapMode);
    } else {
      child.yapMode = undefined;
      const updated = applyYapModeToPrompt(
        child.systemPrompt,
        this.rt.context.effectiveYapMode(session),
        child.yapModeInjected === true,
        child.efficientModeInjected === true,
        child.operatorModeInjected === true,
      );
      child.systemPrompt = updated.systemPrompt;
      child.yapModeInjected = updated.injected;
    }
    const modelChanged = child.model !== session.model;
    child.model = session.model;
    child.reasoningEffort = session.reasoningEffort;
    child.supportsImages = session.supportsImages;
    child.supportsPdf = session.supportsPdf;
    child.supportsAudio = session.supportsAudio;
    child.inputModalities = session.inputModalities;
    child.supportedEfforts = session.supportedEfforts;
    child.config = structuredClone(this.rt.context.configForSession(session));
    if (session.configGeneration !== undefined) child.configGeneration = session.configGeneration;
    if (modelChanged || session.contextWindow !== undefined) {
      child.contextWindow = session.contextWindow;
      child.totalContextWindow = session.totalContextWindow;
    }
    if (modelChanged || session.maxOutputTokens !== undefined) {
      child.maxOutputTokens = session.maxOutputTokens;
    }
    if (modelChanged) {
      child.learnedRequestByteLimit = session.learnedRequestByteLimit;
    } else if (session.learnedRequestByteLimit !== undefined) {
      child.learnedRequestByteLimit =
        child.learnedRequestByteLimit === undefined
          ? session.learnedRequestByteLimit
          : Math.min(child.learnedRequestByteLimit, session.learnedRequestByteLimit);
    }
    child.mcpTools = [...session.mcpTools];
    child.extensionsLoaded = session.extensionsLoaded;
    if (session.hooks !== undefined) child.hooks = [...session.hooks];
    if (session.loadedPluginTools !== undefined) {
      child.loadedPluginTools = [...session.loadedPluginTools];
      child.pluginTools = this.rt.extensions.bindPluginTools(child.loadedPluginTools, child);
    }
  }

  subagentResultPreview(entry: ManagedSubagent): string | undefined {
    const raw =
      entry.status === "failed"
        ? entry.error
        : entry.status === "running"
          ? this.lastSubagentAssistantText(entry.session, entry.runTranscriptStart)
          : entry.result;
    if (raw === undefined) return undefined;
    const normalized = raw.replace(/\s+/gu, " ").trim();
    return normalized.length === 0 ? undefined : truncateMiddle(normalized, 180);
  }

  subagentLastMessagePreview(
    entry: ManagedSubagent,
  ): { text: string; from: "subagent" | "parent"; at?: string } | undefined {
    if (entry.lastMessage !== undefined) {
      const normalized = entry.lastMessage.text.replace(/\s+/gu, " ").trim();
      if (normalized.length > 0) {
        return {
          text: truncateMiddle(normalized, 180),
          from: entry.lastMessage.from,
          at: entry.lastMessage.at,
        };
      }
    }
    const fallback = this.subagentResultPreview(entry);
    if (fallback === undefined) return undefined;
    return {
      text: fallback,
      from: "subagent",
      ...(entry.finishedAt === undefined ? {} : { at: entry.finishedAt }),
    };
  }

  async persistSubagentState(
    parentSession: AgentSession,
    entry: ManagedSubagent,
    undone?: boolean,
    options?: { requireExisting?: boolean },
  ): Promise<void> {
    if (parentSession.deleted === true || entry.session.deleted === true) return;
    const preview = this.subagentResultPreview(entry);
    const lastMsg = this.subagentLastMessagePreview(entry);
    const isUndone = undone ?? parentSession.undoneSubagentIds?.has(entry.id) ?? false;
    entry.session.subagentState = {
      status: entry.status,
      turns: entry.turnCount,
      startedAt: entry.startedAt,
      ...(entry.finishedAt === undefined ? {} : { finishedAt: entry.finishedAt }),
      ...(entry.stopReason === undefined ? {} : { stopReason: entry.stopReason }),
      ...(entry.error === undefined ? {} : { error: entry.error }),
      ...(entry.unread ? { unread: true } : {}),
      ...(isUndone ? { undone: true } : {}),
      ...(preview === undefined ? {} : { resultPreview: preview }),
      ...(lastMsg === undefined ? {} : { lastMessagePreview: lastMsg.text, lastMessageFrom: lastMsg.from }),
      ...(lastMsg?.at === undefined ? {} : { lastMessageAt: lastMsg.at }),
    };
    await this.rt.core.persistSessionAsync(
      entry.session,
      undefined,
      options?.requireExisting === false ? undefined : { requireExisting: true },
    ).catch(() => {
      // Best-effort metadata persistence; active run continues.
    });
  }

  persistedStatusFromSaved(
    saved: PersistedSubagentState | undefined,
    fallbackCreatedAt: string,
    fallbackUpdatedAt: string,
    fallbackTurns: number,
  ): {
    status: SubagentRunStatus;
    turns: number;
    startedAt: string;
    finishedAt?: string;
    stopReason?: StopReason | "error";
    error?: string;
    unread: boolean;
    resultPreview?: string;
    lastMessagePreview?: string;
    lastMessageFrom?: "subagent" | "parent";
    lastMessageAt?: string;
    reloadedFromRunning: boolean;
  } {
    if (saved === undefined) {
      return {
        status: "completed",
        turns: fallbackTurns,
        startedAt: fallbackCreatedAt,
        finishedAt: fallbackUpdatedAt,
        stopReason: "end_turn",
        unread: false,
        reloadedFromRunning: false,
      };
    }
    const reloadedFromRunning = saved.status === "running";
    const normalizedStatus: SubagentRunStatus = reloadedFromRunning ? "cancelled" : saved.status;
    const stopReason =
      normalizedStatus === "cancelled"
        ? "cancelled"
        : (saved.stopReason as StopReason | "error" | undefined);
    return {
      status: normalizedStatus,
      turns: saved.turns,
      startedAt: saved.startedAt,
      finishedAt: saved.finishedAt ?? fallbackUpdatedAt,
      ...(stopReason === undefined ? {} : { stopReason }),
      ...(saved.error === undefined ? {} : { error: saved.error }),
      unread: reloadedFromRunning ? true : saved.unread === true,
      ...(saved.resultPreview === undefined ? {} : { resultPreview: saved.resultPreview }),
      ...(saved.lastMessagePreview === undefined ? {} : { lastMessagePreview: saved.lastMessagePreview }),
      ...(saved.lastMessageFrom === undefined ? {} : { lastMessageFrom: saved.lastMessageFrom }),
      ...(saved.lastMessageAt === undefined ? {} : { lastMessageAt: saved.lastMessageAt }),
      reloadedFromRunning,
    };
  }

  async resolveManagedSubagent(session: AgentSession, subagentId: string): Promise<ManagedSubagent | undefined> {
    if (session.undoneSubagentIds?.has(subagentId)) return undefined;
    const existing = session.subagents?.get(subagentId);
    if (existing !== undefined) return existing;
    const pending = session.loadingSubagents?.get(subagentId);
    if (pending !== undefined) return await pending;
    const loadPromise = (async (): Promise<ManagedSubagent | undefined> => {
      try {
        const summary = await this.rt.store.getSummaryAsync(subagentId);
        if (summary.subagentParentSessionId !== session.id) return undefined;
        if (summary.subagentState?.undone === true) return undefined;
        const loaded = await this.rt.sessions.loadSessionAsync(
          subagentId,
          session.cwd,
          session.additionalDirectories,
          session.clientSystemPrompt,
          {
            config: this.rt.context.configForSession(session),
            ...(session.configGeneration === undefined ? {} : { configGeneration: session.configGeneration }),
          },
        );
        if (loaded.subagentParentSessionId !== session.id) return undefined;
        const alreadyLoaded = session.subagents?.get(subagentId);
        if (alreadyLoaded !== undefined) return alreadyLoaded;
        this.syncChildFromParent(session, loaded);
        const effectiveEfficientMode = this.rt.context.effectiveEfficientMode(loaded);
        const effectiveOperatorMode = this.rt.context.effectiveOperatorMode(loaded);
        const effectiveYapMode = this.rt.context.effectiveYapMode(loaded);
        const childCfg = this.rt.context.configForSession(loaded);
        loaded.systemPrompt = buildSystemPrompt(loaded.workspace, session.clientSystemPrompt, {
          disabledTools: loaded.disabledTools,
          isSubagent: true,
          fullAccess: loaded.fullAccess === true,
          efficientMode: effectiveEfficientMode,
          operatorMode: effectiveOperatorMode,
          yapMode: effectiveYapMode,
          dataDir: childCfg.dataDir,
          ...(childCfg.instructions === undefined ? {} : { instructions: childCfg.instructions }),
          ...(loaded.remoteInstructionCache === undefined
            ? {}
            : { remoteInstructions: [...loaded.remoteInstructionCache.values()] }),
          ...(childCfg.skills === undefined ? {} : { skills: childCfg.skills }),
          ...(loaded.remoteSkillCatalogs === undefined
            ? {}
            : { remoteSkills: loaded.remoteSkillCatalogs.map(remoteSkillToCatalogSkillInfo) }),
          debug: this.rt.context.performanceLogger(childCfg),
          onInstructionPaths: (paths) => {
            loaded.instructionPaths = paths;
          },
          onAmbientInstructions: (files) => {
            loaded.openingAmbientInstructions = files.map((file) => ({ ...file }));
            loaded.ambientInstructions = files;
          },
          onSkills: (skills) => {
            loaded.startupSkillPaths = skills.map((skill) => skill.path);
            loaded.discoveredSkills = mergeDiscoveredSkills(skills, loaded.discoveredSkills ?? []);
          },
        });
        loaded.efficientModeInjected = effectiveEfficientMode;
        loaded.operatorModeInjected = effectiveOperatorMode;
        loaded.yapModeInjected = effectiveYapMode;
        const fallbackTurns = loaded.transcript.filter((entry) => entry.role === "user").length;
        const restored = this.persistedStatusFromSaved(
          loaded.subagentState,
          loaded.createdAt,
          loaded.updatedAt,
          fallbackTurns,
        );
        const result = restored.status === "completed" ? this.lastSubagentTurnAssistantText(loaded) : undefined;
        const entry: ManagedSubagent = {
          id: loaded.id,
          title: loaded.title ?? "Subagent",
          session: loaded,
          status: restored.status,
          startedAt: restored.startedAt,
          ...(restored.finishedAt === undefined ? {} : { finishedAt: restored.finishedAt }),
          ...(restored.stopReason === undefined ? {} : { stopReason: restored.stopReason }),
          ...(restored.error === undefined ? {} : { error: restored.error }),
          ...(result === undefined ? {} : { result }),
          ...(restored.lastMessagePreview === undefined
            ? result === undefined
              ? {}
              : { lastMessage: { from: "subagent", text: result, at: restored.finishedAt ?? loaded.updatedAt } }
            : {
                lastMessage: {
                  from: restored.lastMessageFrom ?? "subagent",
                  text: restored.lastMessagePreview,
                  at: restored.lastMessageAt ?? restored.finishedAt ?? loaded.updatedAt,
                },
              }),
          turnCount: restored.turns,
          background: false,
          cancelRequested: restored.status === "cancelled",
          unread: restored.unread,
          stepCount: 0,
          runTranscriptStart: loaded.transcript.length,
          ...(restored.reloadedFromRunning ? { reloadedFromRunning: true } : {}),
          runId: 0,
          waiters: new Set(),
        };
        loaded.subagentParentSession = session;
        loaded.subagentEntry = entry;
        if (!this.rt.runningSubagentIds.has(entry.id)) {
          (session.subagents ??= new Map()).set(entry.id, entry);
        }
        return entry;
      } catch {
        return undefined;
      }
    })();
    (session.loadingSubagents ??= new Map()).set(subagentId, loadPromise);
    try {
      return await loadPromise;
    } finally {
      if (session.loadingSubagents?.get(subagentId) === loadPromise) {
        session.loadingSubagents.delete(subagentId);
      }
    }
  }

  listSubagentSnapshots(
    session: AgentSession,
  ): Array<{
    id: string;
    title: string;
    status: SubagentRunStatus;
    turns: number;
    startedAt: string;
    finishedAt?: string;
    stopReason?: StopReason | "error";
    background: boolean;
    unread: boolean;
    cancelling?: boolean;
    waitingForReply?: boolean;
    pendingQuestion?: string;
    activeTool?: string;
    lastTool?: string;
    unreadMessageCount?: number;
    lastUnreadMessage?: string;
    lastMessage?: string;
    lastMessageFrom?: "subagent" | "parent";
    lastMessageAt?: string;
    resultPreview?: string;
    reloadedFromRunning?: boolean;
  }> {
    const byId = new Map<
      string,
      {
        id: string;
        title: string;
        status: SubagentRunStatus;
        turns: number;
        startedAt: string;
        finishedAt?: string;
        stopReason?: StopReason | "error";
        background: boolean;
        unread: boolean;
        cancelling?: boolean;
        waitingForReply?: boolean;
        pendingQuestion?: string;
        activeTool?: string;
        lastTool?: string;
        unreadMessageCount?: number;
        lastMessage?: string;
        lastMessageFrom?: "subagent" | "parent";
        lastMessageAt?: string;
        resultPreview?: string;
        reloadedFromRunning?: boolean;
      }
    >();
    const storedSummaries = session.storedSubagentSummaries ?? new Map<string, SessionSummary>();
    for (const summary of storedSummaries.values()) {
      if (summary.subagentState?.undone === true) continue;
      const restored = this.persistedStatusFromSaved(
        summary.subagentState,
        summary.createdAt,
        summary.updatedAt,
        1,
      );
      const lastMsg = restored.lastMessagePreview ?? restored.resultPreview;
      byId.set(summary.id, {
        id: summary.id,
        title: summary.title ?? "Subagent",
        status: restored.status,
        turns: restored.turns,
        startedAt: restored.startedAt,
        ...(restored.finishedAt === undefined ? {} : { finishedAt: restored.finishedAt }),
        ...(restored.stopReason === undefined ? {} : { stopReason: restored.stopReason }),
        background: false,
        unread: restored.unread,
        ...(lastMsg === undefined ? {} : { lastMessage: lastMsg, lastMessageFrom: restored.lastMessageFrom ?? "subagent" }),
        ...(restored.lastMessageAt === undefined ? {} : { lastMessageAt: restored.lastMessageAt }),
        ...(restored.resultPreview === undefined ? {} : { resultPreview: restored.resultPreview }),
        ...(restored.reloadedFromRunning ? { reloadedFromRunning: true } : {}),
      });
    }
    for (const entry of session.subagents?.values() ?? []) {
      const preview = this.subagentResultPreview(entry);
      const lastMsg = this.subagentLastMessagePreview(entry);
      const displayStatus = entry.status === "running" && entry.cancelRequested ? "cancelling" : entry.status;
      const waitingForReply = entry.status === "running" && entry.pendingReply !== undefined;
      const unreadMessageCount = entry.unreadChildMessages?.length ?? 0;
      const latestUnreadRaw =
        unreadMessageCount > 0
          ? entry.unreadChildMessages![unreadMessageCount - 1]!.text.replace(/\s+/gu, " ").trim()
          : undefined;
      const lastUnreadMessage =
        latestUnreadRaw !== undefined && latestUnreadRaw.length > 0
          ? truncateMiddle(latestUnreadRaw, 180)
          : undefined;
      byId.set(entry.id, {
        id: entry.id,
        title: entry.title,
        status: entry.status,
        turns: entry.turnCount,
        startedAt: entry.startedAt,
        ...(entry.finishedAt === undefined ? {} : { finishedAt: entry.finishedAt }),
        ...(entry.stopReason === undefined ? {} : { stopReason: entry.stopReason }),
        background: entry.background,
        unread: entry.unread,
        ...(displayStatus === "cancelling" ? { cancelling: true } : {}),
        ...(waitingForReply ? { waitingForReply: true, pendingQuestion: truncateMiddle(entry.pendingReply!.question.replace(/\s+/gu, " ").trim(), 160) } : {}),
        ...(entry.status === "running" && entry.activeTool !== undefined ? { activeTool: entry.activeTool } : {}),
        ...(entry.status === "running" && entry.lastTool !== undefined ? { lastTool: entry.lastTool } : {}),
        ...(unreadMessageCount > 0 ? { unreadMessageCount } : {}),
        ...(lastUnreadMessage === undefined ? {} : { lastUnreadMessage }),
        ...(lastMsg === undefined ? {} : { lastMessage: lastMsg.text, lastMessageFrom: lastMsg.from }),
        ...(lastMsg?.at === undefined ? {} : { lastMessageAt: lastMsg.at }),
        ...(preview === undefined ? {} : { resultPreview: preview }),
        ...(entry.reloadedFromRunning ? { reloadedFromRunning: true } : {}),
      });
    }
    for (const id of session.undoneSubagentIds ?? []) {
      byId.delete(id);
    }
    return [...byId.values()].sort((left, right) => left.startedAt.localeCompare(right.startedAt));
  }

  formatAccessModeLiveState(session: AgentSession): string | undefined {
    if (session.planMode) return "Plan mode is read only. Inspect the project and propose a plan. Do not make changes, run commands, or delegate.";
    if (session.fullAccessToggledMidSession !== true) return undefined;
    return session.fullAccess === true
      ? "Access mode update (supersedes the opening system prompt): Full access mode is now active. File tools can access paths outside the workspace roots, and automatic harness permission prompts are disabled for mutating file calls, shell calls, script runs, web fetches, MCP tools, and plugin tools. This only turns off automatic harness prompts and does not override user, skill, or AGENTS.md instructions that require asking before acting."
      : `Access mode update (supersedes the opening system prompt): Full access mode is now off. File tools are restricted to the workspace roots (${session.workspace.roots.join(", ")}), and mutating file calls, shell calls, script runs, web fetches, non-read-only MCP tools, and plugin tools that require approval will request permission.`;
  }

  formatUnreadSubagentNotice(
    session: AgentSession,
    snapshots?: readonly {
      id: string;
      title: string;
      status: string;
      turns: number;
      unread?: boolean;
      waitingForReply?: boolean;
      pendingQuestion?: string;
      unreadMessageCount?: number;
      lastUnreadMessage?: string;
      lastMessage?: string;
      resultPreview?: string;
      reloadedFromRunning?: boolean;
    }[],
  ): string | undefined {
    if (session.subagentParentSessionId !== undefined) return undefined;
    const allUnread = (snapshots ?? this.listSubagentSnapshots(session)).filter(
      (item) =>
        (item.status !== "running" && item.unread === true) ||
        item.waitingForReply === true ||
        (item.unreadMessageCount ?? 0) > 0,
    );
    if (allUnread.length === 0) return undefined;
    const selected = allUnread.slice(-MAX_UNREAD_NOTICE_SUBAGENTS);
    const omitted = allUnread.length - selected.length;
    const lines = selected.map((item) => {
      if (item.waitingForReply === true) {
        const q = item.pendingQuestion !== undefined ? ` — "${truncateMiddle(item.pendingQuestion, 160)}"` : "";
        return `- subagent_id: ${item.id} [waiting_for_reply, turns=${item.turns}]: ${item.title}${q} (reply with subagent_send)`;
      }
      if (item.status === "running" && (item.unreadMessageCount ?? 0) > 0) {
        const previewText = item.lastUnreadMessage ?? item.lastMessage;
        const msg = previewText !== undefined ? ` — ${truncateMiddle(previewText, 160)}` : "";
        return `- subagent_id: ${item.id} [running, ${item.unreadMessageCount} unread msg, turns=${item.turns}]: ${item.title}${msg}`;
      }
      const note = item.reloadedFromRunning
        ? " (was running before session reload and is now cancelled)"
        : item.resultPreview !== undefined
          ? ` — ${truncateMiddle(item.resultPreview, 160)}`
          : "";
      return `- subagent_id: ${item.id} [${item.status}, unread, turns=${item.turns}]: ${item.title}${note}`;
    });
    const header =
      omitted > 0
        ? `Subagent updates (showing ${selected.length} of ${allUnread.length} uncollected results/messages, ${omitted} omitted — call subagent_list to view all or subagent_status to read full output):`
        : "Subagent updates (uncollected results/messages — call subagent_status to read full output or subagent_send to reply):";
    return `${header}\n${lines.join("\n")}`;
  }

  formatUnreadJobNotice(
    jobs?: readonly {
      id: string;
      command: string;
      status: string;
      exitCode: number | null;
      finishedAt?: string;
      unread?: boolean;
      stdoutBytes?: number;
      stderrBytes?: number;
    }[],
  ): string | undefined {
    if (jobs === undefined || jobs.length === 0) return undefined;
    const allUnread = jobs
      .map((job, index) => ({ job, index }))
      .filter(({ job }) => job.status !== "running" && job.unread === true)
      .sort((left, right) => {
        const leftTime = left.job.finishedAt ?? "";
        const rightTime = right.job.finishedAt ?? "";
        if (leftTime !== rightTime) return leftTime.localeCompare(rightTime);
        return left.index - right.index;
      })
      .map(({ job }) => job);
    if (allUnread.length === 0) return undefined;
    const selected = allUnread.slice(-MAX_UNREAD_NOTICE_SUBAGENTS);
    const omitted = allUnread.length - selected.length;
    const lines = selected.map((job) => {
      const statusLabel =
        job.exitCode !== null ? `${job.status}, exit ${job.exitCode}` : job.status;
      const command = truncateMiddle(job.command.replace(/\s+/gu, " ").trim(), 120);
      const streamNote =
        job.stdoutBytes !== undefined || job.stderrBytes !== undefined
          ? ` (stdout ${job.stdoutBytes ?? 0}B, stderr ${job.stderrBytes ?? 0}B)`
          : "";
      return `- job_id: ${job.id} [${statusLabel}, unread]: ${command}${streamNote}`;
    });
    const header =
      omitted > 0
        ? `Finished background shell jobs with unread output (showing ${selected.length} of ${allUnread.length}; call job_list to view all and job_output to read full output):`
        : "Finished background shell jobs with unread output (call job_output to read full output):";
    return `${header}\n${lines.join("\n")}`;
  }

  formatSubagentSnapshot(
    entry: ManagedSubagent,
    options?: {
      waitTimedOutMs?: number;
      interruptedBySiblingQuestion?: boolean;
      unreadMessages?: readonly SubagentMessageRecord[];
    },
  ): {
    output: string;
    rawOutput: Record<string, unknown>;
  } {
    const waitingForReply = entry.status === "running" && entry.pendingReply !== undefined;
    const displayStatus =
      entry.status === "running" && entry.cancelRequested
        ? "cancelling"
        : waitingForReply
          ? "waiting_for_reply"
          : entry.status;
    const lines = [
      `subagent_id: ${entry.id}`,
      `Title: ${entry.title}`,
      `Status: ${displayStatus}`,
      `Turns: ${entry.turnCount}`,
      `Started: ${entry.startedAt}`,
    ];
    if (entry.finishedAt !== undefined) lines.push(`Finished: ${entry.finishedAt}`);
    if (entry.stopReason !== undefined) lines.push(`Stop reason: ${entry.stopReason}`);
    const latestText =
      entry.status === "running"
        ? this.lastSubagentAssistantText(entry.session, entry.runTranscriptStart)
        : entry.result;
    const rawUnreadMessages = options?.unreadMessages ?? entry.unreadChildMessages ?? [];
    const unreadMessages =
      waitingForReply && entry.pendingReply !== undefined
        ? rawUnreadMessages.filter((msg) => msg.id !== entry.pendingReply!.messageId)
        : rawUnreadMessages;
    const recentMessages = entry.recentMessages ?? [];
    if (entry.status === "running") {
      lines.push(`Steps: ${entry.stepCount}`);
      if (entry.activeTool !== undefined) lines.push(`Current activity: ${entry.activeTool}`);
      else if (entry.lastTool !== undefined) lines.push(`Last activity: ${entry.lastTool}`);
      if (waitingForReply && entry.pendingReply !== undefined) {
        lines.push(`Waiting for reply: yes`);
        lines.push(
          `Note: Subagent is paused waiting for your reply. Use subagent_send with subagent_id: "${entry.id}" to respond.`,
        );
        lines.push("", "Pending question:", entry.pendingReply.question);
      } else if (options?.interruptedBySiblingQuestion === true) {
        lines.push("Note: Returned early because another subagent is waiting for your reply; this subagent is still running.");
      } else if (options?.waitTimedOutMs !== undefined) {
        lines.push(`Wait timed out after ${options.waitTimedOutMs} ms; subagent is still running.`);
      } else if (entry.cancelRequested) {
        lines.push("Note: Cancellation requested; subagent is still unwinding.");
      } else {
        lines.push("Note: Still running.");
      }
      if (unreadMessages.length > 0) {
        lines.push("", "Unread messages from subagent:");
        for (const msg of unreadMessages) {
          lines.push(`- [${msg.at}] ${msg.text}`);
        }
      }
      if (latestText !== undefined) {
        lines.push("", "Latest output:", latestText);
      }
    } else if (entry.status === "completed") {
      if (unreadMessages.length > 0) {
        lines.push("", "Unread messages from subagent:");
        for (const msg of unreadMessages) {
          lines.push(`- [${msg.at}] ${msg.text}`);
        }
      }
      lines.push("", "Result:", latestText ?? "(subagent returned no final text)");
    } else if (entry.status === "failed") {
      lines.push("", `Error: ${entry.error ?? "Subagent failed."}`);
      if (unreadMessages.length > 0) {
        lines.push("", "Unread messages from subagent:");
        for (const msg of unreadMessages) {
          lines.push(`- [${msg.at}] ${msg.text}`);
        }
      }
      if (latestText !== undefined) {
        lines.push("", "Last output:", latestText);
      }
    } else {
      lines.push(
        "",
        entry.reloadedFromRunning
          ? "Note: Subagent was running before session reload and is now cancelled."
          : "Note: Subagent was cancelled.",
      );
      if (unreadMessages.length > 0) {
        lines.push("", "Unread messages from subagent:");
        for (const msg of unreadMessages) {
          lines.push(`- [${msg.at}] ${msg.text}`);
        }
      }
      if (latestText !== undefined) {
        lines.push("", "Last output:", latestText);
      }
    }
    if (entry.lastMessage !== undefined && entry.lastMessage.text !== latestText && entry.lastMessage.text !== entry.pendingReply?.question) {
      lines.push("", `Last message (${entry.lastMessage.from} at ${entry.lastMessage.at}):`, entry.lastMessage.text);
    }
    const rawOutput: Record<string, unknown> = {
      session_id: entry.id,
      subagent_id: entry.id,
      title: entry.title,
      status: displayStatus,
      ...(displayStatus === "cancelling" ? { cancelling: true } : {}),
      ...(waitingForReply && entry.pendingReply !== undefined
        ? {
            waiting_for_reply: true,
            pending_question: entry.pendingReply.question,
            pending_question_at: entry.pendingReply.requestedAt,
          }
        : {}),
      turns: entry.turnCount,
      unread: entry.unread,
      started_at: entry.startedAt,
      ...(entry.finishedAt === undefined ? {} : { finished_at: entry.finishedAt }),
      ...(entry.stopReason === undefined ? {} : { stop_reason: entry.stopReason }),
      ...(entry.status === "running"
        ? {
            steps: entry.stepCount,
            ...(entry.activeTool === undefined ? {} : { current_activity: entry.activeTool }),
            ...(entry.lastTool === undefined ? {} : { last_activity: entry.lastTool }),
          }
        : {}),
      ...(options?.waitTimedOutMs === undefined
        ? {}
        : { wait_timed_out: true, timeout_ms: options.waitTimedOutMs }),
      ...(latestText === undefined ? {} : { result: latestText }),
      ...(entry.lastMessage === undefined
        ? {}
        : {
            last_message: entry.lastMessage.text,
            last_message_from: entry.lastMessage.from,
            last_message_at: entry.lastMessage.at,
          }),
      ...(unreadMessages.length > 0 ? { unread_messages: unreadMessages } : {}),
      ...(recentMessages.length > 0 ? { recent_messages: recentMessages } : {}),
      ...(entry.error === undefined ? {} : { error: entry.error }),
    };
    return { output: lines.join("\n"), rawOutput };
  }

  async waitForManagedSubagent(
    entry: ManagedSubagent,
    timeoutMs: number,
    signal: AbortSignal,
    options?: { ignorePendingReply?: boolean; siblingInterruptWaiters?: Set<() => void> },
  ): Promise<{ timedOut: boolean; waitingForReply?: boolean; interruptedBySiblingQuestion?: boolean }> {
    if (signal.aborted) throw abortError();
    if (entry.status !== "running") return { timedOut: false };
    if (options?.ignorePendingReply !== true && entry.pendingReply !== undefined) {
      return { timedOut: false, waitingForReply: true };
    }
    return await new Promise<{ timedOut: boolean; waitingForReply?: boolean; interruptedBySiblingQuestion?: boolean }>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        entry.waiters.delete(onDone);
        options?.siblingInterruptWaiters?.delete(onSiblingInterrupt);
      };
      const finish = (timedOut: boolean, waitingForReply = false, interruptedBySiblingQuestion = false) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({
          timedOut,
          ...(waitingForReply ? { waitingForReply: true } : {}),
          ...(interruptedBySiblingQuestion ? { interruptedBySiblingQuestion: true } : {}),
        });
      };
      const onDone = () => {
        if (entry.status !== "running") {
          finish(false, false, false);
          return;
        }
        if (options?.ignorePendingReply !== true && entry.pendingReply !== undefined) {
          finish(false, true, false);
        }
      };
      const onSiblingInterrupt = () => {
        if (entry.status === "running" && entry.pendingReply === undefined) {
          finish(false, false, true);
        }
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(abortError());
      };
      entry.waiters.add(onDone);
      options?.siblingInterruptWaiters?.add(onSiblingInterrupt);
      signal.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs > 0) {
        timer = setTimeout(() => finish(entry.status === "running"), timeoutMs);
        timer.unref?.();
      }
    });
  }
}
