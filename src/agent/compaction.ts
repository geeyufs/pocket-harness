import { abortError, throwIfAborted } from "../abort.js";
import { STARTUP_CATALOG_GRACE_MS, modelInputLimit, modelTotalContextWindow, type CatalogModel } from "../catalog.js";
import { resolveCompactionCandidates, resolveCompactionEffort, supportedEffortsForModel } from "../compaction.js";
import type { HarnessConfig, ReasoningEffort } from "../config.js";
import { COMPACTION_SYSTEM_PROMPT, PRUNE_MIN_SAVING_TOKENS, PRUNE_PROTECT_TOKENS, SUMMARY_LENGTH_TOLERANCE, buildCacheReuseCompactionPrompt, buildCompactionUserMessage, collectGroundingFacts, effectiveInputBudget, estimateMessageBytes, estimateMessageTokens, estimateRequestTokens, estimateTokens, inlineImageBytes, selectCompactionTranscript, splitCompletedHistory, wireContentText, withConversationSummary } from "../context.js";
import { compressImageBase64Async } from "../imageCompress.js";
import { LlmError, type LlmUsage, effectiveRequestMaxOutputTokens, extractMaxOutputLimit, formatModelUsageLog, isContextOverflowError, isModelUnavailableError, isOutputLimitError, sentRequestModel, streamChatCompletion, stripExtraBodyOutputLimits } from "../llm.js";
import { normalizeAudioMime, normalizeMimeType } from "../llm/chat.js";
import { RequestBodyLimitError } from "../llm/errors.js";
import { modelSupportsAudio, modelSupportsPdf } from "../providerProfile.js";
import {
  classifyReadFileInstructionCall,
  redactInstructionReadOutput,
  type InstructionReadCallInfo,
} from "../instructions.js";
import { writeTokenLog } from "../debugLog.js";
import { truncateMiddle } from "../tools.js";
import type { AgentHost, StopReason, ToolDefinition, WireContent, WireContentPart, WireMessage } from "../types.js";
import { beginCompactionTransaction, emitModelUsage, errorMessage, newId } from "./helpers.js";
import { toolDefinitionsFingerprint } from "./contextUsage.js";
import { DROPPED_IMAGE_HISTORY_NOTICE } from "./oversizedImages.js";
import { type AgentSession, type AutomaticCompactionAttempt, HarnessError, isCompactionSizeFailure, isPrunedToolOutput, MAX_AUTOMATIC_COMPACTION_FAILURES, MAX_COMPACTION_OUTPUT_RETRIES, MediaCompactionError, MIN_COMPACTION_OUTPUT_TOKENS } from "./types.js";
import type { AgentRuntime } from "./runtime.js";

export class CompactionManager {
  constructor(private readonly rt: AgentRuntime) {}

  resolveOutputLimit(input: {
    windowSize: number;
    totalWindowSize?: number;
    maxAcceptedSummaryTokens: number;
    requestMaxTokens?: number;
    candidateMaxOutput?: number;
    learnedOutputCap?: number;
  }): number | undefined {
    const explicitOutputCeiling = Math.min(
      input.requestMaxTokens ?? Number.POSITIVE_INFINITY,
      input.candidateMaxOutput ?? Number.POSITIVE_INFINITY,
      input.learnedOutputCap ?? Number.POSITIVE_INFINITY,
    );
    if (!Number.isFinite(explicitOutputCeiling)) return undefined;
    const outputContext = Math.max(input.windowSize, input.totalWindowSize ?? input.windowSize);
    const headroomCap = Math.max(
      input.maxAcceptedSummaryTokens,
      Math.min(65_536, Math.floor(outputContext / 4)),
    );
    return Math.max(
      1,
      Math.floor(
        Math.min(
          explicitOutputCeiling,
          headroomCap,
          Math.max(64, outputContext - 256),
        ),
      ),
    );
  }

  private measuredSummaryTokens(
    summary: string,
    usage: LlmUsage | undefined,
    effort: ReasoningEffort | undefined,
    sawReasoningDelta: boolean,
  ): number {
    if (usage?.completionTokens !== undefined) {
      if (usage.reasoningTokens !== undefined) {
        return Math.max(0, usage.completionTokens - usage.reasoningTokens);
      }
      if (effort === "off" && !sawReasoningDelta) {
        return usage.completionTokens;
      }
    }
    return estimateTokens(summary);
  }

  private resolveCacheReusePrefix(
    session: AgentSession,
    messagesToCompact: readonly WireMessage[],
    activeRequest: WireMessage | undefined,
  ): WireMessage[] | undefined {
    if (messagesToCompact.length === 0 || session.messages.length === 0) return undefined;
    if (activeRequest === undefined) {
      if (messagesToCompact.length > session.messages.length) return undefined;
      for (let index = 0; index < messagesToCompact.length; index++) {
        if (session.messages[index] !== messagesToCompact[index]) return undefined;
      }
      return session.messages.slice(0, messagesToCompact.length);
    }
    // For active-turn compaction, only reuse the prefix when the active turn starts at index 0
    // and messagesToCompact is contiguous immediately after the request (and optional prior activeTurnSummary).
    if (session.messages[0] !== activeRequest) return undefined;
    const startIndex = session.messages[1]?.activeTurnSummary === true ? 2 : 1;
    const endIndex = startIndex + messagesToCompact.length;
    if (endIndex > session.messages.length) return undefined;
    for (let index = 0; index < messagesToCompact.length; index++) {
      if (session.messages[startIndex + index] !== messagesToCompact[index]) return undefined;
    }
    return session.messages.slice(0, endIndex);
  }

