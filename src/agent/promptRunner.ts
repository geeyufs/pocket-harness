import * as path from "node:path";
import { isAbortError, throwIfAborted } from "../abort.js";
import { discoverCommands, expandCustomCommand } from "../extensibility.js";
import { modelTotalContextWindow } from "../catalog.js";
import { DEFAULT_INLINE_IMAGE_TARGET_BYTES, DEFAULT_INLINE_IMAGE_TRIGGER_BYTES, shouldUseResponsesChaining, type HarnessConfig } from "../config.js";
import { effectiveContextWindow, estimateTokens, formatPostCompactionLiveState, inlineImageBytes, MIN_LEARNED_REQUEST_BYTES, REQUEST_BYTES_HYSTERESIS_RATIO, withConversationSummary } from "../context.js";
import {
  collectAmbientInstructions,
  fetchConfiguredRemoteInstructions,
  isDirectoryWithinWorkspace,
  isInstructionUrl,
  logicalPathKey,
  readDirectoryInstruction,
  renderInstructionUpdate,
  type InstructionFile,
} from "../instructions.js";
import { effectiveRequestMaxOutputTokens, extractMaxOutputLimit, formatModelUsageLog, hasExplicitExtraBodyOutputLimit, isContextOverflowError, isCreditOutputLimitError, isExplicitContextOverflowError, isExplicitPreviousResponseIdError, isExplicitPromptCacheKeyRejectionError, isExplicitReasoningIncludeRejectionError, isExplicitTrailingSystemRejectionError, isOutputLimitError, isOutputLimitFieldRejectedError, isPreviousResponseIdError, isPromptCacheKeyRejectionError, isReasoningIncludeRejectionError, isTrailingSystemRejectionError, LlmError, sentRequestModel, streamChatCompletion, toolCallsToWire, totalPromptTokens, type LlmResult } from "../llm.js";
import { RequestBodyLimitError } from "../llm/errors.js";
import { writeTokenLog } from "../debugLog.js";
import { modelSupportsAudio, modelSupportsImages, modelSupportsPdf } from "../providerProfile.js";
import type { AgentEvent, AgentHost, PromptContent, StopReason, ToolDefinition, WireContentPart, WireMessage } from "../types.js";
import { attachTrailingLiveStateFallback, emitModelUsage, errorMessage, isPlainRecord, newId, stopReasonForFinish, transcriptEntry } from "./helpers.js";
import { toolDefinitionsFingerprint } from "./contextUsage.js";
import type { ActiveTurnSteerState, AgentSession, SteerSessionResult } from "./types.js";
import { cleanupTempSessionImages } from "./oversizedImages.js";
import { matchUnsupportedSteerCommand, preparePromptTurn, processPromptAttachments } from "./promptSetup.js";
import type { AgentRuntime } from "./runtime.js";
import { titleInput } from "./sessionTitles.js";

function copyHistoryForPayloadReduction(session: AgentSession): AgentSession {
  return {
    ...session,
    messages: [...session.messages],
    archivedMessages: [...session.archivedMessages],
    automaticCompactionAttempts: session.automaticCompactionAttempts && new Map(
      [...session.automaticCompactionAttempts].map(([length, attempt]) => [length, { ...attempt }]),
    ),
    precomputedCompaction: undefined,
    precomputeInFlight: undefined,
  };
}

const AUTO_MAX_OUTPUT_WINDOW_MARGIN = 256;
const MIN_AUTO_MAX_OUTPUT_TOKENS = 256;
const MAX_AUTO_OUTPUT_LIMIT_RETRIES = 3;

export class PromptRunner {
  constructor(private readonly rt: AgentRuntime) {}

  steer(
    session: AgentSession,
    prompt: PromptContent,
    options?: {
      force?: boolean;
      noRewind?: boolean;
      onConsumed?: () => void;
      shouldDeliver?: () => boolean;
      rejectAtMaxSteps?: boolean;
    },
  ): SteerSessionResult {
    const cfg = this.rt.context.configForSession(session);
    if (options?.force !== true && cfg.steerMode === false) {
      return { accepted: false, rewinding: false, reason: "disabled" };
    }
    const steerState = session.activeTurnSteer;
    if (
      session.deleted === true ||
      steerState === undefined ||
      (options?.rejectAtMaxSteps === true && steerState.atMaxSteps === true)
    ) {
      return { accepted: false, rewinding: false, reason: "not_active" };
    }
    const hasContent =
      prompt.text.trim().length > 0 ||
      (prompt.images?.length ?? 0) > 0 ||
      (prompt.parts?.some((part) => part.type !== "text") ?? false);
    if (!hasContent) {
      return { accepted: false, rewinding: false, reason: "empty" };
    }
    const unsupportedCommand = matchUnsupportedSteerCommand(prompt);
    if (unsupportedCommand !== undefined) {
      return {
        accepted: false,
        rewinding: false,
        reason: "unsupported_command",
        error: `Command "${unsupportedCommand}" cannot be used while a turn is running. Wait for the turn to finish or cancel it first.`,
      };
    }
    const activeRequestConfig = this.rt.context.sessionConfig(session);
    const activeModel = sentRequestModel(activeRequestConfig);
    if (
      modelSupportsImages(activeRequestConfig, activeModel) === false &&
      ((prompt.images?.length ?? 0) > 0 || prompt.parts?.some((part) => part.type === "image") === true)
    ) {
      return {
        accepted: false,
        rewinding: false,
        reason: "unsupported_attachment",
        error: `Model "${activeModel}" does not support image input. Remove the image or choose a model that supports images.`,
      };
    }
    if (
      modelSupportsPdf(activeRequestConfig, activeModel) === false &&
      prompt.parts?.some(
        (part) => part.type === "file" && part.mimeType.split(";", 1)[0]!.trim().toLowerCase() === "application/pdf",
      ) === true
    ) {
      return {
        accepted: false,
        rewinding: false,
        reason: "unsupported_attachment",
        error: `Model "${activeModel}" does not support PDF input. Remove the PDF or choose a model that supports PDFs.`,
      };
    }
    if (
      modelSupportsAudio(activeRequestConfig, activeModel) === false &&
      prompt.parts?.some((part) => part.type === "audio") === true
    ) {
      return {
        accepted: false,
        rewinding: false,
        reason: "unsupported_attachment",
        error: `Model "${activeModel}" does not support audio input. Remove the audio or choose a model that supports audio.`,
      };
    }
    const hasPromptHooks =
      prompt.origin !== "tool" &&
      session.hooks?.some((hook) => hook.event === "userPromptSubmit") === true;
    const hasSteerAttachments =
      prompt.origin !== "tool" &&
      ((prompt.images?.length ?? 0) > 0 ||
        (prompt.parts?.some((part) => part.type !== "text") ?? false));
    const rewindEnabled = options?.noRewind !== true && cfg.steerRewindStep === true;
    let expandedText: string | undefined;
    if (prompt.origin !== "tool" && prompt.resolveText === undefined) {
      expandedText = prompt.text;
      const textPartCount = prompt.parts?.filter((part) => part.type === "text").length ?? 0;
      const customCommandMatch =
        textPartCount > 1 ? null : /^\/([A-Za-z0-9_-]+)(?:\s+([\s\S]*))?$/u.exec(prompt.text.trim());
      if (customCommandMatch !== null) {
        const commandName = customCommandMatch[1]!.toLowerCase();
        const command = discoverCommands(session.workspace.roots).find(
          (candidate) => candidate.name === commandName,
        );
        if (command !== undefined) {
          expandedText = expandCustomCommand(command, customCommandMatch[2] ?? "");
        }
      }
    }
    const notifyWakeWaiters = () => {
      if (session.subagentWakeWaiters !== undefined && session.subagentWakeWaiters.size > 0) {
        const waiters = [...session.subagentWakeWaiters];
        session.subagentWakeWaiters.clear();
        for (const waiter of waiters) waiter();
      }
    };
    if (hasPromptHooks || hasSteerAttachments) {
      const hookPromise = hasPromptHooks
        ? this.rt.extensions
            .runHooks(session, "userPromptSubmit", { prompt: expandedText ?? prompt.text }, steerState.turnSignal)
            .catch(() => ({ denied: false, output: "" }))
        : undefined;
      const attachmentPrepPromise = hasSteerAttachments
        ? (async (): Promise<
            | { ok: true; processed: import("./promptSetup.js").ProcessedPromptAttachments }
            | { ok: false; error: unknown }
          > => {
            let createdTempFiles: string[] = [];
            try {
              const processed = await processPromptAttachments(this.rt, session, prompt, steerState.turnSignal);
              createdTempFiles = processed.createdTempFiles;
              throwIfAborted(steerState.turnSignal);
              await this.rt.store.assertAttachmentCapacityAsync(session.id, session, processed.capacityParts);
              throwIfAborted(steerState.turnSignal);
              return { ok: true, processed };
            } catch (error) {
              if (createdTempFiles.length > 0) {
                await cleanupTempSessionImages(createdTempFiles);
              }
              return { ok: false, error };
            }
          })()
        : undefined;
      steerState.pending.push({
        prompt,
        ...(expandedText === undefined ? {} : { expandedText }),
        ...(rewindEnabled ? { rewindEligible: true } : {}),
        ...(hookPromise === undefined ? {} : { hookPromise }),
        ...(attachmentPrepPromise === undefined ? {} : { attachmentPrepPromise }),
        ...(options?.onConsumed === undefined ? {} : { onConsumed: options.onConsumed }),
        ...(options?.shouldDeliver === undefined ? {} : { shouldDeliver: options.shouldDeliver }),
      });
      notifyWakeWaiters();
      if (rewindEnabled) {
        void Promise.all([
          hookPromise ?? Promise.resolve({ denied: false, output: "" }),
          attachmentPrepPromise ?? Promise.resolve({ ok: true as const }),
        ]).then(([hookOutcome, prepOutcome]) => {
          if (
            !hookOutcome.denied &&
            prepOutcome.ok &&
            !steerState.turnSignal.aborted &&
            session.activeTurnSteer === steerState &&
            steerState.modelStepController !== undefined
          ) {
            steerState.rewindRequested = true;
            steerState.modelStepController.abort();
          }
        });
      }
      return { accepted: true, rewinding: false };
    }
    steerState.pending.push({
      prompt,
      ...(expandedText === undefined ? {} : { expandedText }),
      ...(rewindEnabled ? { rewindEligible: true } : {}),
      ...(options?.onConsumed === undefined ? {} : { onConsumed: options.onConsumed }),
      ...(options?.shouldDeliver === undefined ? {} : { shouldDeliver: options.shouldDeliver }),
    });
    notifyWakeWaiters();
    if (rewindEnabled && steerState.modelStepController !== undefined) {
      steerState.rewindRequested = true;
      steerState.modelStepController.abort();
      return { accepted: true, rewinding: true };
    }
    return { accepted: true, rewinding: false };
  }

