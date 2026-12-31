import * as acp from "@agentclientprotocol/sdk/unstable";
import { HarnessCore, type AgentSession } from "../agent.js";
import { ModelCatalog, applyModelMetadata, type CatalogModel } from "../catalog.js";
import { type HarnessConfig } from "../config.js";
import { warmCurrentProcessIdentity } from "../fileLock.js";
import { McpManager } from "../mcp.js";
import { SessionNotFoundError, SessionStore } from "../sessionStore.js";
import type { ClientSystemPrompt, StopReason, TokenUsage } from "../types.js";
import { WorkspaceError } from "../workspace.js";
import { type AcpCursorDelivery, buildAcpUsageUpdate, debugLog, errorMessage, isRecord } from "./helpers.js";
import { type AcpHost } from "./host.js";
import { createMcpSessionService, createSuggestionService } from "./appServices.js";
import { configOptionsForSession, type PendingConfigChanges, toInternalError } from "./configOptions.js";

export interface ActivePrompt {
  controller: AbortController;
  session: AgentSession;
  recordTurnUsage: (usage: TokenUsage) => void;
  host?: AcpHost;
  turnDone?: Promise<{ stopReason: StopReason; usage?: ReturnType<typeof import("./helpers.js").toPromptResponseUsage> }>;
  supersededBySteer?: () => void;
  takeSegmentUsage?: () => ReturnType<typeof import("./helpers.js").toPromptResponseUsage>;
}

