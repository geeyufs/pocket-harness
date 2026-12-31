import * as acp from "@agentclientprotocol/sdk/unstable";
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentSession, HarnessCore } from "../agent.js";
import type { CatalogModel } from "../catalog.js";
import { supportedEffortsForModel } from "../compaction.js";
import type { HarnessConfig } from "../config.js";
import { writeSessionsLog, writeTokenLog } from "../debugLog.js";
import { formatModelUsageLog, sentRequestModel, streamChatCompletion, toTokenUsage } from "../llm.js";
import type { McpManager, McpRoot, McpServerSpec } from "../mcp.js";
import { providerProfile } from "../providerProfile.js";
import type { TokenUsage } from "../types.js";
import type { ActivePrompt } from "./appContext.js";
import { isReasoningParamRejection, mcpServerSpecs, stripReasoningOverrides } from "./configOptions.js";
import { debugLog, errorMessage, measureAcp } from "./helpers.js";

export interface SuggestionServiceDeps {
  config: HarnessConfig;
  core: HarnessCore;
  sessions: Map<string, AgentSession>;
  activePrompts: Map<string, ActivePrompt>;
  modelsForSession: (session: AgentSession, options?: { maxWaitMs?: number }) => Promise<CatalogModel[]>;
  notifyDuringPrompt: (
    client: acp.AgentContext,
    session: AgentSession,
    update: acp.SessionUpdate | { sessionUpdate: "token_usage"; usage: TokenUsage; model?: string },
    targetSessionId?: string,
  ) => Promise<void>;
  clientSupportsPromptSuggestions: () => boolean;
  clientSupportsTokenUsage: () => boolean;
}

const MAX_SUGGESTION_TEXT_CHARS = 4_096;

