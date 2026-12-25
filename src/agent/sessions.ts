import { APP_TITLE } from "../version.js";
import { isNoConfigEnv, loadConfig, parseReasoningEffort, type HarnessConfig } from "../config.js";
import { DEFAULT_ARCHIVED_MESSAGE_LIMIT, trimArchivedMessages } from "../context.js";
import type { SkillInfo } from "../extensibility.js";
import { applyEfficientModeToPrompt, buildSystemPrompt } from "../prompt.js";
import { SessionNotFoundError, type StoredSession } from "../sessionStore.js";
import { ShellJobManager, type ForegroundCancelResult } from "../tools.js";
import type { AgentHost, ClientSystemPrompt } from "../types.js";
import { Workspace } from "../workspace.js";
import { errorMessage, expandDisabledTools, newId, toStoredSession } from "./helpers.js";
import type { AgentSession } from "./types.js";
import type { AgentRuntime } from "./runtime.js";

export class SessionManager {
  constructor(private readonly rt: AgentRuntime) {}

  async newSession(
    cwd: string,
    additionalDirectories: readonly string[] = [],
    clientSystemPrompt?: ClientSystemPrompt,
    options?: { disabledTools?: readonly string[]; fullAccess?: boolean; efficientMode?: boolean; subagentParentSessionId?: string; persist?: boolean; config?: HarnessConfig; configGeneration?: number },
  ): Promise<AgentSession> {
    const effectiveConfig = options?.config ?? this.rt.config;
    const debug = this.rt.context.performanceLogger(effectiveConfig);
    const started = performance.now();
    debug?.(`Performance: session setup started roots=${1 + additionalDirectories.length}`);
    const fullAccess = options?.fullAccess ?? (effectiveConfig.fullAccess === true);
    const efficientModeOverride = options?.efficientMode;
    const effectiveEfficientMode = efficientModeOverride ?? (effectiveConfig.efficientMode === true);
    const workspaceStarted = performance.now();
    const workspace = new Workspace(cwd, additionalDirectories, {
      allowOutsideRoots: fullAccess,
    });
    debug?.(`Performance: workspace setup duration_ms=${Math.round(performance.now() - workspaceStarted)}`);
    const now = new Date().toISOString();
    const disabledTools = expandDisabledTools(options?.disabledTools);
    let instructionPaths: string[] = [];
    let discoveredSkills: SkillInfo[] = [];
    const session: AgentSession = {
      id: newId("ph"),
      cwd: workspace.cwd,
      additionalDirectories: [...workspace.roots.slice(1)],
      workspace,
      systemPrompt: buildSystemPrompt(workspace, clientSystemPrompt, {
        ...(disabledTools === undefined ? {} : { disabledTools }),
        fullAccess,
        efficientMode: effectiveEfficientMode,
        debug,
        onInstructionPaths: (paths) => {
          instructionPaths = paths;
        },
        onSkills: (skills) => {
          discoveredSkills = skills;
        },
      }),
      instructionPaths,
      discoveredSkills,
      createdAt: now,
      updatedAt: now,
      ...(clientSystemPrompt === undefined ? {} : { clientSystemPrompt }),
      ...(disabledTools === undefined ? {} : { disabledTools }),
      ...(options?.subagentParentSessionId === undefined ? {} : { subagentParentSessionId: options.subagentParentSessionId }),
      model: effectiveConfig.model,
      reasoningEffort: effectiveConfig.reasoningEffort ?? "default",
      config: structuredClone(effectiveConfig),
      configGeneration: options?.configGeneration ?? this.rt.configReloadGeneration,
      fullAccess,
      ...(efficientModeOverride === undefined ? {} : { efficientMode: efficientModeOverride }),
      efficientModeInjected: effectiveEfficientMode,
      ...(effectiveConfig.contextWindow === undefined
        ? {}
        : { contextWindow: effectiveConfig.contextWindow }),
      messages: [],
      archivedMessages: [],
      transcript: [],
      mcpTools: [],
      shellJobs: new ShellJobManager(),
      todos: [],
      loadedSkills: [],
      childSessionIds: [],
      cursors: [],
      undoStack: [],
      redoStack: [],
      hooks: [],
      pluginTools: [],
      extensionsLoaded: false,
      // A new session cannot have saved subagents yet, so there is nothing to look up.
      storedSubagentsLoaded: true,
      storedSubagentSummaries: new Map(),
    };
    if (options?.persist !== false) {
      const saveStarted = performance.now();
      let saveStatus = "failed";
      try {
        await this.rt.store.saveAsync(toStoredSession(session));
        saveStatus = "completed";
      } finally {
        debug?.(`Performance: initial session save session=${session.id} status=${saveStatus} duration_ms=${Math.round(performance.now() - saveStarted)}`);
      }
    }
    debug?.(`Performance: session setup finished session=${session.id} duration_ms=${Math.round(performance.now() - started)}`);
    return session;
  }

