import * as acp from "@agentclientprotocol/sdk/unstable";
import * as NodeCrypto from "node:crypto";
import type { AgentSession } from "../agent.js";
import type { HarnessConfig } from "../config.js";
import { writeSessionsLog } from "../debugLog.js";
import type { StoredCursor } from "../sessionStore.js";
import type { AgentEvent, AgentHost, ElicitationRequest, ElicitationResponse, PermissionOutcome } from "../types.js";
import { type AcpCursorDelivery, type AcpHostOptions, asLocations, asToolContent, batchLiveAcpDeltas, buildAcpUsageUpdate, debugLog, isLiveOutput, isRecord, measureAcp, recordTranscriptEvent } from "./helpers.js";

export interface AcpHost extends AgentHost {
  emit(event: AgentEvent): Promise<void>;
  flushLiveDeltas(): Promise<void>;
  sendLiveNotification(send: () => Promise<void>): Promise<void>;
  reportCommunicationTiming(): void;
}

export function makeAcpHost(
  client: acp.AgentContext,
  sessionId: string,
  config: HarnessConfig,
  options: AcpHostOptions,
  session?: AgentSession,
): AcpHost {
  let notifyCount = 0;
  let notifyTime = 0;
  let notifyMax = 0;
  let notifyFailures = 0;
  let liveDeltas: ReturnType<typeof batchLiveAcpDeltas> | undefined;
  const subagentHosts = new Map<string, AgentHost>();
  const notifyUpdate = async (update: acp.SessionUpdate): Promise<void> => {
    const started = performance.now();
    try {
      await client.notify("session/update", { sessionId, update, ...(options.replay ? { _meta: { isReplay: true } } : {}) });
    } catch (error) {
      notifyFailures++;
      throw error;
    } finally {
      if (config.debug) {
        const elapsed = performance.now() - started;
        notifyCount++;
        notifyTime += elapsed;
        notifyMax = Math.max(notifyMax, elapsed);
      }
    }
  };

  const host: AcpHost = {
    reportCommunicationTiming() {
      if (config.debug) debugLog(config, `Performance: ACP notification writes session=${sessionId} count=${notifyCount} failures=${notifyFailures} total_ms=${Math.round(notifyTime)} max_ms=${Math.round(notifyMax)}`);
    },
    async flushLiveDeltas() {
      await liveDeltas?.flush();
    },
    sendLiveNotification(send) {
      return liveDeltas?.sendNotification(send) ?? send();
    },
    ...(options.supportsMcpAttribution ? { mcpSessionId: sessionId } : {}),
    async emit(event: AgentEvent): Promise<void> {
      switch (event.type) {
        case "token_usage":
          if (!options.replay && event.background !== true) {
            options.onTurnUsage?.(event.usage);
          }
          if (options.supportsTokenUsage && !options.replay) {
            await client.notify("session/update", {
              sessionId,
              update: { sessionUpdate: "token_usage", usage: event.usage, ...(event.model === undefined ? {} : { model: event.model }) },
            } as never);
          }
          return;
        case "subagent_update":
          if (options.supportsSubagents) {
            await notifyUpdate({
              sessionUpdate: "subagent_update",
              sessionId: event.sessionId,
              ...(event.title === undefined ? {} : { title: event.title }),
              state: { state: event.state, ...(event.stopReason === undefined ? {} : { stopReason: event.stopReason }) },
              capabilities: {},
            } as acp.SessionUpdate);
          }
          return;
        case "subagent_message":
          if (options.supportsSubagents) {
            await client.notify("session/update", {
              sessionId: event.sessionId,
              ...(options.replay ? { _meta: { isReplay: true } } : {}),
              update: {
                sessionUpdate: "session_message", messageId: event.messageId,
                senderSessionId: sessionId, recipientSessionId: event.sessionId,
                content: [{ type: "text", text: event.text }],
              },
            });
          }
          return;
        case "subagent_event":
          if (options.supportsSubagents) {
            let subagentHost = subagentHosts.get(event.sessionId);
            if (subagentHost === undefined) {
              subagentHost = makeAcpHost(client, event.sessionId, config, {
                ...options,
                supportsSubagents: false,
                supportsCursors: false,
                cursorDelivery: undefined,
                onTurnUsage: undefined,
              });
              subagentHosts.set(event.sessionId, subagentHost);
            }
            await subagentHost.emit(event.event);
          }
          return;
        case "message_delta":
          await notifyUpdate({
            sessionUpdate: "agent_message_chunk",
            messageId: event.messageId,
            content: { type: "text", text: event.text },
          });
          options.cursorDelivery?.visibleAgentMessages.add(event.messageId);
          return;
        case "thought_delta":
          await notifyUpdate({
            sessionUpdate: "agent_thought_chunk",
            messageId: event.messageId,
            content: { type: "text", text: event.text },
          });
          return;
        case "tool_call":
          await notifyUpdate({
            sessionUpdate: "tool_call",
            toolCallId: event.toolCallId,
            title: event.title,
            name: event.name,
            kind: event.kind,
            status: "pending",
            rawInput: event.rawInput,
            ...(event.content === undefined ? {} : { content: asToolContent(event.content) }),
            ...(event.locations === undefined ? {} : { locations: asLocations(event.locations) }),
          });
          return;
        case "tool_call_update":
          await notifyUpdate({
            sessionUpdate: "tool_call_update",
            toolCallId: event.toolCallId,
            status: event.status,
            ...(event.content === undefined ? {} : { content: asToolContent(event.content) }),
            ...(event.rawOutput === undefined ? {} : { rawOutput: event.rawOutput }),
            ...(event.locations === undefined ? {} : { locations: asLocations(event.locations) }),
          });
          return;
        case "compaction_started":
          if (options.supportsCompaction) {
            await notifyUpdate({
              sessionUpdate: "compaction_update",
              compactionId: event.compactionId,
              status: "in_progress",
            });
          }
          return;
        case "compaction_summary_delta":
          if (options.supportsCompaction) {
            await notifyUpdate({
              sessionUpdate: "compaction_summary_chunk",
              compactionId: event.compactionId,
              content: { type: "text", text: event.text },
            });
          }
          return;
        case "compaction_completed":
          if (options.supportsCompaction) {
            await notifyUpdate({
              sessionUpdate: "compaction_update",
              compactionId: event.compactionId,
              status: "completed",
              summary: [{ type: "text", text: event.summary }],
            });
          }
          return;
        case "compaction_failed":
          if (options.supportsCompaction) {
            await notifyUpdate({
              sessionUpdate: "compaction_update",
              compactionId: event.compactionId,
              status: event.cancelled === true ? "cancelled" : "failed",
              ...(event.cancelled === true ? {} : { error: event.error }),
            });
          }
          return;
        case "warning":
          await notifyUpdate({
            sessionUpdate: "agent_message_chunk",
            messageId: `warning_${NodeCrypto.randomUUID()}`,
            content: { type: "text", text: `Warning: ${event.message}\n` },
          });
          return;
        case "usage_update": {
          const cacheMeta: Record<string, unknown> = {};
          if (event.cachedPromptTokens !== undefined) {
            cacheMeta.cachedPromptTokens = event.cachedPromptTokens;
          }
          if (event.cacheCreationTokens !== undefined) {
            cacheMeta.cacheCreationTokens = event.cacheCreationTokens;
          }
          if (event.promptCacheHitTokens !== undefined) {
            cacheMeta.promptCacheHitTokens = event.promptCacheHitTokens;
          }
          if (event.promptCacheMissTokens !== undefined) {
            cacheMeta.promptCacheMissTokens = event.promptCacheMissTokens;
          }
          await notifyUpdate(
            buildAcpUsageUpdate({
              used: event.used,
              size: event.size,
              inputLimit: event.inputLimit,
              cacheUsage: cacheMeta,
            }),
          );
          return;
        }
        case "plan_update":
          await notifyUpdate({
            sessionUpdate: "plan",
            entries: event.todos.map((todo) => ({
              content: todo.content,
              status: todo.status,
              priority: todo.priority,
            })) as acp.PlanEntry[],
          });
          return;
      }
    },

    async requestPermission(request, signal): Promise<PermissionOutcome> {
      await liveDeltas?.flush();
      const explicitApproval =
        request.explicitApproval === true || request.name === "workspace_extensions";
      if (explicitApproval) {
        const workspaceExtensions = request.name === "workspace_extensions";
        if (!options.supportsElicitationForm) {
          debugLog(
            config,
            `Skipped "${request.name}" because the client does not support form elicitation for explicit approval${workspaceExtensions ? "; add the folder to trustedExtensionDirs to allow it." : "."}`,
          );
          return "deny";
        }
        const preview = request.content?.[0];
        const message = workspaceExtensions
          ? `${request.title}. Workspace extensions run inside the Pocket Harness process with access to environment variables and files. Allow only if you trust this workspace, or add the folder to trustedExtensionDirs.`
          : preview?.type === "content" && preview.content.type === "text" ? preview.content.text : undefined;
        if (message === undefined) return "deny";
        const response = await host.elicit!(
          {
            mode: "form",
            message,
            requestedSchema: {
              type: "object",
              properties: {
                allow: {
                  type: "boolean",
                  title: workspaceExtensions ? "Allow untrusted workspace extensions to load" :
                    request.name === "delete_file" ? "Permanently delete the listed files or folders" :
                    request.name === "restore_turn" ? "Restore the listed files" : "Allow this action",
                  default: false,
                },
              },
              required: ["allow"],
            },
          },
          signal,
          request.toolCallId,
        );
        if (response.action === "cancel" || signal.aborted) return "cancelled";
        return response.action === "accept" && response.content?.allow === true ? "allow" : "deny";
      }
      try {
        const allowOption: acp.PermissionOption =
          request.webSiteScope === undefined
            ? { optionId: "allow-once", name: "Allow once", kind: "allow_once" }
            : {
                optionId: "allow-site",
                name: `Allow ${request.webSiteScope} for this conversation`,
                kind: "allow_once",
              };
        const response = await measureAcp(config, `permission request session=${sessionId}`, () => client.request(
          "session/request_permission",
          {
            sessionId,
            toolCall: {
              toolCallId: request.toolCallId,
              title: request.title,
              kind: request.kind,
              status: "pending",
              rawInput: request.rawInput,
              ...(request.content === undefined ? {} : { content: asToolContent(request.content) }),
              ...(request.locations === undefined
                ? {}
                : { locations: asLocations(request.locations) }),
            },
            options: [
              allowOption,
              { optionId: "reject-once", name: "Reject", kind: "reject_once" },
            ],
          },
          { cancellationSignal: signal, stopWaitingOnCancel: true },
        ));
        if (response.outcome.outcome === "cancelled") return "cancelled";
        return response.outcome.optionId === allowOption.optionId ? "allow" : "deny";
      } catch (error) {
        if (
          signal.aborted ||
          (error instanceof acp.RequestError && error.code === -32800)
        ) {
          return "cancelled";
        }
        throw error;
      }
    },

    supportsFormElicitation: options.supportsElicitationForm,
    async elicit(
      request: ElicitationRequest,
      signal: AbortSignal,
      toolCallId?: string,
    ): Promise<ElicitationResponse> {
      await liveDeltas?.flush();
      const mode = request.mode === "url" ? "url" : "form";
      try {
        let params: acp.CreateElicitationRequest;
        if (mode === "url") {
          if (!options.supportsElicitationUrl || typeof request.url !== "string") {
            return { action: "decline" };
          }
          params = {
            mode: "url",
            sessionId,
            ...(toolCallId === undefined ? {} : { toolCallId }),
            message: request.message,
            elicitationId: request.elicitationId ?? `elicit_${Date.now().toString(36)}`,
            url: request.url,
          } as acp.CreateElicitationRequest;
        } else {
          if (!options.supportsElicitationForm) {
            return { action: "decline" };
          }
          const requestedSchema = isRecord(request.requestedSchema)
            ? (request.requestedSchema as acp.ElicitationSchema)
            : { type: "object", properties: {} };
          params = {
            mode: "form",
            sessionId,
            ...(toolCallId === undefined ? {} : { toolCallId }),
            message: request.message,
            requestedSchema,
          } as acp.CreateElicitationRequest;
        }
        const response = (await measureAcp(config, `elicitation request session=${sessionId}`, () => client.request("elicitation/create", params, {
          cancellationSignal: signal,
          stopWaitingOnCancel: true,
        }))) as unknown as Record<string, unknown>;
        const action = response.action;
        if (action === "accept") {
          const content = isRecord(response.content)
            ? (response.content as Record<string, unknown>)
            : undefined;
          return { action: "accept", ...(content === undefined ? {} : { content }) };
        }
        if (action === "decline") return { action: "decline" };
        if (action === "cancel") return { action: "cancel" };
        return { action: "cancel" };
      } catch (error) {
        if (
          signal.aborted ||
          (error instanceof acp.RequestError && error.code === -32800)
        ) {
          return { action: "cancel" };
        }
        throw error;
      }
    },

    debug(message: string): void {
      const effectiveConfig = session?.config ?? config;
      if (effectiveConfig.sessionsLog) writeSessionsLog(effectiveConfig.dataDir, message);
    },
  };
  if (session !== undefined && !options.replay) {
    const send = host.emit;
    const batcher = batchLiveAcpDeltas(send);
    liveDeltas = batcher;
    host.emit = async (event) => {
      const ephemeralEvent = event.type === "token_usage" || event.type === "warning" ||
        (event.type === "subagent_event" && (event.event.type === "token_usage" || event.event.type === "warning"));
      if (!options.localCommand && event.type !== "usage_update" && !ephemeralEvent && !isLiveOutput(event)) {
        recordTranscriptEvent(session.transcript, event);
      }
      return batcher.emit(event);
    };
  }
  if (options.supportsSubagents && !options.replay) {
    host.startSubagent = async (child) => {
      await host.emit({ type: "subagent_update", sessionId: child.sessionId, title: child.title, state: "running" });
      await host.emit({ type: "subagent_message", sessionId: child.sessionId, text: child.prompt, messageId: NodeCrypto.randomUUID() });
      const childHost = makeAcpHost(client, child.sessionId, config, { ...options, supportsSubagents: false, supportsCursors: false, cursorDelivery: undefined });
      let pendingActions = 0;
      const canEmitSubagentState = (actionSignal?: AbortSignal): boolean =>
        session?.deleted !== true &&
        session?.backgroundWorkCancelled !== true &&
        actionSignal?.aborted !== true;
      const withActionState = async <T>(actionSignal: AbortSignal, action: () => Promise<T>): Promise<T> => {
        pendingActions += 1;
        try {
          if (pendingActions === 1 && canEmitSubagentState(actionSignal)) {
            await host.emit({ type: "subagent_update", sessionId: child.sessionId, state: "requires_action" });
          }
          return await action();
        } finally {
          pendingActions -= 1;
          if (pendingActions === 0 && canEmitSubagentState(actionSignal)) {
            await host.emit({ type: "subagent_update", sessionId: child.sessionId, state: "running" });
          }
        }
      };
      return {
        host: {
          ...(options.supportsMcpAttribution ? { mcpSessionId: child.sessionId } : {}),
          emit: (event) => host.emit({ type: "subagent_event", sessionId: child.sessionId, event }),
          requestPermission: (request, signal) => withActionState(signal, () => childHost.requestPermission(request, signal)),
          supportsFormElicitation: childHost.supportsFormElicitation,
          elicit: (request, signal, toolCallId) => withActionState(signal, () => childHost.elicit!(request, signal, toolCallId)),
          debug: (message) => childHost.debug?.(message),
        },
        finish: async (stopReason) => {
          await host.emit({ type: "subagent_update", sessionId: child.sessionId, state: "idle", stopReason });
        },
      };
    };
  }
  if (options.supportsCursors && !options.replay) {
    host.cursorsInvalidated = async (ids) => {
      await liveDeltas?.flush();
      for (const cursorId of ids) {
        if (!options.cursorDelivery?.announced.has(cursorId)) continue;
        await client.notify("session/update", { sessionId, update: { sessionUpdate: "cursor_update", cursorId, capabilities: {} } } as never);
        options.cursorDelivery.announced.delete(cursorId);
      }
    };
    host.cursorCreated = async (cursor, invalidated) => {
      await host.cursorsInvalidated?.(invalidated);
      const anchor = cursor.endAnchorMessageId ?? cursor.liveAnchorMessageId;
      if (anchor !== undefined && options.cursorDelivery?.visibleAgentMessages.has(anchor)) {
        await publishCursor(
          client,
          sessionId,
          cursor,
          options.supportsRewind,
          options.supportsEndCursorRewind,
          false,
          options.cursorDelivery,
        );
      }
    };
  }
  return host;
}

export async function publishCursor(
  client: acp.AgentContext,
  sessionId: string,
  cursor: StoredCursor,
  rewind: boolean,
  allowEndCursorRewind: boolean,
  replay: boolean,
  delivery: AcpCursorDelivery,
): Promise<void> {
  const anchor = cursor.endAnchorMessageId !== undefined
    ? { type: "agent_message", messageId: cursor.endAnchorMessageId, position: "after" }
    : replay
      ? { type: "user_message", messageId: cursor.messageId, position: "before" }
      : { type: "agent_message", messageId: cursor.liveAnchorMessageId, position: "after" };
  const canRewind = rewind && (allowEndCursorRewind || cursor.endAnchorMessageId === undefined);
  await client.notify("session/update", {
    sessionId,
    ...(replay ? { _meta: { isReplay: true } } : {}),
    update: { sessionUpdate: "cursor_update", cursorId: cursor.id, anchor, capabilities: { fork: {}, ...(canRewind ? { rewind: {} } : {}) } },
  } as never);
  delivery.announced.add(cursor.id);
}
