import * as acp from "@agentclientprotocol/sdk/unstable";
import { homedir } from "node:os";
import * as NodePath from "node:path";
import { type AgentSession } from "../agent.js";
import { matchRestoreGitCommand } from "../agent/gitBackupFlow.js";
import { matchRecycleBinCommand } from "../agent/recycleBinFlow.js";
import { STARTUP_CATALOG_GRACE_MS, applyModelMetadata } from "../catalog.js";
import { parseReasoningEffort, type ReasoningEffort } from "../config.js";
import { addTokenUsage } from "../llm.js";
import { SessionNotFoundError } from "../sessionStore.js";
import type { PromptContent, TokenUsage } from "../types.js";
import { buildAcpUsageUpdate, debugLog, errorMessage, isRecord, measureAcp, promptToContent, toPromptResponseUsage } from "./helpers.js";
import { makeAcpHost } from "./host.js";
import { availableReasoningEfforts, configOptionsForSession, type PendingConfigChanges, toInternalError } from "./configOptions.js";
import type { AcpAppContext, ActivePrompt } from "./appContext.js";

const TITLE_UPDATE_GRACE_MS = 30_000;

export function registerPromptHandlers(app: acp.AgentApp, ctx: AcpAppContext): acp.AgentApp {
  const {
    config, core, sessions, modelsForSession,
    pendingConfigChanges, pendingCatalogModels, startingPrompts, activePrompts,
    isPromptActive, mcpActiveSessions, mcpNotices,
    sendMcpNotice, cancelSuggestions, sendSuggestionsCleared, publishSuggestions,
    cursorDeliveryFor, ensureNotSubagentAsync, ensureNoSessionTransition,
    getSession, notifyDuringPrompt,
  } = ctx;

  return app
    .onRequest("session/set_config_option", async (context) => {
      const { sessionId, configId, value } = context.params;
      await ensureNotSubagentAsync(sessionId);
      ensureNoSessionTransition(sessionId);
      const session = await getSession(sessionId);
      if (configId === "access_mode" && value === "default") {
        core.setSessionFullAccess(session, false);
      }
      const models = await modelsForSession(session, { maxWaitMs: STARTUP_CATALOG_GRACE_MS });
      const existingPending = pendingConfigChanges.get(sessionId);
      const currentModel = existingPending?.model ?? session.model;
      let nextModel: string | undefined;
      let nextEffort: ReasoningEffort | "default" | undefined;
      let nextFullAccess: boolean | undefined;
      let nextPlanMode: boolean | undefined;
      if (configId === "model") {
        if (typeof value !== "string" || value.trim().length === 0) {
          throw acp.RequestError.invalidParams(
            { configId, value },
            "Model value must be a non-empty string.",
          );
        }
        const allowed = models.some((model) => model.id === value);
        if (!allowed && value !== session.model && value !== currentModel) {
          throw acp.RequestError.invalidParams(
            { configId, value, allowedValues: models.map((model) => model.id) },
            `Unknown model: ${value}`,
          );
        }
        nextModel = value;
        const currentEffort = existingPending?.reasoningEffort ?? session.reasoningEffort;
        if (value !== currentModel && currentEffort !== "default" &&
            !availableReasoningEfforts(models, session, value).includes(currentEffort)) {
          nextEffort = "default";
        }
      } else if (configId === "reasoning_effort") {
        if (typeof value !== "string") {
          throw acp.RequestError.invalidParams(
            { configId, value },
            "Reasoning effort must be a string.",
          );
        }
        const effort = value === "default" ? value : parseReasoningEffort(value);
        const allowed = availableReasoningEfforts(models, session, currentModel);
        if (effort === undefined || (effort !== "default" && !allowed.includes(effort))) {
          throw acp.RequestError.invalidParams(
            { configId, value, allowedValues: ["default", ...allowed] },
            `Unsupported reasoning effort: ${value}`,
          );
        }
        nextEffort = effort;
      } else if (configId === "collaboration_mode") {
        if (value !== "build" && value !== "plan") {
          throw acp.RequestError.invalidParams({ configId, value }, "Expected build or plan.");
        }
        nextPlanMode = value === "plan";
      } else if (configId === "access_mode") {
        if (value !== "default" && value !== "full_access") {
          throw acp.RequestError.invalidParams(
            { configId, value, allowedValues: ["default", "full_access"] },
            `Unsupported access mode: ${String(value)}`,
          );
        }
        nextFullAccess = value === "full_access";
      } else {
        throw acp.RequestError.invalidParams(
          { configId },
          `Unknown session config option: ${configId}`,
        );
      }
      if (isPromptActive(sessionId)) {
        if (nextFullAccess === false) {
          core.setSessionFullAccess(session, false);
          const pending: PendingConfigChanges = {
            ...(existingPending ?? { models }),
            models,
            fullAccess: false,
          };
          pendingConfigChanges.set(sessionId, pending);
          try {
            await core.persistSessionAsync(session, undefined, { requireExisting: true });
          } catch (error) {
            if (error instanceof SessionNotFoundError) {
              throw acp.RequestError.sessionNotFound(sessionId);
            }
            throw toInternalError(error);
          }
          debugLog(config, `session/set_config_option ${sessionId} ${configId}=${String(value)} (revoked immediately)`);
          return { configOptions: configOptionsForSession(models, session, pending) };
        }
        const pending: PendingConfigChanges = {
          ...(existingPending ?? { models }),
          models,
          ...(nextModel === undefined ? {} : { model: nextModel }),
          ...(nextEffort === undefined ? {} : { reasoningEffort: nextEffort }),
          ...(nextPlanMode === undefined ? {} : { planMode: nextPlanMode }),
          ...(nextFullAccess === undefined ? {} : { fullAccess: nextFullAccess }),
        };
        pendingConfigChanges.set(sessionId, pending);
        debugLog(config, `session/set_config_option ${sessionId} ${configId}=${String(value)} (queued for next turn)`);
        return { configOptions: configOptionsForSession(models, session, pending) };
      }
      if (nextModel !== undefined) {
        core.setSessionModel(session, nextModel);
        applyModelMetadata(session, session.config ?? config, models);
      }
      if (nextEffort !== undefined) {
        session.reasoningEffort = nextEffort;
      } else if (nextPlanMode !== undefined) {
        core.setSessionPlanMode(session, nextPlanMode);
      } else if (nextFullAccess !== undefined) {
        core.setSessionFullAccess(session, nextFullAccess);
      }
      debugLog(config, `session/set_config_option ${sessionId} ${configId}=${String(value)}`);
      try {
        await core.persistSessionAsync(session, undefined, { requireExisting: true });
      } catch (error) {
        if (error instanceof SessionNotFoundError) {
          throw acp.RequestError.sessionNotFound(sessionId);
        }
        throw toInternalError(error);
      }
      if (configId === "model" && session.contextUsedTokens !== undefined) {
        const { size, inputLimit } = core.usageWindow(session);
        await context.client.notify("session/update", {
          sessionId,
          update: buildAcpUsageUpdate({
            used: session.contextUsedTokens,
            size,
            inputLimit,
            cacheUsage: session.lastCacheUsage as Record<string, unknown> | undefined,
          }),
        });
      }
      return { configOptions: configOptionsForSession(models, session) };
    })
    .onRequest("session/prompt", async (context) => measureAcp(config, `session/prompt session=${context.params.sessionId}`, async () => {
      const { sessionId, prompt } = context.params;
      debugLog(config, `session/prompt ${sessionId} (${prompt.length} block(s))`);
      ensureNoSessionTransition(sessionId);
      const existingActive = activePrompts.get(sessionId);
      if (existingActive !== undefined) {
        const activeCfg = existingActive.session.config ?? config;
        if (activeCfg.steerMode === false || existingActive.turnDone === undefined) {
          throw new acp.RequestError(-32603, "A prompt is already running for this session.", {
            sessionId,
          });
        }
        const steerContent = promptToContent(prompt, activeCfg.apiStyle);
        if (ctx.clientIsLegacyT3) {
          const request = prompt.find(
            (block) => block.type === "text" && block.text.trimStart().startsWith("<t3_code_instructions>"),
          );
          if (request?.type === "text") steerContent.wrappedRequestText = request.text;
        }
        const steered = core.steerSession(existingActive.session, steerContent);
        if (!steered.accepted) {
          if (steered.reason === "empty") {
            throw acp.RequestError.invalidParams({ prompt }, "Prompt is empty.");
          }
          if (steered.reason === "unsupported_attachment") {
            throw acp.RequestError.invalidParams({ prompt }, steered.error ?? "Unsupported attachment.");
          }
          if (steered.reason === "unsupported_command") {
            throw acp.RequestError.invalidParams({ prompt }, steered.error ?? "Command cannot be used while a turn is running.");
          }
          throw new acp.RequestError(-32603, "A prompt is already running for this session.", {
            sessionId,
          });
        }
        debugLog(config, `session/prompt ${sessionId} steered active turn (rewinding=${steered.rewinding})`);
        const previousSuperseded = existingActive.supersededBySteer;
        let resolveSuperseded!: (usage: ReturnType<typeof toPromptResponseUsage>) => void;
        const thisSuperseded = new Promise<{ kind: "superseded"; usage?: ReturnType<typeof toPromptResponseUsage> }>((resolve) => {
          resolveSuperseded = (usage) => resolve({ kind: "superseded", ...(usage === undefined ? {} : { usage }) });
        });
        let settled = false;
        existingActive.supersededBySteer = () => {
          if (settled) return;
          settled = true;
          resolveSuperseded(existingActive.takeSegmentUsage?.());
        };
        previousSuperseded?.();
        const abortSteerRequest = () => {
          if (!settled) existingActive.controller.abort();
        };
        if (context.signal.aborted) {
          abortSteerRequest();
        } else {
          context.signal.addEventListener("abort", abortSteerRequest, { once: true });
        }
        try {
          const outcome = await Promise.race([
            existingActive.turnDone.then((result) => ({ kind: "done" as const, result })),
            thisSuperseded,
          ]);
          settled = true;
          if (outcome.kind === "superseded") {
            return { stopReason: "end_turn" as const, ...(outcome.usage === undefined ? {} : { usage: outcome.usage }) };
          }
          const usage = outcome.result.usage;
          return { stopReason: outcome.result.stopReason, ...(usage === undefined ? {} : { usage }) };
        } finally {
          settled = true;
          context.signal.removeEventListener("abort", abortSteerRequest);
        }
      }
      if (isPromptActive(sessionId)) {
        throw new acp.RequestError(-32603, "A prompt is already running for this session.", {
          sessionId,
        });
      }
      const controller = new AbortController();
      const abortFromRequest = () => controller.abort();
      if (context.signal.aborted) {
        controller.abort();
      } else {
        context.signal.addEventListener("abort", abortFromRequest, { once: true });
      }
      const applyPendingSessionChanges = async (target: AgentSession): Promise<void> => {
        const pending = pendingConfigChanges.get(sessionId);
        pendingConfigChanges.delete(sessionId);
        const refreshedModels = pendingCatalogModels.get(sessionId);
        pendingCatalogModels.delete(sessionId);
        if (target.deleted !== true && sessions.get(sessionId) === target) {
          if (pending !== undefined || refreshedModels !== undefined) {
            const latestModels = refreshedModels ?? pending?.models ?? [];
            let changed = false;
            const usageBefore = core.usageWindow(target);
            if (pending?.model !== undefined) {
              core.setSessionModel(target, pending.model);
              applyModelMetadata(target, target.config ?? config, latestModels);
              changed = true;
            } else if (refreshedModels !== undefined) {
              applyModelMetadata(target, target.config ?? config, latestModels);
            }
            const usageAfter = core.usageWindow(target);
            const usageWindowChanged =
              usageBefore.size !== usageAfter.size ||
              usageBefore.inputLimit !== usageAfter.inputLimit;
            if (pending?.reasoningEffort !== undefined) {
              const effort = pending.reasoningEffort;
              target.reasoningEffort = effort === "default" || availableReasoningEfforts(latestModels, target, target.model).includes(effort)
                ? effort : "default";
              changed = true;
            }
            if (pending?.planMode !== undefined) {
              core.setSessionPlanMode(target, pending.planMode);
              changed = true;
            }
            if (pending?.fullAccess !== undefined) {
              core.setSessionFullAccess(target, pending.fullAccess);
              changed = true;
            }
            if (changed) {
              try {
                await core.persistSessionAsync(target, undefined, { requireExisting: true });
              } catch (error) {
                debugLog(config, `Could not save deferred config changes for ${sessionId}: ${errorMessage(error)}`);
              }
            }
            if (
              (pending?.model !== undefined || usageWindowChanged) &&
              target.contextUsedTokens !== undefined
            ) {
              void context.client.notify("session/update", {
                sessionId,
                update: buildAcpUsageUpdate({
                  used: target.contextUsedTokens,
                  size: usageAfter.size,
                  inputLimit: usageAfter.inputLimit,
                  cacheUsage: target.lastCacheUsage as Record<string, unknown> | undefined,
                }),
              }).catch((error: unknown) => {
                debugLog(config, `Could not publish deferred usage update: ${errorMessage(error)}`);
              });
            }
          }
        }
      };
      startingPrompts.set(sessionId, controller);
      let session: AgentSession;
      let content: PromptContent;
      try {
        session = await getSession(sessionId);
        if (controller.signal.aborted) {
          context.signal.removeEventListener("abort", abortFromRequest);
          if (startingPrompts.get(sessionId) === controller) {
            startingPrompts.delete(sessionId);
            await applyPendingSessionChanges(session);
          }
          return { stopReason: "cancelled" as const };
        }
        if (activePrompts.has(sessionId)) {
          context.signal.removeEventListener("abort", abortFromRequest);
          throw new acp.RequestError(-32603, "A prompt is already running for this session.", {
            sessionId,
          });
        }
        const commandContent: PromptContent = {
          text: prompt.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n\n"),
        };
        // T3 can prepend app context and append runtime instructions as separate blocks.
        if (ctx.clientIsLegacyT3) {
          const request = prompt.find((block) => block.type === "text" && block.text.trimStart().startsWith("<t3_code_instructions>"));
          if (request?.type === "text") commandContent.wrappedRequestText = request.text;
        }
        content = matchRecycleBinCommand(commandContent) !== null
          ? commandContent : promptToContent(prompt, (session.config ?? config).apiStyle);
        content.generateTitle = "acp";
        content.wrappedRequestText = commandContent.wrappedRequestText;
      } catch (error) {
        context.signal.removeEventListener("abort", abortFromRequest);
        if (startingPrompts.get(sessionId) === controller) {
          startingPrompts.delete(sessionId);
          const loaded = sessions.get(sessionId);
          if (loaded !== undefined) await applyPendingSessionChanges(loaded);
        }
        throw error;
      } finally {
        if (startingPrompts.get(sessionId) === controller) startingPrompts.delete(sessionId);
      }
      let promptActive = true;
      let segmentUsage: TokenUsage | undefined;
      const recordTurnUsage = (usage: TokenUsage): void => {
        if (!promptActive) return;
        if (usage.inputTokens === undefined || usage.outputTokens === undefined) return;
        segmentUsage = addTokenUsage(segmentUsage, usage);
      };
      const takeSegmentUsage = (): ReturnType<typeof toPromptResponseUsage> => {
        const snapshot = toPromptResponseUsage(segmentUsage);
        segmentUsage = undefined;
        return snapshot;
      };
      let initialSuperseded = false;
      let resolveInitialSuperseded!: (usage: ReturnType<typeof toPromptResponseUsage>) => void;
      const initialSupersededPromise = new Promise<{ kind: "superseded"; usage?: ReturnType<typeof toPromptResponseUsage> }>((resolve) => {
        resolveInitialSuperseded = (usage) => resolve({ kind: "superseded", ...(usage === undefined ? {} : { usage }) });
      });
      const activePrompt: ActivePrompt = {
        controller,
        session,
        recordTurnUsage,
        supersededBySteer: () => {
          if (initialSuperseded) return;
          initialSuperseded = true;
          context.signal.removeEventListener("abort", abortFromRequest);
          resolveInitialSuperseded(takeSegmentUsage());
        },
        takeSegmentUsage,
      };
      const localRecycleBin = matchRecycleBinCommand(content) !== null;
      const runActiveTurn = async (): Promise<{
        stopReason: import("../types.js").StopReason;
        usage?: ReturnType<typeof toPromptResponseUsage>;
      }> => {
        try {
          if (!localRecycleBin) await sendSuggestionsCleared(sessionId, context.client, cancelSuggestions(sessionId));
          const host = makeAcpHost(context.client, sessionId, session.config ?? config, {
              supportsCompaction: ctx.clientSupportsCompaction,
              supportsElicitationForm: ctx.clientSupportsElicitationForm,
              supportsElicitationUrl: ctx.clientSupportsElicitationUrl,
              supportsSubagents: ctx.clientSupportsSubagents,
              supportsCursors: ctx.clientSupportsCursors,
              supportsRewind: ctx.clientSupportsStandardRewind || ctx.clientSupportsPrivateRewind,
              supportsEndCursorRewind: ctx.clientSupportsStandardRewind,
              supportsMcpAttribution: mcpActiveSessions.has(sessionId),
              supportsTokenUsage: ctx.clientSupportsTokenUsage,
              cursorDelivery: cursorDeliveryFor(sessionId),
              onTurnUsage: recordTurnUsage,
              localCommand: localRecycleBin,
            }, session);
          host.sessionTitleChanged = (title) => notifyDuringPrompt(context.client, session, {
            sessionUpdate: "session_info_update",
            title,
          });
          activePrompt.host = host;
          session.waitForTurnWork = true;
          session.onSubagentWake = async (targetSession, wakePrompt) => {
            if (targetSession.deleted === true || targetSession.backgroundWorkCancelled === true) return "cancelled";
            const currentActive = activePrompts.get(sessionId);
            if (currentActive !== undefined) {
              const steered = core.steerSession(targetSession, wakePrompt, {
                force: true,
                noRewind: true,
                rejectAtMaxSteps: true,
              });
              if (steered.accepted) return "delivered";
              await currentActive.turnDone?.catch(() => {});
              return "retry";
            }
            if (startingPrompts.has(sessionId)) {
              return "retry";
            }
            const wakeController = new AbortController();
            targetSession.autoWakeController = wakeController;
            let wakePromptActive = true;
            let wakeSegmentUsage: TokenUsage | undefined;
            let wakeSteeredByUser = false;
            const recordWakeUsage = (usage: TokenUsage): void => {
              if (!wakePromptActive) return;
              if (usage.inputTokens === undefined || usage.outputTokens === undefined) return;
              wakeSegmentUsage = addTokenUsage(wakeSegmentUsage, usage);
            };
            const takeWakeSegmentUsage = (): ReturnType<typeof toPromptResponseUsage> => {
              const snapshot = toPromptResponseUsage(wakeSegmentUsage);
              wakeSegmentUsage = undefined;
              return snapshot;
            };
            const wakeHost = makeAcpHost(context.client, sessionId, targetSession.config ?? config, {
              supportsCompaction: ctx.clientSupportsCompaction,
              supportsElicitationForm: ctx.clientSupportsElicitationForm,
              supportsElicitationUrl: ctx.clientSupportsElicitationUrl,
              supportsSubagents: ctx.clientSupportsSubagents,
              supportsCursors: ctx.clientSupportsCursors,
              supportsRewind: ctx.clientSupportsStandardRewind || ctx.clientSupportsPrivateRewind,
              supportsEndCursorRewind: ctx.clientSupportsStandardRewind,
              supportsMcpAttribution: mcpActiveSessions.has(sessionId),
              supportsTokenUsage: ctx.clientSupportsTokenUsage,
              cursorDelivery: cursorDeliveryFor(sessionId),
              onTurnUsage: recordWakeUsage,
            }, targetSession);
            wakeHost.sessionTitleChanged = (title) => notifyDuringPrompt(context.client, targetSession, {
              sessionUpdate: "session_info_update",
              title,
            });
            const wakeEntry: ActivePrompt = {
              controller: wakeController,
              session: targetSession,
              host: wakeHost,
              recordTurnUsage: recordWakeUsage,
              takeSegmentUsage: takeWakeSegmentUsage,
              supersededBySteer: () => {
                wakeSteeredByUser = true;
                takeWakeSegmentUsage();
              },
            };
            const wakeDone = (async (): Promise<{
              stopReason: import("../types.js").StopReason;
              usage?: ReturnType<typeof toPromptResponseUsage>;
            }> => {
              try {
                await sendSuggestionsCleared(sessionId, context.client, cancelSuggestions(sessionId));
                const stopReason = await core.prompt(targetSession, wakePrompt, wakeHost, wakeController.signal);
                await wakeHost.flushLiveDeltas();
                wakePromptActive = false;
                if (stopReason === "end_turn" && !wakeController.signal.aborted) {
                  await core.publishEndCursor(targetSession, wakeHost);
                  publishSuggestions(targetSession, context.client);
                }
                const titleDeadline = stopReason === "cancelled"
                  ? AbortSignal.abort()
                  : AbortSignal.any([wakeController.signal, AbortSignal.timeout(TITLE_UPDATE_GRACE_MS)]);
                await core.waitForSessionTitle(targetSession, titleDeadline);
                const usage = takeWakeSegmentUsage();
                return { stopReason, ...(usage === undefined ? {} : { usage }) };
              } catch (error) {
                wakePromptActive = false;
                await core.waitForSessionTitle(targetSession, AbortSignal.abort());
                await wakeHost.flushLiveDeltas().catch(() => {});
                if (wakeController.signal.aborted && !(error instanceof acp.RequestError)) {
                  const usage = takeWakeSegmentUsage();
                  return { stopReason: "cancelled" as const, ...(usage === undefined ? {} : { usage }) };
                }
                if (wakeSteeredByUser) {
                  throw toInternalError(error);
                }
                await notifyDuringPrompt(context.client, targetSession, {
                  sessionUpdate: "notice",
                  severity: "error",
                  title: "Subagent wake-up failed",
                  description: errorMessage(error),
                }).catch(() => {});
                return { stopReason: "cancelled" as const };
              } finally {
                wakePromptActive = false;
                wakeHost.reportCommunicationTiming();
                if (targetSession.autoWakeController === wakeController) {
                  targetSession.autoWakeController = undefined;
                }
                if (activePrompts.get(sessionId)?.controller === wakeController) {
                  activePrompts.delete(sessionId);
                  await applyPendingSessionChanges(targetSession);
                }
              }
            })();
            void wakeDone.catch(() => {});
            wakeEntry.turnDone = wakeDone;
            activePrompts.set(sessionId, wakeEntry);
            try {
              const result = await wakeDone;
              return result.stopReason === "cancelled" ? "cancelled" : "delivered";
            } catch {
              return "cancelled";
            }
          };
          if (ctx.clientIsLegacyT3) {
            const home = process.env.T3CODE_HOME?.trim() || NodePath.join(homedir(), ".t3");
            session.workspace.t3AttachmentsDir = NodePath.resolve(home, "userdata", "attachments");
          }
          const notices = mcpNotices.get(session);
          if (!localRecycleBin && notices !== undefined && notices.size > 0) {
            const text = [...notices.values()].join("");
            notices.clear();
            await sendMcpNotice(session, context.client, text);
          }
          if (controller.signal.aborted) {
            promptActive = false;
            const usage = takeSegmentUsage();
            return { stopReason: "cancelled" as const, ...(usage === undefined ? {} : { usage }) };
          }
          const stopReason = await core.prompt(session, content, host, controller.signal);
          await host.flushLiveDeltas();
          promptActive = false;
          if (stopReason === "end_turn" && !controller.signal.aborted && !localRecycleBin && matchRestoreGitCommand(content) === null) {
            await core.publishEndCursor(session, host);
            publishSuggestions(session, context.client);
          }
          // ACP clients may release the runtime when the prompt response arrives.
          const titleDeadline = stopReason === "cancelled" ? AbortSignal.abort() :
            AbortSignal.any([controller.signal, AbortSignal.timeout(TITLE_UPDATE_GRACE_MS)]);
          if (!localRecycleBin) await core.waitForSessionTitle(session, titleDeadline);
          const usage = takeSegmentUsage();
          return { stopReason, ...(usage === undefined ? {} : { usage }) };
        } catch (error) {
          promptActive = false;
          await core.waitForSessionTitle(session, AbortSignal.abort());
          await activePrompt.host?.flushLiveDeltas().catch(() => {});
          if (controller.signal.aborted && !(error instanceof acp.RequestError)) {
            const usage = takeSegmentUsage();
            return { stopReason: "cancelled" as const, ...(usage === undefined ? {} : { usage }) };
          }
          throw toInternalError(error);
        } finally {
          promptActive = false;
          activePrompt.host?.reportCommunicationTiming();
          context.signal.removeEventListener("abort", abortFromRequest);
          if (activePrompts.get(sessionId)?.controller === controller) {
            activePrompts.delete(sessionId);
            await applyPendingSessionChanges(session);
          }
        }
      };
      const turnDone = runActiveTurn();
      // Prevent unhandled rejections if Prompt #1 is superseded by a steer and turnDone later rejects.
      void turnDone.catch(() => {});
      activePrompt.turnDone = turnDone;
      activePrompts.set(sessionId, activePrompt);
      const outcome = await Promise.race([
        turnDone.then((result) => ({ kind: "done" as const, result })),
        initialSupersededPromise,
      ]);
      if (outcome.kind === "superseded") {
        return { stopReason: "end_turn" as const, ...(outcome.usage === undefined ? {} : { usage: outcome.usage }) };
      }
      return {
        stopReason: outcome.result.stopReason,
        ...(outcome.result.usage === undefined ? {} : { usage: outcome.result.usage }),
      };
    }))
    .onNotification("session/cancel", async (context) => {
      const sessionId = context.params.sessionId;
      debugLog(config, `session/cancel ${sessionId}`);
      startingPrompts.get(sessionId)?.abort();
      activePrompts.get(sessionId)?.controller.abort();
      const session = sessions.get(sessionId);
      if (session !== undefined) core.cancelPrecompute(session);
      await sendSuggestionsCleared(sessionId, context.client, cancelSuggestions(sessionId));
    })
    .onRequest("_session/cancel_command", (params: unknown) => params, async (context) => {
      const raw = context.params;
      if (!isRecord(raw) || typeof raw.sessionId !== "string") {
        throw acp.RequestError.invalidParams(
          raw,
          "_session/cancel_command requires sessionId and commandId (or toolCallId).",
        );
      }
      const commandId =
        typeof raw.commandId === "string" && raw.commandId.trim().length > 0
          ? raw.commandId.trim()
          : typeof raw.toolCallId === "string" && raw.toolCallId.trim().length > 0
            ? raw.toolCallId.trim()
            : undefined;
      if (commandId === undefined) {
        throw acp.RequestError.invalidParams(
          raw,
          "_session/cancel_command requires a non-empty commandId or toolCallId.",
        );
      }
      const session = sessions.get(raw.sessionId) ?? activePrompts.get(raw.sessionId)?.session;
      if (session === undefined) {
        throw acp.RequestError.sessionNotFound(raw.sessionId);
      }
      debugLog(config, `_session/cancel_command session=${raw.sessionId} command=${commandId}`);
      return core.cancelForegroundCommand(session, commandId);
    });
}