  async runCompaction(
    session: AgentSession,
    messagesToCompact: readonly WireMessage[],
    host: AgentHost,
    signal: AbortSignal,
    requestConfig: HarnessConfig,
    instructions?: string,
    options: {
      silent?: boolean;
      historySummary?: string;
      retryShorterTranscript?: boolean;
      automaticAttempt?: AutomaticCompactionAttempt;
      activeRequest?: WireMessage;
      includeActivePrompt?: boolean;
      includePreservedHistory?: boolean;
      emittedBudgetWarning?: string;
      tools?: readonly ToolDefinition[];
      allowCacheReuse?: boolean;
    } = {},
  ): Promise<string> {
    const silent = options.silent === true;
    const priorSummary = Object.hasOwn(options, "historySummary")
      ? options.historySummary
      : session.historySummary;
    const compactionId = newId("compact");
    const includeActivePrompt = options.includeActivePrompt ?? (options.activeRequest !== undefined);
    const includePreservedHistory = options.includePreservedHistory ?? (options.activeRequest !== undefined);
    const policy = this.rt.context.compactionSettings(session, {
      ...(options.tools === undefined ? {} : { tools: options.tools }),
      includeActivePrompt,
      includePreservedHistory,
    });
    if (policy.budgetWarning !== undefined && policy.budgetWarning !== options.emittedBudgetWarning) {
      host.debug?.(policy.budgetWarning);
      if (!silent) {
        await host.emit({ type: "warning", message: policy.budgetWarning });
      }
    }
    const activeRequest = options.activeRequest;
    const instructionReadCalls = new Map<string, InstructionReadCallInfo>();
    for (const message of messagesToCompact) {
      if (message.role !== "assistant" || message.tool_calls === undefined) continue;
      for (const toolCall of message.tool_calls) {
        if (toolCall.function.name !== "read_file") continue;
        const info = classifyReadFileInstructionCall(toolCall.function.arguments);
        if (info.hasInstruction) {
          instructionReadCalls.set(toolCall.id, info);
        }
      }
    }
    const isSyntheticInstructionMessage = (message: WireMessage): boolean =>
      message.instructionUpdate === true ||
      (message.role === "user" &&
        message.origin === "tool" &&
        (Array.isArray(message.loadedInstructionPaths) ||
          Array.isArray(message.removedInstructionPaths) ||
          Array.isArray(message.discoveredSkillPaths)));
    const filteredToCompact = messagesToCompact
      .filter((message) => !isSyntheticInstructionMessage(message))
      .map((message) => {
        if (message.role !== "tool") return message;
        const callInfo =
          message.tool_call_id === undefined ? undefined : instructionReadCalls.get(message.tool_call_id);
        if (callInfo !== undefined) {
          return {
            ...message,
            content:
              typeof message.content === "string"
                ? redactInstructionReadOutput(message.content, callInfo)
                : "[Instruction file output omitted from compaction summary; active rules are reloaded from disk.]",
          };
        }
        if (Array.isArray(message.loadedInstructionPaths) && message.loadedInstructionPaths.length > 0) {
          return {
            ...message,
            content: "[Instruction file output omitted from compaction summary; active rules are reloaded from disk.]",
          };
        }
        return message;
      });
    const transcriptMessages = activeRequest === undefined ? filteredToCompact : [
      { role: "user" as const, content: truncateMiddle(wireContentText(activeRequest.content), 8_000) },
      ...filteredToCompact,
    ];
    // A provider can accept each attachment separately while rejecting their
    // combined size. Summarize one at a time and fold each result forward.
    // Skip Responses-only attachments when running under Chat Completions,
    // since Chat Completions cannot send them on any model and replay omits them.
    const compactionApiStyle = requestConfig.apiStyle ?? "chat";
    const attachments = messagesToCompact.flatMap((message) =>
      Array.isArray(message.content)
        ? message.content.filter((part): part is Extract<WireContentPart, { type: "audio" | "file" }> => {
            if (part.type === "file") {
              if (compactionApiStyle === "chat" && normalizeMimeType(part.mimeType) !== "application/pdf") {
                return false;
              }
              return true;
            }
            if (part.type === "audio") {
              if (compactionApiStyle === "chat") {
                const normalized = normalizeAudioMime(part.mimeType);
                if (normalized !== "audio/wav" && normalized !== "audio/mpeg") return false;
              }
              return true;
            }
            return false;
          })
        : [],
    );
    try {
      throwIfAborted(signal);
      if (!silent) await host.emit({ type: "compaction_started", compactionId });
      throwIfAborted(signal);
      const useLiveCatalog = this.rt.catalog !== undefined && this.rt.context.isLiveConfigSession(session);
      const loadedCatalogModels: CatalogModel[] =
        !useLiveCatalog
          ? []
          : await this.rt.catalog!.ensureLoaded({ maxWaitMs: STARTUP_CATALOG_GRACE_MS });
      throwIfAborted(signal);
      const catalogStillLive = useLiveCatalog && this.rt.context.isLiveConfigSession(session);
      const catalogModels: CatalogModel[] = catalogStillLive ? loadedCatalogModels : [];
      const catalogLive = catalogStillLive && (this.rt.catalog?.hasLiveModels() ?? false);
      const sessionCfg = this.rt.context.configForSession(session);
      const summaryTargetTokens = Math.max(1, policy.summaryMaxTokens);
      const maxAcceptedSummaryTokens = Math.max(1, Math.ceil(summaryTargetTokens * SUMMARY_LENGTH_TOLERANCE));
      const candidates = resolveCompactionCandidates({
        activeModel: session.model,
        config: sessionCfg,
        catalogModels,
        catalogLive,
      });
      if (
        session.compactionOutputCap !== undefined &&
        !candidates.includes(session.compactionOutputCap.model)
      ) {
        session.compactionOutputCap = undefined;
      }
      const groundingFacts = collectGroundingFacts(messagesToCompact);
      // Summarize the conversation first, so reducing a later media pass's
      // transcript does not discard the conversation it is meant to retain.
      const passes = [undefined, ...attachments];
      let lastError: unknown;
      candidateLoop: for (const candidate of candidates) {
        const catalogModel = catalogModels.find((model) => model.id === candidate);
        const supportedEfforts = supportedEffortsForModel(
          candidate,
          sessionCfg,
          catalogModel,
        );
        const sessionEffort = session.reasoningEffort === "default" ? undefined : session.reasoningEffort;
        const setting = sessionCfg.compactionEffort ?? "inherit";
        const effort = setting === "inherit" && sessionEffort === undefined
          ? undefined
          : resolveCompactionEffort({ setting, sessionThinkingLevel: sessionEffort, supportedEfforts });
        const effectiveCandidateModel = catalogModel ?? sessionCfg.modelCatalog?.[candidate];
        const candidateInputLimit = modelInputLimit(effectiveCandidateModel);
        const candidateWindowSize =
          candidate === session.model && sessionCfg.contextWindow !== undefined
            ? sessionCfg.contextWindow
            : (candidateInputLimit ?? policy.windowSize);
        const candidateTotalWindowSize =
          candidate === session.model && sessionCfg.contextWindow !== undefined
            ? sessionCfg.contextWindow
            : (modelTotalContextWindow(effectiveCandidateModel) ??
                (candidate === session.model ? policy.totalWindowSize : candidateWindowSize));
        const candidateMaxOutput =
          effectiveCandidateModel?.maxOutputTokens ??
          (candidate === session.model ? session.maxOutputTokens : undefined);
        const learnedOutputCap =
          session.compactionOutputCap?.model === candidate
            ? session.compactionOutputCap.tokens
            : undefined;
        const sanitizedExtraBody = stripExtraBodyOutputLimits(requestConfig.extraBody);
        // Omit max_tokens unless the model, user config, or a learned provider cap specifies one;
        // enforce the summary target (+15% tolerance) strictly on the written summary text we receive.
        let outputLimit = this.resolveOutputLimit({
          windowSize: candidateWindowSize,
          totalWindowSize: candidateTotalWindowSize,
          maxAcceptedSummaryTokens,
          requestMaxTokens: effectiveRequestMaxOutputTokens(requestConfig),
          candidateMaxOutput,
          learnedOutputCap,
        });
        let adjustedOutputLimit = false;
        let rollingSummary = priorSummary;
        let usedCacheReuse = false;
        const cacheReusePrefix =
          options.allowCacheReuse !== false &&
          attachments.length === 0 &&
          candidate === session.model &&
          options.tools !== undefined &&
          session.providerPromptTokens !== undefined &&
          session.providerPromptToolsUnverified !== true &&
          (session.providerPromptToolsFingerprint === undefined ||
            session.providerPromptToolsFingerprint === toolDefinitionsFingerprint(options.tools))
            ? this.resolveCacheReusePrefix(session, messagesToCompact, activeRequest)
            : undefined;
        const lastPrefixMessage = cacheReusePrefix?.at(-1);
        const hasPendingToolCalls =
          lastPrefixMessage?.role === "assistant" &&
          (lastPrefixMessage.tool_calls?.length ?? 0) > 0;
        const hasInstructionArtifacts =
          cacheReusePrefix !== undefined &&
          cacheReusePrefix.some((message) => {
            if (isSyntheticInstructionMessage(message)) return true;
            if (
              message.role === "tool" &&
              Array.isArray(message.loadedInstructionPaths) &&
              message.loadedInstructionPaths.length > 0
            ) {
              return true;
            }
            if (message.role === "assistant" && message.tool_calls !== undefined) {
              return message.tool_calls.some(
                (toolCall) =>
                  toolCall.function.name === "read_file" &&
                  classifyReadFileInstructionCall(toolCall.function.arguments).hasInstruction,
              );
            }
            return false;
          });
        const canTryCacheReuse =
          cacheReusePrefix !== undefined &&
          !hasPendingToolCalls &&
          !hasInstructionArtifacts;
        if (canTryCacheReuse) {
          const summaryCtx = this.rt.context.summaryContext(session);
          const openingSystem = withConversationSummary(
            session.systemPrompt,
            session.historySummary,
            summaryCtx.compaction,
          );
          const cacheReusePrompt = buildCacheReuseCompactionPrompt({
            instructions,
          });
          const tokenScale = Math.max(1, session.tokenEstimateRatio ?? 1);
          const cacheReuseInputBudget = effectiveInputBudget(
            candidateWindowSize,
            outputLimit ?? maxAcceptedSummaryTokens,
            candidateTotalWindowSize,
          );
          const cacheReusePromptTokens = estimateMessageTokens(
            { role: "user", content: cacheReusePrompt },
            tokenScale,
          );
          const estimatedCacheReuseTokens =
            this.rt.context.hasValidProviderMeasurement(session, options.tools) &&
            cacheReusePrefix.length >= session.providerPromptMessageCount!
              ? session.providerPromptTokens! +
                cacheReusePrefix
                  .slice(session.providerPromptMessageCount!)
                  .reduce((sum, message) => sum + estimateMessageTokens(message, tokenScale), 0) +
                cacheReusePromptTokens
              : estimateRequestTokens(
                  openingSystem,
                  undefined,
                  [...cacheReusePrefix, { role: "user", content: cacheReusePrompt }],
                  options.tools!,
                ) * tokenScale;
          if (estimatedCacheReuseTokens > cacheReuseInputBudget) {
            host.debug?.(
              `Skipping cache-reusing compaction (~${Math.round(estimatedCacheReuseTokens)} tokens exceeds ${cacheReuseInputBudget}-token input budget); using standalone summarizer.`,
            );
          } else {
          const cacheReuseMessages: WireMessage[] = [
            { role: "system", content: openingSystem },
            ...cacheReusePrefix,
            { role: "user", content: cacheReusePrompt },
          ];
          const hasExplicitInclude = Object.hasOwn(requestConfig.extraBody ?? {}, "include");
          const sendAutoReasoningInclude =
            (requestConfig.apiStyle ?? "chat") === "responses" &&
            !hasExplicitInclude &&
            session.reasoningIncludeDisabled !== true &&
            requestConfig.replayReasoningItems !== false;
          const hasExplicitPromptCacheKey = Object.hasOwn(requestConfig.extraBody ?? {}, "prompt_cache_key");
          const sendAutoPromptCacheKey =
            !hasExplicitPromptCacheKey &&
            session.promptCacheKeyDisabled !== true &&
            typeof requestConfig.sessionId === "string" &&
            requestConfig.sessionId.trim().length > 0;
          const cacheReuseConfig: HarnessConfig = {
            ...requestConfig,
            ...(sanitizedExtraBody === undefined ? {} : { extraBody: sanitizedExtraBody }),
            sessionId: requestConfig.sessionId ?? session.id,
            model: candidate,
            reasoningEffort: effort,
            requestSupportsImages: catalogModel?.supportsImages,
            requestSupportsPdf: catalogModel?.supportsPdf,
            requestSupportsAudio: catalogModel?.supportsAudio,
            requestInputModalities: catalogModel?.inputModalities,
            requestSupportedEfforts: catalogModel?.reasoning === false ? [] : catalogModel?.supportedEfforts,
            maxTokens: outputLimit,
            responsesPreviousResponseId: false,
            ...(sendAutoReasoningInclude ? { includeEncryptedReasoning: true } : {}),
            ...(sendAutoPromptCacheKey || hasExplicitPromptCacheKey ? {} : { sendPromptCacheKey: false }),
          };
          host.debug?.(
            `Trying cache-reusing compaction on ${cacheReusePrefix.length} session message(s) with model "${candidate}", effort "${effort}", and summary target ${summaryTargetTokens} tokens (max ${maxAcceptedSummaryTokens}).`,
          );
          const streamController = new AbortController();
          const onParentAbort = () => streamController.abort();
          if (signal.aborted) {
            streamController.abort();
          } else {
            signal.addEventListener("abort", onParentAbort, { once: true });
          }
          let attemptSummary = "";
          let sawReasoningDelta = false;
          let summaryExceededLimit = false;
          const runawayStreamGuardTokens = Math.max(
            maxAcceptedSummaryTokens * 2,
            maxAcceptedSummaryTokens + 4_000,
          );
          try {
            const result = await streamChatCompletion(
              cacheReuseConfig,
              cacheReuseMessages,
              [...options.tools!],
              streamController.signal,
              async (delta) => {
                if (delta.type === "thought") {
                  sawReasoningDelta = true;
                  return;
                }
                if (delta.type !== "text") return;
                attemptSummary += delta.text;
                if (estimateTokens(attemptSummary) > runawayStreamGuardTokens) {
                  summaryExceededLimit = true;
                  streamController.abort();
                }
              },
            );
            if (cacheReuseConfig.sessionsLog && result.usage !== undefined) {
              writeTokenLog(
                cacheReuseConfig.dataDir,
                formatModelUsageLog({
                  sessionId: session.id,
                  scope: "compaction",
                  model: result.model ?? sentRequestModel(cacheReuseConfig),
                  usage: result.usage,
                }),
              );
            }
            await emitModelUsage(host, session, result, {
              background: silent,
              ...(silent
                ? {
                    onRecorded: () => {
                      if (session.deleted === true) return;
                      if ((session.activePrompts ?? 0) > 0) {
                        session.pendingTokenUsagePersist = true;
                        return;
                      }
                      void this.rt.core.persistSessionAsync(session, host).catch(() => {
                        // Best-effort persistence for background compaction usage.
                      });
                    },
                  }
                : {}),
            });
            throwIfAborted(signal);
            if (summaryExceededLimit) {
              throw new LlmError(
                `Compaction summary exceeded the target size (over ${maxAcceptedSummaryTokens} tokens; maximum allowed is within 15% of the ${summaryTargetTokens}-token target).`,
                { code: "compaction_summary_too_long" },
              );
            }
            if (result.finishReason === "length") {
              throw new LlmError("Compaction summary was truncated.", {
                code: "compaction_summary_truncated",
              });
            }
            if (result.finishReason === "content_filter") {
              throw new LlmError("Compaction summary was filtered by the model provider.", {
                code: "compaction_summary_filtered",
              });
            }
            if (result.toolCalls.length > 0 || result.finishReason === "tool_calls" || result.finishReason === "function_call") {
              throw new LlmError("Compaction summary requested a tool instead of completing.", {
                code: "compaction_summary_tool_call",
              });
            }
            const summary =
              attemptSummary.trim().length > 0 ? attemptSummary.trim() : result.content.trim();
            if (summary.length === 0) {
              throw new Error("The model returned an empty compaction summary.");
            }
            const summaryTokens = this.measuredSummaryTokens(summary, result.usage, effort, sawReasoningDelta);
            if (summaryTokens > maxAcceptedSummaryTokens) {
              throw new LlmError(
                `Compaction summary exceeded the target size (${summaryTokens} tokens; maximum allowed is ${maxAcceptedSummaryTokens} tokens, within 15% of the ${summaryTargetTokens}-token target).`,
                { code: "compaction_summary_too_long" },
              );
            }
            if (activeRequest !== undefined) {
              const batchTokens = messagesToCompact.reduce((tokens, message) => tokens + estimateMessageTokens(message), 0);
              const summaryGrowth = summaryTokens - estimateTokens(priorSummary ?? "");
              if (batchTokens - summaryGrowth < PRUNE_MIN_SAVING_TOKENS) {
                throw new LlmError("The current-turn summary did not free enough context.", { code: "compaction_summary_no_savings" });
              }
            }
            rollingSummary = summary;
            usedCacheReuse = true;
          } catch (cacheError) {
            if (signal.aborted) throw cacheError;
            host.debug?.(
              `Cache-reusing compaction attempt failed (${errorMessage(cacheError)}); falling back to standalone summarizer.`,
            );
          } finally {
            signal.removeEventListener("abort", onParentAbort);
          }
          }
        }
        for (const [passIndex, attachment] of (usedCacheReuse ? [] : passes).entries()) {
          let attempt = 0;
          let transcriptTokenLimit: number | undefined;
          let transcriptSizeError: unknown;
          while (true) {
            const transcript = selectCompactionTranscript(
              transcriptMessages,
              rollingSummary,
              instructions,
              candidateWindowSize,
              outputLimit ?? maxAcceptedSummaryTokens,
              transcriptTokenLimit,
              groundingFacts,
              candidateTotalWindowSize,
            );
            host.debug?.(
              `Compacting ${messagesToCompact.length} message(s) with model "${candidate}", effort "${effort}", transcript level "${transcript.level}", and summary target ${summaryTargetTokens} tokens (max ${maxAcceptedSummaryTokens}).`,
            );
            let attemptSummary = "";
            try {
              if (activeRequest !== undefined && transcript.level !== "full") {
                throw new LlmError("The current-turn batch does not fit without losing source text.", {
                  code: "compaction_transcript_unavailable",
                });
              }
              if (
                attachment === undefined &&
                (transcript.level === "omitted" || (transcript.level === "user_only" && transcript.text.length === 0))
              ) {
                throw new LlmError("The conversation is too large to summarize safely with this model.", {
                  code: "compaction_transcript_unavailable",
                });
              }
              const compactionConfig: HarnessConfig = {
                ...requestConfig,
                ...(sanitizedExtraBody === undefined ? {} : { extraBody: sanitizedExtraBody }),
                sessionId: requestConfig.sessionId ?? session.id,
                model: candidate,
                reasoningEffort: effort,
                requestSupportsImages: catalogModel?.supportsImages,
                requestSupportsPdf: catalogModel?.supportsPdf,
                requestSupportsAudio: catalogModel?.supportsAudio,
                requestInputModalities: catalogModel?.inputModalities,
                requestSupportedEfforts: catalogModel?.reasoning === false ? [] : catalogModel?.supportedEfforts,
                maxTokens: outputLimit,
                sendPromptCacheKey: false,
              };
              if (attachment !== undefined) {
                const candidateModel = sentRequestModel(compactionConfig);
                const apiStyle = compactionConfig.apiStyle ?? "chat";
                if (attachment.type === "file") {
                  const mime = normalizeMimeType(attachment.mimeType);
                  if (mime === "application/pdf" && modelSupportsPdf(compactionConfig, candidateModel) === false) {
                    throw new LlmError(`Compaction model "${candidate}" does not support PDF input.`, {
                      code: "compaction_media_unsupported",
                    });
                  }
                  if (apiStyle === "chat" && mime !== "application/pdf") {
                    throw new LlmError(`Chat Completions compaction cannot summarize non-PDF file "${attachment.filename}".`, {
                      code: "compaction_media_unsupported",
                    });
                  }
                } else if (attachment.type === "audio") {
                  const normalizedAudio = normalizeAudioMime(attachment.mimeType);
                  if (modelSupportsAudio(compactionConfig, candidateModel) === false) {
                    throw new LlmError(`Compaction model "${candidate}" does not support audio input.`, {
                      code: "compaction_media_unsupported",
                    });
                  }
                  if (
                    apiStyle === "chat" &&
                    normalizedAudio !== "audio/wav" &&
                    normalizedAudio !== "audio/mpeg"
                  ) {
                    throw new LlmError(`Chat Completions compaction only supports WAV and MP3 audio (${attachment.mimeType}).`, {
                      code: "compaction_media_unsupported",
                    });
                  }
                }
              }
              const summaryText = buildCompactionUserMessage({
                existingSummary: rollingSummary,
                transcriptText: transcript.text,
                transcriptLevel: transcript.level,
                instructions,
                groundingFacts,
              });
              const summaryContent: WireContent = attachment === undefined ? summaryText : [
                { type: "text", text: `${summaryText}\n\nSummarize this attachment and fold its contents into the existing summary, preserving earlier details. This is attachment ${passIndex} of ${attachments.length} in conversation order: ${attachment.type === "file" ? attachment.filename : attachment.mimeType}.` },
                attachment,
              ];
              const streamController = new AbortController();
              const onParentAbort = () => streamController.abort();
              if (signal.aborted) {
                streamController.abort();
              } else {
                signal.addEventListener("abort", onParentAbort, { once: true });
              }
              let sawReasoningDelta = false;
              let summaryExceededLimit = false;
              const runawayStreamGuardTokens = Math.max(
                maxAcceptedSummaryTokens * 2,
                maxAcceptedSummaryTokens + 4_000,
              );
              let result;
              try {
                result = await streamChatCompletion(
                  compactionConfig,
                  [
                    { role: "system", content: COMPACTION_SYSTEM_PROMPT },
                    {
                      role: "user",
                      content: summaryContent,
                    },
                  ],
                  [],
                  streamController.signal,
                  async (delta) => {
                    if (delta.type === "thought") {
                      sawReasoningDelta = true;
                      return;
                    }
                    if (delta.type !== "text") return;
                    attemptSummary += delta.text;
                    if (estimateTokens(attemptSummary) > runawayStreamGuardTokens) {
                      summaryExceededLimit = true;
                      streamController.abort();
                      return;
                    }
                    if (!silent && attachments.length === 0) {
                      await host.emit({
                        type: "compaction_summary_delta",
                        compactionId,
                        text: delta.text,
                      });
                    }
                  },
                );
              } catch (streamError) {
                if (summaryExceededLimit && !signal.aborted) {
                  throw new LlmError(
                    `Compaction summary exceeded the target size (over ${maxAcceptedSummaryTokens} tokens; maximum allowed is within 15% of the ${summaryTargetTokens}-token target).`,
                    { code: "compaction_summary_too_long" },
                  );
                }
                throw streamError;
              } finally {
                signal.removeEventListener("abort", onParentAbort);
              }
              if (summaryExceededLimit && !signal.aborted) {
                throw new LlmError(
                  `Compaction summary exceeded the target size (over ${maxAcceptedSummaryTokens} tokens; maximum allowed is within 15% of the ${summaryTargetTokens}-token target).`,
                  { code: "compaction_summary_too_long" },
                );
              }
              if (compactionConfig.sessionsLog && result.usage !== undefined) {
                writeTokenLog(
                  compactionConfig.dataDir,
                  formatModelUsageLog({
                    sessionId: session.id,
                    scope: "compaction",
                    model: result.model ?? sentRequestModel(compactionConfig),
                    usage: result.usage,
                  }),
                );
              }
              await emitModelUsage(host, session, result, {
                background: silent,
                ...(silent
                  ? {
                      onRecorded: () => {
                        if (session.deleted === true) return;
                        if ((session.activePrompts ?? 0) > 0) {
                          session.pendingTokenUsagePersist = true;
                          return;
                        }
                        void this.rt.core.persistSessionAsync(session, host).catch(() => {
                          // Best-effort persistence for background compaction usage.
                        });
                      },
                    }
                  : {}),
              });
              throwIfAborted(signal);
              if (result.finishReason === "length") {
                throw new LlmError("Compaction summary was truncated; increase the summary token budget or use a different model.", {
                  code: "compaction_summary_truncated",
                });
              }
              if (result.finishReason === "content_filter") {
                throw new LlmError("Compaction summary was filtered by the model provider.", {
                  code: "compaction_summary_filtered",
                });
              }
              if (result.toolCalls.length > 0 || result.finishReason === "tool_calls" || result.finishReason === "function_call") {
                throw new LlmError("Compaction summary requested a tool instead of completing.", {
                  code: "compaction_summary_tool_call",
                });
              }
              const summary =
                attemptSummary.trim().length > 0 ? attemptSummary.trim() : result.content.trim();
              if (summary.length === 0) {
                throw new Error("The model returned an empty compaction summary.");
              }
              const summaryTokens = this.measuredSummaryTokens(summary, result.usage, effort, sawReasoningDelta);
              if (summaryTokens > maxAcceptedSummaryTokens) {
                throw new LlmError(
                  `Compaction summary exceeded the target size (${summaryTokens} tokens; maximum allowed is ${maxAcceptedSummaryTokens} tokens, within 15% of the ${summaryTargetTokens}-token target).`,
                  { code: "compaction_summary_too_long" },
                );
              }
              rollingSummary = summary;
              break;
            } catch (error) {
              if (signal.aborted) throw error;
              const localByteLimit = error instanceof RequestBodyLimitError;
              if ((attachments.length > 0 || options.retryShorterTranscript === true) &&
                  (localByteLimit || isContextOverflowError(error)) && transcript.level !== "omitted") {
                transcriptSizeError = error;
                transcriptTokenLimit = Math.max(0, estimateTokens(transcript.text) - 1);
                const limit = localByteLimit ? "maxRequestBytes" : "the context limit";
                host.debug?.(`Compaction exceeded ${limit}; retrying with a shorter transcript.`);
                continue;
              }
              if (attempt < MAX_COMPACTION_OUTPUT_RETRIES && isOutputLimitError(error)) {
                const namedLimit = extractMaxOutputLimit(error);
                const halved = outputLimit !== undefined ? Math.floor(outputLimit / 2) : undefined;
                const nextLimit =
                  namedLimit !== undefined && halved !== undefined
                    ? Math.min(halved, namedLimit)
                    : (namedLimit ?? halved);
                if (
                  nextLimit !== undefined &&
                  Number.isFinite(nextLimit) &&
                  nextLimit >= MIN_COMPACTION_OUTPUT_TOKENS &&
                  (outputLimit === undefined || nextLimit < outputLimit)
                ) {
                  outputLimit = nextLimit;
                  attempt += 1;
                  adjustedOutputLimit = true;
                  host.debug?.(
                    `Compaction summary output limit was rejected; retrying with ${outputLimit} tokens.`,
                  );
                  continue;
                }
              }
              const transcriptUnavailable =
                error instanceof LlmError && error.code === "compaction_transcript_unavailable";
              if (transcriptUnavailable || localByteLimit || isModelUnavailableError(error) || (attachments.length > 0 && error instanceof LlmError)) {
                lastError = transcriptUnavailable && attachments.length === 0
                  ? (transcriptSizeError ?? error)
                  : error;
                host.debug?.(
                  `Compaction model "${candidate}" could not process the request; trying the next candidate.`,
                );
                continue candidateLoop;
              }
              throw error;
            }
          }
        }
        if (rollingSummary === undefined) throw new Error("The model returned an empty compaction summary.");
        if (activeRequest !== undefined) {
          const batchTokens = messagesToCompact.reduce((tokens, message) => tokens + estimateMessageTokens(message), 0);
          const summaryGrowth = estimateTokens(rollingSummary) - estimateTokens(priorSummary ?? "");
          if (batchTokens - summaryGrowth < PRUNE_MIN_SAVING_TOKENS) {
            throw new LlmError("The current-turn summary did not free enough context.", { code: "compaction_summary_no_savings" });
          }
        }
        throwIfAborted(signal);
        if (!silent) {
          if (attachments.length > 0 || usedCacheReuse) {
            await host.emit({ type: "compaction_summary_delta", compactionId, text: rollingSummary });
            throwIfAborted(signal);
          }
          await host.emit({ type: "compaction_completed", compactionId, summary: rollingSummary });
          throwIfAborted(signal);
        }
        if (adjustedOutputLimit && outputLimit !== undefined) {
          const previousCap =
            session.compactionOutputCap?.model === candidate
              ? session.compactionOutputCap.tokens
              : Number.POSITIVE_INFINITY;
          session.compactionOutputCap = {
            model: candidate,
            tokens: Math.min(previousCap, outputLimit),
          };
        }
        return rollingSummary;
      }
      throw lastError ?? new Error("No compaction model was available.");
    } catch (error) {
      if (signal.aborted) {
        if (!silent) {
          await host.emit({
            type: "compaction_failed",
            compactionId,
            error: "Cancelled",
            cancelled: true,
          });
        }
        throw abortError();
      }
      const mediaFailure = attachments.length > 0 ? new MediaCompactionError(error) : undefined;
      if (options.automaticAttempt !== undefined && isCompactionSizeFailure(error)) {
        options.automaticAttempt.failures += 1;
        options.automaticAttempt.mediaFailure = mediaFailure;
        if (options.automaticAttempt.failures === MAX_AUTOMATIC_COMPACTION_FAILURES) {
          host.debug?.("Skipping automatic compaction retries for this transcript after repeated context or output limit failures.");
        }
      }
      const message = errorMessage(error);
      if (!silent) {
        try {
          await host.emit({ type: "compaction_failed", compactionId, error: message });
        } catch (emitError) {
          if (attachments.length > 0) throw new MediaCompactionError(emitError);
          throw emitError;
        }
      }
      throw mediaFailure ?? error;
    }
  }

