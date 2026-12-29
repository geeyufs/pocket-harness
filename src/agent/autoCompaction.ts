import { abortError, isAbortError, throwIfAborted } from "../abort.js";
import { STARTUP_CATALOG_GRACE_MS, modelInputLimit, modelTotalContextWindow, type CatalogModel } from "../catalog.js";
import { resolveCompactionCandidates } from "../compaction.js";
import { shouldUseResponsesChaining, type HarnessConfig } from "../config.js";
import { COMPACTION_SYSTEM_PROMPT, MIN_LEARNED_REQUEST_BYTES, PRUNE_HEADROOM_MIN_TOKENS, PRUNE_HEADROOM_SHARE, PRUNE_MIN_SAVING_TOKENS, PRUNE_PROTECT_TOKENS, REQUEST_BYTES_HYSTERESIS_RATIO, SUMMARY_LENGTH_TOLERANCE, collectGroundingFacts, effectiveInputBudget, estimateMessageTokens, estimateTokens, resolvePrecomputeTrigger, wireContentText, type CompactionTrigger } from "../context.js";
import { effectiveRequestMaxOutputTokens, sentRequestModel } from "../llm.js";
import { modelSupportsImages } from "../providerProfile.js";
import type { AgentHost, ToolDefinition, WireMessage } from "../types.js";
import { beginCompactionTransaction, errorMessage, newId } from "./helpers.js";
import { ACTIVE_TURN_COMPACTION_INSTRUCTIONS, type AgentSession, type AutomaticCompactionAttempt, isCompactionSizeFailure, MAX_AUTOMATIC_COMPACTION_FAILURES, MediaCompactionError, MIN_ACTIVE_COMPACTION_BATCH_TOKENS, type PrecomputeInFlight } from "./types.js";
import type { AgentRuntime } from "./runtime.js";

export class AutoCompactionManager {
  constructor(private readonly rt: AgentRuntime) {}

  precomputeMatches(
    session: AgentSession,
    messages: readonly WireMessage[],
    historySummary: string | undefined,
    requiredOlder?: readonly WireMessage[],
  ): boolean {
    if (session.historySummary !== historySummary) return false;
    if (messages.length === 0 || session.messages.length < messages.length) return false;
    if (requiredOlder !== undefined && requiredOlder.length !== messages.length) return false;
    // Messages are replaced, never edited in place, so comparing the objects is enough.
    for (let index = 0; index < messages.length; index++) {
      if (session.messages[index] !== messages[index]) return false;
      if (requiredOlder !== undefined && requiredOlder[index] !== messages[index]) return false;
    }
    return true;
  }

  automaticCompactionAttempt(session: AgentSession, older: readonly WireMessage[]): AutomaticCompactionAttempt {
    const attempts = (session.automaticCompactionAttempts ??= new Map());
    const historySummary = session.historySummary;
    const config = this.rt.context.configForSession(session);
    const existing = attempts.get(older.length);
    if (existing !== undefined && existing.config === config && existing.model === session.model &&
        existing.effort === session.reasoningEffort &&
        this.precomputeMatches(session, existing.messages, existing.historySummary, older)) {
      return existing;
    }
    const attempt: AutomaticCompactionAttempt = {
      messages: older,
      historySummary,
      model: session.model,
      effort: session.reasoningEffort,
      config,
      failures: 0,
    };
    attempts.set(older.length, attempt);
    // Overflow recovery can try both the normal prefix and all completed turns.
    if (attempts.size > 2) attempts.delete(attempts.keys().next().value!);
    return attempt;
  }

