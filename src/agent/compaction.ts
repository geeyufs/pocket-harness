import { abortError, throwIfAborted } from "../abort.js";
import { STARTUP_CATALOG_GRACE_MS, type CatalogModel } from "../catalog.js";
import { resolveCompactionCandidates, resolveCompactionEffort, supportedEffortsForModel } from "../compaction.js";
import type { HarnessConfig } from "../config.js";
import { COMPACTION_SYSTEM_PROMPT, PRUNE_MIN_SAVING_TOKENS, PRUNE_PROTECT_TOKENS, buildCompactionUserMessage, collectGroundingFacts, estimateMessageBytes, estimateMessageTokens, estimateRequestTokens, estimateTokens, resolveSummaryMaxTokens, selectCompactionTranscript, splitCompletedHistory, wireContentText } from "../context.js";
import { compressImageBase64Async } from "../imageCompress.js";
import { LlmError, extractMaxOutputLimit, formatModelUsageLog, isContextOverflowError, isModelUnavailableError, isOutputLimitError, sentRequestModel, streamChatCompletion } from "../llm.js";
import {
  classifyReadFileInstructionCall,
  redactInstructionReadOutput,
  type InstructionReadCallInfo,
} from "../instructions.js";
import { writeTokenLog } from "../debugLog.js";
import { truncateMiddle } from "../tools.js";
import type { AgentHost, StopReason, ToolDefinition, WireContent, WireContentPart, WireMessage } from "../types.js";
import { beginCompactionTransaction, emitModelUsage, errorMessage, newId } from "./helpers.js";
import { DROPPED_IMAGE_HISTORY_NOTICE } from "./oversizedImages.js";
import { type AgentSession, type AutomaticCompactionAttempt, HarnessError, isCompactionSizeFailure, isPrunedToolOutput, MAX_ACTIVE_COMPACTION_OUTPUT_TOKENS, MAX_AUTOMATIC_COMPACTION_FAILURES, MAX_COMPACTION_OUTPUT_RETRIES, MediaCompactionError, MIN_COMPACTION_OUTPUT_TOKENS } from "./types.js";
import type { AgentRuntime } from "./runtime.js";