  hydrateLoadedSession(
    stored: StoredSession,
    cwd?: string,
    additionalDirectories?: readonly string[],
    clientSystemPrompt?: ClientSystemPrompt,
    options?: { config?: HarnessConfig; configGeneration?: number },
  ): AgentSession {
    const effectiveConfig = options?.config ?? this.rt.config;
    const effectiveCwd = cwd ?? stored.cwd;
    const effectiveAdditional =
      additionalDirectories !== undefined
        ? additionalDirectories
        : stored.additionalDirectories;
    const fullAccess = stored.fullAccess ?? (effectiveConfig.fullAccess === true);
    const efficientModeOverride = stored.efficientMode;
    const effectiveEfficientMode = efficientModeOverride ?? (effectiveConfig.efficientMode === true);
    const workspace = new Workspace(effectiveCwd, effectiveAdditional, {
      allowOutsideRoots: fullAccess,
    });
    const effectiveSystemPrompt = clientSystemPrompt ?? stored.clientSystemPrompt;
    const archivedMessages = [...(stored.archivedMessages ?? [])];
  trimArchivedMessages(
      archivedMessages,
      Math.max(1, Math.floor(effectiveConfig.archivedMessageLimit ?? DEFAULT_ARCHIVED_MESSAGE_LIMIT)),
    );
    let instructionPaths: string[] = [];
    let discoveredSkills: SkillInfo[] = [];
    const session: AgentSession = {
      ...stored,
      cwd: workspace.cwd,
      additionalDirectories: [...workspace.roots.slice(1)],
      workspace,
      systemPrompt: buildSystemPrompt(workspace, effectiveSystemPrompt, {
        fullAccess,
        efficientMode: effectiveEfficientMode,
        debug: this.rt.context.performanceLogger(effectiveConfig),
        onInstructionPaths: (paths) => {
          instructionPaths = paths;
        },
        onSkills: (skills) => {
          discoveredSkills = skills;
        },
      }),
      instructionPaths,
      discoveredSkills,
      ...(effectiveSystemPrompt === undefined
        ? { clientSystemPrompt: undefined }
        : { clientSystemPrompt: effectiveSystemPrompt }),
      model: stored.model ?? effectiveConfig.model,
      // An old "off" omitted the setting on the wire. Only newly saved "disabled" is explicit.
      reasoningEffort: stored.reasoningEffort === "default" || stored.reasoningEffort === "off"
        ? "default"
        : stored.reasoningEffort === "disabled"
          ? "off"
          : parseReasoningEffort(stored.reasoningEffort) ?? effectiveConfig.reasoningEffort ?? "default",
      config: structuredClone(effectiveConfig),
      configGeneration: options?.configGeneration ?? this.rt.configReloadGeneration,
      fullAccess,
      planMode: stored.planMode === true,
      approvedWebSites:
        stored.approvedWebSites !== undefined && stored.approvedWebSites.length > 0
          ? new Set(stored.approvedWebSites)
          : undefined,
      ...(efficientModeOverride === undefined ? { efficientMode: undefined } : { efficientMode: efficientModeOverride }),
      efficientModeInjected: effectiveEfficientMode,
      ...(effectiveConfig.contextWindow === undefined
        ? {}
        : { contextWindow: effectiveConfig.contextWindow }),
      ...(stored.tokenUsage === undefined ? {} : { tokenUsage: { ...stored.tokenUsage } }),
      messages: stored.messages,
      archivedMessages: [...archivedMessages],
      transcript: stored.transcript,
      mcpTools: [],
      shellJobs: new ShellJobManager(),
      todos: stored.todos ?? [],
      loadedSkills: stored.loadedSkills ?? [],
      childSessionIds: stored.childSessionIds ?? [],
      cursors: stored.cursors ?? [],
      undoStack: [],
      redoStack: [],
      hooks: [],
      pluginTools: [],
      extensionsLoaded: false,
      providerResponseState:
        stored.responsesChainingDisabled !== true &&
        stored.providerResponseId !== undefined &&
        stored.providerResponseNextInputIndex !== undefined
          ? {
              responseId: stored.providerResponseId,
              nextInputIndex: stored.providerResponseNextInputIndex,
            }
          : undefined,
      ...(stored.responsesChainingDisabled === true ? { responsesChainingDisabled: true } : {}),
      deleted: false,
    };
    this.rt.context.repairSessionHistory(session);
    return session;
  }