  async handleManualCompact(
    session: AgentSession,
    host: AgentHost,
    signal: AbortSignal,
    requestConfig: HarnessConfig,
    tools: readonly ToolDefinition[],
    instructions?: string,
  ): Promise<StopReason> {
    if (signal.aborted) return "cancelled";
    this.resetPrecompute(session, true);
    const policy = this.rt.context.compactionSettings(session, { tools, includeActivePrompt: false });
    if (policy.budgetWarning !== undefined) {
      host.debug?.(policy.budgetWarning);
      await host.emit({ type: "warning", message: policy.budgetWarning });
    }
    if (session.messages.length === 0) {
      const compactionId = newId("compact");
      await host.emit({ type: "compaction_started", compactionId });
      const summary =
        session.historySummary?.trim() || "No earlier conversation messages were available to summarize.";
      await host.emit({ type: "compaction_completed", compactionId, summary });
      await this.rt.context.emitUsage(
        host,
        session,
        estimateRequestTokens(
          session.systemPrompt,
          session.historySummary,
          [],
          tools,
          this.rt.context.summaryContext(session),
        ),
      );
      await this.rt.core.persistSessionAsync(session, host);
      return "end_turn";
    }
    const transaction = beginCompactionTransaction(session, host, { manual: true });
    let committed = false;
    let commitPersistFailed = false;
    try {
      const tokenScale = Math.max(1, session.tokenEstimateRatio ?? 1);
      const split = splitCompletedHistory(session.messages, policy.compactionKeepRecentTokens, tokenScale);
      const toSummarize = split.older.length > 0 ? split.older : [...session.messages];
      const kept = split.older.length > 0 ? split.recent : [];
      const summary = await this.runCompaction(
        session,
        toSummarize,
        transaction.host,
        signal,
        requestConfig,
        instructions,
        {
          retryShorterTranscript: true,
          includeActivePrompt: false,
          ...(policy.budgetWarning === undefined ? {} : { emittedBudgetWarning: policy.budgetWarning }),
          tools,
        },
      );
      throwIfAborted(signal);
      session.historySummary = summary;
      this.rt.context.archiveMessages(session, toSummarize);
      session.messages = kept;
      this.rt.context.recordCompaction(session, "manual", toSummarize.length, kept);
      this.rt.context.clearProviderMeasurement(session);
      const usedAfterCompact = Math.max(0, Math.round(this.rt.context.estimatedContextTokens(session, tools)));
      session.contextUsedTokens = usedAfterCompact;
      try {
        await this.rt.core.persistSessionAsync(session, host);
      } catch (error) {
        commitPersistFailed = true;
        throw error;
      }
      committed = true;
      await transaction.publish();
      // The ACP host records published events in the transcript. Save those
      // after the state commit so a reload can replay the completed compaction.
      try {
        await this.rt.core.persistSessionAsync(session, host);
      } catch (error) {
        host.debug?.(`Retrying compaction event save after failure: ${errorMessage(error)}`);
        await this.rt.core.persistSessionAsync(session, host);
      }
      await this.rt.context.emitUsage(
        host,
        session,
        usedAfterCompact,
      );
      return signal.aborted ? "cancelled" : "end_turn";
    } catch (error) {
      if (!committed) await transaction.rollback(signal.aborted ? abortError() : error);
      if (!commitPersistFailed && !committed) await this.rt.core.persistSessionAsync(session, host);
      if (signal.aborted) return "cancelled";
      throw new HarnessError(`Could not compact context: ${errorMessage(error)}`);
    }
  }