export class CompactionManager {
  constructor(private readonly rt: AgentRuntime) {}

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
    } = {},
  ): Promise<string> {
    const silent = options.silent === true;
    const priorSummary = Object.hasOwn(options, "historySummary")
      ? options.historySummary
      : session.historySummary;
    const compactionId = newId("compact");
    const policy = this.rt.context.compactionSettings(session);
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
    const attachments = messagesToCompact.flatMap((message) =>
      Array.isArray(message.content)
        ? message.content.filter((part): part is Extract<WireContentPart, { type: "audio" | "file" }> => part.type === "audio" || part.type === "file")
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
      // A current-turn batch can need substantial reasoning even when the raw tail is short.
      const activeSummaryCap = Math.max(1, Math.min(MAX_ACTIVE_COMPACTION_OUTPUT_TOKENS, Math.floor(policy.windowSize / 6)));
      const summaryMaxTokens = activeRequest === undefined ? policy.summaryMaxTokens :
        resolveSummaryMaxTokens(policy.windowSize, activeSummaryCap * 2, sessionCfg.summaryMaxTokens);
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
        const candidateWindowSize =
          catalogModel?.contextLength !== undefined && catalogModel.contextLength > 0
            ? catalogModel.contextLength
            : policy.windowSize;
        const candidateMaxOutput =
          catalogModel?.maxOutputTokens ??
          (candidate === session.model ? session.maxOutputTokens : undefined);
        const learnedOutputCap =
          session.compactionOutputCap?.model === candidate
            ? session.compactionOutputCap.tokens
            : Number.POSITIVE_INFINITY;
        let outputLimit = Math.max(
          1,
          Math.floor(
            Math.min(
              summaryMaxTokens,
              requestConfig.maxTokens ?? summaryMaxTokens,
              candidateMaxOutput ?? Number.POSITIVE_INFINITY,
              Math.max(64, candidateWindowSize - 256),
              learnedOutputCap,
            ),
          ),
        );
        let adjustedOutputLimit = false;
        let rollingSummary = priorSummary;
        for (const [passIndex, attachment] of passes.entries()) {
          let attempt = 0;
          let transcriptTokenLimit: number | undefined;
          let transcriptOverflow: unknown;
          while (true) {
            const transcript = selectCompactionTranscript(
              transcriptMessages,
              rollingSummary,
              instructions,
              candidateWindowSize,
              outputLimit,
              transcriptTokenLimit,
            );
            host.debug?.(
              `Compacting ${messagesToCompact.length} message(s) with model "${candidate}", effort "${effort}", transcript level "${transcript.level}", and summary budget ${outputLimit} tokens.`,
            );
            let attemptSummary = "";
            try {
              if (activeRequest !== undefined && transcript.level !== "full") {
                throw new LlmError("The current-turn batch does not fit without losing source text.", {
                  code: "compaction_transcript_unavailable",
                });
              }
              if (attachments.length > 0 && attachment === undefined && transcript.level === "omitted") {
                throw new LlmError("The conversation is too large to summarize safely with this model.", {
                  code: "compaction_transcript_unavailable",
                });
              }
              if (attachments.length === 0 && transcript.level === "omitted" && transcriptOverflow !== undefined) {
                throw transcriptOverflow;
              }
              const compactionConfig: HarnessConfig = {
                ...requestConfig,
                model: candidate,
                reasoningEffort: effort,
                requestSupportsImages: catalogModel?.supportsImages,
                requestSupportedEfforts: catalogModel?.supportedEfforts,
                maxTokens: outputLimit,
                sendPromptCacheKey: false,
              };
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
              const result = await streamChatCompletion(
                compactionConfig,
                [
                  { role: "system", content: COMPACTION_SYSTEM_PROMPT },
                  {
                    role: "user",
                    content: summaryContent,
                  },
                ],
                [],
                signal,
                async (delta) => {
                  if (delta.type !== "text") return;
                  attemptSummary += delta.text;
                  if (!silent && attachments.length === 0) {
                    await host.emit({
                      type: "compaction_summary_delta",
                      compactionId,
                      text: delta.text,
                    });
                  }
                },
              );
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
              rollingSummary = summary;
              break;
            } catch (error) {
              if (signal.aborted) throw error;
              if ((attachments.length > 0 || options.retryShorterTranscript === true) &&
                  isContextOverflowError(error) && transcript.level !== "omitted") {
                transcriptOverflow = error;
                transcriptTokenLimit = Math.max(0, estimateTokens(transcript.text) - 1);
                host.debug?.(`Compaction exceeded the context limit; retrying with a shorter transcript.`);
                continue;
              }
              if (attempt < MAX_COMPACTION_OUTPUT_RETRIES && isOutputLimitError(error)) {
                const namedLimit = extractMaxOutputLimit(error);
                const halved = Math.floor(outputLimit / 2);
                const nextLimit = Math.min(halved, namedLimit ?? halved);
                if (
                  Number.isFinite(nextLimit) &&
                  nextLimit >= MIN_COMPACTION_OUTPUT_TOKENS &&
                  nextLimit < outputLimit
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
              if (isModelUnavailableError(error) || (attachments.length > 0 && error instanceof LlmError) ||
                  (activeRequest !== undefined && error instanceof LlmError && error.code === "compaction_transcript_unavailable")) {
                lastError = error;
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
          if (attachments.length > 0) {
            await host.emit({ type: "compaction_summary_delta", compactionId, text: rollingSummary });
            throwIfAborted(signal);
          }
          await host.emit({ type: "compaction_completed", compactionId, summary: rollingSummary });
          throwIfAborted(signal);
        }
        if (adjustedOutputLimit) {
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
    const policy = this.rt.context.compactionSettings(session);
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
      const split = splitCompletedHistory(session.messages, policy.keepRecentTokens);
      const toSummarize = split.older.length > 0 ? split.older : [...session.messages];
      const kept = split.older.length > 0 ? split.recent : [];
      const summary = await this.runCompaction(
        session,
        toSummarize,
        transaction.host,
        signal,
        requestConfig,
        instructions,
        { retryShorterTranscript: true },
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
    let usingProviderEstimate =
      session.providerPromptTokens !== undefined &&
      session.providerPromptMessageCount !== undefined &&
      session.providerPromptMessageCount <= session.messages.length;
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

  pruneOldToolImages(
    session: AgentSession,
    targetBytes: number,
    tools: readonly ToolDefinition[],
    options: {
      protectLatestToolImageMessages?: number;
      minMessageIndex?: number;
      requestConfig?: HarnessConfig;
      respectChaining?: boolean;
    } = {},
  ): { changed: boolean; prunedImageCount: number; savedBytes: number } {
    const startIndex = Math.max(0, options.minMessageIndex ?? 0);
    const imageMessageIndices: number[] = [];
    for (let index = startIndex; index < session.messages.length; index++) {
      const message = session.messages[index]!;
      if (
        message.role === "user" &&
        message.origin === "tool" &&
        Array.isArray(message.content) &&
        message.content.some((part) => part.type === "image")
      ) {
        imageMessageIndices.push(index);
      }
    }
    const protectCount = Math.max(0, options.protectLatestToolImageMessages ?? 1);
    const eligibleCount = Math.max(0, imageMessageIndices.length - protectCount);
    if (eligibleCount === 0) return { changed: false, prunedImageCount: 0, savedBytes: 0 };

    let currentBytes = this.rt.context.estimatedRequestBytes(session, tools, undefined, {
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
      const beforeBytes = estimateMessageBytes(message);
      const afterBytes = estimateMessageBytes(prunedMessage);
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
    const { older, recent } = splitCompletedHistory(completed, keepRecentTokens);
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
    this.resetPrecompute(session, true);
    session.shellJobs?.closeAll();
    for (const entry of session.subagents?.values() ?? []) {
      if (entry.status === "running" || entry.runPromise !== undefined) {
        entry.cancelRequested = true;
        entry.status = "cancelled";
        entry.stopReason = "cancelled";
        entry.finishedAt = new Date().toISOString();
        entry.controller?.abort();
        entry.controller = undefined;
        session.activeSubagents?.delete(entry.session);
        void this.rt.subagentState.persistSubagentState(session, entry);
        this.rt.subagentState.resolveSubagentWaiters(entry);
      }
      this.cancelBackgroundWork(entry.session);
    }
    void this.rt.checkpoints.deleteUndoneSubagents(session).catch(() => {});
  }
}