  cancelForegroundCommand(session: AgentSession, commandId: string): ForegroundCancelResult {
    const direct = session.shellJobs.cancelForeground(commandId);
    if (direct.status !== "not_found") return direct;
    for (const subagent of session.subagents?.values() ?? []) {
      const nested = this.cancelForegroundCommand(subagent.session, commandId);
      if (nested.status !== "not_found") return nested;
    }
    return direct;
  }

  async loadSessionAsync(
    id: string,
    cwd?: string,
    additionalDirectories?: readonly string[],
    clientSystemPrompt?: ClientSystemPrompt,
    options?: { persist?: boolean; config?: HarnessConfig; configGeneration?: number },
  ): Promise<AgentSession> {
    if (options?.persist === false) {
      const stored = await this.rt.store.loadAsync(id);
      return this.hydrateLoadedSession(stored, cwd, additionalDirectories, clientSystemPrompt, options);
    }
    let session!: AgentSession;
    await this.rt.store.updateAsync(id, (stored) => {
      session = this.hydrateLoadedSession(stored, cwd, additionalDirectories, clientSystemPrompt, options);
      session.updatedAt = new Date().toISOString();
      const hydrated = toStoredSession(session);
      Object.assign(stored, hydrated);
      for (const key of ["providerResponseId", "providerResponseNextInputIndex", "providerPromptTokens", "providerPromptMessageCount"] as const) {
        if (hydrated[key] === undefined) delete stored[key];
      }
      session.pendingTokenUsagePersist = false;
      return true;
    });
    return session;
  }