  pruneOldToolOutputs(
    session: AgentSession,
    threshold: number,
    tools: readonly ToolDefinition[],
    options: { protectTokens?: number; minSavingsTokens?: number } = {},
  ): boolean {
    const protectTokens = options.protectTokens ?? PRUNE_PROTECT_TOKENS;
    const minSavings = options.minSavingsTokens ?? PRUNE_MIN_SAVING_TOKENS;
    const tokenScale = Math.max(1, session.tokenEstimateRatio ?? 1);
    const protectedSkillCallIds = new Set<string>();
    for (const message of session.messages) {
      if (message.role !== "assistant" || message.tool_calls === undefined) continue;
      for (const toolCall of message.tool_calls) {
        if (toolCall.function.name === "skill") protectedSkillCallIds.add(toolCall.id);
      }
    }
    const candidates: Array<{ index: number; message: WireMessage }> = [];
    let protectedTokens = 0;
    for (let index = session.messages.length - 1; index >= 0; index--) {
      const message = session.messages[index]!;
      if (message.role !== "tool") continue;
      if (
        message.tool_call_id !== undefined &&
        protectedSkillCallIds.has(message.tool_call_id)
      ) {
        continue;
      }
      const content = wireContentText(message.content);
      const tokens = Math.ceil(estimateTokens(content) * tokenScale);
      if (protectedTokens < protectTokens) {
        protectedTokens += tokens;
        continue;
      }
      candidates.push({ index, message });
    }
    // Pruning newest eligible outputs first keeps the longest unchanged prefix for prompt caching.
    let changed = false;
    let estimate = this.rt.context.currentContextTokens(session, tools);
    let usingProviderEstimate = this.rt.context.hasValidProviderMeasurement(session, tools);
    let localEstimate = usingProviderEstimate ? this.rt.context.estimatedContextTokens(session, tools) : estimate;
    for (const candidate of candidates) {
      if (estimate <= threshold) break;
      const message = candidate.message;
      const content = wireContentText(message.content);
      if (isPrunedToolOutput(content)) {
        continue;
      }
      const tokens = Math.ceil(estimateTokens(content) * tokenScale);
      const placeholder = `[Earlier tool output omitted to fit context. Original length: ${content.length} chars (~${tokens} tokens). Re-read the file or re-run the command before relying on exact details from it.]`;
      const saving = tokens - Math.ceil(estimateTokens(placeholder) * tokenScale);
      if (saving < minSavings) continue;
      this.rt.context.appendArchivedMessages(session, [message]);
      const { loadedInstructionPaths: _loadedInstructionPaths, discoveredSkillPaths: _discoveredSkillPaths, skillOutputLength: _skillOutputLength, ...prunedMessage } = message;
      session.messages[candidate.index] = { ...prunedMessage, content: placeholder };
      this.rt.context.clearProviderMeasurement(session);
      localEstimate = Math.max(0, localEstimate - saving);
      estimate = usingProviderEstimate
        ? localEstimate
        : Math.max(0, estimate - saving);
      usingProviderEstimate = false;
      changed = true;
    }
    if (changed) this.resetPrecompute(session, true);
    return changed;
  }

