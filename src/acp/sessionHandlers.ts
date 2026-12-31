import * as acp from "@agentclientprotocol/sdk/unstable";
import { type AgentSession } from "../agent.js";
import { STARTUP_CATALOG_GRACE_MS, applyModelMetadata } from "../catalog.js";
import { writeSessionsLog } from "../debugLog.js";
import { type StoredCursor } from "../sessionStore.js";
import type { AgentEvent } from "../types.js";
import { APP_NAME, APP_TITLE, VERSION } from "../version.js";
import { WorkspaceError } from "../workspace.js";
import { debugLog, isRecord, MAX_REPLAY_DELTA_CHARS, measureAcp, mergeAdjacentDeltaEvents, optionalStringArray, parseClientSystemPrompt } from "./helpers.js";
import { makeAcpHost, publishCursor } from "./host.js";
import { availableCommandsForSession, configOptionsForSession, publishAvailableCommands, toInternalError } from "./configOptions.js";
import { type AcpAppContext, elimitForm, elimitUrl } from "./appContext.js";

export function registerSessionHandlers(app: acp.AgentApp, ctx: AcpAppContext): acp.AgentApp {
  const {
    config, store, catalog, core, sessions, sessionModels, modelsForSession,
    cursorDeliveries, cursorDeliveryFor, pendingConfigChanges, activateMcpAfterResponse,
    connectMcpForSession, closeMcp, withSessionTransition, replaceSession,
    loadSessionForRequest, publishSessionUsage,
  } = ctx;

  return app
    .onRequest("initialize", (context) => {
      const started = performance.now();
      debugLog(config, "initialize");
      ctx.clientIsLegacyT3 = context.params.clientInfo?.name === "t3-code";
      ctx.clientSupportsSubagents = context.params.clientCapabilities?.subagents != null;
      ctx.clientSupportsCursors = context.params.clientCapabilities?.session?.cursors != null;
      const sessionCapabilities = context.params.clientCapabilities?.session;
      ctx.clientSupportsStandardRewind =
        ctx.clientSupportsCursors &&
        (sessionCapabilities?._meta?.["pocket-harness:rewind"] === true ||
          isRecord((sessionCapabilities as unknown as Record<string, unknown> | undefined)?.rewind));
      ctx.clientSupportsTokenUsage = sessionCapabilities?._meta?.["pocket-harness:tokenUsage"] === true ||
        isRecord((sessionCapabilities as unknown as Record<string, unknown> | undefined)?.tokenUsage);
      ctx.clientSupportsPromptSuggestions = sessionCapabilities?.promptSuggestions != null;
      const metadata = context.params.clientCapabilities?._meta;
      const jetbrains = isRecord(metadata?.jetbrains) ? metadata.jetbrains : {};
      const air = isRecord(jetbrains.air) ? jetbrains.air : {};
      ctx.clientSupportsPrivateRewind = ctx.clientSupportsCursors && typeof air.version === "number" && Number.isSafeInteger(air.version) && air.version >= 1 && Array.isArray(air.capabilities) && air.capabilities.includes("sessionRewind");
      ctx.clientSupportsCompaction =
        context.params.clientCapabilities?.session?.compaction !== undefined &&
        context.params.clientCapabilities?.session?.compaction !== null;
      const elicitation = context.params.clientCapabilities?.elicitation;
      ctx.clientSupportsElicitationForm =
        elimitForm(elicitation);
      ctx.clientSupportsElicitationUrl = elimitUrl(elicitation);
      const agentCapabilities = {
        loadSession: true,
        mcpCapabilities: { http: true, sse: true, acp: true },
        promptCapabilities: {
          image: true,
          audio: true,
          embeddedContext: true,
        },
        sessionCapabilities: {
          list: {},
          delete: {},
          resume: {},
          close: {},
          archive: {},
          status: {},
          title: {},
          fork: {},
          additionalDirectories: {},
          systemPrompt: { mode: { override: {} } },
        },
        _meta: {
          "pocket-harness:cancelCommand": true,
          ...(config.steerMode !== false ? { "pocket-harness:steer": true } : {}),
        },
      } as unknown as acp.AgentCapabilities;
      debugLog(config, `Performance: ACP initialize handler duration_ms=${Math.round(performance.now() - started)} process_uptime_ms=${Math.round(process.uptime() * 1000)}`);
      return {
        protocolVersion: 1,
        agentCapabilities,
        agentInfo: { name: APP_NAME, title: APP_TITLE, version: VERSION },
        ...(ctx.clientSupportsPrivateRewind ? { _meta: { jetbrains: { air: { version: 1, capabilities: ["sessionRewind"] } } } } : {}),
      };
    })
    .onRequest("session/new", async (context) => measureAcp(config, "session/new", async () => {
      const { cwd, additionalDirectories, systemPrompt } = context.params;
      ctx.activeClient = context.client;
      debugLog(config, `session/new cwd=${cwd}`);
      const clientPrompt = parseClientSystemPrompt(systemPrompt);
      const additional = optionalStringArray(additionalDirectories, "additionalDirectories");
      let session: AgentSession;
      try {
        session = await core.newSession(cwd, additional ?? [], clientPrompt, { persist: false });
      } catch (error) {
        if (error instanceof WorkspaceError) {
          throw acp.RequestError.invalidParams(
            { cwd, additionalDirectories: additional },
            error.message,
          );
        }
        throw toInternalError(error);
      }
      const modelsPromise = measureAcp(
        config,
        `model catalog session=${session.id}`,
        () => catalog.ensureLoaded({ maxWaitMs: STARTUP_CATALOG_GRACE_MS }),
      );
      let availableCommands: acp.AvailableCommand[];
      try {
        const mcpPromise = measureAcp(
          config,
          `MCP connect session=${session.id}`,
          () => connectMcpForSession(session, context.params.mcpServers, context.client),
        );
        availableCommands = availableCommandsForSession(session);
        await mcpPromise;
        const saveStarted = performance.now();
        let saveStatus = "failed";
        try {
          await core.persistSessionAsync(session);
          saveStatus = "completed";
        } finally {
          const saveCfg = session.config ?? config;
          if (saveCfg.sessionsLog) writeSessionsLog(saveCfg.dataDir, `Performance: initial session save session=${session.id} status=${saveStatus} duration_ms=${Math.round(performance.now() - saveStarted)}`);
        }
      } catch (error) {
        void modelsPromise.catch(() => []);
        closeMcp(session.id);
        await store.deleteAsync(session.id);
        throw toInternalError(error);
      }
      sessions.set(session.id, session);
      await modelsPromise;
      const models = await modelsForSession(session, { maxWaitMs: 0 });
      debugLog(config, `Performance: ACP model catalog result session=${session.id} source=${catalog.hasLiveModels() ? "live" : "fallback"} models=${models.length}`);
      const configOptions = configOptionsForSession(models, session);
      applyModelMetadata(session, session.config ?? config, models);
      await publishAvailableCommands(context.client, session, availableCommands);
      activateMcpAfterResponse(session, context.client);
      return {
        sessionId: session.id,
        configOptions,
      };
    }))
    .onRequest("session/load", async (context) => measureAcp(config, `session/load session=${context.params.sessionId}`, () => withSessionTransition(context.params.sessionId, async () => {
      const { sessionId, cwd, additionalDirectories, systemPrompt } = context.params;
      ctx.activeClient = context.client;
      debugLog(config, `session/load ${sessionId}`);
      const clientPrompt = parseClientSystemPrompt(systemPrompt);
      const additional = optionalStringArray(additionalDirectories, "additionalDirectories");
      const session = await loadSessionForRequest(sessionId, cwd, additional, clientPrompt);
      const modelsPromise = catalog.ensureLoaded({ maxWaitMs: STARTUP_CATALOG_GRACE_MS });
      let availableCommands: acp.AvailableCommand[];
      try {
        const replacePromise = replaceSession(session, context.params.mcpServers, context.client);
        availableCommands = availableCommandsForSession(session);
        await replacePromise;
      } catch (error) {
        void modelsPromise.catch(() => []);
        throw error;
      }
      const models = await modelsPromise;
      if (core.isLiveConfigSession(session)) {
        sessionModels.set(session.id, models);
        applyModelMetadata(session, session.config ?? config, models);
      }
      // A full replay rebuilds the client's cursor and anchor state.
      cursorDeliveries.delete(session.id);
      const cursorDelivery = cursorDeliveryFor(session.id);
      const replayHost = makeAcpHost(context.client, session.id, session.config ?? config, {
        supportsCompaction: ctx.clientSupportsCompaction,
        supportsElicitationForm: ctx.clientSupportsElicitationForm,
        supportsElicitationUrl: ctx.clientSupportsElicitationUrl,
        supportsSubagents: ctx.clientSupportsSubagents,
        supportsCursors: ctx.clientSupportsCursors,
        supportsRewind: ctx.clientSupportsStandardRewind || ctx.clientSupportsPrivateRewind,
        supportsEndCursorRewind: ctx.clientSupportsStandardRewind,
        supportsMcpAttribution: false,
        supportsTokenUsage: ctx.clientSupportsTokenUsage,
        cursorDelivery,
        replay: true,
      });
      const streamedMessageIds = new Set<string>();
      for (const entry of session.transcript) {
        if (entry.event?.type === "message_delta") streamedMessageIds.add(entry.event.messageId);
      }
      const userCursorsByMessageId = new Map<string, StoredCursor[]>();
      const endCursorsByAnchorId = new Map<string, StoredCursor[]>();
      if (ctx.clientSupportsCursors && session.cursors !== undefined) {
        for (const cursor of session.cursors) {
          if (cursor.endAnchorMessageId === undefined) {
            const list = userCursorsByMessageId.get(cursor.messageId);
            if (list === undefined) userCursorsByMessageId.set(cursor.messageId, [cursor]);
            else list.push(cursor);
          } else {
            const list = endCursorsByAnchorId.get(cursor.endAnchorMessageId);
            if (list === undefined) endCursorsByAnchorId.set(cursor.endAnchorMessageId, [cursor]);
            else list.push(cursor);
          }
        }
      }
      let pendingReplayEvent: AgentEvent | undefined;
      const flushPendingReplayEvent = async (): Promise<void> => {
        if (pendingReplayEvent === undefined) return;
        const event = pendingReplayEvent;
        pendingReplayEvent = undefined;
        await replayHost.emit(event);
      };
      const parentToolCallIds = new Set<string>();
      for (const message of [...(session.archivedMessages ?? []), ...session.messages]) {
        if (message.role === "assistant" && Array.isArray(message.tool_calls)) {
          for (const toolCall of message.tool_calls) {
            if (typeof toolCall.id === "string") parentToolCallIds.add(toolCall.id);
          }
        } else if (message.role === "tool" && typeof message.tool_call_id === "string") {
          parentToolCallIds.add(message.tool_call_id);
        }
      }
      const nonPrefixedToolCallIds = new Set<string>();
      for (const entry of session.transcript) {
        if (
          entry.role === "event" &&
          entry.event?.type === "tool_call" &&
          !entry.event.title.startsWith("[subagent: ")
        ) {
          nonPrefixedToolCallIds.add(entry.event.toolCallId);
        }
      }
      const suppressedLegacySubagentToolCallIds = new Set<string>();
      for (const entry of session.transcript) {
        if (entry.role === "event") {
          if (entry.event !== undefined && entry.event.type !== "plan_update") {
            if (entry.event.type === "tool_call") {
              if (
                entry.event.title.startsWith("[subagent: ") &&
                (!parentToolCallIds.has(entry.event.toolCallId) ||
                  nonPrefixedToolCallIds.has(entry.event.toolCallId))
              ) {
                suppressedLegacySubagentToolCallIds.add(entry.event.toolCallId);
                continue;
              }
              suppressedLegacySubagentToolCallIds.delete(entry.event.toolCallId);
            } else if (
              entry.event.type === "tool_call_update" &&
              suppressedLegacySubagentToolCallIds.has(entry.event.toolCallId)
            ) {
              if (entry.event.status === "completed" || entry.event.status === "failed") {
                suppressedLegacySubagentToolCallIds.delete(entry.event.toolCallId);
              }
              continue;
            }
            if (pendingReplayEvent !== undefined) {
              const merged = mergeAdjacentDeltaEvents(
                pendingReplayEvent,
                entry.event,
                MAX_REPLAY_DELTA_CHARS,
              );
              if (merged !== undefined) {
                pendingReplayEvent = merged;
                continue;
              }
              await flushPendingReplayEvent();
            }
            pendingReplayEvent = entry.event;
          }
          continue;
        }
        await flushPendingReplayEvent();
        if (entry.role === "assistant" && streamedMessageIds.has(entry.id)) {
          if (ctx.clientSupportsCursors) {
            for (const cursor of endCursorsByAnchorId.get(entry.id) ?? []) {
              await publishCursor(
                context.client,
                session.id,
                cursor,
                ctx.clientSupportsStandardRewind,
                ctx.clientSupportsStandardRewind,
                true,
                cursorDelivery,
              );
            }
          }
          continue;
        }
        const sessionUpdate = entry.role === "user" ? "user_message_chunk" : "agent_message_chunk";
        if (entry.parts !== undefined) {
          for (const part of entry.parts) {
            const content: acp.ContentBlock = part.type === "file" || (part.type === "audio" && part.uri !== undefined)
              ? { type: "resource", resource: { uri: part.uri!, mimeType: part.mimeType, blob: part.data } }
              : part.type === "text" ? { type: "text", text: part.text }
                : { type: part.type, data: part.data, mimeType: part.mimeType };
            await context.client.notify("session/update", {
              _meta: { isReplay: true }, sessionId: session.id,
              update: { sessionUpdate, messageId: entry.id, content },
            });
          }
        } else {
          await context.client.notify("session/update", {
            _meta: { isReplay: true },
            sessionId: session.id,
            update: {
              sessionUpdate,
              messageId: entry.id,
              content: { type: "text", text: entry.text },
            },
          });
        }
        if (entry.role === "assistant") cursorDelivery.visibleAgentMessages.add(entry.id);
        if (entry.role === "user" && ctx.clientSupportsCursors) {
          for (const cursor of userCursorsByMessageId.get(entry.id) ?? []) {
            await publishCursor(
              context.client,
              session.id,
              cursor,
              ctx.clientSupportsStandardRewind || ctx.clientSupportsPrivateRewind,
              ctx.clientSupportsStandardRewind,
              true,
              cursorDelivery,
            );
          }
        }
        if (entry.role === "assistant" && ctx.clientSupportsCursors) {
          for (const cursor of endCursorsByAnchorId.get(entry.id) ?? []) {
            await publishCursor(
              context.client,
              session.id,
              cursor,
              ctx.clientSupportsStandardRewind,
              ctx.clientSupportsStandardRewind,
              true,
              cursorDelivery,
            );
          }
        }
      }
      await flushPendingReplayEvent();
      if (session.todos !== undefined) await replayHost.emit({ type: "plan_update", todos: session.todos });
      replayHost.reportCommunicationTiming();
      await publishAvailableCommands(context.client, session, availableCommands);
      await publishSessionUsage(context.client, session);
      activateMcpAfterResponse(session, context.client);
      const latestModels = await modelsForSession(session, { maxWaitMs: 0 });
      applyModelMetadata(session, session.config ?? config, latestModels);
      const configOptions = configOptionsForSession(latestModels, session, pendingConfigChanges.get(session.id));
      return { configOptions };
    })))
    .onRequest("session/resume", async (context) => measureAcp(config, `session/resume session=${context.params.sessionId}`, () => withSessionTransition(context.params.sessionId, async () => {
      const { sessionId, cwd, additionalDirectories, systemPrompt } = context.params;
      ctx.activeClient = context.client;
      debugLog(config, `session/resume ${sessionId}`);
      const clientPrompt = parseClientSystemPrompt(systemPrompt);
      const additional = optionalStringArray(additionalDirectories, "additionalDirectories");
      const session = await loadSessionForRequest(sessionId, cwd, additional, clientPrompt);
      const modelsPromise = catalog.ensureLoaded({ maxWaitMs: STARTUP_CATALOG_GRACE_MS });
      let availableCommands: acp.AvailableCommand[];
      try {
        const replacePromise = replaceSession(session, context.params.mcpServers, context.client);
        availableCommands = availableCommandsForSession(session);
        await replacePromise;
      } catch (error) {
        void modelsPromise.catch(() => []);
        throw error;
      }
      const models = await modelsPromise;
      if (core.isLiveConfigSession(session)) {
        sessionModels.set(session.id, models);
        applyModelMetadata(session, session.config ?? config, models);
      }
      await publishAvailableCommands(context.client, session, availableCommands);
      await publishSessionUsage(context.client, session);
      activateMcpAfterResponse(session, context.client);
      const latestModels = await modelsForSession(session, { maxWaitMs: 0 });
      applyModelMetadata(session, session.config ?? config, latestModels);
      const configOptions = configOptionsForSession(latestModels, session, pendingConfigChanges.get(session.id));
      return { configOptions };
    })));
}
