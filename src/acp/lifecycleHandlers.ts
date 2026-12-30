import * as acp from "@agentclientprotocol/sdk/unstable";
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import { HarnessError, type AgentSession } from "../agent.js";
import { STARTUP_CATALOG_GRACE_MS, applyModelMetadata, type CatalogModel } from "../catalog.js";
import { SessionNotFoundError, type StoredSession } from "../sessionStore.js";
import { WorkspaceError } from "../workspace.js";
import { debugLog, isRecord, optionalStringArray, parseClientSystemPrompt } from "./helpers.js";
import { availableCommandsForSession, configOptionsForSession, publishAvailableCommands, SESSION_LIST_CURSOR, SESSION_LIST_PAGE_SIZE, SESSION_LIST_SNAPSHOT_LIMIT, SESSION_LIST_SNAPSHOT_TTL_MS, sessionCwdKey, toInternalError } from "./configOptions.js";
import type { AcpAppContext } from "./appContext.js";

export function registerLifecycleHandlers(app: acp.AgentApp, ctx: AcpAppContext): acp.AgentApp {
  const {
    config, store, catalog, core, sessions, loadingSessions, sessionListSnapshots,
    sessionModels, modelsForSession, pendingConfigChanges, pendingCatalogModels,
    startingPrompts, activePrompts, isPromptActive, notifyDuringPrompt, sessionTransitions,
    cursorDeliveries, mcpActiveSessions, cancelSuggestions, sendSuggestionsCleared,
    activateMcpAfterResponse, connectMcpForSession, closeMcp, isLiveSubagent,
    ensureNotSubagentAsync, ensureNoSessionTransition, withSessionTransition,
    closeSession, setArchived,
  } = ctx;

  return app
    .onRequest("session/list", async (context) => {
      const cwd = context.params.cwd;
      const archived = context.params.archived ?? "exclude";
      if (!["exclude", "include", "only"].includes(archived)) {
        throw acp.RequestError.invalidParams({ archived }, "Unsupported session archive filter.");
      }
      if (cwd !== undefined && cwd !== null && typeof cwd !== "string") {
        throw acp.RequestError.invalidParams({ cwd }, "cwd must be a string.");
      }
      if (typeof cwd === "string" && !NodePath.isAbsolute(cwd)) {
        throw acp.RequestError.invalidParams({ cwd }, "cwd must be an absolute path.");
      }
      let offset = 0;
      let snapshotId: string | undefined;
      const cursor = context.params.cursor;
      if (cursor !== undefined && cursor !== null) {
        const match = typeof cursor === "string" ? SESSION_LIST_CURSOR.exec(cursor) : null;
        if (match === null || match[0] !== cursor || !Number.isSafeInteger(Number(match[2]))) {
          throw acp.RequestError.invalidParams({ cursor }, "Invalid session list cursor.");
        }
        snapshotId = match[1];
        offset = Number(match[2]);
      }
      const requestedCwd = cwd ?? undefined;
      const now = Date.now();
      for (const [id, entry] of sessionListSnapshots) {
        if (entry.expiresAt <= now) sessionListSnapshots.delete(id);
      }
      const snapshot = snapshotId === undefined ? undefined : sessionListSnapshots.get(snapshotId);
      let all: acp.SessionInfo[];
      if (snapshotId !== undefined) {
        if (snapshot === undefined || snapshot.cwd !== requestedCwd || snapshot.archived !== archived) {
          throw acp.RequestError.invalidParams({ cursor }, "Session list cursor is unavailable. Restart from the first page.");
        }
        all = snapshot.sessions;
      } else {
        const targetCwdKey = requestedCwd === undefined ? undefined : sessionCwdKey(requestedCwd);
        const cwdKeyCache = new Map<string, string>();
        const cachedCwdKey = (value: string): string => {
          let key = cwdKeyCache.get(value);
          if (key === undefined) {
            key = sessionCwdKey(value);
            cwdKeyCache.set(value, key);
          }
          return key;
        };
        all = (await store.listAsync()).filter((session) => {
          if (session.subagentParentSessionId !== undefined) return false;
          if (archived === "exclude" && session.archived === true) return false;
          if (archived === "only" && session.archived !== true) return false;
          if (targetCwdKey === undefined) return true;
          if (session.corrupt === true && session.cwd === "") return true;
          return cachedCwdKey(session.cwd) === targetCwdKey;
        }).map((session) => ({
          sessionId: session.id,
          cwd: session.cwd || requestedCwd || process.cwd(),
          ...(session.additionalDirectories.length > 0
            ? { additionalDirectories: session.additionalDirectories }
            : {}),
          ...(session.title === undefined ? {} : { title: session.title }),
          archived: session.archived === true,
          updatedAt: session.updatedAt,
          ...(session.corrupt === true
            ? { _meta: { corrupt: true, error: session.error } }
            : {}),
        }));
        if (all.length > SESSION_LIST_PAGE_SIZE) {
          if (sessionListSnapshots.size >= SESSION_LIST_SNAPSHOT_LIMIT) {
            sessionListSnapshots.delete(sessionListSnapshots.keys().next().value!);
          }
          snapshotId = NodeCrypto.randomUUID().replaceAll("-", "");
          sessionListSnapshots.set(snapshotId, {
            cwd: requestedCwd,
            archived,
            expiresAt: Date.now() + SESSION_LIST_SNAPSHOT_TTL_MS,
            sessions: all,
          });
        }
      }
      const page = all.slice(offset, offset + SESSION_LIST_PAGE_SIZE);
      const nextOffset = offset + page.length;
      return {
        sessions: page,
        ...(snapshotId !== undefined && nextOffset < all.length ? { nextCursor: `${snapshotId}:${nextOffset}` } : {}),
      };
    })
    .onRequest("session/status", (context) => {
      const { sessionId } = context.params;
      if (sessions.has(sessionId) || isLiveSubagent(sessionId)) return { status: "open" as const };
      if (!store.exists(sessionId)) throw acp.RequestError.sessionNotFound(sessionId);
      return { status: "saved" as const };
    })
    .onRequest("session/archive", async (context) => {
      const wasVisible = await setArchived(context.params.sessionId, true);
      await sendSuggestionsCleared(context.params.sessionId, context.client, wasVisible);
      return {};
    })
    .onRequest("session/unarchive", async (context) => {
      await setArchived(context.params.sessionId, false);
      return {};
    })
    .onRequest("session/delete", async (context) => {
      const sessionId = context.params.sessionId;
      await ensureNotSubagentAsync(sessionId, { allowCorrupt: true });
      ensureNoSessionTransition(sessionId);
      debugLog(config, `session/delete ${sessionId}`);
      const active = sessions.get(sessionId) ?? activePrompts.get(sessionId)?.session;
      if (active !== undefined) {
        active.deleted = true;
        for (const child of active.activeSubagents ?? []) {
          child.deleted = true;
        }
        for (const entry of active.subagents?.values() ?? []) {
          entry.session.deleted = true;
        }
        core.cancelBackgroundWork(active);
        for (const child of active.activeSubagents ?? []) {
          core.cancelBackgroundWork(child);
        }
      }
      activePrompts.get(sessionId)?.controller.abort();
      startingPrompts.get(sessionId)?.abort();
      const wasVisible = cancelSuggestions(sessionId);
      pendingConfigChanges.delete(sessionId);
      pendingCatalogModels.delete(sessionId);
      sessionModels.delete(sessionId);
      loadingSessions.delete(sessionId);
      sessions.delete(sessionId);
      mcpActiveSessions.delete(sessionId);
      cursorDeliveries.delete(sessionId);
      closeMcp(sessionId);
      try {
        await store.deleteSubagentSessionsAsync(sessionId);
        await store.deleteAsync(sessionId);
      } catch (error) {
        throw toInternalError(error);
      }
      await sendSuggestionsCleared(sessionId, context.client, wasVisible);
      return {};
    })
    .onRequest("session/close", async (context) => {
      const sessionId = context.params.sessionId;
      await ensureNotSubagentAsync(sessionId);
      ensureNoSessionTransition(sessionId);
      debugLog(config, `session/close ${sessionId}`);
      const wasVisible = closeSession(sessionId);
      await sendSuggestionsCleared(sessionId, context.client, wasVisible);
      return {};
    })
    .onRequest("session/set_title", async (context) => {
      const sessionId = context.params.sessionId;
      await ensureNotSubagentAsync(sessionId);
      ensureNoSessionTransition(sessionId);
      if (typeof context.params.title !== "string") {
        throw acp.RequestError.invalidParams({ title: context.params.title }, "title must be a string.");
      }
      const normalized = context.params.title.trim().slice(0, 512);
      if (normalized.length === 0) {
        throw acp.RequestError.invalidParams({ title: context.params.title }, "title cannot be empty.");
      }
      const pendingLoad = loadingSessions.get(sessionId);
      if (pendingLoad !== undefined) {
        await pendingLoad.catch(() => undefined);
      }
      const active = sessions.get(sessionId);
      const automaticTitles = (active?.config ?? config).automaticSessionTitles !== false;
      const claimTitleNotice = (session: Pick<StoredSession, "title" | "titleManuallySet" | "acpTitleNoticeSent">): boolean => {
        if (!automaticTitles || session.acpTitleNoticeSent || (session.title === normalized && session.titleManuallySet)) return false;
        session.acpTitleNoticeSent = true;
        return true;
      };
      let showTitleNotice = false;
      let liveSession = active;
      if (active !== undefined) {
        showTitleNotice = claimTitleNotice(active);
        core.markSessionTitleManual(active, normalized);
        try {
          await core.persistSessionAsync(active, undefined, { requireExisting: true });
        } catch (error) {
          if (showTitleNotice && active.title === normalized) active.acpTitleNoticeSent = undefined;
          if (error instanceof SessionNotFoundError) {
            throw acp.RequestError.sessionNotFound(sessionId);
          }
          throw toInternalError(error);
        }
      } else {
        if (isPromptActive(sessionId)) {
          throw new acp.RequestError(-32603, "A prompt is already running for this session.", { sessionId });
        }
        try {
          const saved = await store.updateAsync(sessionId, (stored) => {
            showTitleNotice = claimTitleNotice(stored);
            stored.title = normalized;
            stored.titleManuallySet = true;
            stored.updatedAt = new Date().toISOString();
            return true;
          });
          liveSession = sessions.get(sessionId) ?? activePrompts.get(sessionId)?.session;
          if (liveSession !== undefined) {
            core.markSessionTitleManual(liveSession, normalized);
            if (saved.acpTitleNoticeSent) liveSession.acpTitleNoticeSent = true;
          }
        } catch (error) {
          if (error instanceof SessionNotFoundError) {
            throw acp.RequestError.sessionNotFound(sessionId);
          }
          throw toInternalError(error);
        }
      }
      if (liveSession?.deleted) return { title: normalized };
      const recipient = liveSession ?? sessionId;
      if (liveSession === undefined || liveSession.title === normalized) {
        await notifyDuringPrompt(context.client, recipient, { sessionUpdate: "session_info_update", title: normalized });
      }
      if (showTitleNotice) {
        await notifyDuringPrompt(context.client, recipient, {
          sessionUpdate: "notice",
          severity: "info",
          title: "Your app sent its own thread title",
          description: "To avoid duplicate title generation, disable “Automatic Session Titles” in Pocket’s Model Settings.",
        });
      }
      return { title: normalized };
    })
    .onRequest("session/rewind", (params: unknown) => params, async (context) => {
      if (!ctx.clientSupportsStandardRewind) throw new acp.RequestError(-32601, "Method not found.");
      const raw = context.params;
      if (!isRecord(raw) || typeof raw.sessionId !== "string" || typeof raw.cursorId !== "string") {
        throw acp.RequestError.invalidParams(raw, "session/rewind requires sessionId and cursorId.");
      }
      await ensureNotSubagentAsync(raw.sessionId);
      const session = sessions.get(raw.sessionId);
      if (session === undefined) throw acp.RequestError.sessionNotFound(raw.sessionId);
      if (sessionTransitions.has(raw.sessionId) || isPromptActive(raw.sessionId)) {
        throw new acp.RequestError(-32603, "A prompt or session operation is already in progress.", {
          sessionId: raw.sessionId,
        });
      }
      sessionTransitions.add(raw.sessionId);
      try {
        try {
          await core.cursorCheckpoint(session, raw.cursorId);
        } catch (error) {
          if (error instanceof HarnessError) {
            throw acp.RequestError.invalidParams({ cursorId: raw.cursorId }, error.message);
          }
          throw toInternalError(error);
        }
        session.shellJobs?.closeAll();
        const cancelledSubagents: Array<{
          entry: NonNullable<AgentSession["subagents"]> extends Map<string, infer T> ? T : never;
          runPromise?: Promise<unknown>;
        }> = [];
        for (const entry of session.subagents?.values() ?? []) {
          if (entry.status === "running" || entry.runPromise !== undefined) {
            entry.cancelRequested = true;
            entry.controller?.abort();
            entry.controller = undefined;
            cancelledSubagents.push({
              entry,
              ...(entry.runPromise === undefined ? {} : { runPromise: entry.runPromise }),
            });
          }
        }
        const cancelledSubagentRuns = cancelledSubagents.flatMap((item) =>
          item.runPromise === undefined ? [] : [item.runPromise],
        );
        if (cancelledSubagentRuns.length > 0) {
          let timer: NodeJS.Timeout | undefined;
          let settled = false;
          const allSettled = Promise.allSettled(cancelledSubagentRuns).then(() => {
            settled = true;
          });
          const boundedWait = new Promise<void>((resolve) => {
            const finish = () => {
              if (timer !== undefined) clearTimeout(timer);
              context.signal.removeEventListener("abort", finish);
              resolve();
            };
            if (context.signal.aborted) {
              finish();
              return;
            }
            context.signal.addEventListener("abort", finish, { once: true });
            timer = setTimeout(finish, 5_000);
          });
          await Promise.race([allSettled, boundedWait]);
          if (!settled) {
            throw new acp.RequestError(-32603, "Timed out waiting for background subagents to stop.", {
              sessionId: raw.sessionId,
            });
          }
        }
        for (const { entry } of cancelledSubagents) {
          entry.status = "cancelled";
          entry.stopReason = "cancelled";
          entry.finishedAt ??= new Date().toISOString();
          session.activeSubagents?.delete(entry.session);
        }
        const previousCursors = session.cursors?.map((cursor) => cursor.id) ?? [];
        try {
          await core.rewindToCursor(session, raw.cursorId, { allowEndCursor: true });
        } catch (error) {
          if (error instanceof HarnessError) {
            throw acp.RequestError.invalidParams({ cursorId: raw.cursorId }, error.message);
          }
          throw toInternalError(error);
        }
        await sendSuggestionsCleared(raw.sessionId, context.client, cancelSuggestions(raw.sessionId));
        const delivery = cursorDeliveries.get(raw.sessionId);
        for (const cursorId of previousCursors) {
          if (!session.cursors?.some((cursor) => cursor.id === cursorId)) delivery?.announced.delete(cursorId);
        }
        await context.client.notify("session/update", {
          sessionId: raw.sessionId,
          update: { sessionUpdate: "session_rewound", cursorId: raw.cursorId },
        } as never);
        return {};
      } finally {
        sessionTransitions.delete(raw.sessionId);
      }
    })
    .onRequest("_session/rewind", (params: unknown) => params, async (context) => {
      if (!ctx.clientSupportsPrivateRewind) throw new acp.RequestError(-32601, "Method not found.");
      const raw = context.params;
      if (!isRecord(raw) || typeof raw.sessionId !== "string" || typeof raw.cursorId !== "string") {
        throw acp.RequestError.invalidParams(raw, "_session/rewind requires sessionId and cursorId.");
      }
      await ensureNotSubagentAsync(raw.sessionId);
      const session = sessions.get(raw.sessionId);
      if (session === undefined) throw acp.RequestError.sessionNotFound(raw.sessionId);
      if (sessionTransitions.has(raw.sessionId) || isPromptActive(raw.sessionId)) return { rewound: false, reason: "busy" };
      if (session.shellJobs.hasRunningJobs() || (session.activeSubagents?.size ?? 0) > 0) return { rewound: false, reason: "backgroundWork" };
      sessionTransitions.add(raw.sessionId);
      try {
        const previousCursors = session.cursors?.map((cursor) => cursor.id) ?? [];
        try { await core.rewindToCursor(session, raw.cursorId); }
        catch (error) {
          if (error instanceof HarnessError) throw acp.RequestError.invalidParams({ cursorId: raw.cursorId }, error.message);
          throw toInternalError(error);
        }
        await sendSuggestionsCleared(raw.sessionId, context.client, cancelSuggestions(raw.sessionId));
        const delivery = cursorDeliveries.get(raw.sessionId);
        for (const cursorId of previousCursors) {
          if (!session.cursors?.some((cursor) => cursor.id === cursorId)) delivery?.announced.delete(cursorId);
        }
        return { rewound: true };
      } finally {
        sessionTransitions.delete(raw.sessionId);
      }
    })
    .onRequest("session/fork", (params: unknown) => params, async (context) => {
      const raw = context.params;
      if (!isRecord(raw)) {
        throw acp.RequestError.invalidParams(undefined, "session/fork params must be an object.");
      }
      const sessionId = raw.sessionId;
      const cwd = raw.cwd;
      if (typeof sessionId !== "string" || typeof cwd !== "string") {
        throw acp.RequestError.invalidParams(raw, "session/fork requires sessionId and cwd.");
      }
      if (raw.cursorId !== undefined && raw.cursorId !== null && typeof raw.cursorId !== "string") {
        throw acp.RequestError.invalidParams(raw, "cursorId must be a string.");
      }
      return await withSessionTransition(sessionId, async () => {
      const additional = optionalStringArray(raw.additionalDirectories, "additionalDirectories");
      const clientPrompt = parseClientSystemPrompt(raw.systemPrompt as acp.SystemPrompt | undefined);
      let source = sessions.get(sessionId);
      const sourceIsActive = source !== undefined;
      if (source === undefined) {
        try {
          source = await core.loadSessionAsync(sessionId, cwd, additional, clientPrompt, { persist: false });
        } catch (error) {
          if (error instanceof SessionNotFoundError) {
            throw acp.RequestError.sessionNotFound(sessionId);
          }
          if (error instanceof WorkspaceError) {
            throw acp.RequestError.invalidParams({ cwd, additionalDirectories: additional }, error.message);
          }
          throw toInternalError(error);
        }
      }
      let checkpoint;
      if (typeof raw.cursorId === "string") {
        try { checkpoint = await core.cursorCheckpoint(source, raw.cursorId); }
        catch (error) {
          if (error instanceof HarnessError) throw acp.RequestError.invalidParams({ cursorId: raw.cursorId }, error.message);
          throw toInternalError(error);
        }
      }
      let forked: AgentSession;
      try {
        forked = await core.forkSession(source, cwd, additional, clientPrompt, {
          linkParent: false,
          persist: false,
          ...(checkpoint === undefined ? {} : { checkpoint }),
        });
      } catch (error) {
        if (error instanceof WorkspaceError) {
          throw acp.RequestError.invalidParams({ cwd, additionalDirectories: additional }, error.message);
        }
        throw toInternalError(error);
      }
      const modelsPromise = core.isLiveConfigSession(forked)
        ? catalog.ensureLoaded({ maxWaitMs: STARTUP_CATALOG_GRACE_MS })
        : Promise.resolve<CatalogModel[]>([]);
      let availableCommands: acp.AvailableCommand[];
      let configOptions: acp.SessionConfigOption[];
      let linkedParent = false;
      try {
        const mcpPromise = connectMcpForSession(
          forked,
          Array.isArray(raw.mcpServers) ? (raw.mcpServers as acp.McpServer[]) : [],
          context.client,
        );
        availableCommands = availableCommandsForSession(forked);
        await mcpPromise;
        await core.persistSessionAsync(forked);
        if (sourceIsActive) {
          await core.linkForkAsync(source, forked);
        } else {
          await store.updateAsync(sessionId, (storedParent) => {
            storedParent.childSessionIds = [...(storedParent.childSessionIds ?? []), forked.id];
            storedParent.updatedAt = new Date().toISOString();
            return true;
          });
        }
        linkedParent = true;
        const sourceModels = sessionModels.get(sessionId);
        if (sourceModels !== undefined) sessionModels.set(forked.id, sourceModels);
        await modelsPromise;
        const models = await modelsForSession(forked, { maxWaitMs: 0 });
        configOptions = configOptionsForSession(models, forked);
        applyModelMetadata(forked, forked.config ?? config, models);
        await publishAvailableCommands(context.client, forked, availableCommands);
      } catch (error) {
        void modelsPromise.catch(() => []);
        sessions.delete(forked.id);
        sessionModels.delete(forked.id);
        closeMcp(forked.id);
        if (linkedParent) {
          if (sourceIsActive) {
            source.childSessionIds = (source.childSessionIds ?? []).filter((id) => id !== forked.id);
            await core.persistSessionAsync(source, undefined, { requireExisting: true }).catch(() => {});
          } else {
            await store.updateAsync(sessionId, (storedParent) => {
              if (storedParent.childSessionIds === undefined) return false;
              const next = storedParent.childSessionIds.filter((id) => id !== forked.id);
              if (next.length === storedParent.childSessionIds.length) return false;
              storedParent.childSessionIds = next;
              storedParent.updatedAt = new Date().toISOString();
              return true;
            }).catch(() => {});
          }
        }
        await store.deleteAsync(forked.id).catch(() => {});
        throw error;
      }
      sessions.set(forked.id, forked);
      activateMcpAfterResponse(forked, context.client);
      return { sessionId: forked.id, configOptions };
      });
    });;
}