  pruneOlderImages(
    session: AgentSession,
    targetBytes: number,
    tools: readonly ToolDefinition[],
    options: {
      protectLatestImageMessages?: number;
      minMessageIndex?: number;
      requestConfig?: HarnessConfig;
      respectChaining?: boolean;
      inlineBytes?: number;
      includeUserImages?: boolean;
    } = {},
  ): { changed: boolean; prunedImageCount: number; savedBytes: number } {
    const startIndex = Math.max(0, options.minMessageIndex ?? 0);
    const imageMessageIndices: number[] = [];
    for (let index = startIndex; index < session.messages.length; index++) {
      const message = session.messages[index]!;
      if (
        message.role === "user" &&
        (options.includeUserImages === true || message.origin === "tool") &&
        Array.isArray(message.content) &&
        message.content.some((part) => part.type === "image")
      ) {
        imageMessageIndices.push(index);
      }
    }
    const protectCount = Math.max(0, options.protectLatestImageMessages ?? 1);
    const eligibleCount = Math.max(0, imageMessageIndices.length - protectCount);
    if (eligibleCount === 0) return { changed: false, prunedImageCount: 0, savedBytes: 0 };

    let currentBytes = options.inlineBytes ?? this.rt.context.estimatedRequestBytes(session, tools, undefined, {
      ...(options.requestConfig === undefined ? {} : { requestConfig: options.requestConfig }),
      ...(options.respectChaining === undefined ? {} : { respectChaining: options.respectChaining }),
    });
    if (currentBytes <= targetBytes) return { changed: false, prunedImageCount: 0, savedBytes: 0 };

    let changed = false;
    let prunedImageCount = 0;
    let savedBytes = 0;
    for (let i = 0; i < eligibleCount && currentBytes > targetBytes; i++) {
      const index = imageMessageIndices[i]!;
      const message = session.messages[index]!;
      if (!Array.isArray(message.content)) continue;
      let removedInMessage = 0;
      const nextParts: WireContentPart[] = message.content.map((part) => {
        if (part.type !== "image") return part;
        removedInMessage += 1;
        return { type: "text", text: DROPPED_IMAGE_HISTORY_NOTICE };
      });
      if (removedInMessage === 0) continue;
      const prunedMessage: WireMessage = { ...message, content: nextParts };
      const beforeBytes = options.inlineBytes === undefined ? estimateMessageBytes(message) : inlineImageBytes(message);
      const afterBytes = options.inlineBytes === undefined ? estimateMessageBytes(prunedMessage) : 0;
      const saving = Math.max(0, beforeBytes - afterBytes);
      if (saving === 0) continue;
      this.rt.context.appendArchivedMessages(session, [message]);
      session.messages[index] = prunedMessage;
      currentBytes = Math.max(0, currentBytes - saving);
      savedBytes += saving;
      prunedImageCount += removedInMessage;
      changed = true;
    }
    if (changed) {
      this.rt.context.clearProviderMeasurement(session, { preserveResponseChain: startIndex > 0 });
      this.resetPrecompute(session, true);
    }
    return { changed, prunedImageCount, savedBytes };
  }