  private async appendPendingSteers(
    session: AgentSession,
    steerState: ActiveTurnSteerState,
    host: AgentHost,
    signal: AbortSignal,
    expiryChecks?: Array<{ msg: WireMessage; resolve: () => string | undefined }>,
  ): Promise<boolean> {
    let applied = 0;
    while (steerState.pending.length > 0) {
      const entry = steerState.pending.shift()!;
      if (entry.shouldDeliver !== undefined && !entry.shouldDeliver()) {
        this.cleanupPendingSteerTempFiles([entry]);
        continue;
      }
      const item = entry.prompt;
      let committedEntryTempFiles = false;
      try {
      throwIfAborted(signal);
      const originalText = item.text;
      let text = entry.expandedText ?? originalText;
      if (item.resolveText !== undefined) {
        const resolved = item.resolveText();
        if (resolved === undefined) continue;
        text = resolved;
      } else if (entry.expandedText === undefined && item.origin !== "tool") {
        const textPartCount = item.parts?.filter((part) => part.type === "text").length ?? 0;
        const customCommandMatch =
          textPartCount > 1 ? null : /^\/([A-Za-z0-9_-]+)(?:\s+([\s\S]*))?$/u.exec(text.trim());
        if (customCommandMatch !== null) {
          const commandName = customCommandMatch[1]!.toLowerCase();
          const command = discoverCommands(session.workspace.roots).find(
            (candidate) => candidate.name === commandName,
          );
          if (command !== undefined) {
            text = expandCustomCommand(command, customCommandMatch[2] ?? "");
          }
        }
      }
      const textBeforeHooks = text;
      const hookOutcome =
        item.origin === "tool"
          ? { denied: false, output: "" }
          : entry.hookPromise !== undefined
            ? await entry.hookPromise
            : await this.rt.extensions.runHooks(
                session,
                "userPromptSubmit",
                { prompt: text },
                signal,
              );
      throwIfAborted(signal);
      if (hookOutcome.denied) {
        const notice = `Prompt blocked by hook: ${hookOutcome.reason ?? "no reason given"}`;
        await host.emit({ type: "message_delta", messageId: newId("msg"), text: notice });
        continue;
      }
      if (hookOutcome.output.length > 0) {
        text = `${text}\n\nAdditional context from hooks:\n${hookOutcome.output}`;
      }
      const hasSteerAttachments =
        (item.images?.length ?? 0) > 0 ||
        (item.parts?.some((part) => part.type !== "text") ?? false);
      let effectiveParts: WireContentPart[] | undefined;
      let effectiveModelParts: WireContentPart[] | undefined;
      if (hasSteerAttachments) {
        let createdTempFiles: string[] = [];
        try {
          let processed: import("./promptSetup.js").ProcessedPromptAttachments;
          if (entry.attachmentPrepPromise !== undefined) {
            const prep = await entry.attachmentPrepPromise;
            if (!prep.ok) throw prep.error;
            processed = prep.processed;
            createdTempFiles = processed.createdTempFiles;
            throwIfAborted(signal);
            await this.rt.store.assertAttachmentCapacityAsync(session.id, session, processed.capacityParts);
          } else {
            processed = await processPromptAttachments(this.rt, session, item, signal);
            createdTempFiles = processed.createdTempFiles;
            throwIfAborted(signal);
            await this.rt.store.assertAttachmentCapacityAsync(session.id, session, processed.capacityParts);
          }
          throwIfAborted(signal);
          const { processedPromptImages, compressedPromptParts } = processed;
          let promptParts = compressedPromptParts?.map((partEntry) => partEntry.part);
          let modelPromptParts: WireContentPart[] | undefined;
          if (compressedPromptParts !== undefined) {
            modelPromptParts = [];
            for (const partEntry of compressedPromptParts) {
              const part =
                partEntry.part.type === "text" && partEntry.isHandoff !== true && textBeforeHooks !== originalText
                  ? { type: "text" as const, text: textBeforeHooks }
                  : structuredClone(partEntry.part);
              modelPromptParts.push(part);
              if (partEntry.note !== undefined) {
                modelPromptParts.push({ type: "text", text: partEntry.note });
              }
            }
            if (textBeforeHooks !== originalText) {
              promptParts = compressedPromptParts.map((partEntry) =>
                partEntry.part.type === "text" && partEntry.isHandoff !== true
                  ? { type: "text" as const, text: textBeforeHooks }
                  : structuredClone(partEntry.part),
              );
            } else {
              promptParts = [...promptParts!];
            }
            if (hookOutcome.output.length > 0) {
              const hookPart = { type: "text" as const, text: `Additional context from hooks:\n${hookOutcome.output}` };
              promptParts.push(hookPart);
              modelPromptParts.push(hookPart);
            }
          }
          effectiveParts =
            promptParts !== undefined
              ? structuredClone(promptParts)
              : processedPromptImages.length > 0
                ? [
                    ...(text.length > 0 ? [{ type: "text" as const, text }] : []),
                    ...processedPromptImages.map((imgEntry): WireContentPart =>
                      imgEntry.kind === "image"
                        ? { type: "image" as const, data: imgEntry.data, mimeType: imgEntry.mimeType }
                        : { type: "text" as const, text: imgEntry.text },
                    ),
                  ]
                : undefined;
          effectiveModelParts =
            modelPromptParts !== undefined
              ? modelPromptParts
              : processedPromptImages.length > 0
                ? [
                    ...(text.length > 0 ? [{ type: "text" as const, text }] : []),
                    ...processedPromptImages.flatMap((imgEntry): WireContentPart[] =>
                      imgEntry.kind === "image"
                        ? [
                            { type: "image" as const, data: imgEntry.data, mimeType: imgEntry.mimeType },
                            ...(imgEntry.note === undefined ? [] : [{ type: "text" as const, text: imgEntry.note }]),
                          ]
                        : [{ type: "text" as const, text: imgEntry.text }],
                    ),
                  ]
                : undefined;
        } catch (error) {
          if (createdTempFiles.length > 0) {
            await cleanupTempSessionImages(createdTempFiles);
          }
          if (signal.aborted || isAbortError(error)) {
            throw error;
          }
          await host.emit({
            type: "message_delta",
            messageId: newId("msg"),
            text: `\n\n[Steer rejected: ${errorMessage(error)}]\n\n`,
          });
          continue;
        }
      } else if (item.parts !== undefined && item.parts.length > 0) {
        effectiveParts = [
          ...structuredClone(item.parts).map((part) =>
            part.type === "text" && textBeforeHooks !== originalText
              ? { type: "text" as const, text: textBeforeHooks }
              : part,
          ),
          ...(hookOutcome.output.length > 0
            ? [{ type: "text" as const, text: `Additional context from hooks:\n${hookOutcome.output}` }]
            : []),
        ];
        effectiveModelParts = structuredClone(effectiveParts);
      }
      const pushedMessage: WireMessage = {
        role: "user",
        ...(item.origin === "tool" ? { origin: "tool" as const } : {}),
        content: effectiveModelParts !== undefined ? effectiveModelParts : text,
      };
      session.messages.push(pushedMessage);
      committedEntryTempFiles = true;
      if (expiryChecks !== undefined && (item.resolveText !== undefined || entry.shouldDeliver !== undefined)) {
        const currentText = text;
        expiryChecks.push({
          msg: pushedMessage,
          resolve: () => {
            if (item.resolveText !== undefined) return item.resolveText();
            return entry.shouldDeliver !== undefined && !entry.shouldDeliver() ? undefined : currentText;
          },
        });
      }
      if (item.origin !== "tool") {
        session.transcript.push(transcriptEntry("user", text, effectiveParts));
      }
      entry.onConsumed?.();
      applied += 1;
      } finally {
        if (!committedEntryTempFiles) {
          this.cleanupPendingSteerTempFiles([entry]);
        }
      }
    }
    if (applied > 0) {
      host.debug?.(`Applied ${applied} steer message(s) to session=${session.id}.`);
    }
    return applied > 0;
  }

  private cleanupPendingSteerTempFiles(entries: readonly import("./types.js").PendingSteerEntry[]): void {
    for (const entry of entries) {
      if (entry.attachmentPrepPromise !== undefined) {
        void entry.attachmentPrepPromise.then((prep) => {
          if (prep.ok && prep.processed.createdTempFiles.length > 0) {
            return cleanupTempSessionImages(prep.processed.createdTempFiles);
          }
          return undefined;
        }).catch(() => {});
      }
    }
  }

  private async notifyUnprocessedSteers(
    steerState: ActiveTurnSteerState,
    host: AgentHost,
  ): Promise<void> {
    const remaining = steerState.pending.splice(0);
    if (remaining.length === 0) return;
    this.cleanupPendingSteerTempFiles(remaining);
    const notice = `\n\n[Turn ended before ${remaining.length} queued steer message(s) could be processed.]\n\n`;
    try {
      await host.emit({ type: "message_delta", messageId: newId("msg"), text: notice });
    } catch {
      // Ignore if client already disconnected.
    }
  }

  private resolveAutoMaxOutputTokens(
    requestConfig: HarnessConfig,
    session: AgentSession,
    requestSession: AgentSession,
    tools: readonly ToolDefinition[],
    localRequestTokens: number,
    liveStateTokens: number,
    wireModel: string,
    requestCap: number | undefined,
    disabled: boolean,
  ): number | undefined {
    if (
      disabled ||
      hasExplicitExtraBodyOutputLimit(requestConfig.extraBody) ||
      effectiveRequestMaxOutputTokens(requestConfig) !== undefined
    ) {
      return undefined;
    }
    const learned =
      session.learnedMaxOutputTokens?.model === wireModel
        ? session.learnedMaxOutputTokens
        : undefined;
    if (learned?.disabled === true) return undefined;
    const isSessionModel = wireModel === session.model;
    const catalogMaxOutput = isSessionModel
      ? (session.maxOutputTokens ?? requestConfig.modelCatalog?.[wireModel]?.maxOutputTokens)
      : requestConfig.modelCatalog?.[wireModel]?.maxOutputTokens;
    if (
      typeof catalogMaxOutput !== "number" ||
      !Number.isFinite(catalogMaxOutput) ||
      catalogMaxOutput < 1
    ) {
      return undefined;
    }
    const ceiling = Math.min(
      Math.floor(catalogMaxOutput),
      learned?.tokens !== undefined ? Math.floor(learned.tokens) : Number.POSITIVE_INFINITY,
      requestCap !== undefined ? Math.floor(requestCap) : Number.POSITIVE_INFINITY,
    );
    if (!Number.isFinite(ceiling) || ceiling < 1) return undefined;
    const totalWindow = isSessionModel
      ? this.rt.context.effectiveTotalWindow(requestSession)
      : (requestConfig.contextWindow ??
          modelTotalContextWindow(requestConfig.modelCatalog?.[wireModel]) ??
          effectiveContextWindow(undefined, undefined));
    if (totalWindow === undefined || !Number.isFinite(totalWindow) || totalWindow < 1) {
      return ceiling;
    }
    const estimatedInputTokens =
      Math.max(
        localRequestTokens,
        this.rt.context.currentContextTokens(requestSession, tools, localRequestTokens),
      ) + liveStateTokens;
    const safetyMargin = Math.min(
      AUTO_MAX_OUTPUT_WINDOW_MARGIN,
      Math.floor(totalWindow * 0.02),
    );
    const remainingWindow = Math.floor(totalWindow - estimatedInputTokens - safetyMargin);
    if (remainingWindow < MIN_AUTO_MAX_OUTPUT_TOKENS) return undefined;
    return Math.max(1, Math.min(ceiling, remainingWindow));
  }