  async forkSession(
    source: AgentSession,
    cwd?: string,
    additionalDirectories?: readonly string[],
    clientSystemPrompt?: ClientSystemPrompt,
    options?: { linkParent?: boolean; persist?: boolean },
  ): Promise<AgentSession> {
    const now = new Date().toISOString();
    const sourceCfg = this.rt.context.configForSession(source);
    const fullAccess = source.fullAccess === true;
    const efficientModeOverride = source.efficientMode;
    const effectiveEfficientMode = efficientModeOverride ?? (sourceCfg.efficientMode === true);
    const workspace = new Workspace(
      cwd ?? source.cwd,
      additionalDirectories !== undefined
        ? additionalDirectories
        : source.additionalDirectories,
      { allowOutsideRoots: fullAccess },
    );
    const effectiveSystemPrompt = clientSystemPrompt ?? source.clientSystemPrompt;
    const forkedArchived = structuredClone(source.archivedMessages);
  trimArchivedMessages(forkedArchived, this.rt.context.archivedMessageLimit(source));
    let instructionPaths: string[] = [];
    let discoveredSkills: SkillInfo[] = [];
    const session: AgentSession = {
      id: newId("ph"),
      cwd: workspace.cwd,
      additionalDirectories: [...workspace.roots.slice(1)],
      workspace,
      systemPrompt: buildSystemPrompt(workspace, effectiveSystemPrompt, {
        fullAccess,
        efficientMode: effectiveEfficientMode,
        debug: this.rt.context.performanceLogger(this.rt.context.configForSession(source)),
        onInstructionPaths: (paths) => {
          instructionPaths = paths;
        },
        onSkills: (skills) => {
          discoveredSkills = skills;
        },
      }),
      instructionPaths,
      discoveredSkills,
      ...(effectiveSystemPrompt === undefined
        ? {}
        : { clientSystemPrompt: effectiveSystemPrompt }),
      createdAt: now,
      updatedAt: now,
      ...(source.title === undefined ? {} : { title: source.title }),
      model: source.model,
      reasoningEffort: source.reasoningEffort,
      supportsImages: source.supportsImages,
      supportedEfforts: source.supportedEfforts,
      fullAccess,
      planMode: source.planMode === true,
      ...(source.approvedWebSites !== undefined && source.approvedWebSites.size > 0
        ? { approvedWebSites: new Set(source.approvedWebSites) }
        : {}),
      ...(efficientModeOverride === undefined ? {} : { efficientMode: efficientModeOverride }),
      efficientModeInjected: effectiveEfficientMode,
      ...(source.contextWindow === undefined ? {} : { contextWindow: source.contextWindow }),
      ...(source.maxOutputTokens === undefined
        ? {}
        : { maxOutputTokens: source.maxOutputTokens }),
      ...(source.historySummary === undefined
        ? {}
        : { historySummary: source.historySummary }),
      ...(source.lastCompaction === undefined
        ? {}
        : { lastCompaction: { ...source.lastCompaction } }),
      ...(source.contextUsedTokens === undefined
        ? {}
        : { contextUsedTokens: source.contextUsedTokens }),
      ...(source.providerPromptTokens === undefined
        ? {}
        : { providerPromptTokens: source.providerPromptTokens }),
      ...(source.providerPromptMessageCount === undefined
        ? {}
        : { providerPromptMessageCount: source.providerPromptMessageCount }),
      ...(source.tokenEstimateRatio === undefined
        ? {}
        : { tokenEstimateRatio: source.tokenEstimateRatio }),
      ...(source.lastCacheUsage === undefined ? {} : { lastCacheUsage: { ...source.lastCacheUsage } }),
      messages: structuredClone(source.messages),
      archivedMessages: forkedArchived,
      // Child session IDs are owned by the original session; do not reparent
      // historical child streams when a conversation is forked.
      transcript: structuredClone(source.transcript.filter((entry) => !entry.event?.type.startsWith("subagent_"))),
      mcpTools: [],
      shellJobs: new ShellJobManager(),
      todos: structuredClone(source.todos ?? []),
      loadedSkills: (source.loadedSkills ?? []).map((skill) => ({ ...skill })),
      parentSessionId: source.id,
      childSessionIds: [],
      cursors: [],
      undoStack: [],
      redoStack: [],
      hooks: [],
      pluginTools: [],
      extensionsLoaded: false,
      config: structuredClone(this.rt.context.configForSession(source)),
      configGeneration: source.configGeneration ?? this.rt.configReloadGeneration,
      storedSubagentsLoaded: true,
      storedSubagentSummaries: new Map(),
      deleted: false,
    };
    await this.rt.store.copyShellOutputAsync(source.id, session.id);
    if (options?.persist !== false) {
      await this.rt.store.saveAsync(toStoredSession(session));
    }
    if (options?.linkParent !== false) await this.linkForkAsync(source, session);
    return session;
  }

  async linkForkAsync(source: AgentSession, forked: AgentSession): Promise<void> {
    if (source.deleted === true) {
      throw new SessionNotFoundError(`Unknown session: ${source.id}`);
    }
    const previous = source.childSessionIds;
    source.childSessionIds = [...(previous ?? []), forked.id];
    try {
      await this.persistSessionAsync(source, undefined, { requireExisting: true });
    } catch (error) {
      source.childSessionIds = previous;
      throw error;
    }
  }

  async branchSessionAsync(source: AgentSession, title?: string): Promise<AgentSession> {
    const branch = await this.forkSession(source, undefined, undefined, undefined, {
      linkParent: false,
      persist: false,
    });
    const requested = title?.trim();
    if (requested !== undefined && requested.length > 0) {
      branch.title = requested.length <= 100 ? requested : `${requested.slice(0, 97)}...`;
    }
    await this.persistSessionAsync(branch);
    try {
      await this.linkForkAsync(source, branch);
    } catch (error) {
      await this.rt.store.deleteAsync(branch.id).catch(() => {});
      throw error;
    }
    return branch;
  }