  async recompressImagesForPayloadLimit(
    session: AgentSession,
    targetBytes: number,
    tools: readonly ToolDefinition[],
    signal?: AbortSignal,
    options: {
      minMessageIndex?: number;
      requestConfig?: HarnessConfig;
      respectChaining?: boolean;
    } = {},
  ): Promise<{ changed: boolean; recompressedCount: number; savedBytes: number }> {
    const startIndex = Math.max(0, options.minMessageIndex ?? 0);
    const imageLocations: Array<{ messageIndex: number; partIndex: number; base64Len: number }> = [];
    for (let messageIndex = startIndex; messageIndex < session.messages.length; messageIndex++) {
      const message = session.messages[messageIndex]!;
      if (!Array.isArray(message.content)) continue;
      for (let partIndex = 0; partIndex < message.content.length; partIndex++) {
        const part = message.content[partIndex]!;
        if (part.type === "image") {
          imageLocations.push({ messageIndex, partIndex, base64Len: part.data.length });
        }
      }
    }
    if (imageLocations.length === 0) {
      return { changed: false, recompressedCount: 0, savedBytes: 0 };
    }
    const currentBytes = this.rt.context.estimatedRequestBytes(session, tools, undefined, {
      ...(options.requestConfig === undefined ? {} : { requestConfig: options.requestConfig }),
      ...(options.respectChaining === undefined ? {} : { respectChaining: options.respectChaining }),
    });
    if (currentBytes <= targetBytes) {
      return { changed: false, recompressedCount: 0, savedBytes: 0 };
    }
    const totalImageBase64Bytes = imageLocations.reduce((sum, item) => sum + item.base64Len, 0);
    const nonImageBytes = Math.max(0, currentBytes - totalImageBase64Bytes);
    const availableBase64Budget = Math.max(0, targetBytes - nonImageBytes);
    // Base64 expands raw bytes by 4/3, so convert base64 budget back to raw bytes per image.
    const perImageRawBudget = Math.max(
      1,
      Math.floor(((availableBase64Budget / imageLocations.length) * 3) / 4),
    );

    let changed = false;
    let recompressedCount = 0;
    let savedBytes = 0;
    const byMessage = new Map<number, number[]>();
    for (const loc of imageLocations) {
      const list = byMessage.get(loc.messageIndex) ?? [];
      list.push(loc.partIndex);
      byMessage.set(loc.messageIndex, list);
    }

    for (const [messageIndex, partIndices] of byMessage) {
      const message = session.messages[messageIndex]!;
      if (!Array.isArray(message.content)) continue;
      const nextParts: WireContentPart[] = [];
      let messageChanged = false;
      const partIndexSet = new Set(partIndices);
      for (let partIndex = 0; partIndex < message.content.length; partIndex++) {
        const part = message.content[partIndex]!;
        if (part.type !== "image" || !partIndexSet.has(partIndex)) {
          nextParts.push(part);
          continue;
        }
        const currentRawBytes = Math.floor((part.data.length * 3) / 4);
        const compressed = await compressImageBase64Async(part.data, part.mimeType, {
          maxOutputBytes: Math.max(1, Math.min(perImageRawBudget, Math.floor(currentRawBytes * 0.65))),
          quality: 68,
          smallPngKeepBytes: 0,
          signal,
        });
        if (compressed.data.length < part.data.length) {
          nextParts.push({
            type: "image",
            mimeType: compressed.mimeType,
            data: compressed.data,
          });
          if (compressed.note !== undefined) {
            nextParts.push({ type: "text", text: compressed.note });
          }
          messageChanged = true;
          recompressedCount += 1;
        } else {
          nextParts.push(part);
        }
      }
      if (!messageChanged) continue;
      const nextMessage: WireMessage = { ...message, content: nextParts };
      const beforeBytes = estimateMessageBytes(message);
      const afterBytes = estimateMessageBytes(nextMessage);
      const saving = Math.max(0, beforeBytes - afterBytes);
      if (saving === 0) continue;
      this.rt.context.appendArchivedMessages(session, [message]);
      session.messages[messageIndex] = nextMessage;
      savedBytes += saving;
      changed = true;
    }

    if (changed) {
      this.rt.context.clearProviderMeasurement(session, { preserveResponseChain: startIndex > 0 });
      this.resetPrecompute(session, true);
    }
    return { changed, recompressedCount, savedBytes };
  }