  awaitPrecompute(
    session: AgentSession,
    inflight: PrecomputeInFlight,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    if (signal.aborted) {
      if (inflight.waiters === 0 && session.precomputeInFlight === inflight) {
        session.precomputeInFlight = undefined;
        inflight.controller.abort();
      }
      return Promise.reject(abortError());
    }
    inflight.waiters += 1;
    return new Promise<string | undefined>((resolve, reject) => {
      let settled = false;
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        signal.removeEventListener("abort", onAbort);
        inflight.waiters = Math.max(0, inflight.waiters - 1);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (inflight.waiters === 0 && session.precomputeInFlight === inflight) {
          session.precomputeInFlight = undefined;
          inflight.controller.abort();
        }
        reject(abortError());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      inflight.promise.then(
        (summary) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(summary);
        },
        () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(undefined);
        },
      );
    });
  }

  maybeSchedulePrecompute(
    session: AgentSession,
    host: AgentHost,
    requestConfig: HarnessConfig,
    tools: readonly ToolDefinition[],
  ): void {
    const sessionCfg = this.rt.context.configForSession(session);
    if (sessionCfg.autoCompact === false) return;
    if (sessionCfg.precomputeCompaction === false) return;
    if (session.deleted === true) return;
    const policy = this.rt.context.compactionSettings(session, { tools, includeActivePrompt: true });
    const estimate = this.rt.context.currentContextTokens(session, tools);
    if (estimate > policy.threshold) return;
    if (estimate < resolvePrecomputeTrigger(policy.windowSize, policy.threshold)) return;
    const { older } = this.rt.compaction.olderCompletedTurns(session, policy.compactionKeepRecentTokens);
    if (older.length === 0) return;
    const historySummary = session.historySummary;
    const cached = session.precomputedCompaction;
    if (
      cached !== undefined &&
      this.precomputeMatches(session, cached.messages, cached.historySummary, older)
    ) {
      return;
    }
    const inflight = session.precomputeInFlight;
    if (
      inflight !== undefined &&
      this.precomputeMatches(session, inflight.messages, inflight.historySummary, older)
    ) {
      return;
    }
    const attempt = this.automaticCompactionAttempt(session, older);
    if (attempt.failures >= MAX_AUTOMATIC_COMPACTION_FAILURES) return;
    this.rt.compaction.resetPrecompute(session, true);
    const controller = new AbortController();
    const snapshot = [...older];
    const state: PrecomputeInFlight = {
      messages: snapshot,
      historySummary,
      controller,
      promise: Promise.resolve(undefined),
      waiters: 0,
    };
    session.precomputeInFlight = state;
    state.promise = (async (): Promise<string | undefined> => {
      try {
        const summary = await this.rt.runCompaction(
          session,
          snapshot,
          host,
          controller.signal,
          requestConfig,
          undefined,
          { silent: true, historySummary, automaticAttempt: attempt, includeActivePrompt: true, tools },
        );
        if (session.precomputeInFlight === state && session.deleted !== true && !controller.signal.aborted) {
          session.precomputedCompaction = {
            messages: snapshot,
            historySummary,
            summary,
          };
          host.debug?.("Compaction summary precomputed in the background.");
        }
        return summary;
      } catch (error) {
        if (!controller.signal.aborted && !isAbortError(error)) {
          host.debug?.(`Background compaction precompute failed: ${errorMessage(error)}`);
        }
        return undefined;
      } finally {
        if (session.precomputeInFlight === state) session.precomputeInFlight = undefined;
      }
    })();
  }

  async compactOlderCompletedTurns(
    session: AgentSession,
    keepRecentTokens: number,
    host: AgentHost,
    signal: AbortSignal,
    requestConfig: HarnessConfig,
    trigger: CompactionTrigger = "auto",
    tools?: readonly ToolDefinition[],
    emittedBudgetWarning?: string,
  ): Promise<boolean> {
    const { older, recent, lastUserIndex } = this.rt.compaction.olderCompletedTurns(session, keepRecentTokens);
    if (older.length === 0) return false;
    const policy = this.rt.context.compactionSettings(session, {
      ...(tools === undefined ? {} : { tools }),
      includeActivePrompt: true,
    });
    const maxAcceptedSummaryTokens = Math.max(1, Math.ceil(policy.summaryMaxTokens * SUMMARY_LENGTH_TOLERANCE));
    let summary: string | undefined;
    const cached = session.precomputedCompaction;
    if (
      cached !== undefined &&
      this.precomputeMatches(session, cached.messages, cached.historySummary, older) &&
      estimateTokens(cached.summary) <= maxAcceptedSummaryTokens
    ) {
      summary = cached.summary;
    } else {
      const inflight = session.precomputeInFlight;
      if (
        inflight !== undefined &&
        this.precomputeMatches(session, inflight.messages, inflight.historySummary, older)
      ) {
        const precomputed = await this.awaitPrecompute(session, inflight, signal);
        if (precomputed !== undefined && estimateTokens(precomputed) <= maxAcceptedSummaryTokens) {
          summary = precomputed;
        }
      }
    }
    if (summary === undefined) {
      const attempt = this.automaticCompactionAttempt(session, older);
      if (attempt.failures >= MAX_AUTOMATIC_COMPACTION_FAILURES) {
        // Keep media compaction fail-closed so recovery cannot prune attachment context.
        if (attempt.mediaFailure !== undefined) throw attempt.mediaFailure;
        return false;
      }
      this.rt.compaction.resetPrecompute(session, true);
      summary = await this.rt.runCompaction(session, older, host, signal, requestConfig, undefined, {
        automaticAttempt: attempt,
        includeActivePrompt: true,
        ...(emittedBudgetWarning === undefined ? {} : { emittedBudgetWarning }),
        tools,
        allowCacheReuse: trigger !== "overflow",
      });
    } else {
      this.rt.compaction.resetPrecompute(session, true);
      const compactionId = newId("compact");
      await host.emit({ type: "compaction_started", compactionId });
      throwIfAborted(signal);
      await host.emit({ type: "compaction_completed", compactionId, summary });
    }
  throwIfAborted(signal);
    session.historySummary = summary;
    this.rt.context.archiveMessages(session, older);
    const keptMessages = [...recent, ...session.messages.slice(lastUserIndex)];
    session.messages = keptMessages;
    this.rt.context.recordCompaction(session, trigger, older.length, keptMessages);
    this.rt.context.clearProviderMeasurement(session);
    return true;
  }

  async compactActiveTurn(
    session: AgentSession,
    host: AgentHost,
    signal: AbortSignal,
    requestConfig: HarnessConfig,
    trigger: "auto" | "overflow",
    tools?: readonly ToolDefinition[],
    emittedBudgetWarning?: string,
  ): Promise<boolean> {
    const messages = session.messages;
    const requestIndex = messages.findLastIndex((message) => message.role === "user" && message.origin !== "tool");
    if (requestIndex < 0) return false;
    const previousIndex = messages.findLastIndex((message) => message.activeTurnSummary === true);
    let start = Math.max(requestIndex, previousIndex) + 1;
    if (messages[start]?.role !== "assistant") return false;

    const policy = this.rt.context.compactionSettings(session, {
      ...(tools === undefined ? {} : { tools }),
      includeActivePrompt: true,
      includePreservedHistory: true,
    });
    if (policy.budgetWarning !== undefined && policy.budgetWarning !== emittedBudgetWarning) {
      host.debug?.(policy.budgetWarning);
      await host.emit({ type: "warning", message: policy.budgetWarning });
      emittedBudgetWarning = policy.budgetWarning;
    }
    const tokenScale = Math.max(1, session.tokenEstimateRatio ?? 1);
    const maxAcceptedSummaryTokens = Math.max(1, Math.ceil(policy.summaryMaxTokens * SUMMARY_LENGTH_TOLERANCE));
    const maxActiveKeepRoom = Math.max(0, policy.usableHistoryBudget - maxAcceptedSummaryTokens);
    const keepTokens = Math.min(Math.max(1_000, policy.compactionKeepRecentTokens), maxActiveKeepRoom);
    const useLiveCatalog = this.rt.catalog !== undefined && this.rt.context.isLiveConfigSession(session);
    const loadedCatalogModels: CatalogModel[] = !useLiveCatalog
      ? []
      : await this.rt.catalog!.ensureLoaded({ maxWaitMs: STARTUP_CATALOG_GRACE_MS });
    throwIfAborted(signal);
    const catalogStillLive = useLiveCatalog && this.rt.context.isLiveConfigSession(session);
    const catalogModels: CatalogModel[] = catalogStillLive ? loadedCatalogModels : [];
    const catalogLive = catalogStillLive && (this.rt.catalog?.hasLiveModels() ?? false);
    const sessionCfg = this.rt.context.configForSession(session);
    const candidates = resolveCompactionCandidates({
      activeModel: session.model,
      config: sessionCfg,
      catalogModels,
      catalogLive,
    });
    const budgetForCandidate = (candidateId: string): number => {
      const catalogModel = catalogModels.find((model) => model.id === candidateId);
      const effectiveCandidateModel = catalogModel ?? sessionCfg.modelCatalog?.[candidateId];
      const candidateInputLimit = modelInputLimit(effectiveCandidateModel);
      const effectiveWindowSize =
        candidateId === session.model && sessionCfg.contextWindow !== undefined
          ? sessionCfg.contextWindow
          : (candidateInputLimit ?? policy.windowSize);
      const effectiveTotalWindowSize =
        candidateId === session.model && sessionCfg.contextWindow !== undefined
          ? sessionCfg.contextWindow
          : (modelTotalContextWindow(effectiveCandidateModel) ??
              (candidateId === session.model ? policy.totalWindowSize : effectiveWindowSize));
      const effectiveMaxOutput =
        effectiveCandidateModel?.maxOutputTokens ??
        (candidateId === session.model ? session.maxOutputTokens : undefined);
      const outputReserve =
        this.rt.compaction.resolveOutputLimit({
          windowSize: effectiveWindowSize,
          totalWindowSize: effectiveTotalWindowSize,
          maxAcceptedSummaryTokens,
          requestMaxTokens: effectiveRequestMaxOutputTokens(requestConfig),
          candidateMaxOutput: effectiveMaxOutput,
          learnedOutputCap:
            session.compactionOutputCap?.model === candidateId
              ? session.compactionOutputCap.tokens
              : undefined,
        }) ?? maxAcceptedSummaryTokens;
      const baseOverhead =
        estimateTokens(COMPACTION_SYSTEM_PROMPT) +
        estimateTokens(ACTIVE_TURN_COMPACTION_INSTRUCTIONS) +
        Math.min(2_000, estimateTokens(wireContentText(messages[requestIndex]!.content))) +
        (previousIndex >= 0 ? estimateTokens(wireContentText(messages[previousIndex]!.content)) : 0) +
        256;
      const availableInputTokens = effectiveInputBudget(
        effectiveWindowSize,
        outputReserve,
        effectiveTotalWindowSize,
      );
      const safeTranscriptBudget = Math.max(
        MIN_ACTIVE_COMPACTION_BATCH_TOKENS,
        availableInputTokens - baseOverhead,
      );
      return Math.min(safeTranscriptBudget, policy.threshold);
    };
    const candidateIds = candidates.length > 0 ? candidates : [session.model];
    const candidateLimits = candidateIds.map((candidateId) => budgetForCandidate(candidateId));
    const limit = Math.max(...candidateLimits);
    const groundingOverheadFor = (end: number): number => {
      const facts = collectGroundingFacts(messages.slice(start, end));
      return facts.length > 0
        ? Math.ceil(facts.reduce((sum, fact) => sum + fact.length + 3, 80) / 4)
        : 0;
    };
    let remainingTokens = messages.slice(start).reduce((tokens, message) => tokens + estimateMessageTokens(message, tokenScale), 0);
    const batches: Array<{ end: number; tokens: number }> = [];
    let batchTokens = 0;
    let exchangeTokens = 0;
    let exchangeHasAttachment = false;
    for (let index = start; index < messages.length; index++) {
      const message = messages[index]!;
      const tokens = estimateMessageTokens(message, tokenScale);
      exchangeTokens += tokens;
      remainingTokens -= tokens;
      exchangeHasAttachment ||= message.role === "system" ||
        (Array.isArray(message.content) && message.content.some((part) => part.type !== "text"));
      if (messages[index + 1]?.role !== "assistant") continue;
      if (remainingTokens < keepTokens) break;

      const candidateTotal = batchTokens + exchangeTokens + groundingOverheadFor(index + 1);
      // Preserve an exchange that cannot be summarized whole. If it comes before
      // any viable batch, start looking again on the other side of it.
      if (exchangeHasAttachment || candidateTotal > limit) {
        if (batches.length > 0) break;
        start = index + 1;
        batchTokens = 0;
      } else {
        batchTokens += exchangeTokens;
        if (batchTokens >= MIN_ACTIVE_COMPACTION_BATCH_TOKENS) {
          batches.push({ end: index + 1, tokens: batchTokens + groundingOverheadFor(index + 1) });
        }
      }
      exchangeTokens = 0;
      exchangeHasAttachment = false;
    }
    if (batches.length === 0) return false;
    const attemptBatches: Array<{ end: number; tokens: number }> = [];
    const addAttemptBatch = (item: { end: number; tokens: number } | undefined): void => {
      if (item !== undefined && !attemptBatches.includes(item)) attemptBatches.push(item);
    };
    const primaryBatch = batches.findLast((item) => item.tokens <= candidateLimits[0]!);
    if (primaryBatch !== undefined) {
      addAttemptBatch(primaryBatch);
      addAttemptBatch(batches.findLast((item) => item.tokens <= primaryBatch.tokens / 2) ?? batches[0]);
    }
    for (const candidateLimit of candidateLimits.slice(1)) {
      const candidateBatch = batches.findLast((item) => item.tokens <= candidateLimit);
      addAttemptBatch(candidateBatch);
      if (primaryBatch === undefined && candidateBatch !== undefined) {
        addAttemptBatch(batches.findLast((item) => item.tokens <= candidateBatch.tokens / 2) ?? batches[0]);
      }
    }
    if (attemptBatches.length === 0) return false;
    const previous = start - 1 === previousIndex ? messages[previousIndex] : undefined;
    const source = {
      request: messages[requestIndex]!,
      first: messages[start]!,
      previous,
      historySummary: session.historySummary,
      config: this.rt.context.configForSession(session),
      model: session.model,
      effort: session.reasoningEffort,
    };
    const failed = this.rt.failedActiveCompactions.get(session);
    if (failed?.request === source.request && failed.first === source.first && failed.previous === previous && failed.historySummary === source.historySummary &&
        failed.config === source.config && failed.model === source.model && failed.effort === source.effort) return false;

    this.rt.compaction.resetPrecompute(session, true);
    for (const attempt of attemptBatches) {
      const older = messages.slice(start, attempt.end);
      let summary: string;
      try {
        summary = await this.rt.runCompaction(session, older, host, signal, requestConfig,
          ACTIVE_TURN_COMPACTION_INSTRUCTIONS, {
            activeRequest: source.request,
            includeActivePrompt: true,
            includePreservedHistory: true,
            ...(emittedBudgetWarning === undefined ? {} : { emittedBudgetWarning }),
            historySummary: previous === undefined ? undefined : wireContentText(previous.content),
            tools,
            allowCacheReuse: trigger !== "overflow",
          });
      } catch (error) {
        throwIfAborted(signal);
        host.debug?.(`Current-turn compaction failed: ${errorMessage(error)}`);
        if (!isCompactionSizeFailure(error)) return false;
        continue;
      }
      throwIfAborted(signal);
      this.recordActiveTurnCompaction(session, previous === undefined ? start : start - 1, start, attempt.end, summary, trigger);
      return true;
    }
    this.rt.failedActiveCompactions.set(session, source);
    return false;
  }

  recordActiveTurnCompaction(
    session: AgentSession,
    summaryIndex: number,
    start: number,
    end: number,
    summary: string,
    trigger: "auto" | "overflow",
  ): void {
    const older = session.messages.slice(start, end);
    const kept: WireMessage[] = [
      ...session.messages.slice(0, summaryIndex),
      { role: "assistant", activeTurnSummary: true, content: `Working summary of earlier steps in this turn:\n\n${summary}` },
      ...session.messages.slice(end),
    ];
    this.rt.context.archiveMessages(session, older);
    session.messages = kept;
    this.rt.context.recordCompaction(session, trigger, older.length, kept);
    this.rt.context.clearProviderMeasurement(session);
  }

  async autoCompactIfNeeded(
    session: AgentSession,
    host: AgentHost,
    signal: AbortSignal,
    requestConfig: HarnessConfig,
    tools: readonly ToolDefinition[],
  ): Promise<void> {
    const autoCompactEnabled = this.rt.context.configForSession(session).autoCompact !== false;
    const maxRequestBytes = this.rt.context.effectiveMaxRequestBytes(session);
    const useResponsesChain =
      shouldUseResponsesChaining(requestConfig) &&
      session.responsesChainingDisabled !== true &&
      session.providerResponseState !== undefined;
    const proactivePruneSlice = {
      minMessageIndex: useResponsesChain ? session.providerResponseState!.nextInputIndex : 0,
      requestConfig,
      respectChaining: useResponsesChain,
    };
    const needsProactiveImagePrune =
      modelSupportsImages(requestConfig, sentRequestModel(requestConfig)) !== false &&
      this.rt.context.estimatedRequestBytes(session, tools, undefined, {
        requestConfig,
        respectChaining: useResponsesChain,
      }) > maxRequestBytes;
    const policy = this.rt.context.compactionSettings(session, { tools, includeActivePrompt: true });
    const initialEstimate = this.rt.context.currentContextTokens(session, tools);
    const needsTokenCompaction = autoCompactEnabled && initialEstimate > policy.threshold;
    if (needsTokenCompaction && policy.budgetWarning !== undefined) {
      host.debug?.(policy.budgetWarning);
      await host.emit({ type: "warning", message: policy.budgetWarning });
    }

    if (!needsTokenCompaction) {
      if (needsProactiveImagePrune) {
        const transaction = beginCompactionTransaction(session, host);
        const targetBytes = Math.max(
          MIN_LEARNED_REQUEST_BYTES,
          Math.floor(maxRequestBytes * REQUEST_BYTES_HYSTERESIS_RATIO),
        );
        const prunedImages = this.rt.compaction.pruneOldToolImages(session, targetBytes, tools, {
          protectLatestToolImageMessages: 1,
          ...proactivePruneSlice,
        });
        if (prunedImages.changed) {
          const usedAfterPrune = Math.max(0, Math.round(this.rt.context.estimatedContextTokens(session, tools)));
          session.contextUsedTokens = usedAfterPrune;
          try {
            await this.rt.core.persistSessionAsync(session, host);
          } catch (error) {
            await transaction.rollback(error);
            throw error;
          }
          host.debug?.(
            `Pruned ${prunedImages.prunedImageCount} older tool image(s) (~${Math.round(prunedImages.savedBytes / 1024)} KB) to stay within the ${Math.round(maxRequestBytes / 1024)} KB request size budget.`,
          );
          await this.rt.context.emitUsage(host, session, usedAfterPrune);
        }
      }
      if (autoCompactEnabled) {
        this.maybeSchedulePrecompute(session, host, requestConfig, tools);
      }
      return;
    }

    const transaction = beginCompactionTransaction(session, host);
    const compactionHost = transaction.host;
    let prunedImagesProactively = false;
    if (needsProactiveImagePrune) {
      const targetBytes = Math.max(
        MIN_LEARNED_REQUEST_BYTES,
        Math.floor(maxRequestBytes * REQUEST_BYTES_HYSTERESIS_RATIO),
      );
      const prunedImages = this.rt.compaction.pruneOldToolImages(session, targetBytes, tools, {
        protectLatestToolImageMessages: 1,
        ...proactivePruneSlice,
      });
      if (prunedImages.changed) {
        prunedImagesProactively = true;
        host.debug?.(
          `Pruned ${prunedImages.prunedImageCount} older tool image(s) (~${Math.round(prunedImages.savedBytes / 1024)} KB) to stay within the ${Math.round(maxRequestBytes / 1024)} KB request size budget.`,
        );
      }
    }
    let compacted = false;
    try {
      if (this.rt.context.currentContextTokens(session, tools) > policy.threshold) {
        compacted = await this.compactOlderCompletedTurns(
          session,
          policy.compactionKeepRecentTokens,
          compactionHost,
          signal,
          requestConfig,
          "auto",
          tools,
          policy.budgetWarning,
        );
      }
      throwIfAborted(signal);
    } catch (error) {
      if (signal.aborted || error instanceof MediaCompactionError) {
        const reason = signal.aborted ? abortError() : error;
        await transaction.rollback(reason);
        throw reason;
      }
      host.debug?.(`Automatic compaction failed: ${errorMessage(error)}`);
    }

    try {
      if (this.rt.context.currentContextTokens(session, tools) > policy.threshold) {
        compacted = await this.compactActiveTurn(
          session,
          compactionHost,
          signal,
          requestConfig,
          "auto",
          tools,
          policy.budgetWarning,
        ) || compacted;
      }
      throwIfAborted(signal);
    } catch (error) {
      await transaction.rollback(error);
      throw error;
    }
    let pruned = false;
    if (this.rt.context.currentContextTokens(session, tools) > policy.threshold) {
      const protectTokens = Math.max(1_000, policy.keepRecentTokens);
      const pruneHeadroom = Math.min(
        Math.max(PRUNE_HEADROOM_MIN_TOKENS, Math.floor(policy.windowSize * PRUNE_HEADROOM_SHARE)),
        Math.floor(policy.threshold * 0.25),
      );
      const pruneTarget = Math.max(1_000, policy.threshold - pruneHeadroom);
      pruned = this.rt.compaction.pruneOldToolOutputs(session, pruneTarget, tools, {
        protectTokens,
        minSavingsTokens: PRUNE_MIN_SAVING_TOKENS,
      });
      if (pruned && session.lastCompaction !== undefined) {
        session.lastCompaction = { ...session.lastCompaction, prunedToolOutputs: true };
      }
    }
    let usedAfterAutoCompact: number | undefined;
    if (compacted || pruned || prunedImagesProactively) {
      this.rt.context.clearProviderMeasurement(session, {
        preserveResponseChain: !compacted && !pruned && proactivePruneSlice.minMessageIndex > 0,
      });
      usedAfterAutoCompact = Math.max(0, Math.round(this.rt.context.estimatedContextTokens(session, tools)));
      session.contextUsedTokens = usedAfterAutoCompact;
      try {
        await this.rt.core.persistSessionAsync(session, host);
      } catch (error) {
        await transaction.rollback(error);
        throw error;
      }
    }
    await transaction.publish();
    if (compacted || pruned || prunedImagesProactively) {
      await this.rt.context.emitUsage(host, session, usedAfterAutoCompact!);
      if (!signal.aborted) this.maybeSchedulePrecompute(session, host, requestConfig, tools);
    }
  }

  async forceReduceContext(
    session: AgentSession,
    host: AgentHost,
    signal: AbortSignal,
    requestConfig: HarnessConfig,
    tools: readonly ToolDefinition[],
    targetTokens: number,
    options: { deferCommit?: boolean } = {},
  ): Promise<boolean> {
    const policy = this.rt.context.compactionSettings(session, { tools, includeActivePrompt: true });
    if (policy.budgetWarning !== undefined) {
      host.debug?.(policy.budgetWarning);
      await host.emit({ type: "warning", message: policy.budgetWarning });
    }
    const transaction = beginCompactionTransaction(session, host);
    const recoveryHost = transaction.host;
    const abortRecovery = async (error: unknown): Promise<void> => {
      if (!signal.aborted && !(error instanceof MediaCompactionError)) return;
      const reason = signal.aborted ? abortError() : error;
      await transaction.rollback(reason);
      if (signal.aborted) throw reason;
      throw error;
    };
    let changed = false;
    try {
      const compacted = await this.compactOlderCompletedTurns(
        session,
        policy.compactionKeepRecentTokens,
        recoveryHost,
        signal,
        requestConfig,
        "overflow",
        tools,
        policy.budgetWarning,
      );
      throwIfAborted(signal);
      if (compacted) changed = true;
    } catch (error) {
      await abortRecovery(error);
      host.debug?.(`Overflow compaction pass failed: ${errorMessage(error)}`);
    }

    try {
      if (!changed || this.rt.context.estimatedContextTokens(session, tools) > targetTokens) {
        changed = await this.compactActiveTurn(
          session,
          recoveryHost,
          signal,
          requestConfig,
          "overflow",
          tools,
          policy.budgetWarning,
        ) || changed;
      }
      throwIfAborted(signal);
    } catch (error) {
      await transaction.rollback(error);
      throw error;
    }
    if (!changed || this.rt.context.estimatedContextTokens(session, tools) > targetTokens) {
      const protectTokens = Math.min(
        PRUNE_PROTECT_TOKENS,
        Math.max(1_000, Math.floor(policy.windowSize * 0.03)),
      );
      if (
        this.rt.compaction.pruneOldToolOutputs(session, targetTokens, tools, {
          protectTokens,
          minSavingsTokens: 50,
        })
      ) {
        changed = true;
        if (session.lastCompaction !== undefined) {
          session.lastCompaction = { ...session.lastCompaction, prunedToolOutputs: true };
        }
      }
    }

    if (!changed || this.rt.context.estimatedContextTokens(session, tools) > targetTokens) {
      try {
        const compacted = await this.compactOlderCompletedTurns(
          session,
          0,
          recoveryHost,
          signal,
          requestConfig,
          "overflow",
          tools,
          policy.budgetWarning,
        );
        throwIfAborted(signal);
        if (compacted) changed = true;
      } catch (error) {
        await abortRecovery(error);
        host.debug?.(`Overflow full-tail compaction failed: ${errorMessage(error)}`);
      }
    }

    if (signal.aborted) await abortRecovery(abortError());
    if (!changed || this.rt.context.estimatedContextTokens(session, tools) > targetTokens) {
      const lastUserIndex = session.messages.findLastIndex(
        (message) => message.role === "user" && message.origin !== "tool",
      );
      if (lastUserIndex >= 0 && lastUserIndex < session.messages.length - 1) {
        const previous = session.messages[lastUserIndex + 1];
        const hasActiveSummary = previous?.activeTurnSummary === true;
        const start = lastUserIndex + (hasActiveSummary ? 2 : 1);
        const tail = session.messages.slice(start);
        const keepSummaryInTurn = hasActiveSummary || tail.some((message) => message.activeTurnSummary === true);
        try {
          this.rt.compaction.resetPrecompute(session, true);
          const summary = await this.rt.runCompaction(session, tail, recoveryHost, signal, requestConfig, undefined,
            keepSummaryInTurn
              ? {
                  historySummary: hasActiveSummary ? wireContentText(previous.content) : undefined,
                  includeActivePrompt: true,
                  includePreservedHistory: true,
                  ...(policy.budgetWarning === undefined ? {} : { emittedBudgetWarning: policy.budgetWarning }),
                  tools,
                  allowCacheReuse: false,
                }
              : {
                  includeActivePrompt: true,
                  ...(policy.budgetWarning === undefined ? {} : { emittedBudgetWarning: policy.budgetWarning }),
                  tools,
                  allowCacheReuse: false,
                });
          throwIfAborted(signal);
          if (keepSummaryInTurn) {
            this.recordActiveTurnCompaction(session, lastUserIndex + 1, start, session.messages.length, summary, "overflow");
          } else {
            session.historySummary = summary;
            this.rt.context.archiveMessages(session, tail);
            const keptMessages = session.messages.slice(0, lastUserIndex + 1);
            session.messages = keptMessages;
            this.rt.context.recordCompaction(session, "overflow", tail.length, keptMessages);
            this.rt.context.clearProviderMeasurement(session);
          }
          changed = true;
        } catch (error) {
          await abortRecovery(error);
          host.debug?.(`Overflow current-turn compaction failed: ${errorMessage(error)}`);
        }
      }
    }

    try {
      throwIfAborted(signal);
    } catch (error) {
      await abortRecovery(error);
      throw error;
    }
    let usedAfterRecovery: number | undefined;
    if (changed) this.rt.context.clearProviderMeasurement(session);
    if (changed && options.deferCommit !== true) {
      usedAfterRecovery = Math.max(0, Math.round(this.rt.context.estimatedContextTokens(session, tools)));
      session.contextUsedTokens = usedAfterRecovery;
      try {
        await this.rt.core.persistSessionAsync(session, host);
      } catch (error) {
        await transaction.rollback(error);
        throw error;
      }
    }
    await transaction.publish();
    if (usedAfterRecovery !== undefined) {
      await this.rt.context.emitUsage(host, session, usedAfterRecovery);
      if (!signal.aborted) this.maybeSchedulePrecompute(session, host, requestConfig, tools);
    }
    return changed && this.rt.context.estimatedContextTokens(session, tools) < policy.windowSize;
  }
}