  async persistSessionAsync(
    session: AgentSession,
    host?: AgentHost,
    options?: { requireExisting?: boolean },
  ): Promise<void> {
    if (session.deleted === true) return;
    const tokenUsageAtStart = session.tokenUsage;
    try {
      session.updatedAt = new Date().toISOString();
      await this.rt.store.saveAsync(toStoredSession(session), options);
      if (session.tokenUsage === tokenUsageAtStart) {
        session.pendingTokenUsagePersist = false;
      }
    } catch (error) {
      host?.debug?.(`Could not save session ${session.id}: ${errorMessage(error)}`);
      throw error;
    }
  }

  setSessionModel(session: AgentSession, model: string): void {
    if (session.model === model) return;
    session.model = model;
    session.supportsImages = undefined;
    session.supportedEfforts = undefined;
    session.compactionOutputCap = undefined;
    session.providerPromptTokens = undefined;
    session.providerPromptMessageCount = undefined;
    session.tokenEstimateRatio = undefined;
    session.providerResponseState = undefined;
    session.responsesChainingDisabled = false;
    session.reasoningIncludeDisabled = false;
    session.promptCacheKeyDisabled = false;
    this.rt.compaction.resetPrecompute(session, true);
  }

  setSessionFullAccess(session: AgentSession, fullAccess: boolean): void {
    if (session.fullAccess === fullAccess && session.workspace.allowOutsideRoots === fullAccess) {
      return;
    }
    session.fullAccess = fullAccess;
    session.workspace.allowOutsideRoots = fullAccess;
    if (session.messages.length === 0) {
      session.fullAccessToggledMidSession = undefined;
      const effectiveEfficientMode = this.rt.context.effectiveEfficientMode(session);
      session.systemPrompt = buildSystemPrompt(session.workspace, session.clientSystemPrompt, {
        ...(session.disabledTools === undefined ? {} : { disabledTools: session.disabledTools }),
        fullAccess,
        efficientMode: effectiveEfficientMode,
        debug: this.rt.context.performanceLogger(this.rt.context.configForSession(session)),
        onInstructionPaths: (paths) => {
          session.instructionPaths = paths;
        },
        onSkills: (skills) => {
          session.discoveredSkills = skills;
        },
      });
      session.efficientModeInjected = effectiveEfficientMode;
    } else {
      session.fullAccessToggledMidSession = true;
    }
    for (const child of session.activeSubagents ?? []) {
      this.setSessionFullAccess(child, fullAccess);
    }
    for (const entry of session.subagents?.values() ?? []) {
      this.setSessionFullAccess(entry.session, fullAccess);
    }
  }

  reloadConfig(nextConfig?: HarnessConfig): void {
    const reloaded = nextConfig ?? loadConfig().config;
    const currentDataDir = this.rt.config.dataDir;
    const mutable = this.rt.config as unknown as Record<string, unknown>;
    for (const key of Object.keys(mutable)) {
      delete mutable[key];
    }
    Object.assign(this.rt.config, reloaded, {
      dataDir: currentDataDir,
      ...(this.rt.forceFullAccess ? { fullAccess: true } : {}),
    });
    this.rt.configReloadGeneration += 1;
    this.rt.catalog?.invalidate?.();
  }

  setSessionEfficientMode(session: AgentSession, efficientMode: boolean): void {
    const updated = applyEfficientModeToPrompt(
      session.systemPrompt,
      efficientMode,
      session.efficientModeInjected === true,
    );
    if (
      session.efficientMode === efficientMode &&
      session.systemPrompt === updated.systemPrompt &&
      session.efficientModeInjected === updated.injected
    ) {
      return;
    }
    session.efficientMode = efficientMode;
    session.systemPrompt = updated.systemPrompt;
    session.efficientModeInjected = updated.injected;
    for (const child of session.activeSubagents ?? []) {
      this.setSessionEfficientMode(child, efficientMode);
    }
    for (const entry of session.subagents?.values() ?? []) {
      this.setSessionEfficientMode(entry.session, efficientMode);
    }
  }