export function createAcpAppContext(
  config: HarnessConfig,
  options?: { forceFullAccess?: boolean },
) {
  const store = new SessionStore(config.dataDir);
  const sessionListSnapshots = new Map<string, {
    cwd: string | undefined;
    archived: acp.SessionArchiveFilter;
    expiresAt: number;
    sessions: acp.SessionInfo[];
  }>();
  const catalog = new ModelCatalog(config, (message) => debugLog(config, message));
  const sessions = new Map<string, AgentSession>();
  const core = new HarnessCore(config, store, catalog, { ...options, activeSessions: () => sessions.values() });
  const mcpManager = new McpManager((message) => debugLog(config, message));
  void catalog.ensureLoaded();
  void warmCurrentProcessIdentity();
  const loadingSessions = new Map<string, Promise<AgentSession>>();
  const pendingConfigChanges = new Map<string, PendingConfigChanges>();
  const pendingCatalogModels = new Map<string, CatalogModel[]>();
  const sessionModels = new Map<string, CatalogModel[]>();
  const modelsForSession = async (
    session: AgentSession,
    options?: { maxWaitMs?: number },
  ): Promise<CatalogModel[]> => {
    if (core.isLiveConfigSession(session)) {
      const models = await catalog.ensureLoaded(options);
      if (core.isLiveConfigSession(session)) {
        sessionModels.set(session.id, models);
        return models;
      }
    }
    return sessionModels.get(session.id) ?? (session.model.length > 0 ? [{ id: session.model, name: session.model }] : []);
  };
  let activeClient: acp.AgentContext | undefined;
  catalog.setUpdatedListener((models) => {
    const client = activeClient;
    if (client === undefined) return;
    for (const session of sessions.values()) {
      if (!core.isLiveConfigSession(session)) continue;
      sessionModels.set(session.id, models);
      const sessionCfg = session.config ?? config;
      let usageWindowChanged = false;
      if (activePrompts.has(session.id)) {
        pendingCatalogModels.set(session.id, models);
      } else {
        const before = core.usageWindow(session);
        applyModelMetadata(session, sessionCfg, models);
        const after = core.usageWindow(session);
        usageWindowChanged =
          before.size !== after.size || before.inputLimit !== after.inputLimit;
      }
      void notifyDuringPrompt(client, session, {
        sessionUpdate: "config_option_update",
        configOptions: configOptionsForSession(models, session, pendingConfigChanges.get(session.id)),
      }).catch((error: unknown) => {
        debugLog(config, `Could not publish refreshed catalog options: ${errorMessage(error)}`);
      });
      if (usageWindowChanged && session.contextUsedTokens !== undefined) {
        const { size, inputLimit } = core.usageWindow(session);
        void notifyDuringPrompt(
          client,
          session,
          buildAcpUsageUpdate({
            used: session.contextUsedTokens,
            size,
            inputLimit,
            cacheUsage: session.lastCacheUsage as Record<string, unknown> | undefined,
          }),
        ).catch((error: unknown) => {
          debugLog(config, `Could not publish refreshed usage window: ${errorMessage(error)}`);
        });
      }
    }
  });
  const cursorDeliveries = new Map<string, AcpCursorDelivery>();
  const mcpActiveSessions = new Set<string>();
  const activePrompts = new Map<string, ActivePrompt>();
  const notifyDuringPrompt = (
    client: acp.AgentContext,
    session: AgentSession | string,
    update: acp.SessionUpdate | { sessionUpdate: "token_usage"; usage: TokenUsage; model?: string },
    recipientSessionId = typeof session === "string" ? session : session.id,
  ): Promise<void> => {
    const send = () => client.notify("session/update", { sessionId: recipientSessionId, update } as never);
    if (typeof session === "string") return send();
    const active = activePrompts.get(session.id);
    return (active?.session === session ? active.host?.sendLiveNotification(send) : undefined) ?? send();
  };
  const startingPrompts = new Map<string, AbortController>();
  const isPromptActive = (sessionId: string): boolean =>
    activePrompts.has(sessionId) || startingPrompts.has(sessionId);
  const sessionTransitions = new Set<string>();
  let clientSupportsCompaction = false;
  let clientSupportsElicitationForm = false;
  let clientSupportsElicitationUrl = false;
  let clientSupportsSubagents = false;
  let clientSupportsCursors = false;
  let clientSupportsStandardRewind = false;
  let clientSupportsPrivateRewind = false;
  let clientSupportsTokenUsage = false;
  let clientSupportsPromptSuggestions = false;
  let clientIsLegacyT3 = false;
  const {
    suggestionJobs,
    visibleSuggestions,
    cancelSuggestions,
    sendSuggestionsCleared,
    publishSuggestions,
  } = createSuggestionService({
    config,
    core,
    sessions,
    activePrompts,
    modelsForSession,
    notifyDuringPrompt,
    clientSupportsPromptSuggestions: () => clientSupportsPromptSuggestions,
    clientSupportsTokenUsage: () => clientSupportsTokenUsage,
  });

  const cursorDeliveryFor = (sessionId: string): AcpCursorDelivery => {
    let delivery = cursorDeliveries.get(sessionId);
    if (delivery === undefined) {
      delivery = { announced: new Set(), visibleAgentMessages: new Set() };
      cursorDeliveries.set(sessionId, delivery);
    }
    return delivery;
  };

  const {
    mcpConnections,
    mcpNotices,
    activateMcpAfterResponse,
    closeMcp,
    connectMcpForSession,
    sendMcpNotice,
  } = createMcpSessionService({
    config,
    core,
    mcpManager,
    sessions,
    activePrompts,
    mcpActiveSessions,
    notifyDuringPrompt,
    clientSupportsElicitationForm: () => clientSupportsElicitationForm,
    clientSupportsElicitationUrl: () => clientSupportsElicitationUrl,
    clientIsLegacyT3: () => clientIsLegacyT3,
    clientSupportsTokenUsage: () => clientSupportsTokenUsage,
    clientSupportsSubagents: () => clientSupportsSubagents,
  });

  const ensureNoSessionTransition = (sessionId: string): void => {
    if (sessionTransitions.has(sessionId)) {
      throw new acp.RequestError(-32603, "A session operation is already in progress.", { sessionId });
    }
  };

  const isLiveSubagent = (sessionId: string): boolean => {
    for (const session of sessions.values()) {
      for (const child of session.activeSubagents ?? []) {
        if (child.id === sessionId) return true;
      }
    }
    for (const { session } of activePrompts.values()) {
      for (const child of session.activeSubagents ?? []) {
        if (child.id === sessionId) return true;
      }
    }
    return false;
  };

  const ensureNotSubagentAsync = async (
    sessionId: string,
    options?: { allowCorrupt?: boolean },
  ): Promise<void> => {
    let child = sessions.get(sessionId)?.subagentParentSessionId !== undefined || isLiveSubagent(sessionId);
    if (!child) {
      try {
        child = (await store.getSummaryAsync(sessionId)).subagentParentSessionId !== undefined;
      } catch (error) {
        if (error instanceof SessionNotFoundError) {
          // Non-existent session is not a subagent.
        } else if (options?.allowCorrupt === true) {
          // Allow deleting damaged top-level sessions, while still blocking direct deletion of damaged subagents.
          child = await store.isCachedSubagentAsync(sessionId);
        } else {
          throw error;
        }
      }
    }
    if (child) throw acp.RequestError.invalidParams({ sessionId }, "Subagent sessions cannot be changed directly.");
  };

  const withSessionTransition = async <T>(sessionId: string, action: () => Promise<T>): Promise<T> => {
    await ensureNotSubagentAsync(sessionId);
    ensureNoSessionTransition(sessionId);
    if (isPromptActive(sessionId)) {
      throw new acp.RequestError(-32603, "A prompt is already running for this session.", { sessionId });
    }
    sessionTransitions.add(sessionId);
    try {
      return await action();
    } finally {
      sessionTransitions.delete(sessionId);
    }
  };

  const closeSession = (sessionId: string): boolean => {
    const wasVisible = cancelSuggestions(sessionId);
    pendingConfigChanges.delete(sessionId);
    pendingCatalogModels.delete(sessionId);
    sessionModels.delete(sessionId);
    const active = sessions.get(sessionId);
    if (active !== undefined) core.cancelBackgroundWork(active);
    activePrompts.get(sessionId)?.controller.abort();
    startingPrompts.get(sessionId)?.abort();
    loadingSessions.delete(sessionId);
    sessions.delete(sessionId);
    mcpActiveSessions.delete(sessionId);
    cursorDeliveries.delete(sessionId);
    closeMcp(sessionId);
    store.releaseSessionSnapshots(sessionId);
    return wasVisible;
  };

  const setArchived = async (sessionId: string, archived: boolean): Promise<boolean> => {
    await ensureNotSubagentAsync(sessionId);
    ensureNoSessionTransition(sessionId);
    sessionTransitions.add(sessionId);
    try {
      const pendingLoad = loadingSessions.get(sessionId);
      if (pendingLoad !== undefined) {
        await pendingLoad.catch(() => undefined);
      }
      // Update the in-memory session before awaiting disk I/O so any concurrent
      // active-session save snapshots the new archived state instead of undoing it.
      const active = sessions.get(sessionId) ?? activePrompts.get(sessionId)?.session;
      const previousArchived = active?.archived;
      if (active !== undefined) active.archived = archived;
      try {
        const summary = await store.getSummaryAsync(sessionId);
        if ((summary.archived === true) !== archived) {
          await store.updateAsync(sessionId, (stored) => {
            if ((stored.archived === true) === archived) return false;
            stored.archived = archived;
            return true;
          });
        }
        const liveAfter = sessions.get(sessionId) ?? activePrompts.get(sessionId)?.session;
        if (liveAfter !== undefined) liveAfter.archived = archived;
      } catch (error) {
        if (active !== undefined) active.archived = previousArchived;
        if (error instanceof SessionNotFoundError) throw acp.RequestError.sessionNotFound(sessionId);
        throw toInternalError(error);
      }
      return archived ? closeSession(sessionId) : false;
    } finally {
      sessionTransitions.delete(sessionId);
    }
  };

  const replaceSession = async (session: AgentSession, servers: readonly acp.McpServer[] | null | undefined, client: acp.AgentContext): Promise<void> => {
    await core.persistSessionAsync(session);
    await connectMcpForSession(session, servers, client);
    const existing = sessions.get(session.id);
    if (existing !== undefined) core.cancelBackgroundWork(existing);
    const wasVisible = cancelSuggestions(session.id);
    mcpActiveSessions.delete(session.id);
    loadingSessions.delete(session.id);
    sessions.set(session.id, session);
    await sendSuggestionsCleared(session.id, client, wasVisible);
  };

  const getSession = async (sessionId: string): Promise<AgentSession> => {
    await ensureNotSubagentAsync(sessionId);
    ensureNoSessionTransition(sessionId);
    const existing = sessions.get(sessionId);
    if (existing !== undefined) return existing;
    if (activePrompts.has(sessionId)) {
      throw new acp.RequestError(-32603, "A prompt is already running for this session.", { sessionId });
    }
    const inflight = loadingSessions.get(sessionId);
    if (inflight !== undefined) return await inflight;
    let loadPromise!: Promise<AgentSession>;
    loadPromise = (async () => {
      try {
        const loaded = await core.loadSessionAsync(sessionId);
        if (loadingSessions.get(sessionId) !== loadPromise) {
          const replacement = sessions.get(sessionId);
          if (replacement !== undefined) return replacement;
          if (!store.exists(sessionId)) throw acp.RequestError.sessionNotFound(sessionId);
          return loaded;
        }
        const alreadyLoaded = sessions.get(sessionId);
        if (alreadyLoaded !== undefined) return alreadyLoaded;
        sessions.set(sessionId, loaded);
        return loaded;
      } catch (error) {
        if (error instanceof SessionNotFoundError) {
          throw acp.RequestError.sessionNotFound(sessionId);
        }
        throw toInternalError(error);
      } finally {
        if (loadingSessions.get(sessionId) === loadPromise) {
          loadingSessions.delete(sessionId);
        }
      }
    })();
    loadingSessions.set(sessionId, loadPromise);
    return await loadPromise;
  };

  const loadSessionForRequest = async (
    sessionId: string,
    cwd: string | undefined,
    additionalDirectories: string[] | undefined,
    clientPrompt: ClientSystemPrompt | undefined,
  ): Promise<AgentSession> => {
    try {
      return await core.loadSessionAsync(
        sessionId,
        cwd,
        additionalDirectories ?? [],
        clientPrompt,
        { persist: false },
      );
    } catch (error) {
      if (error instanceof SessionNotFoundError) {
        throw acp.RequestError.sessionNotFound(sessionId);
      }
      if (error instanceof WorkspaceError) {
        throw acp.RequestError.invalidParams(
          { cwd, additionalDirectories },
          error.message,
        );
      }
      throw toInternalError(error);
    }
  };

  const publishSessionUsage = async (
    client: acp.AgentContext,
    session: AgentSession,
  ): Promise<void> => {
    if (session.contextUsedTokens === undefined) return;
    const { size, inputLimit } = core.usageWindow(session);
    await client.notify("session/update", {
      sessionId: session.id,
      update: buildAcpUsageUpdate({
        used: session.contextUsedTokens,
        size,
        inputLimit,
        cacheUsage: session.lastCacheUsage as Record<string, unknown> | undefined,
      }),
    });
  };

  const close = () => {
    catalog.dispose();
    sessionListSnapshots.clear();
    for (const controller of suggestionJobs.values()) controller.abort();
    suggestionJobs.clear();
    visibleSuggestions.clear();
    for (const { controller } of activePrompts.values()) controller.abort();
    activePrompts.clear();
    for (const session of sessions.values()) core.cancelBackgroundWork(session);
    void core.closeConfigUi();
    sessions.clear();
    pendingConfigChanges.clear();
    pendingCatalogModels.clear();
    sessionModels.clear();
    cursorDeliveries.clear();
    mcpActiveSessions.clear();
    for (const id of mcpConnections.keys()) closeMcp(id);
    mcpManager.closeAll();
  };

  return {
    config, store, sessionListSnapshots, catalog, core, mcpManager, sessions, loadingSessions, pendingConfigChanges, pendingCatalogModels, sessionModels, modelsForSession, cursorDeliveries, mcpActiveSessions, activePrompts, notifyDuringPrompt, startingPrompts, isPromptActive, sessionTransitions, suggestionJobs, visibleSuggestions, cancelSuggestions, sendSuggestionsCleared, publishSuggestions, cursorDeliveryFor, activateMcpAfterResponse, mcpConnections, mcpNotices, closeMcp, connectMcpForSession, sendMcpNotice, ensureNoSessionTransition, isLiveSubagent, ensureNotSubagentAsync, withSessionTransition, closeSession, setArchived, replaceSession, getSession, loadSessionForRequest, publishSessionUsage,
    close,
    get activeClient() { return activeClient; },
    set activeClient(value) { activeClient = value; },
    get clientSupportsCompaction() { return clientSupportsCompaction; },
    set clientSupportsCompaction(value) { clientSupportsCompaction = value; },
    get clientSupportsElicitationForm() { return clientSupportsElicitationForm; },
    set clientSupportsElicitationForm(value) { clientSupportsElicitationForm = value; },
    get clientSupportsElicitationUrl() { return clientSupportsElicitationUrl; },
    set clientSupportsElicitationUrl(value) { clientSupportsElicitationUrl = value; },
    get clientSupportsSubagents() { return clientSupportsSubagents; },
    set clientSupportsSubagents(value) { clientSupportsSubagents = value; },
    get clientSupportsCursors() { return clientSupportsCursors; },
    set clientSupportsCursors(value) { clientSupportsCursors = value; },
    get clientSupportsStandardRewind() { return clientSupportsStandardRewind; },
    set clientSupportsStandardRewind(value) { clientSupportsStandardRewind = value; },
    get clientSupportsPrivateRewind() { return clientSupportsPrivateRewind; },
    set clientSupportsPrivateRewind(value) { clientSupportsPrivateRewind = value; },
    get clientSupportsTokenUsage() { return clientSupportsTokenUsage; },
    set clientSupportsTokenUsage(value) { clientSupportsTokenUsage = value; },
    get clientSupportsPromptSuggestions() { return clientSupportsPromptSuggestions; },
    set clientSupportsPromptSuggestions(value) { clientSupportsPromptSuggestions = value; },
    get clientIsLegacyT3() { return clientIsLegacyT3; },
    set clientIsLegacyT3(value) { clientIsLegacyT3 = value; },
  };
}

export type AcpAppContext = ReturnType<typeof createAcpAppContext>;

export function elimitForm(elicitation: unknown): boolean {
  if (!isRecord(elicitation)) return false;
  const form = elicitation.form;
  return form !== undefined && form !== null;
}

export function elimitUrl(elicitation: unknown): boolean {
  if (!isRecord(elicitation)) return false;
  const url = elicitation.url;
  return url !== undefined && url !== null;
}