  private prepareProactiveImageReduction(
    session: AgentSession,
    requestConfig: HarnessConfig,
    tools: readonly ToolDefinition[],
    host: AgentHost,
  ): AgentSession | undefined {
    if (modelSupportsImages(requestConfig, sentRequestModel(requestConfig)) === false) return undefined;
    const responseState = shouldUseResponsesChaining(requestConfig) && session.responsesChainingDisabled !== true
      ? session.providerResponseState
      : undefined;
    const minMessageIndex = responseState?.nextInputIndex ?? 0;
    let inlineBytes = 0;
    for (let index = minMessageIndex; index < session.messages.length; index++) {
      inlineBytes += inlineImageBytes(session.messages[index]!);
    }
    if (inlineBytes === 0) return undefined;

    const options = { minMessageIndex, requestConfig, respectChaining: responseState !== undefined };
    const budget = this.rt.context.requestPruningBudget(session);
    const overInlineBudget = requestConfig.maxRequestBytes === undefined && inlineBytes > DEFAULT_INLINE_IMAGE_TRIGGER_BYTES;
    const overRequestBudget = (candidate: AgentSession) => budget !== undefined &&
      this.rt.context.estimatedRequestBytes(candidate, tools, undefined, options) > budget;
    if (!overInlineBudget && !overRequestBudget(session)) return undefined;

    const reducedSession = copyHistoryForPayloadReduction(session);
    const inlinePruned = overInlineBudget
      ? this.rt.compaction.pruneOlderImages(reducedSession, DEFAULT_INLINE_IMAGE_TARGET_BYTES, tools, {
          ...options,
          inlineBytes,
          includeUserImages: true,
        })
      : undefined;
    const toolPruned = budget !== undefined && (!overInlineBudget || overRequestBudget(reducedSession))
      ? this.rt.compaction.pruneOlderImages(reducedSession, Math.floor(budget * REQUEST_BYTES_HYSTERESIS_RATIO), tools, options)
      : undefined;
    const prunedImages = (inlinePruned?.prunedImageCount ?? 0) + (toolPruned?.prunedImageCount ?? 0);
    if (prunedImages === 0) return undefined;
    const imageKind = inlinePruned?.changed === true ? "inline" : "tool";
    const savedBytes = (inlinePruned?.savedBytes ?? 0) + (toolPruned?.savedBytes ?? 0);
    host.debug?.(`Pruned ${prunedImages} older ${imageKind} image(s) for the request, saving ~${Math.round(savedBytes / 1024)} KB.`);
    return reducedSession;
  }

  async prompt(
    session: AgentSession,
    prompt: PromptContent,
    host: AgentHost,
    signal: AbortSignal,
  ): Promise<StopReason> {
    session.activePrompts = (session.activePrompts ?? 0) + 1;
    const logCfg = this.rt.context.configForSession(session);
    const started = logCfg.sessionsLog ? performance.now() : 0;
    let outcome: string = "failed";
    if (logCfg.sessionsLog) host.debug?.(`Performance: prompt started session=${session.id}`);
    try {
      const result = await this.runPrompt(session, prompt, host, signal);
      outcome = result;
      return result;
    } finally {
      session.activePrompts = Math.max(0, (session.activePrompts ?? 1) - 1);
      if (
        session.activePrompts === 0 &&
        session.pendingTokenUsagePersist === true &&
        session.deleted !== true
      ) {
        try {
          await this.rt.core.persistSessionAsync(session, host);
        } catch {
          // Best-effort flush of deferred background usage.
        }
      }
      if (
        session.activePrompts === 0 &&
        session.subagentParentSessionId === undefined &&
        session.deleted !== true &&
        session.backgroundWorkCancelled !== true &&
        (session.pendingSubagentWakeMessages?.length ?? 0) > 0
      ) {
        this.rt.subagentTools.scheduleParentAutoWake(session);
      }
      if (logCfg.sessionsLog) {
        host.debug?.(`Performance: prompt finished session=${session.id} status=${outcome} duration_ms=${Math.round(performance.now() - started)}`);
      }
    }
  }