  async closeConfigUi(): Promise<void> {
    this.rt.configUiGeneration += 1;
    const starting = this.rt.configUiStarting;
    const existing = this.rt.configUiServer;
    this.rt.configUiStarting = undefined;
    this.rt.configUiServer = undefined;
    this.rt.configUiStartupWaiters.clear();
    const active = existing ?? (starting !== undefined ? await starting.catch(() => undefined) : undefined);
    if (active !== undefined) {
      await active.close();
    }
  }

  async handleConfigCommand(arg?: string, signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) return "";
    const normalized = (arg ?? "").trim().toLowerCase();
    if (normalized === "close" || normalized === "stop") {
      if (this.rt.configUiServer === undefined && this.rt.configUiStarting === undefined) {
        return `${APP_TITLE} settings helper is not running.`;
      }
      await this.closeConfigUi();
      return `Closed the ${APP_TITLE} settings helper.`;
    }
    const noOpen = normalized === "--no-open" || normalized === "no-open";
    if (normalized.length > 0 && !noOpen) {
      return "Usage: /config [--no-open|close]";
    }
    let handle = this.rt.configUiServer;
    if (handle === undefined) {
      const waiter = { signal };
      this.rt.configUiStartupWaiters.add(waiter);
      if (this.rt.configUiStarting === undefined) {
        const generation = this.rt.configUiGeneration;
        this.rt.configUiStarting = (async () => {
          const { startConfigUiServer } = await import("../configUi.js");
          const started = await startConfigUiServer({
            open: false,
            allowSaveWhileRunning: true,
            onSaved: () => {
              this.reloadConfig();
            },
          });
          const hasLiveWaiter = [...this.rt.configUiStartupWaiters].some((entry) => !entry.signal?.aborted);
          if (this.rt.configUiGeneration !== generation || !hasLiveWaiter) {
            await started.close();
            return undefined;
          }
          this.rt.configUiServer = started;
          void started.waitUntilClosed().then(() => {
            if (this.rt.configUiServer === started) this.rt.configUiServer = undefined;
          });
          return started;
        })().finally(() => {
          if (this.rt.configUiGeneration === generation) {
            this.rt.configUiStarting = undefined;
            this.rt.configUiStartupWaiters.clear();
          }
        });
      }
      try {
        handle = await this.rt.configUiStarting;
      } finally {
        this.rt.configUiStartupWaiters.delete(waiter);
      }
    }
    if (signal?.aborted) return "";
    if (handle === undefined || this.rt.configUiServer !== handle) {
      return `Closed the ${APP_TITLE} settings helper.`;
    }
    let opened = false;
    if (!noOpen) {
      const { openBrowser } = await import("../configUi.js");
      if (signal?.aborted) return "";
      if (this.rt.configUiServer !== handle) {
        return `Closed the ${APP_TITLE} settings helper.`;
      }
      opened = openBrowser(handle.url);
    }
    return (
      `${APP_TITLE} settings helper running at ${handle.url}` +
      (noOpen
        ? ""
        : opened
          ? " (opened in your browser)."
          : " (open this URL in your browser).") +
      (isNoConfigEnv()
        ? " Saved changes will not apply in this run because clean-slate mode (--no-config / POCKET_HARNESS_NO_CONFIG) is active; restart normally to use them."
        : " Start a new thread after saving. Running sessions keep their current settings. Changing dataDir requires a restart.") +
      " Click 'Close helper' in the page or run /config close when finished."
    );
  }

  handleEfficientModeCommand(session: AgentSession, arg?: string): { changed: boolean; notice: string } {
    const normalized = (arg ?? "").trim().toLowerCase();
    const current = this.rt.context.effectiveEfficientMode(session);
    if (normalized === "status") {
      return {
        changed: false,
        notice: `Efficient mode is currently ${current ? "enabled" : "disabled"}.`,
      };
    }
    let next: boolean;
    if (normalized.length === 0) {
      next = !current;
    } else if (normalized === "on" || normalized === "enable" || normalized === "true") {
      next = true;
    } else if (normalized === "off" || normalized === "disable" || normalized === "false") {
      next = false;
    } else {
      return {
        changed: false,
        notice: "Usage: /efficient-mode [on|off|status]",
      };
    }
    const previousOverride = session.efficientMode;
    this.setSessionEfficientMode(session, next);
    return {
      changed: previousOverride !== next,
      notice: `Efficient mode ${next ? "enabled" : "disabled"}.`,
    };
  }
}