  pruneOldestUserImageMessageForPayloadLimit(
    session: AgentSession,
    targetBytes: number,
    tools: readonly ToolDefinition[],
    options: {
      minMessageIndex?: number;
      requestConfig?: HarnessConfig;
      respectChaining?: boolean;
    } = {},
  ): boolean {
    const startIndex = Math.max(0, options.minMessageIndex ?? 0);
    const index = session.messages.findIndex((message, index) =>
      index >= startIndex &&
      message.role === "user" &&
      message.origin !== "tool" &&
      Array.isArray(message.content) &&
      message.content.some((part) => part.type === "image"),
    );
    if (index === -1) return false;

    const currentBytes = this.rt.context.estimatedRequestBytes(session, tools, undefined, {
      ...(options.requestConfig === undefined ? {} : { requestConfig: options.requestConfig }),
      ...(options.respectChaining === undefined ? {} : { respectChaining: options.respectChaining }),
    });
    if (currentBytes <= targetBytes) return false;

    const message = session.messages[index]!;
    if (!Array.isArray(message.content)) return false;
    const content: WireContentPart[] = message.content.map((part) =>
      part.type === "image" ? { type: "text", text: DROPPED_IMAGE_HISTORY_NOTICE } : part,
    );
    this.rt.context.appendArchivedMessages(session, [message]);
    session.messages[index] = { ...message, content };
    this.rt.context.clearProviderMeasurement(session, { preserveResponseChain: startIndex > 0 });
    this.resetPrecompute(session, true);
    return true;
  }

  pruneToolAttachmentsByBytes(
    session: AgentSession,
    targetBytes: number,
    tools: readonly ToolDefinition[],
    options: {
      minMessageIndex?: number;
      requestConfig?: HarnessConfig;
      respectChaining?: boolean;
      force?: boolean;
    } = {},
  ): { changed: boolean; prunedCount: number; savedBytes: number } {
    const startIndex = Math.max(0, options.minMessageIndex ?? 0);
    const attachmentMessageIndices: number[] = [];
    for (let index = startIndex; index < session.messages.length; index++) {
      const message = session.messages[index]!;
      if (
        message.role === "user" &&
        message.origin === "tool" &&
        Array.isArray(message.content) &&
        message.content.some((part) => part.type === "file" || part.type === "audio")
      ) {
        attachmentMessageIndices.push(index);
      }
    }
    if (attachmentMessageIndices.length === 0) return { changed: false, prunedCount: 0, savedBytes: 0 };

    let currentBytes = this.rt.context.estimatedRequestBytes(session, tools, undefined, {
      ...(options.requestConfig === undefined ? {} : { requestConfig: options.requestConfig }),
      ...(options.respectChaining === undefined ? {} : { respectChaining: options.respectChaining }),
    });
    const force = options.force === true;
    if (!force && currentBytes <= targetBytes) return { changed: false, prunedCount: 0, savedBytes: 0 };

    let changed = false;
    let prunedCount = 0;
    let savedBytes = 0;
    for (let i = 0; i < attachmentMessageIndices.length && (currentBytes > targetBytes || (force && !changed)); i++) {
      const index = attachmentMessageIndices[i]!;
      const message = session.messages[index]!;
      if (!Array.isArray(message.content)) continue;
      let removedInMessage = 0;
      const nextParts: WireContentPart[] = message.content.map((part) => {
        if (part.type !== "file" && part.type !== "audio") return part;
        removedInMessage += 1;
        const label = part.type === "file" ? `file "${part.filename}" (${part.mimeType})` : `audio (${part.mimeType})`;
        return {
          type: "text",
          text: `[Earlier tool attachment omitted to fit request size limit: ${label}. Re-read or re-fetch if needed.]`,
        };
      });
      if (removedInMessage === 0) continue;
      const prunedMessage: WireMessage = { ...message, content: nextParts };
      const saving = Math.max(0, estimateMessageBytes(message) - estimateMessageBytes(prunedMessage));
      if (!force && saving === 0) continue;
      this.rt.context.appendArchivedMessages(session, [message]);
      session.messages[index] = prunedMessage;
      currentBytes = Math.max(0, currentBytes - saving);
      savedBytes += saving;
      prunedCount += removedInMessage;
      changed = true;
    }
    if (changed) {
      this.rt.context.clearProviderMeasurement(session, { preserveResponseChain: startIndex > 0 });
      this.resetPrecompute(session, true);
    }
    return { changed, prunedCount, savedBytes };
  }