export function createSuggestionService(deps: SuggestionServiceDeps) {
  const suggestionJobs = new Map<string, AbortController>();
  const visibleSuggestions = new Set<string>();

  const cancelSuggestions = (sessionId: string): boolean => {
    suggestionJobs.get(sessionId)?.abort();
    suggestionJobs.delete(sessionId);
    return visibleSuggestions.delete(sessionId);
  };

  const sendSuggestionsCleared = async (sessionId: string, client: acp.AgentContext, wasVisible: boolean): Promise<void> => {
    if (wasVisible && deps.clientSupportsPromptSuggestions()) {
      await client.notify("session/update", { sessionId, update: { sessionUpdate: "prompt_suggestions_update", suggestions: [] } });
    }
  };

  const publishSuggestions = (session: AgentSession, client: acp.AgentContext): void => {
    if (!deps.clientSupportsPromptSuggestions() || session.deleted === true || deps.sessions.get(session.id) !== session) return;
    cancelSuggestions(session.id);
    const controller = new AbortController();
    suggestionJobs.set(session.id, controller);
    const history = session.transcript
      .filter((entry) => (entry.role === "user" || entry.role === "assistant") && entry.text.trim().length > 0)
      .slice(-8)
      .map((entry) => ({ role: entry.role as "user" | "assistant", content: entry.text.slice(0, 8000) }));
    const sessionCfg = session.config ?? deps.config;
    const baseExtraBody = stripReasoningOverrides(sessionCfg.extraBody);
    const baseRequestConfig: HarnessConfig = {
      ...sessionCfg,
      sessionId: session.id,
      logSessionId: session.id,
      sendPromptCacheKey: false,
      model: session.model,
      reasoningEffort: undefined,
      maxTokens: sessionCfg.maxTokens,
      previousResponseId: undefined,
      responsesPreviousResponseId: false,
      extraBody: baseExtraBody,
    };
    setImmediate(() => {
      if (controller.signal.aborted || suggestionJobs.get(session.id) !== controller) return;
      void (async () => {
        try {
          const models = await deps.modelsForSession(session, { maxWaitMs: 0 });
          if (controller.signal.aborted || suggestionJobs.get(session.id) !== controller || deps.sessions.get(session.id) !== session) return;
          const catalogModel = models.find((model) => model.id === session.model);
          const supportedEfforts = supportedEffortsForModel(session.model, sessionCfg, catalogModel);
          const requestSupportedEfforts = catalogModel?.reasoning === false ? [] : catalogModel?.supportedEfforts;
          const profile = providerProfile(
            { ...baseRequestConfig, requestSupportedEfforts },
            session.model,
            supportedEfforts,
          );
          const messages = [
            { role: "system" as const, content: "Predict up to three short, concrete next user prompts grounded in what naturally comes next in this conversation. Match the user's language and avoid generic filler. Return only a JSON array of strings. Do not answer the conversation." },
            ...history,
            { role: "user" as const, content: "Return the predicted next prompts as a JSON array of strings." },
          ];
          const primaryConfig: HarnessConfig =
            supportedEfforts === undefined || supportedEfforts.includes("off")
              ? profile.thinking !== undefined
                ? { ...baseRequestConfig, reasoningEffort: "off", requestSupportedEfforts }
                : sessionCfg.apiStyle === "responses"
                  ? { ...baseRequestConfig, requestSupportedEfforts, extraBody: { ...baseExtraBody, reasoning: { effort: "none" } } }
                  : { ...baseRequestConfig, requestSupportedEfforts, extraBody: { ...baseExtraBody, reasoning_effort: "none" } }
              : supportedEfforts.includes("low")
                ? { ...baseRequestConfig, reasoningEffort: "low", requestSupportedEfforts }
                : baseRequestConfig;
          const runSuggestionRequest = async (requestConfig: HarnessConfig) => {
            const streamController = new AbortController();
            const onParentAbort = () => streamController.abort();
            if (controller.signal.aborted) {
              streamController.abort();
            } else {
              controller.signal.addEventListener("abort", onParentAbort, { once: true });
            }
            let streamedText = "";
            let stoppedForLength = false;
            try {
              const res = await streamChatCompletion(
                requestConfig,
                messages,
                [],
                streamController.signal,
                (delta) => {
                  if (delta.type !== "text") return;
                  streamedText += delta.text;
                  if (streamedText.length > MAX_SUGGESTION_TEXT_CHARS) {
                    stoppedForLength = true;
                    streamController.abort();
                  }
                },
              );
              return { result: res, stoppedForLength };
            } catch (error) {
              if (stoppedForLength && !controller.signal.aborted) {
                return { result: undefined, stoppedForLength: true };
              }
              throw error;
            } finally {
              controller.signal.removeEventListener("abort", onParentAbort);
            }
          };
          let outcome;
          try {
            outcome = await runSuggestionRequest(primaryConfig);
          } catch (error) {
            if (controller.signal.aborted || primaryConfig === baseRequestConfig || !isReasoningParamRejection(error)) {
              throw error;
            }
            if (sessionCfg.sessionsLog) writeSessionsLog(sessionCfg.dataDir, `Prompt suggestion request rejected explicit reasoning setting; retrying without it: ${errorMessage(error)}`);
            outcome = await runSuggestionRequest(baseRequestConfig);
          }
          if (controller.signal.aborted || suggestionJobs.get(session.id) !== controller || deps.sessions.get(session.id) !== session) return;
          if (outcome.result === undefined) return;
          const result = outcome.result;
          const usage = toTokenUsage(result.usage);
          if (sessionCfg.sessionsLog && result.usage !== undefined) {
            writeTokenLog(
              sessionCfg.dataDir,
              formatModelUsageLog({
                sessionId: session.id,
                scope: "suggestions",
                model: result.model ?? sentRequestModel(baseRequestConfig),
                usage: result.usage,
              }),
            );
          }
          if (usage !== undefined) {
            deps.core.recordTokenUsage(session, usage);
            if ((session.activePrompts ?? 0) === 0 && session.deleted !== true) {
              try {
                await deps.core.persistSessionAsync(session);
              } catch {
                // Best-effort persistence for background suggestion usage.
              }
            } else {
              session.pendingTokenUsagePersist = true;
            }
          }
          if (deps.clientSupportsTokenUsage() && usage !== undefined) {
            await deps.notifyDuringPrompt(client, session, {
              sessionUpdate: "token_usage", usage, ...(result.model === undefined ? {} : { model: result.model }),
            });
          }
          if (controller.signal.aborted || suggestionJobs.get(session.id) !== controller || deps.sessions.get(session.id) !== session) return;
          if (
            outcome.stoppedForLength ||
            result.toolCalls.length > 0 ||
            result.refusal !== undefined ||
            result.finishReason === "tool_calls" ||
            result.finishReason === "function_call" ||
            result.finishReason === "content_filter" ||
            result.finishReason === "length"
          ) {
            return;
          }
          let parsed: unknown;
          try { parsed = JSON.parse(result.content.trim().replace(/^```(?:json)?\s*/iu, "").replace(/\s*```$/u, "")); }
          catch { return; }
          if (!Array.isArray(parsed)) return;
          const texts = [...new Set(parsed.filter((value): value is string => typeof value === "string")
            .map((value) => value.trim()).filter((value) => value.length > 0 && value.length <= 500))].slice(0, 3);
          if (texts.length === 0) return;
          visibleSuggestions.add(session.id);
          await client.notify("session/update", {
            sessionId: session.id,
            update: { sessionUpdate: "prompt_suggestions_update", suggestions: texts.map((text) => ({ prompt: [{ type: "text", text }] })) },
          });
        } catch (error) {
          if (!controller.signal.aborted && sessionCfg.sessionsLog) {
            writeSessionsLog(sessionCfg.dataDir, `Could not generate prompt suggestions: ${errorMessage(error)}`);
          }
        } finally {
          if (suggestionJobs.get(session.id) === controller) suggestionJobs.delete(session.id);
        }
      })();
    });
  };

  return { suggestionJobs, visibleSuggestions, cancelSuggestions, sendSuggestionsCleared, publishSuggestions };
}