  async runPrompt(
    session: AgentSession,
    prompt: PromptContent,
    host: AgentHost,
    signal: AbortSignal,
  ): Promise<StopReason> {
    const steerState: ActiveTurnSteerState = {
      pending: [],
      turnSignal: signal,
      rewindRequested: false,
    };
    session.activeTurnSteer = steerState;
    if (session.subagentParentSessionId === undefined) {
      session.lastActiveHost = host;
    }
    if (session.subagentEntry !== undefined) {
      session.subagentEntry.turnStarted = true;
      const queued = session.subagentEntry.pendingInboundSteers?.splice(0);
      if (queued !== undefined && queued.length > 0) {
        for (const item of queued) {
          steerState.pending.push({ prompt: item });
        }
      }
    }
    let prepared: Awaited<ReturnType<typeof preparePromptTurn>>;
    try {
      prepared = await preparePromptTurn(this.rt, session, prompt, host, signal);
    } catch (error) {
      if (session.activeTurnSteer === steerState) session.activeTurnSteer = undefined;
      if (steerState.pending.length > 0) {
        this.cleanupPendingSteerTempFiles(steerState.pending.splice(0));
      }
      throw error;
    }
    if (prepared.kind === "stop") {
      if (session.activeTurnSteer === steerState) session.activeTurnSteer = undefined;
      if (!signal.aborted) {
        await this.notifyUnprocessedSteers(steerState, host);
      } else if (steerState.pending.length > 0) {
        this.cleanupPendingSteerTempFiles(steerState.pending.splice(0));
      }
      return prepared.stopReason;
    }
    const { sessionCfg, turnFiles, stopTimedGitBackup, wakeMessage, wakeRemovedInSetup } = prepared;
    let firstTitle = prepared.firstTitle;
    const pendingActiveExpiryChecks: Array<{ msg: WireMessage; resolve: () => string | undefined }> = [];
    if (wakeMessage !== undefined && (prompt.resolveText !== undefined || prompt.shouldDeliver !== undefined)) {
      pendingActiveExpiryChecks.push({
        msg: wakeMessage,
        resolve: () => {
          if (prompt.resolveText !== undefined) return prompt.resolveText();
          return prompt.shouldDeliver !== undefined && !prompt.shouldDeliver()
            ? undefined
            : typeof wakeMessage.content === "string"
              ? wakeMessage.content
              : undefined;
        },
      });
    }

    const runActiveExpiryChecks = (): { removedAny: boolean; removedWakeMessage: boolean; mutated: boolean } => {
      let removedAny = false;
      let removedWakeMessage = false;
      let mutated = false;
      const stillTracked: typeof pendingActiveExpiryChecks = [];
      for (const check of pendingActiveExpiryChecks) {
        const idx = session.messages.indexOf(check.msg);
        if (idx === -1) continue;
        const resolved = check.resolve();
        if (resolved === undefined) {
          session.messages.splice(idx, 1);
          removedAny = true;
          mutated = true;
          if (check.msg === wakeMessage) removedWakeMessage = true;
        } else {
          if (check.msg.content !== resolved) {
            check.msg.content = resolved;
            mutated = true;
          }
          stillTracked.push(check);
        }
      }
      pendingActiveExpiryChecks.length = 0;
      pendingActiveExpiryChecks.push(...stillTracked);
      return { removedAny, removedWakeMessage, mutated };
    };
    const priorJobs = session.waitForTurnWork ? new Set(session.shellJobs.list().map((job) => job.id)) : undefined;
    const turnSubagents = new Set<string>();
    this.rt.turnSubagentsBySignal.set(signal, turnSubagents);
    const cancelledSubagents: string[] = [];
    const cancellationSaves: Promise<void>[] = [];
    let cancellationNotice: Promise<void> | undefined;
    let stopNotice: string | undefined;
    const emitStopNotice = async () => {
      const runningJobs = (session.shellJobs?.list() ?? []).filter((job) => job.status === "running");
      const parts: string[] = [];
      if (cancelledSubagents.length > 0) {
        parts.push(`Cancelled subagents started by this turn: ${cancelledSubagents.join(", ")}.`);
      }
      if (runningJobs.length > 0) {
        const jobList = runningJobs.map((job) => {
          const command = job.command.length > 80 ? `${job.command.slice(0, 77)}...` : job.command;
          const status = job.terminationUnconfirmed ? ", exit unconfirmed" : "";
          return `${job.id} (${command}${status})`;
        }).join(", ");
        parts.push(`Background shell jobs still running: ${jobList}.`);
      }
      if (parts.length > 0) {
        stopNotice = parts.join("\n");
        try {
          await host.emit({ type: "message_delta", messageId: newId("msg"), text: stopNotice });
        } catch {
          // The client may already have disconnected.
        }
      }
    };
    const stopTurnWork = () => {
      if (session.deleted === true || session.backgroundWorkCancelled === true) return;
      for (const subagentId of turnSubagents) {
        const entry = session.subagents?.get(subagentId);
        if (entry?.status !== "running") continue;
        entry.cancelRequested = true;
        entry.status = "cancelled";
        entry.stopReason = "cancelled";
        entry.finishedAt = new Date().toISOString();
        entry.controller?.abort();
        entry.controller = undefined;
        session.activeSubagents?.delete(entry.session);
        this.rt.compaction.cancelBackgroundWork(entry.session);
        cancelledSubagents.push(`${entry.session.id} (${entry.title})`);
        this.rt.subagentState.resolveSubagentWaiters(entry);
        cancellationSaves.push(this.rt.subagentState.persistSubagentState(session, entry));
      }
      cancellationNotice ??= emitStopNotice();
    };
    signal.addEventListener("abort", stopTurnWork);
    if (signal.aborted) stopTurnWork();
    let stopReason: StopReason = "end_turn";
    let stepNumber = 0;

    try {
      while (true) {
        if (sessionCfg.maxSteps !== undefined && stepNumber >= sessionCfg.maxSteps) {
          if (session.activeTurnSteer === steerState) session.activeTurnSteer = undefined;
          await this.notifyUnprocessedSteers(steerState, host);
          const notice = `Stopped after reaching the configured max steps (${sessionCfg.maxSteps}). Send another message to continue.`;
          const noticeId = newId("msg");
          await host.emit({ type: "message_delta", messageId: noticeId, text: notice });
          session.transcript.push({ id: noticeId, role: "assistant", text: notice });
          session.messages.push({ role: "assistant", content: notice });
          stopReason = "max_turn_requests";
          break;
        }

        throwIfAborted(signal);
        const requestConfig = this.rt.context.sessionConfig(session);
        const stepBindings = this.rt.context.sessionBindings(session);
        const tools = this.rt.context.sessionToolsFromBindings(session, stepBindings);
        const stepId = newId("msg");
        const thoughtId = newId("thought");
        let result: LlmResult | undefined;
        let payloadRetry: AgentSession | undefined;
        let payloadRetryOriginalMessageCount = 0;
        const deferredCompactionEvents: AgentEvent[] = [];
        let payloadSizeRecoveries = 0;
        let userImageOmissions = 0;
        let overflowRecoveries = 0;
        let localRequestTokens = 0;
        let remoteRefreshedThisStep = false;
        let chainFallbackUsed = false;
        let chainFallbackWasGeneric = false;
        let reasoningIncludeFallbackUsed = false;
        let reasoningIncludeFallbackWasGeneric = false;
        let suppressReasoningInclude = false;
        let includeRetriedAfterOtherFallback = false;
        let promptCacheKeyFallbackUsed = false;
        let promptCacheKeyFallbackWasGeneric = false;
        let trailingSystemFallbackUsed = false;
        let autoOutputLimitRetries = 0;
        let autoOutputLimitDisabled = false;
        let autoOutputContextFallbackUsed = false;
        let requestAutoMaxOutputCap: number | undefined;
        let requestAutoCapIsModelLimit = false;
        let committedLiveState: string | undefined;
        let partialReply: { messageIndex: number; transcriptIndex: number } | undefined;
        let stepRewoundForSteer = false;
        while (result === undefined) {
          if (payloadRetry === undefined) {
            this.rt.context.repairSessionHistory(session);
            const preparationStarted = performance.now();
            await this.rt.autoCompaction.autoCompactIfNeeded(session, host, signal, requestConfig, tools);
            if (requestConfig.sessionsLog) host.debug?.(`Performance: context preparation session=${session.id} duration_ms=${Math.round(performance.now() - preparationStarted)}`);
          }
          throwIfAborted(signal);
          if (payloadRetry === undefined && requestConfig.liveInstructionUpdates === true) {
            const remoteUrls = (requestConfig.instructions ?? [])
              .map((entry) => entry.trim())
              .filter(isInstructionUrl);
            const currentRemoteUrlsKey = JSON.stringify(remoteUrls);
            if (
              remoteUrls.length > 0 &&
              ((!remoteRefreshedThisStep && stepNumber === 0) ||
                currentRemoteUrlsKey !== session.remoteInstructionUrlsKey)
            ) {
              remoteRefreshedThisStep = true;
              session.remoteInstructionCache = await fetchConfiguredRemoteInstructions(
                requestConfig.instructions,
                {
                  allowLocalWebRequests: requestConfig.allowLocalWebRequests === true,
                  previousCache: session.remoteInstructionCache,
                  signal,
                  debug: host.debug,
                },
              );
              session.remoteInstructionUrlsKey = currentRemoteUrlsKey;
            } else if (remoteUrls.length === 0 && currentRemoteUrlsKey !== session.remoteInstructionUrlsKey) {
              session.remoteInstructionCache = new Map();
              session.remoteInstructionUrlsKey = currentRemoteUrlsKey;
            }

            const rescanned = collectAmbientInstructions(session.workspace, {
              dataDir: requestConfig.dataDir,
              ...(requestConfig.instructions === undefined ? {} : { instructions: requestConfig.instructions }),
              ...(session.remoteInstructionCache === undefined
                ? {}
                : { remoteInstructions: [...session.remoteInstructionCache.values()] }),
              debug: host.debug,
            });
            if (rescanned.available) {
              const update = renderInstructionUpdate(session.ambientInstructions ?? [], rescanned.files);
              if (update !== undefined) {
                session.ambientInstructions = rescanned.files;
                session.instructionPaths = rescanned.files.map((file) => file.path);
                session.messages.push({
                  role: "user",
                  origin: "tool",
                  instructionUpdate: true,
                  content: update,
                });
              }
            }

            // Also check active subfolder instructions inside the current workspace.
            if (session.loadedNestedInstructions !== undefined && session.loadedNestedInstructions.size > 0) {
              const visibleNestedDirs = new Set<string>();
              for (const message of session.messages) {
                if (Array.isArray(message.loadedInstructionPaths)) {
                  for (const entry of message.loadedInstructionPaths) {
                    if (typeof entry === "string") visibleNestedDirs.add(logicalPathKey(path.dirname(entry)));
                  }
                }
                if (Array.isArray(message.removedInstructionPaths)) {
                  for (const entry of message.removedInstructionPaths) {
                    if (typeof entry === "string") visibleNestedDirs.add(logicalPathKey(path.dirname(entry)));
                  }
                }
              }
              const previousNested: InstructionFile[] = [];
              const currentNested: InstructionFile[] = [];
              const removedPaths: string[] = [];
              const nextTracked = new Map<string, { directory: string; file: InstructionFile | undefined }>();
              let nestedAvailable = true;
              for (const [dirKey, entry] of session.loadedNestedInstructions) {
                if (!visibleNestedDirs.has(dirKey)) continue;
                if (!isDirectoryWithinWorkspace(entry.directory, session.workspace)) continue;
                if (entry.file !== undefined) previousNested.push(entry.file);
                const latest = readDirectoryInstruction(entry.directory, {
                  workspace: session.workspace,
                });
                if (latest.kind === "error") {
                  nestedAvailable = false;
                  if (entry.file !== undefined) currentNested.push(entry.file);
                  nextTracked.set(dirKey, entry);
                } else if (latest.kind === "ok") {
                  currentNested.push(latest.file);
                  nextTracked.set(dirKey, { directory: entry.directory, file: latest.file });
                } else {
                  if (entry.file !== undefined) removedPaths.push(entry.file.path);
                  // Keep directory tracked with file: undefined so recreating it later triggers a new addition.
                  nextTracked.set(dirKey, { directory: entry.directory, file: undefined });
                }
              }
              if (nestedAvailable) {
                // Emit full replacement for nested updates so post-compaction history and session
                // resume always remain self-contained without relying on an earlier baseline message.
                const nestedUpdate = renderInstructionUpdate(previousNested, currentNested, {
                  collapseAllRemoved: false,
                  forceFullReplacement: true,
                });
                session.loadedNestedInstructions = nextTracked;
                if (nestedUpdate !== undefined) {
                  const prevByKey = new Map(previousNested.map((file) => [logicalPathKey(file.path), file]));
                  // Only mark files whose full text is actually included in this update message.
                  const updatedPaths = currentNested
                    .filter((file) => {
                      const prev = prevByKey.get(logicalPathKey(file.path));
                      return prev === undefined || prev.content !== file.content;
                    })
                    .map((file) => file.path);
                  session.messages.push({
                    role: "user",
                    origin: "tool",
                    content: nestedUpdate,
                    ...(updatedPaths.length > 0 ? { loadedInstructionPaths: updatedPaths } : {}),
                    ...(removedPaths.length > 0 ? { removedInstructionPaths: removedPaths } : {}),
                  });
                }
              }
            }
          }
          if (payloadRetry === undefined) {
            const wakeMessagePresent = wakeMessage !== undefined && session.messages.includes(wakeMessage);
            const baseMessageCount = session.messages.length - (wakeMessagePresent ? 1 : 0);
            let removedAnyTracked = false;
            while (true) {
              if (steerState.pending.length > 0) {
                await this.appendPendingSteers(
                  session,
                  steerState,
                  host,
                  signal,
                  pendingActiveExpiryChecks,
                );
              }
              if (pendingActiveExpiryChecks.length === 0) {
                if (steerState.pending.length > 0) continue;
                break;
              }
              const outcome = runActiveExpiryChecks();
              if (outcome.removedAny) removedAnyTracked = true;
              if (!outcome.mutated) {
                if (steerState.pending.length > 0) continue;
                break;
              }
              if (session.deleted !== true) {
                await this.rt.core.persistSessionAsync(session, host);
              }
            }
            if (
              prompt.origin === "tool" &&
              stepNumber === 0 &&
              (removedAnyTracked || wakeRemovedInSetup === true) &&
              session.messages.length <= baseMessageCount &&
              steerState.pending.length === 0
            ) {
              stopReason = "end_turn";
              break;
            }
            payloadRetry = this.prepareProactiveImageReduction(session, requestConfig, tools, host);
            if (payloadRetry !== undefined) payloadRetryOriginalMessageCount = session.messages.length;
          } else if (steerState.pending.length > 0) {
            await this.appendPendingSteers(session, steerState, host, signal, pendingActiveExpiryChecks);
            payloadRetry = undefined;
            payloadRetryOriginalMessageCount = 0;
          }
          const preStepMessagesLength = session.messages.length;
          const preStepTranscriptLength = session.transcript.length;
          const preStepProviderResponseState =
            session.providerResponseState === undefined
              ? undefined
              : { ...session.providerResponseState };
          const requestSession = payloadRetry ?? session;
          const summaryCtx = this.rt.context.summaryContext(requestSession);
          localRequestTokens = this.rt.context.localContextTokens(requestSession, tools, summaryCtx);
          const providerResponseState = session.providerResponseState === undefined
            ? undefined
            : requestSession.providerResponseState;
          const useResponsesChain =
            shouldUseResponsesChaining(requestConfig) &&
            session.responsesChainingDisabled !== true &&
            providerResponseState !== undefined;
          const messagesForRequest = useResponsesChain
            ? requestSession.messages.slice(providerResponseState.nextInputIndex)
            : requestSession.messages;
          const hasExplicitInclude = Object.hasOwn(requestConfig.extraBody ?? {}, "include");
          const sendAutoReasoningInclude =
            (requestConfig.apiStyle ?? "chat") === "responses" &&
            !hasExplicitInclude &&
            !suppressReasoningInclude &&
            session.reasoningIncludeDisabled !== true &&
            requestConfig.replayReasoningItems !== false;
          const hasExplicitPromptCacheKey = Object.hasOwn(requestConfig.extraBody ?? {}, "prompt_cache_key");
          const sendAutoPromptCacheKey =
            !hasExplicitPromptCacheKey &&
            !promptCacheKeyFallbackUsed &&
            session.promptCacheKeyDisabled !== true &&
            typeof requestConfig.sessionId === "string" &&
            requestConfig.sessionId.trim().length > 0;
          const baseCallConfig: HarnessConfig = useResponsesChain
            ? {
                ...requestConfig,
                previousResponseId: providerResponseState.responseId,
              }
            : session.responsesChainingDisabled === true || chainFallbackUsed
              ? {
                  ...requestConfig,
                  responsesPreviousResponseId: false,
                }
              : requestConfig;
          const includeCallConfig: HarnessConfig =
            sendAutoReasoningInclude
              ? { ...baseCallConfig, includeEncryptedReasoning: true }
              : baseCallConfig;
          const promptCacheCallConfig: HarnessConfig =
            sendAutoPromptCacheKey || hasExplicitPromptCacheKey
              ? includeCallConfig
              : { ...includeCallConfig, sendPromptCacheKey: false };
          const compactionLiveState = formatPostCompactionLiveState(requestSession.historySummary, summaryCtx);
          const unreadNotices = [
            this.rt.subagentState.formatUnreadSubagentNotice(session, summaryCtx.subagents),
            this.rt.subagentState.formatUnreadJobNotice(summaryCtx.jobs),
          ].filter((entry): entry is string => entry !== undefined);
          const baseLiveState =
            compactionLiveState ?? (unreadNotices.length > 0 ? unreadNotices.join("\n\n") : undefined);
          const accessModeLiveState = this.rt.subagentState.formatAccessModeLiveState(session);
          const liveState =
            baseLiveState !== undefined && accessModeLiveState !== undefined
              ? `${baseLiveState}\n\n${accessModeLiveState}`
              : baseLiveState ?? accessModeLiveState;
          const previousLiveState = useResponsesChain
            ? providerResponseState.lastSentLiveState
            : undefined;
          const needLiveState =
            liveState !== undefined && (!useResponsesChain || liveState !== previousLiveState);
          const uncountedLiveStateParts = [
            compactionLiveState === undefined && unreadNotices.length > 0
              ? unreadNotices.join("\n\n")
              : undefined,
            accessModeLiveState,
          ].filter((entry): entry is string => entry !== undefined);
          const liveStateTokens =
            needLiveState && uncountedLiveStateParts.length > 0
              ? estimateTokens(uncountedLiveStateParts.join("\n\n"))
              : 0;
          const wireModel = sentRequestModel(requestConfig);
          const autoMaxTokens = this.resolveAutoMaxOutputTokens(
            requestConfig,
            session,
            requestSession,
            tools,
            localRequestTokens,
            liveStateTokens,
            wireModel,
            requestAutoMaxOutputCap,
            autoOutputLimitDisabled,
          );
          const modelCallConfig: HarnessConfig =
            autoMaxTokens === undefined
              ? promptCacheCallConfig
              : { ...promptCacheCallConfig, maxTokens: autoMaxTokens };
          const sendTrailingLiveState =
            needLiveState && session.trailingSystemDisabled !== true;
          const attachLiveStateToTail =
            needLiveState && session.trailingSystemDisabled === true;
          const openingSystem = withConversationSummary(
            requestSession.systemPrompt,
            requestSession.historySummary,
            summaryCtx.compaction,
          );
          const requestMessages = attachLiveStateToTail
            ? attachTrailingLiveStateFallback(messagesForRequest, liveState)
            : messagesForRequest;
          const modelMessages: WireMessage[] = [
            { role: "system", content: openingSystem },
            ...requestMessages,
            ...(sendTrailingLiveState ? [{ role: "system" as const, content: liveState }] : []),
          ];
          let emittedOutput = false;
          let streamedText = "";
          const modelStarted = performance.now();
          let firstDeltaMs: number | undefined;
          const modelStepController = new AbortController();
          const stepSignal = AbortSignal.any([signal, modelStepController.signal]);
          steerState.modelStepController = modelStepController;
          steerState.atMaxSteps = sessionCfg.maxSteps !== undefined && stepNumber + 1 >= sessionCfg.maxSteps;
          if (requestConfig.sessionsLog) host.debug?.(`Performance: model started session=${session.id} step=${stepNumber + 1} model=${requestConfig.model}`);
          throwIfAborted(signal);
          pendingActiveExpiryChecks.length = 0;
          try {
            const completion = streamChatCompletion(
              modelCallConfig,
              modelMessages,
              tools,
              stepSignal,
              async (delta) => {
                if (delta.text.length > 0 && firstDeltaMs === undefined) firstDeltaMs = Math.round(performance.now() - modelStarted);
                if (delta.text.length > 0) emittedOutput = true;
                if (delta.type === "text") {
                  await host.emit({ type: "message_delta", messageId: stepId, text: delta.text });
                  if (delta.text.length > 0) {
                    streamedText += delta.text;
                    const firstText = partialReply === undefined;
                    const reply = partialReply ??= {
                      messageIndex: session.messages.length,
                      transcriptIndex: session.transcript.length,
                    };
                    if (firstText) session.providerResponseState = undefined;
                    session.messages[reply.messageIndex] = { role: "assistant", content: streamedText };
                    session.transcript[reply.transcriptIndex] = { id: stepId, role: "assistant", text: streamedText };
                  }
                } else {
                  await host.emit({ type: "thought_delta", messageId: thoughtId, text: delta.text });
                }
              },
            );
            if (firstTitle?.text) {
              void this.rt.titles.generate(session, host, firstTitle, { signal });
              firstTitle = undefined;
            }
            result = await completion;
            if (steerState.modelStepController === modelStepController) {
              steerState.modelStepController = undefined;
            }
            if (
              requestConfig.steerRewindStep === true &&
              !signal.aborted &&
              !steerState.rewindRequested &&
              steerState.pending.some(
                (entry) =>
                  entry.rewindEligible === true &&
                  (entry.hookPromise !== undefined || entry.attachmentPrepPromise !== undefined),
              )
            ) {
              const eligible = steerState.pending.filter((entry) => entry.rewindEligible === true);
              const outcomes = await Promise.all(
                eligible.map(async (entry) => {
                  const [hookOutcome, prepOutcome] = await Promise.all([
                    entry.hookPromise ?? Promise.resolve({ denied: false, output: "" }),
                    entry.attachmentPrepPromise ?? Promise.resolve({ ok: true as const }),
                  ]);
                  return !hookOutcome.denied && prepOutcome.ok;
                }),
              );
              if (outcomes.some(Boolean)) {
                steerState.rewindRequested = true;
              }
            }
            if (steerState.rewindRequested && !signal.aborted) {
              steerState.rewindRequested = false;
              session.messages.length = preStepMessagesLength;
              session.transcript.length = preStepTranscriptLength;
              session.providerResponseState = preStepProviderResponseState;
              partialReply = undefined;
              result = undefined;
              if (emittedOutput) {
                await host.emit({
                  type: "message_delta",
                  messageId: newId("msg"),
                  text: "\n\n[Interrupted response rolled back to apply your steer.]\n\n",
                });
              }
              await this.appendPendingSteers(session, steerState, host, signal, pendingActiveExpiryChecks);
              stepRewoundForSteer = true;
              break;
            }
            steerState.rewindRequested = false;
            if (payloadRetry !== undefined) {
              throwIfAborted(signal);
              // Overflow recovery can shorten the history. Rebase the live reply onto the new prefix.
              session.messages = [
                ...payloadRetry.messages,
                ...session.messages.slice(payloadRetryOriginalMessageCount),
              ];
              if (partialReply !== undefined) {
                partialReply.messageIndex += payloadRetry.messages.length - payloadRetryOriginalMessageCount;
              }
              session.archivedMessages = payloadRetry.archivedMessages;
              session.learnedRequestByteLimit = payloadRetry.learnedRequestByteLimit;
              session.historySummary = payloadRetry.historySummary;
              session.lastCompaction = payloadRetry.lastCompaction;
              session.compactionOutputCap = payloadRetry.compactionOutputCap;
              session.ambientInstructions = payloadRetry.ambientInstructions;
              session.instructionPaths = payloadRetry.instructionPaths;
              session.loadedNestedInstructions = payloadRetry.loadedNestedInstructions;
              session.discoveredSkills = payloadRetry.discoveredSkills;
              this.rt.context.clearProviderMeasurement(session, {
                preserveResponseChain: providerResponseState !== undefined,
              });
              this.rt.compaction.resetPrecompute(session, true);
            }
            committedLiveState =
              sendTrailingLiveState || attachLiveStateToTail ? liveState : previousLiveState;
            if (chainFallbackWasGeneric) {
              session.responsesChainingDisabled = true;
              session.providerResponseState = undefined;
            }
            if (reasoningIncludeFallbackWasGeneric) {
              session.reasoningIncludeDisabled = true;
            }
            if (promptCacheKeyFallbackWasGeneric) {
              session.promptCacheKeyDisabled = true;
            }
            if (requestAutoCapIsModelLimit && autoMaxTokens !== undefined) {
              session.learnedMaxOutputTokens = { model: wireModel, tokens: autoMaxTokens };
            }
            if (requestConfig.sessionsLog) host.debug?.(`Performance: model finished session=${session.id} step=${stepNumber + 1} status=completed duration_ms=${Math.round(performance.now() - modelStarted)} first_text_ms=${firstDeltaMs ?? "none"} tool_calls=${result.toolCalls.length}`);
          } catch (error) {
            if (steerState.modelStepController === modelStepController) {
              steerState.modelStepController = undefined;
            }
            if (requestConfig.sessionsLog) host.debug?.(`Performance: model finished session=${session.id} step=${stepNumber + 1} status=${signal.aborted ? "cancelled" : steerState.rewindRequested && modelStepController.signal.aborted ? "steered_rewind" : "failed"} duration_ms=${Math.round(performance.now() - modelStarted)} first_text_ms=${firstDeltaMs ?? "none"}`);
            if (signal.aborted) throw error;
            if (steerState.rewindRequested && modelStepController.signal.aborted) {
              steerState.rewindRequested = false;
              session.messages.length = preStepMessagesLength;
              session.transcript.length = preStepTranscriptLength;
              session.providerResponseState = preStepProviderResponseState;
              partialReply = undefined;
              if (emittedOutput) {
                await host.emit({
                  type: "message_delta",
                  messageId: newId("msg"),
                  text: "\n\n[Interrupted response rolled back to apply your steer.]\n\n",
                });
              }
              await this.appendPendingSteers(session, steerState, host, signal, pendingActiveExpiryChecks);
              stepRewoundForSteer = true;
              break;
            }
            if (!useResponsesChain) chainFallbackWasGeneric = false;
            if (!sendAutoReasoningInclude) {
              reasoningIncludeFallbackWasGeneric = false;
              suppressReasoningInclude = false;
            }
            if (!sendAutoPromptCacheKey) promptCacheKeyFallbackWasGeneric = false;
            if (
              useResponsesChain &&
              !chainFallbackUsed &&
              !emittedOutput &&
              isExplicitPreviousResponseIdError(error)
            ) {
              chainFallbackUsed = true;
              includeRetriedAfterOtherFallback = false;
              host.debug?.(
                `Responses previous_response_id was rejected; retrying with full history: ${errorMessage(error)}`,
              );
              session.providerResponseState = undefined;
              session.responsesChainingDisabled = true;
              await this.rt.core.persistSessionAsync(session, host);
              continue;
            }
            if (
              sendAutoReasoningInclude &&
              !reasoningIncludeFallbackUsed &&
              !emittedOutput &&
              isExplicitReasoningIncludeRejectionError(error)
            ) {
              reasoningIncludeFallbackUsed = true;
              reasoningIncludeFallbackWasGeneric = false;
              session.reasoningIncludeDisabled = true;
              host.debug?.(
                `Provider rejected reasoning.encrypted_content include; retrying without it: ${errorMessage(error)}`,
              );
              continue;
            }
            if (
              sendAutoPromptCacheKey &&
              !promptCacheKeyFallbackUsed &&
              !emittedOutput &&
              isExplicitPromptCacheKeyRejectionError(error)
            ) {
              promptCacheKeyFallbackUsed = true;
              promptCacheKeyFallbackWasGeneric = false;
              includeRetriedAfterOtherFallback = false;
              session.promptCacheKeyDisabled = true;
              host.debug?.(
                `Provider rejected prompt_cache_key; retrying without it: ${errorMessage(error)}`,
              );
              continue;
            }
            if (
              sendTrailingLiveState &&
              !trailingSystemFallbackUsed &&
              !emittedOutput &&
              isExplicitTrailingSystemRejectionError(error)
            ) {
              trailingSystemFallbackUsed = true;
              includeRetriedAfterOtherFallback = false;
              session.trailingSystemDisabled = true;
              host.debug?.(
                `Provider rejected trailing system message; attaching live session state to the tail message instead: ${errorMessage(error)}`,
              );
              continue;
            }
            if (
              autoMaxTokens !== undefined &&
              !emittedOutput &&
              isCreditOutputLimitError(error)
            ) {
              requestAutoCapIsModelLimit = false;
              if (autoOutputLimitRetries < MAX_AUTO_OUTPUT_LIMIT_RETRIES) {
                const namedLimit = extractMaxOutputLimit(error);
                const halved = Math.floor(autoMaxTokens / 2);
                const nextLimit =
                  namedLimit !== undefined && namedLimit >= 1 && namedLimit < autoMaxTokens
                    ? namedLimit
                    : halved >= MIN_AUTO_MAX_OUTPUT_TOKENS && halved < autoMaxTokens
                      ? halved
                      : undefined;
                autoOutputLimitRetries += 1;
                if (nextLimit !== undefined) {
                  requestAutoMaxOutputCap = nextLimit;
                  host.debug?.(
                    `Provider credit limit rejected auto max output tokens (${autoMaxTokens}); retrying this request with ${nextLimit} tokens: ${errorMessage(error)}`,
                  );
                } else {
                  autoOutputLimitDisabled = true;
                  host.debug?.(
                    `Provider credit limit rejected auto max output tokens (${autoMaxTokens}); retrying this request without an explicit output limit: ${errorMessage(error)}`,
                  );
                }
                continue;
              }
              if (!autoOutputLimitDisabled) {
                autoOutputLimitDisabled = true;
                host.debug?.(
                  `Provider credit limit rejected auto max output tokens (${autoMaxTokens}) after ${autoOutputLimitRetries} retries; retrying this request without an explicit output limit: ${errorMessage(error)}`,
                );
                continue;
              }
            }
            if (
              autoMaxTokens !== undefined &&
              !emittedOutput &&
              isOutputLimitFieldRejectedError(error)
            ) {
              autoOutputLimitDisabled = true;
              session.learnedMaxOutputTokens = { model: wireModel, disabled: true };
              host.debug?.(
                `Provider rejected the injected output limit field (${autoMaxTokens}); disabling automatic output limits for ${wireModel}: ${errorMessage(error)}`,
              );
              continue;
            }
            if (
              autoMaxTokens !== undefined &&
              !emittedOutput &&
              isOutputLimitError(error)
            ) {
              if (autoOutputLimitRetries < MAX_AUTO_OUTPUT_LIMIT_RETRIES) {
                const namedLimit = extractMaxOutputLimit(error);
                const halved = Math.floor(autoMaxTokens / 2);
                const nextLimit =
                  namedLimit !== undefined && namedLimit >= 1 && namedLimit < autoMaxTokens
                    ? namedLimit
                    : halved >= MIN_AUTO_MAX_OUTPUT_TOKENS && halved < autoMaxTokens
                      ? halved
                      : undefined;
                autoOutputLimitRetries += 1;
                if (nextLimit !== undefined) {
                  requestAutoMaxOutputCap = nextLimit;
                  requestAutoCapIsModelLimit = true;
                  if (namedLimit !== undefined && nextLimit === namedLimit) {
                    session.learnedMaxOutputTokens = { model: wireModel, tokens: namedLimit };
                  }
                  host.debug?.(
                    `Provider rejected auto max output tokens (${autoMaxTokens}); retrying with ${nextLimit} tokens: ${errorMessage(error)}`,
                  );
                } else {
                  autoOutputLimitDisabled = true;
                  host.debug?.(
                    `Provider rejected auto max output tokens (${autoMaxTokens}); retrying this request without an explicit output limit: ${errorMessage(error)}`,
                  );
                }
                continue;
              }
              if (!autoOutputLimitDisabled) {
                autoOutputLimitDisabled = true;
                host.debug?.(
                  `Provider rejected auto max output tokens (${autoMaxTokens}) after ${autoOutputLimitRetries} retries; retrying this request without an explicit output limit: ${errorMessage(error)}`,
                );
                continue;
              }
            }
            if (
              useResponsesChain &&
              !chainFallbackUsed &&
              !emittedOutput &&
              isPreviousResponseIdError(error)
            ) {
              chainFallbackUsed = true;
              chainFallbackWasGeneric = true;
              host.debug?.(
                `Responses request was rejected generically; retrying with full history: ${errorMessage(error)}`,
              );
              session.providerResponseState = undefined;
              await this.rt.core.persistSessionAsync(session, host);
              continue;
            }
            if (
              sendAutoReasoningInclude &&
              !reasoningIncludeFallbackUsed &&
              !emittedOutput &&
              isReasoningIncludeRejectionError(error)
            ) {
              reasoningIncludeFallbackUsed = true;
              reasoningIncludeFallbackWasGeneric = true;
              suppressReasoningInclude = true;
              host.debug?.(
                `Provider rejected request generically while sending reasoning.encrypted_content include; retrying once without it: ${errorMessage(error)}`,
              );
              continue;
            }
            if (
              sendAutoPromptCacheKey &&
              !promptCacheKeyFallbackUsed &&
              !emittedOutput &&
              isPromptCacheKeyRejectionError(error)
            ) {
              promptCacheKeyFallbackUsed = true;
              promptCacheKeyFallbackWasGeneric = true;
              includeRetriedAfterOtherFallback = false;
              host.debug?.(
                `Provider rejected request generically while sending prompt_cache_key; retrying once without it: ${errorMessage(error)}`,
              );
              continue;
            }
            if (
              sendAutoReasoningInclude &&
              reasoningIncludeFallbackUsed &&
              (promptCacheKeyFallbackUsed || trailingSystemFallbackUsed || chainFallbackUsed) &&
              !includeRetriedAfterOtherFallback &&
              !emittedOutput &&
              isReasoningIncludeRejectionError(error)
            ) {
              includeRetriedAfterOtherFallback = true;
              reasoningIncludeFallbackWasGeneric = true;
              if (promptCacheKeyFallbackUsed && !trailingSystemFallbackUsed) {
                promptCacheKeyFallbackWasGeneric = true;
              }
              suppressReasoningInclude = true;
              host.debug?.(
                `Provider rejected request generically while sending reasoning.encrypted_content include after another fallback; retrying once without it: ${errorMessage(error)}`,
              );
              continue;
            }
            if (
              sendTrailingLiveState &&
              !trailingSystemFallbackUsed &&
              !emittedOutput &&
              isTrailingSystemRejectionError(error)
            ) {
              trailingSystemFallbackUsed = true;
              includeRetriedAfterOtherFallback = false;
              session.trailingSystemDisabled = true;
              host.debug?.(
                `Provider rejected request generically while sending trailing system message; attaching live session state to the tail message instead: ${errorMessage(error)}`,
              );
              continue;
            }
            const explicitContextOverflow = isExplicitContextOverflowError(error);
            if (
              autoMaxTokens !== undefined &&
              !autoOutputContextFallbackUsed &&
              partialReply === undefined &&
              explicitContextOverflow
            ) {
              autoOutputContextFallbackUsed = true;
              autoOutputLimitDisabled = true;
              host.debug?.(
                `Model reported context overflow while sending auto max output tokens (${autoMaxTokens}); retrying once without an explicit output limit before compacting: ${errorMessage(error)}`,
              );
              continue;
            }
            const localLimitError = error instanceof RequestBodyLimitError ? error : undefined;
            const providerLimitError = !explicitContextOverflow && error instanceof LlmError && error.status === 413 ? error : undefined;
            const payloadTooLarge = localLimitError !== undefined || providerLimitError !== undefined;
            if (
              payloadTooLarge &&
              partialReply === undefined &&
              (payloadSizeRecoveries < 3 || userImageOmissions < 3)
            ) {
              // Keep tentative reductions away from the live session and any concurrent saves.
              const reducedSession = payloadRetry ?? copyHistoryForPayloadReduction(session);
              const chainSliceOptions = {
                minMessageIndex: useResponsesChain ? providerResponseState.nextInputIndex : 0,
                requestConfig,
                respectChaining: useResponsesChain,
              };
              const estimateActiveBytes = () =>
                this.rt.context.estimatedRequestBytes(reducedSession, tools, undefined, {
                  requestConfig,
                  respectChaining: useResponsesChain,
                });
              const estimatedBytes = estimateActiveBytes();
              const currentBytes = localLimitError?.requestBytes ?? providerLimitError?.requestBytes ?? estimatedBytes;
              const byteLimit = localLimitError?.limit ?? Math.max(
                MIN_LEARNED_REQUEST_BYTES,
                Math.min(
                  reducedSession.learnedRequestByteLimit ?? Number.POSITIVE_INFINITY,
                  Math.floor(currentBytes * 0.85),
                ),
              );
              // Translate the wire-byte budget to the estimate used by the reducers.
              const estimateDelta = estimatedBytes - currentBytes;
              const estimatedLimit = byteLimit + estimateDelta;
              const targetBytes = Math.max(1,
                Math.floor(Math.min(currentBytes, byteLimit) * REQUEST_BYTES_HYSTERESIS_RATIO) + estimateDelta,
              );
              const sendsImages = modelSupportsImages(modelCallConfig, sentRequestModel(modelCallConfig)) !== false;
              let prunedForSize = false;
              let recompressedForSize = false;
              if (payloadSizeRecoveries < 3) {
                if (sendsImages) {
                  const prunedOldImages = this.rt.compaction.pruneOlderImages(reducedSession, targetBytes, tools, {
                    ...chainSliceOptions,
                  });
                  prunedForSize = prunedOldImages.changed;
                  if (estimateActiveBytes() > estimatedLimit) {
                    const recompressed = await this.rt.compaction.recompressImagesForPayloadLimit(
                      reducedSession,
                      targetBytes,
                      tools,
                      signal,
                      chainSliceOptions,
                    );
                    recompressedForSize = recompressed.changed;
                    if (recompressedForSize) prunedForSize = true;
                  }
                }
                if (estimateActiveBytes() > estimatedLimit) {
                  const prunedOutputs = this.rt.compaction.pruneOldToolOutputsByBytes(reducedSession, targetBytes, tools, chainSliceOptions);
                  if (prunedOutputs.changed) prunedForSize = true;
                }
                if (estimateActiveBytes() > estimatedLimit || (!prunedForSize && providerLimitError !== undefined)) {
                  const prunedAttachments = this.rt.compaction.pruneToolAttachmentsByBytes(reducedSession, targetBytes, tools, {
                    ...chainSliceOptions,
                    force: !prunedForSize && providerLimitError !== undefined,
                  });
                  if (prunedAttachments.changed) prunedForSize = true;
                }
                if (sendsImages && !recompressedForSize && estimateActiveBytes() > estimatedLimit) {
                  const prunedLatestImages = this.rt.compaction.pruneOlderImages(reducedSession, targetBytes, tools, {
                    protectLatestImageMessages: 0,
                    ...chainSliceOptions,
                  });
                  if (prunedLatestImages.changed) prunedForSize = true;
                }
              }
              if (
                sendsImages &&
                userImageOmissions < 3 &&
                !recompressedForSize &&
                (!prunedForSize || estimateActiveBytes() > estimatedLimit || payloadSizeRecoveries >= 3) &&
                this.rt.compaction.pruneOldestUserImageMessageForPayloadLimit(reducedSession, targetBytes, tools, chainSliceOptions)
              ) {
                userImageOmissions += 1;
                prunedForSize = true;
              }
              throwIfAborted(signal);
              if (prunedForSize) {
                if (providerLimitError !== undefined) reducedSession.learnedRequestByteLimit = byteLimit;
                if (payloadRetry === undefined) payloadRetryOriginalMessageCount = session.messages.length;
                payloadRetry = reducedSession;
                payloadSizeRecoveries += 1;
                const reason = localLimitError === undefined ? "Model rejected request with HTTP 413" : "Request exceeded maxRequestBytes";
                host.debug?.(`${reason}; retrying with a reduced payload (byte budget ${byteLimit}).`);
                continue;
              }
            }
            if (
              autoMaxTokens !== undefined &&
              !autoOutputContextFallbackUsed &&
              !payloadTooLarge &&
              partialReply === undefined &&
              isContextOverflowError(error)
            ) {
              autoOutputContextFallbackUsed = true;
              autoOutputLimitDisabled = true;
              host.debug?.(
                `Model reported context overflow while sending auto max output tokens (${autoMaxTokens}); retrying once without an explicit output limit before compacting: ${errorMessage(error)}`,
              );
              continue;
            }
            // A 413 can come from a request size limit before the model sees the prompt.
            if (payloadTooLarge || partialReply !== undefined || overflowRecoveries >= 1 || !isContextOverflowError(error)) throw error;
            overflowRecoveries += 1;
            host.debug?.(
              `Model reported context overflow; forcing compaction and retrying once: ${errorMessage(error)}`,
            );
            const recoveryHost: AgentHost = payloadRetry === undefined ? host : {
              debug: (message) => host.debug?.(message),
              requestPermission: (request, permissionSignal) => host.requestPermission(request, permissionSignal),
              emit: async (event) => {
                if (event.type === "compaction_started" || event.type === "compaction_summary_delta" ||
                    event.type === "compaction_completed" || event.type === "compaction_failed") {
                  deferredCompactionEvents.push(event);
                  return;
                }
                // The summarizer incurred usage even if the final model retry fails.
                if (event.type === "token_usage") this.rt.context.recordTokenUsage(session, event.usage);
                await host.emit(event);
              },
            };
            this.rt.context.clearProviderMeasurement(requestSession);
            const policy = this.rt.context.compactionSettings(requestSession);
            const target = Math.max(256, Math.floor(policy.windowSize * 0.6));
            const reduced = await this.rt.autoCompaction.forceReduceContext(
              requestSession,
              recoveryHost,
              signal,
              requestConfig,
              tools,
              target,
              { deferCommit: payloadRetry !== undefined },
            );
            if (!reduced) throw error;
            autoOutputLimitDisabled = false;
            autoOutputContextFallbackUsed = false;
            requestAutoMaxOutputCap = undefined;
          }
        }
        if (stepRewoundForSteer) {
          continue;
        }
        if (result === undefined) {
          break;
        }
        for (const event of deferredCompactionEvents) await host.emit(event);
        stepNumber += 1;
        if (requestConfig.sessionsLog && result.usage !== undefined) {
          writeTokenLog(
            requestConfig.dataDir,
            formatModelUsageLog({
              sessionId: session.id,
              scope: session.subagentParentSessionId !== undefined ? "subagent" : "main",
              model: result.model ?? sentRequestModel(requestConfig),
              step: stepNumber,
              usage: result.usage,
            }),
          );
        }
        await emitModelUsage(host, session, result);
        throwIfAborted(signal);

        const refusalMissingFromContent =
          result.refusal !== undefined &&
          result.refusal.trim().length > 0 &&
          !result.content.includes(result.refusal);
        let assistantText = result.content;
        if (refusalMissingFromContent) {
          const suffix = result.content.length > 0 ? `\n\n${result.refusal}` : result.refusal!;
          assistantText = `${result.content}${suffix}`;
          if (result.refusalEmitted !== true) {
            await host.emit({ type: "message_delta", messageId: stepId, text: suffix });
          }
        }
        const incompleteToolCalls = result.toolCalls.length > 0 &&
          (result.finishReason === "length" || result.finishReason === "content_filter");
        const assistantMessage: WireMessage = {
          role: "assistant",
          content: assistantText.length > 0
            ? assistantText
            : incompleteToolCalls
              ? "[The model response stopped before its tool calls could be run.]"
              : null,
        };
        if (result.toolCalls.length > 0 && !incompleteToolCalls) {
          assistantMessage.tool_calls = toolCallsToWire(result.toolCalls);
        }
        if (!incompleteToolCalls && result.chatContinuation !== undefined) {
          assistantMessage.chatContinuation = result.chatContinuation;
        }
        if (!incompleteToolCalls && sessionCfg.replayReasoningItems !== false && Array.isArray(result.outputItems)) {
          const reasoningItems = result.outputItems.filter(
            (item) => isPlainRecord(item) && item.type === "reasoning",
          );
          if (reasoningItems.length > 0) assistantMessage.reasoning_items = reasoningItems;
        }
        if (partialReply === undefined) {
          session.messages.push(assistantMessage);
        } else {
          session.messages[partialReply.messageIndex] = assistantMessage;
          session.transcript.splice(partialReply.transcriptIndex, 1);
        }
        if (assistantText.trim().length > 0) {
          session.transcript.push({ id: stepId, role: "assistant", text: assistantText });
          if (firstTitle !== undefined && !firstTitle.text && !signal.aborted) {
            void this.rt.titles.generate(session, host, { ...firstTitle, text: titleInput(assistantText, 500) }, { signal });
            firstTitle = undefined;
          }
        }
        if ((requestConfig.apiStyle ?? "chat") === "responses") {
          if (
            !incompleteToolCalls &&
            !chainFallbackUsed &&
            shouldUseResponsesChaining(requestConfig) &&
            session.responsesChainingDisabled !== true &&
            typeof result.responseId === "string" &&
            result.responseId.length > 0
          ) {
            session.providerResponseState = {
              responseId: result.responseId,
              nextInputIndex: session.messages.length,
              ...(committedLiveState === undefined ? {} : { lastSentLiveState: committedLiveState }),
            };
          } else {
            session.providerResponseState = undefined;
          }
        }
        const providerPromptTokens = totalPromptTokens(result.usage);
        if (providerPromptTokens !== undefined) {
          if (localRequestTokens > 0) {
            const rawRatio = providerPromptTokens / localRequestTokens;
            if (Number.isFinite(rawRatio) && rawRatio > 0) {
              session.tokenEstimateRatio = Math.min(4, Math.max(0.25, rawRatio));
            }
          }
          session.providerPromptTokens = providerPromptTokens;
          session.providerPromptMessageCount = session.messages.length - 1;
          session.providerPromptToolsFingerprint = toolDefinitionsFingerprint(tools);
          session.providerPromptToolsUnverified = undefined;
        } else {
          session.providerPromptTokens = undefined;
          session.providerPromptMessageCount = undefined;
          session.providerPromptToolsFingerprint = undefined;
          session.providerPromptToolsUnverified = undefined;
        }
        const cacheUsage: AgentSession["lastCacheUsage"] | undefined =
          result.usage === undefined
            ? undefined
            : (() => {
                const entry: NonNullable<AgentSession["lastCacheUsage"]> = {};
                if (result.usage!.cachedPromptTokens !== undefined) {
                  entry.cachedPromptTokens = result.usage!.cachedPromptTokens;
                }
                if (result.usage!.cacheCreationTokens !== undefined) {
                  entry.cacheCreationTokens = result.usage!.cacheCreationTokens;
                }
                if (result.usage!.promptCacheHitTokens !== undefined) {
                  entry.promptCacheHitTokens = result.usage!.promptCacheHitTokens;
                }
                if (result.usage!.promptCacheMissTokens !== undefined) {
                  entry.promptCacheMissTokens = result.usage!.promptCacheMissTokens;
                }
                return Object.keys(entry).length > 0 ? entry : undefined;
              })();
        if (cacheUsage !== undefined) {
          session.lastCacheUsage = cacheUsage;
        }
        await this.rt.context.emitUsage(
          host,
          session,
          this.rt.context.currentContextTokens(session, tools),
          cacheUsage,
        );
        if (!signal.aborted) {
          this.rt.autoCompaction.maybeSchedulePrecompute(session, host, requestConfig, tools);
        }

        if (result.toolCalls.length === 0 || incompleteToolCalls) {
          const drainWakeMessages = () => {
            const wakeMessages = session.pendingSubagentWakeMessages?.splice(0);
            if (wakeMessages !== undefined && wakeMessages.length > 0) {
              const deliverable = wakeMessages.filter((item) => item.shouldDeliver === undefined || item.shouldDeliver());
              if (deliverable.length === 0) return;
              let deliveredItems = deliverable;
              steerState.pending.push({
                prompt: {
                  text: deliverable.map((item) => item.text).join("\n\n"),
                  origin: "tool",
                  resolveText: () => {
                    const live = deliverable.filter((item) => item.shouldDeliver === undefined || item.shouldDeliver());
                    deliveredItems = live;
                    return live.length === 0 ? undefined : live.map((item) => item.text).join("\n\n");
                  },
                },
                onConsumed: () => {
                  for (const item of deliveredItems) item.onConsumed?.();
                },
              });
            }
          };
          const enqueueUnreadFinishedTurnSubagents = () => {
            const unreadFinished = [...turnSubagents]
              .map((id) => session.subagents?.get(id))
              .filter(
                (entry): entry is NonNullable<typeof entry> =>
                  entry !== undefined &&
                  entry.status !== "running" &&
                  entry.status !== "cancelled" &&
                  entry.unread === true,
              );
            if (unreadFinished.length === 0) return false;
            const notices = unreadFinished.map((entry) =>
              entry.status === "failed"
                ? `[Subagent ${entry.id} (${entry.title}) failed]\nError: ${entry.error ?? "Subagent failed."}`
                : `[Subagent ${entry.id} (${entry.title}) completed]\n${entry.result ?? "(subagent returned no final text)"}`,
            );
            steerState.pending.push({
              prompt: { text: notices.join("\n\n"), origin: "tool" },
              onConsumed: () => {
                for (const entry of unreadFinished) {
                  entry.unread = false;
                  entry.unreadChildMessages = undefined;
                  void this.rt.subagentState.persistSubagentState(session, entry);
                }
              },
            });
            return true;
          };
          const atStepLimit = sessionCfg.maxSteps !== undefined && stepNumber >= sessionCfg.maxSteps;
          if (!atStepLimit) {
            drainWakeMessages();
          }
          if (!incompleteToolCalls && steerState.pending.length > 0 && !signal.aborted) {
            if (atStepLimit) {
              if (session.activeTurnSteer === steerState) {
                session.activeTurnSteer = undefined;
              }
              await this.notifyUnprocessedSteers(steerState, host);
              stopReason = stopReasonForFinish(result.finishReason);
              break;
            }
            const applied = await this.appendPendingSteers(session, steerState, host, signal, pendingActiveExpiryChecks);
            if (applied) continue;
          }
          if (!incompleteToolCalls && !signal.aborted && priorJobs !== undefined) {
            if (
              !atStepLimit &&
              enqueueUnreadFinishedTurnSubagents()
            ) {
              const applied = await this.appendPendingSteers(session, steerState, host, signal, pendingActiveExpiryChecks);
              if (applied) continue;
            }
            const runningTurnSubagents = [...turnSubagents]
              .map((id) => session.subagents?.get(id))
              .filter((entry): entry is NonNullable<typeof entry> => entry?.status === "running");
            if (runningTurnSubagents.length > 0) {
              await this.rt.core.persistSessionAsync(session, host, { writeSummary: false }).catch(() => {});
              await new Promise<void>((resolve) => {
                if (signal.aborted) {
                  resolve();
                  return;
                }
                let settled = false;
                const onWake = () => {
                  if (settled) return;
                  settled = true;
                  cleanup();
                  resolve();
                };
                const onSubagentChange = () => {
                  if (settled) return;
                  if (runningTurnSubagents.some((entry) => entry.status !== "running")) {
                    settled = true;
                    cleanup();
                    resolve();
                  }
                };
                const onAbort = () => onWake();
                const cleanup = () => {
                  signal.removeEventListener("abort", onAbort);
                  session.subagentWakeWaiters?.delete(onWake);
                  for (const entry of runningTurnSubagents) {
                    entry.waiters.delete(onSubagentChange);
                  }
                };
                (session.subagentWakeWaiters ??= new Set()).add(onWake);
                for (const entry of runningTurnSubagents) {
                  entry.waiters.add(onSubagentChange);
                }
                signal.addEventListener("abort", onAbort, { once: true });
                if (
                  steerState.pending.length > 0 ||
                  (session.pendingSubagentWakeMessages?.length ?? 0) > 0 ||
                  runningTurnSubagents.some((entry) => entry.status !== "running")
                ) {
                  onWake();
                }
              });
              if (signal.aborted) {
                stopReason = "cancelled";
                break;
              }
              if (!atStepLimit) {
                drainWakeMessages();
                if (steerState.pending.length === 0) {
                  enqueueUnreadFinishedTurnSubagents();
                }
              }
              if (steerState.pending.length > 0 && !signal.aborted) {
                if (atStepLimit) {
                  if (session.activeTurnSteer === steerState) {
                    session.activeTurnSteer = undefined;
                  }
                  await this.notifyUnprocessedSteers(steerState, host);
                  stopReason = stopReasonForFinish(result.finishReason);
                  break;
                }
                const applied = await this.appendPendingSteers(session, steerState, host, signal, pendingActiveExpiryChecks);
                if (applied) continue;
              }
            }
          }
          if (session.activeTurnSteer === steerState) {
            session.activeTurnSteer = undefined;
          }
          if (!signal.aborted) await this.notifyUnprocessedSteers(steerState, host);
          stopReason = stopReasonForFinish(result.finishReason);
          break;
        }

        if (sessionCfg.maxSteps !== undefined && stepNumber >= sessionCfg.maxSteps) {
          if (session.activeTurnSteer === steerState) {
            session.activeTurnSteer = undefined;
          }
        }
        await this.rt.core.persistSessionAsync(session, host, { writeSummary: false });
        const cancelled = await this.rt.promptToolBatch.executePromptToolBatch(
          session,
          host,
          signal,
          requestConfig,
          stepBindings,
          result.toolCalls,
          turnFiles,
          turnSubagents,
        );
        if (cancelled) {
          stopReason = "cancelled";
          break;
        }
      }
      if (stopReason !== "cancelled" && !signal.aborted) {
        this.rt.autoCompaction.maybeSchedulePrecompute(
          session,
          host,
          this.rt.context.sessionConfig(session),
          this.rt.context.sessionTools(session),
        );
      }
    } catch (error) {
      if (signal.aborted || Boolean(session.deleted)) {
        stopReason = "cancelled";
      } else {
        throw error;
      }
    } finally {
      try {
        // ACP v1 clients may reclaim the process as soon as the turn becomes idle.
        if (priorJobs !== undefined && stopReason !== "cancelled" && !signal.aborted) {
          const pendingSubagents = [...turnSubagents].some((id) => session.subagents?.get(id)?.status === "running");
          const pendingJobs = session.shellJobs.list().some(
            (job) => !priorJobs.has(job.id) && !job.persistent && job.status === "running",
          );
          if (pendingSubagents || pendingJobs) {
            await this.rt.core.persistSessionAsync(session, host, { writeSummary: false }).catch(() => {
              // The final save at the end of cleanup reports any persistent storage error.
            });
          }
          const runningAtFinally = [...turnSubagents]
            .map((id) => session.subagents?.get(id))
            .filter((entry): entry is NonNullable<typeof entry> => entry?.status === "running");
          if (runningAtFinally.length > 0) {
            await new Promise<void>((resolve, reject) => {
              if (signal.aborted) {
                reject(new Error("Aborted"));
                return;
              }
              let settled = false;
              const cleanup = () => {
                signal.removeEventListener("abort", onAbort);
                session.subagentWakeWaiters?.delete(onWake);
                for (const entry of runningAtFinally) {
                  entry.waiters.delete(onSubagentChange);
                }
              };
              const finish = () => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve();
              };
              const shouldStopWaiting = () =>
                (session.pendingSubagentWakeMessages?.length ?? 0) > 0 ||
                runningAtFinally.some((entry) => entry.pendingReply !== undefined) ||
                runningAtFinally.every((entry) => entry.status !== "running");
              const onWake = () => {
                if (shouldStopWaiting()) finish();
              };
              const onSubagentChange = () => {
                if (shouldStopWaiting()) finish();
              };
              const onAbort = () => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(new Error("Aborted"));
              };
              (session.subagentWakeWaiters ??= new Set()).add(onWake);
              for (const entry of runningAtFinally) {
                entry.waiters.add(onSubagentChange);
              }
              signal.addEventListener("abort", onAbort, { once: true });
              if (shouldStopWaiting()) finish();
            });
          }
          const pendingSubagentWakeForFinally = () =>
            (session.pendingSubagentWakeMessages?.length ?? 0) > 0 ||
            runningAtFinally.some((entry) => entry.pendingReply !== undefined);
          if (!pendingSubagentWakeForFinally()) {
            for (const job of session.shellJobs.list()) {
              if (pendingSubagentWakeForFinally()) break;
              if (!priorJobs.has(job.id) && !job.persistent && job.status === "running") {
                const jobWaitController = new AbortController();
                const onTurnAbort = () => jobWaitController.abort();
                const onWakeInterrupt = () => {
                  if (pendingSubagentWakeForFinally()) jobWaitController.abort();
                };
                if (signal.aborted) {
                  jobWaitController.abort();
                } else {
                  signal.addEventListener("abort", onTurnAbort, { once: true });
                }
                (session.subagentWakeWaiters ??= new Set()).add(onWakeInterrupt);
                try {
                  if (!pendingSubagentWakeForFinally()) {
                    await session.shellJobs.wait(job.id, 0, jobWaitController.signal);
                  }
                } catch (waitError) {
                  if (signal.aborted || !pendingSubagentWakeForFinally()) throw waitError;
                } finally {
                  signal.removeEventListener("abort", onTurnAbort);
                  session.subagentWakeWaiters?.delete(onWakeInterrupt);
                }
              }
            }
          }
          throwIfAborted(signal);
        }
      } catch (error) {
        if (!signal.aborted && !session.deleted) throw error;
        stopReason = "cancelled";
      } finally {
        if (session.activeTurnSteer === steerState) {
          session.activeTurnSteer = undefined;
        }
        if (steerState.pending.length > 0) {
          this.cleanupPendingSteerTempFiles(steerState.pending.splice(0));
        }
        signal.removeEventListener("abort", stopTurnWork);
        this.rt.turnSubagentsBySignal.delete(signal);
        if (stopReason === "cancelled" || signal.aborted) {
          stopTurnWork();
          if (stopNotice !== undefined && !session.deleted) {
            session.messages.push({ role: "assistant", content: `Status when the user stopped the turn.\n${stopNotice}` });
          }
          await Promise.all(cancellationSaves);
          await cancellationNotice;
        }
        if (turnFiles.hasCheckpoint && !session.deleted) {
          await this.rt.store.pruneTurnFiles(session.id).catch((error) =>
            host.debug?.(`Could not prune turn checkpoints: ${errorMessage(error)}`));
        }
        if (pendingActiveExpiryChecks.length > 0) {
          if (stopReason === "cancelled" || signal.aborted) {
            for (const check of pendingActiveExpiryChecks.splice(0)) {
              const idx = session.messages.indexOf(check.msg);
              if (idx !== -1) session.messages.splice(idx, 1);
            }
          } else {
            runActiveExpiryChecks();
          }
        }
        await stopTimedGitBackup();
        await this.rt.core.persistSessionAsync(session, host);
        while (pendingActiveExpiryChecks.length > 0) {
          const postSaveExpiry = runActiveExpiryChecks();
          if (!postSaveExpiry.mutated) break;
          if (session.deleted !== true) {
            await this.rt.core.persistSessionAsync(session, host);
          }
        }
      }
    }
    return stopReason;
  }
}