  pruneOldToolOutputsByBytes(
    session: AgentSession,
    targetBytes: number,
    tools: readonly ToolDefinition[],
    options: {
      protectLatestToolMessages?: number;
      minSavingsBytes?: number;
      minMessageIndex?: number;
      requestConfig?: HarnessConfig;
      respectChaining?: boolean;
    } = {},
  ): { changed: boolean; prunedCount: number; savedBytes: number } {
    const startIndex = Math.max(0, options.minMessageIndex ?? 0);
    const protectedSkillCallIds = new Set<string>();
    for (const message of session.messages) {
      if (message.role !== "assistant" || message.tool_calls === undefined) continue;
      for (const toolCall of message.tool_calls) {
        if (toolCall.function.name === "skill") protectedSkillCallIds.add(toolCall.id);
      }
    }
    const lastAssistantIndex = session.messages.findLastIndex(
      (message) => message.role === "assistant",
    );
    const lastAssistantWithCallsIndex = session.messages.findLastIndex(
      (message) => message.role === "assistant" && (message.tool_calls?.length ?? 0) > 0,
    );
    const hasPendingToolBatch =
      lastAssistantWithCallsIndex >= 0 && lastAssistantIndex === lastAssistantWithCallsIndex;
    const protectLatest = options.protectLatestToolMessages;
    const candidates: Array<{ index: number; message: WireMessage; bytes: number }> = [];
    for (let index = startIndex; index < session.messages.length; index++) {
      const message = session.messages[index]!;
      if (message.role !== "tool") continue;
      // Protect all tool outputs belonging to the latest unseen parallel tool batch by default.
      if (protectLatest === undefined && hasPendingToolBatch && index > lastAssistantWithCallsIndex) {
        continue;
      }
      if (message.tool_call_id !== undefined && protectedSkillCallIds.has(message.tool_call_id)) {
        continue;
      }
      const content = wireContentText(message.content);
      if (isPrunedToolOutput(content)) continue;
      candidates.push({ index, message, bytes: Buffer.byteLength(content, "utf8") });
    }
    const eligible =
      protectLatest === undefined
        ? candidates
        : candidates.slice(0, Math.max(0, candidates.length - Math.max(0, protectLatest)));
    if (eligible.length === 0) return { changed: false, prunedCount: 0, savedBytes: 0 };

    let currentBytes = this.rt.context.estimatedRequestBytes(session, tools, undefined, {
      ...(options.requestConfig === undefined ? {} : { requestConfig: options.requestConfig }),
      ...(options.respectChaining === undefined ? {} : { respectChaining: options.respectChaining }),
    });
    if (currentBytes <= targetBytes) return { changed: false, prunedCount: 0, savedBytes: 0 };

    // Prune largest eligible tool outputs first to free bytes while disturbing as few messages as possible.
    eligible.sort((left, right) => right.bytes - left.bytes);
    const minSavingsBytes = Math.max(1, options.minSavingsBytes ?? 512);
    const tokenScale = Math.max(1, session.tokenEstimateRatio ?? 1);
    let changed = false;
    let prunedCount = 0;
    let savedBytes = 0;
    for (const candidate of eligible) {
      if (currentBytes <= targetBytes) break;
      const content = wireContentText(candidate.message.content);
      const tokens = Math.ceil(estimateTokens(content) * tokenScale);
      const placeholder = `[Earlier tool output omitted to fit context. Original length: ${content.length} chars (~${tokens} tokens). Re-read the file or re-run the command before relying on exact details from it.]`;
      const saving = candidate.bytes - Buffer.byteLength(placeholder, "utf8");
      if (saving < minSavingsBytes) continue;
      this.rt.context.appendArchivedMessages(session, [candidate.message]);
      const {
        loadedInstructionPaths: _loadedInstructionPaths,
        discoveredSkillPaths: _discoveredSkillPaths,
        skillOutputLength: _skillOutputLength,
        ...prunedMessage
      } = candidate.message;
      session.messages[candidate.index] = { ...prunedMessage, content: placeholder };
      currentBytes = Math.max(0, currentBytes - saving);
      savedBytes += saving;
      prunedCount += 1;
      changed = true;
    }
    if (changed) {
      this.rt.context.clearProviderMeasurement(session, { preserveResponseChain: startIndex > 0 });
      this.resetPrecompute(session, true);
    }
    return { changed, prunedCount, savedBytes };
  }

  olderCompletedTurns(
    session: AgentSession,
    keepRecentTokens: number,
  ): { older: WireMessage[]; recent: WireMessage[]; lastUserIndex: number } {
    const lastUserIndex = session.messages.findLastIndex(
      (message) => message.role === "user" && message.origin !== "tool",
    );
    if (lastUserIndex <= 0) return { older: [], recent: [], lastUserIndex };
    const completed = session.messages.slice(0, lastUserIndex);
    const tokenScale = Math.max(1, session.tokenEstimateRatio ?? 1);
    const { older, recent } = splitCompletedHistory(completed, keepRecentTokens, tokenScale);
    return { older, recent, lastUserIndex };
  }

  resetPrecompute(session: AgentSession, abortInFlight: boolean): void {
    session.precomputedCompaction = undefined;
    const inflight = session.precomputeInFlight;
    if (inflight !== undefined) {
      session.precomputeInFlight = undefined;
      if (abortInFlight) inflight.controller.abort();
    }
  }

  cancelPrecompute(session: AgentSession): void {
    const inflight = session.precomputeInFlight;
    if (inflight !== undefined && inflight.waiters === 0) {
      session.precomputeInFlight = undefined;
      inflight.controller.abort();
    }
  }

  cancelBackgroundWork(session: AgentSession): void {
    session.backgroundWorkCancelled = true;
    session.autoWakeController?.abort();
    session.autoWakeController = undefined;
    session.pendingSubagentWakeMessages = undefined;
    this.resetPrecompute(session, true);
    session.shellJobs?.closeAll();
    for (const entry of session.subagents?.values() ?? []) {
      if (entry.status === "running") {
        entry.cancelRequested = true;
        entry.status = "cancelled";
        entry.stopReason = "cancelled";
        entry.finishedAt = new Date().toISOString();
        entry.controller?.abort();
        entry.controller = undefined;
        this.rt.subagentState.rejectPendingReply(entry, new Error("Subagent was cancelled."));
        session.activeSubagents?.delete(entry.session);
        void this.rt.subagentState.persistSubagentState(session, entry);
        this.rt.subagentState.resolveSubagentWaiters(entry);
      }
      this.cancelBackgroundWork(entry.session);
    }
    void this.rt.checkpoints.deleteUndoneSubagents(session).catch(() => {});
  }
}