export interface McpSessionServiceDeps {
  config: HarnessConfig;
  core: HarnessCore;
  mcpManager: McpManager;
  sessions: Map<string, AgentSession>;
  activePrompts: Map<string, ActivePrompt>;
  mcpActiveSessions: Set<string>;
  notifyDuringPrompt: (
    client: acp.AgentContext,
    session: AgentSession,
    update: acp.SessionUpdate | { sessionUpdate: "token_usage"; usage: TokenUsage; model?: string },
    targetSessionId?: string,
  ) => Promise<void>;
  clientSupportsElicitationForm: () => boolean;
  clientSupportsElicitationUrl: () => boolean;
  clientIsLegacyT3: () => boolean;
  clientSupportsTokenUsage: () => boolean;
  clientSupportsSubagents: () => boolean;
}

export function createMcpSessionService(deps: McpSessionServiceDeps) {
  const pendingSamplingUsage = new WeakMap<AgentSession, Array<{ usage: TokenUsage; model?: string }>>();

  const sendSamplingUsage = (client: acp.AgentContext, session: AgentSession, recipientSessionId: string, event: { usage: TokenUsage; model?: string }): Promise<void> => {
    return deps.notifyDuringPrompt(client, session, {
      sessionUpdate: "token_usage", usage: event.usage, ...(event.model === undefined ? {} : { model: event.model }),
    }, recipientSessionId);
  };

  const activateMcpAfterResponse = (session: AgentSession, client: acp.AgentContext): void => {
    setImmediate(() => {
      if (deps.sessions.get(session.id) !== session) return;
      deps.mcpActiveSessions.add(session.id);
      const pending = pendingSamplingUsage.get(session) ?? [];
      pendingSamplingUsage.delete(session);
      void (async () => {
        for (const event of pending) {
          if (deps.sessions.get(session.id) !== session || !deps.mcpActiveSessions.has(session.id)) break;
          await sendSamplingUsage(client, session, session.id, event);
        }
      })().catch((error: unknown) => debugLog(deps.config, `Could not report MCP sampling usage: ${errorMessage(error)}`));
    });
  };

  const mcpConnections = new Map<string, AbortController>();
  const mcpNotices = new WeakMap<AgentSession, Map<McpServerSpec, string>>();

  const closeMcp = (id: string): void => {
    mcpConnections.get(id)?.abort();
    mcpConnections.delete(id);
    deps.mcpManager.closeSession(id);
  };

  const buildMcpConnectOptions = (
    session: AgentSession,
    client: acp.AgentContext,
  ) => {
    const roots: McpRoot[] = session.workspace.roots.map((root) => ({
      uri: pathToFileURL(root).href,
      name: NodePath.basename(root),
    }));
    return {
      elicitation: deps.clientSupportsElicitationForm(),
      elicitationUrl: deps.clientSupportsElicitationUrl(),
      roots,
      acpTransport: {
        request: (method: string, params: unknown, signal: AbortSignal) =>
          measureAcp(deps.config, `MCP request session=${session.id} method=${method}`, () => client.request(method, params, { cancellationSignal: signal, stopWaitingOnCancel: true })),
        notify: (method: string, params: unknown) => client.notify(method, params),
        allowLegacyT3: deps.clientIsLegacyT3(),
      },
      sampling: (request: Parameters<typeof deps.core.sampleMcp>[1], signal: AbortSignal, callerSessionId?: string) => {
        const activePrompt = deps.activePrompts.get(session.id);
        return deps.core.sampleMcp(session, request, signal, async (result, meta) => {
          const usage = toTokenUsage(result.usage);
          if (usage !== undefined && !meta.background && !meta.isSubagent && activePrompt?.session === session) {
            activePrompt.recordTurnUsage(usage);
          }
          if (deps.clientSupportsTokenUsage() && usage !== undefined && (!meta.isSubagent || deps.clientSupportsSubagents())) {
            const event = { usage, ...(result.model === undefined ? {} : { model: result.model }) };
            if (deps.sessions.get(session.id) === session && deps.mcpActiveSessions.has(session.id)) {
              await sendSamplingUsage(client, session, meta.sessionId, event);
            } else if (!meta.isSubagent) {
              const pending = pendingSamplingUsage.get(session) ?? [];
              pending.push(event);
              pendingSamplingUsage.set(session, pending);
            }
          }
        }, callerSessionId);
      },
      onToolsChanged: (bindings: AgentSession["mcpTools"]) => {
        deps.core.setSessionMcpTools(session, bindings);
      },
    };
  };

  const connectMcpForSession = async (
    session: AgentSession,
    rawServers: readonly acp.McpServer[] | null | undefined,
    client: acp.AgentContext,
  ): Promise<void> => {
    const servers = mcpServerSpecs(rawServers);
    const controller = new AbortController();
    const { signal } = controller;
    const notices = new Map<McpServerSpec, string>();
    mcpNotices.set(session, notices);
    const options = buildMcpConnectOptions(session, client);
    // Register the session before launching independent handshakes. Closing or
    // replacing it aborts unfinished handshakes as well as scheduled retries.
    closeMcp(session.id);
    mcpConnections.set(session.id, controller);
    await deps.mcpManager.connectSession(session.id, [], session.workspace.cwd, options);
    if (signal.aborted || servers.length === 0) return;

    const connect = async (spec: McpServerSpec, attempt = 0): Promise<void> => {
      if (signal.aborted) return;
      let failure: string | undefined;
      try {
        const bindings = await deps.mcpManager.connectAdditionalServers(
          session.id, [spec], session.workspace.cwd, {
            ...options,
            timeoutMs: attempt === 0 ? 30_000 : 3_000,
            onConnectionFailure: (_name, _index, reason) => { failure = reason; },
          }, signal,
        );
        if (signal.aborted || bindings === undefined) return;
        if (failure === undefined) {
          notices.delete(spec);
          options.onToolsChanged(bindings);
          return;
        }
      } catch (error) {
        if (signal.aborted) return;
        failure = errorMessage(error);
      }
      if (attempt === 0) {
        const notice = `MCP notice: Could not connect to ${spec.name}: ${failure}. Retrying in the background.\n\n`;
        if (deps.activePrompts.get(session.id)?.session === session) {
          void sendMcpNotice(session, client, notice);
        } else {
          notices.set(spec, notice);
        }
      }
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", cancel);
        void connect(spec, attempt + 1);
      }, Math.min(60_000, 5_000 * 2 ** attempt));
      timer.unref();
      const cancel = () => clearTimeout(timer);
      signal.addEventListener("abort", cancel, { once: true });
    };

    // Give local tools a short startup window for the first model request.
    // Prompts never wait for handshakes or retries.
    await Promise.race([
      Promise.all(servers.map((spec) => connect(spec))),
      new Promise<void>((resolve) => setTimeout(resolve, 300).unref()),
    ]);
  };

  const sendMcpNotice = async (session: AgentSession, client: acp.AgentContext, text: string): Promise<void> => {
    try {
      await deps.notifyDuringPrompt(client, session, {
        sessionUpdate: "agent_message_chunk",
        messageId: `mcp_notice_${NodeCrypto.randomUUID()}`,
        content: { type: "text", text },
      });
    } catch (error) {
      debugLog(deps.config, `Could not send MCP notice: ${errorMessage(error)}`);
    }
  };

  return { mcpConnections, mcpNotices, activateMcpAfterResponse, closeMcp, connectMcpForSession, sendMcpNotice };
}
