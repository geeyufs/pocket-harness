import * as NodeCrypto from "node:crypto";
import * as path from "node:path";
import { shouldUseResponsesChaining, type HarnessConfig } from "../config.js";
import { DEFAULT_ARCHIVED_MESSAGE_LIMIT, MIN_LEARNED_REQUEST_BYTES, archiveMessagesForStorage, assessCompactionBudgets, compactionThreshold, countUserTurns, effectiveContextWindow, effectiveInputBudget, estimateMessageTokens, estimateRequestBytes, estimateRequestTokens, requestedKeepRecentTokens, requestedSummaryMaxTokens, resolveCompactionReserve, resolveKeepRecentTokens, trimArchivedMessages, wireContentText, type CompactionSkillSummary, type CompactionTrigger, type ConversationSummaryContext } from "../context.js";
import { loadSkillsByPaths, mergeDiscoveredSkills, skillPathKey, type SkillInfo } from "../extensibility.js";
import { extractLoadedNestedInstructions } from "./sessions.js";
import { addTokenUsage, effectiveRequestMaxOutputTokens, omitUnsupportedImages } from "../llm.js";
import { writeSessionsLog } from "../debugLog.js";
import { TOOL_DEFINITIONS } from "../tools.js";
import type { AgentHost, McpToolBinding, TokenUsage, ToolDefinition, WireMessage } from "../types.js";
import { repairWireMessages } from "./helpers.js";
import { type AgentSession, isPrunedToolOutput, PLAN_TOOLS } from "./types.js";
import type { AgentRuntime } from "./runtime.js";

export function toolDefinitionsFingerprint(tools: readonly ToolDefinition[]): string {
  return NodeCrypto.createHash("sha256").update(JSON.stringify(tools)).digest("hex");
}

export class ContextUsageManager {
  constructor(private readonly rt: AgentRuntime) {}

  performanceLogger(cfg: HarnessConfig): ((message: string) => void) | undefined {
    return cfg.sessionsLog ? (message) => writeSessionsLog(cfg.dataDir, message) : undefined;
  }

  configForSession(session: AgentSession): HarnessConfig {
    return session.config ?? this.rt.config;
  }

  isLiveConfigSession(session: AgentSession): boolean {
    return (
      session.configGeneration === undefined ||
      session.configGeneration === this.rt.configReloadGeneration
    );
  }

  effectiveEfficientMode(session: AgentSession): boolean {
    return session.efficientMode ?? (this.configForSession(session).efficientMode === true);
  }

  effectiveOperatorMode(session: AgentSession): boolean {
    return session.operatorMode ?? (this.configForSession(session).operatorMode === true);
  }

  effectiveYapMode(session: AgentSession): boolean {
    return session.yapMode ?? (this.configForSession(session).yapMode === true);
  }

  sessionConfig(session: AgentSession): HarnessConfig {
    return {
      ...this.configForSession(session),
      model: session.model,
      reasoningEffort: session.reasoningEffort === "default" ? undefined : session.reasoningEffort,
      requestSupportsImages: session.supportsImages,
      requestSupportsPdf: session.supportsPdf,
      requestSupportsAudio: session.supportsAudio,
      requestInputModalities: session.inputModalities,
      requestSupportedEfforts: session.supportedEfforts,
      sessionId: session.id,
    };
  }

  sessionBindings(session: AgentSession): McpToolBinding[] {
    if (session.planMode) return [];
    return [...session.mcpTools, ...(session.pluginTools ?? [])];
  }

  sessionToolsFromBindings(
    session: AgentSession,
    allBindings: readonly McpToolBinding[],
  ): ToolDefinition[] {
    const disabled = new Set(session.disabledTools ?? []);
    if (session.subagentParentSessionId !== undefined) {
      disabled.add("restore_git");
      disabled.add("ask_user");
    } else {
      disabled.add("message_parent");
    }
    const builtins = TOOL_DEFINITIONS.filter((tool) => !disabled.has(tool.function.name));
    if (session.planMode) {
      return builtins.flatMap((tool) => {
        if (PLAN_TOOLS.has(tool.function.name)) return [tool];
        if (tool.function.name === "apply_patch") {
          return [
            {
              ...tool,
              function: {
                ...tool.function,
                description:
                  "Read-only dry-run patch check in plan mode: validate whether a unified diff patch or edits array applies cleanly without writing files (optionally against a git revision via rev). Must pass dry_run: true.",
              },
            },
          ];
        }
        if (tool.function.name === "replace_in_files") {
          return [
            {
              ...tool,
              function: {
                ...tool.function,
                description:
                  "Read-only dry-run multi-file replace preview in plan mode: preview matched files, replacement counts, and sample changes without writing files. Must pass dry_run: true.",
              },
            },
          ];
        }
        return [];
      });
    }
    const bindings = allBindings.filter(
      (binding) =>
        !disabled.has(binding.modelName) &&
        !disabled.has(binding.mcpName),
    );
    return [...builtins, ...bindings.map((binding) => binding.definition)];
  }

  sessionTools(session: AgentSession): ToolDefinition[] {
    return this.sessionToolsFromBindings(session, this.sessionBindings(session));
  }

  contextWindowSize(session: AgentSession): number {
    return Math.max(1, Math.round(this.effectiveWindow(session)));
  }

  recordTokenUsage(
    session: AgentSession,
    usage: TokenUsage | undefined,
    options?: { persist?: boolean; host?: AgentHost },
  ): void {
    const next = addTokenUsage(session.tokenUsage, usage);
    if (next === undefined) return;
    session.tokenUsage = next;
    if (options?.persist === true && session.deleted !== true) {
      if ((session.activePrompts ?? 0) === 0) {
        session.pendingTokenUsagePersist = true;
        void this.rt.core.persistSessionAsync(session, options.host).catch(() => {
          // Best-effort persistence for background usage updates.
        });
      } else {
        session.pendingTokenUsagePersist = true;
      }
    }
  }

  effectiveWindow(session: AgentSession): number {
    return effectiveContextWindow(this.configForSession(session).contextWindow, session.contextWindow);
  }

  effectiveTotalWindow(session: AgentSession): number {
    const configWindow = this.configForSession(session).contextWindow;
    if (configWindow !== undefined) return configWindow;
    const inputWindow = this.effectiveWindow(session);
    return session.totalContextWindow !== undefined && session.totalContextWindow > inputWindow
      ? session.totalContextWindow
      : inputWindow;
  }

  usageWindow(session: AgentSession): { size: number; inputLimit?: number } {
    const inputSize = Math.max(1, Math.round(this.effectiveWindow(session)));
    const totalSize = Math.max(inputSize, Math.round(this.effectiveTotalWindow(session)));
    return totalSize > inputSize
      ? { size: totalSize, inputLimit: inputSize }
      : { size: totalSize };
  }

  async emitUsage(
    host: AgentHost,
    session: AgentSession,
    usedTokens: number,
    cacheUsage?: AgentSession["lastCacheUsage"],
  ): Promise<void> {
    const used = Math.max(0, Math.round(usedTokens));
    const { size, inputLimit } = this.usageWindow(session);
    session.contextUsedTokens = used;
    if (cacheUsage !== undefined) {
      session.lastCacheUsage = cacheUsage;
    }
    await host.emit({
      type: "usage_update",
      used,
      size,
      ...(inputLimit === undefined ? {} : { inputLimit }),
      ...(cacheUsage === undefined ? {} : cacheUsage),
    });
  }

  compactionSettings(
    session: AgentSession,
    options?: {
      tools?: readonly ToolDefinition[];
      includeActivePrompt?: boolean;
      includePreservedHistory?: boolean;
    },
  ): {
    windowSize: number;
    totalWindowSize: number;
    reserve: number;
    threshold: number;
    keepRecentTokens: number;
    compactionKeepRecentTokens: number;
    summaryMaxTokens: number;
    usableHistoryBudget: number;
    budgetWarning?: string;
  } {
    const sessionCfg = this.configForSession(session);
    const windowSize = this.effectiveWindow(session);
    const totalWindowSize = this.effectiveTotalWindow(session);
    const requiredOutputTokens = effectiveRequestMaxOutputTokens(sessionCfg);
    const maxInputTokens = effectiveInputBudget(
      windowSize,
      requiredOutputTokens ?? 0,
      totalWindowSize,
    );
    const reserve = resolveCompactionReserve(
      windowSize,
      sessionCfg.compactBuffer,
      requiredOutputTokens,
      totalWindowSize,
    );
    const threshold = compactionThreshold(windowSize, reserve);
    const keepRecentTokens = resolveKeepRecentTokens(
      windowSize,
      sessionCfg.keepRecentTokens,
    );
    const rawKeepRecentTokens = requestedKeepRecentTokens(
      windowSize,
      sessionCfg.keepRecentTokens,
    );
    const rawSummaryMaxTokens = requestedSummaryMaxTokens(
      windowSize,
      sessionCfg.summaryMaxTokens,
    );
    let mandatoryTokens: number | undefined;
    if (options?.tools !== undefined) {
      const tokenScale = Math.max(1, session.tokenEstimateRatio ?? 1);
      const lastUserIndex = session.messages.findLastIndex(
        (message) => message.role === "user" && message.origin !== "tool",
      );
      const includePreserved = options.includePreservedHistory === true;
      const activeMessages: WireMessage[] =
        includePreserved
          ? (lastUserIndex >= 0 ? session.messages.slice(0, lastUserIndex + 1) : [])
          : options.includeActivePrompt !== false && lastUserIndex >= 0
            ? [session.messages[lastUserIndex]!]
            : [];
      const preservedSummary = includePreserved ? session.historySummary : undefined;
      const summaryCtx = includePreserved ? this.summaryContext(session) : undefined;
      mandatoryTokens = Math.ceil(
        estimateRequestTokens(
          session.systemPrompt,
          preservedSummary,
          activeMessages,
          options.tools,
          summaryCtx,
        ) * tokenScale,
      );
    }
    const assessed = assessCompactionBudgets({
      windowSize,
      maxInputTokens,
      threshold,
      keepRecentTokens: rawKeepRecentTokens,
      summaryMaxTokens: rawSummaryMaxTokens,
      mandatoryTokens,
    });
    return {
      windowSize,
      totalWindowSize,
      reserve,
      threshold,
      keepRecentTokens,
      compactionKeepRecentTokens: assessed.keepRecentTokens,
      summaryMaxTokens: assessed.summaryMaxTokens,
      usableHistoryBudget: assessed.usableHistoryBudget,
      ...(assessed.warning === undefined ? {} : { budgetWarning: assessed.warning }),
    };
  }

  clearProviderMeasurement(
    session: AgentSession,
    options?: { preserveResponseChain?: boolean },
  ): void {
    session.providerPromptTokens = undefined;
    session.providerPromptMessageCount = undefined;
    session.providerPromptToolsFingerprint = undefined;
    session.providerPromptToolsUnverified = undefined;
    if (options?.preserveResponseChain !== true) {
      session.providerResponseState = undefined;
    }
  }

  hasValidProviderMeasurement(
    session: AgentSession,
    tools?: readonly ToolDefinition[],
  ): boolean {
    if (
      session.providerPromptTokens === undefined ||
      session.providerPromptMessageCount === undefined ||
      session.providerPromptMessageCount > session.messages.length
    ) {
      return false;
    }
    if (
      tools !== undefined &&
      (session.providerPromptToolsUnverified === true ||
        (session.providerPromptToolsFingerprint !== undefined &&
          session.providerPromptToolsFingerprint !== toolDefinitionsFingerprint(tools)))
    ) {
      return false;
    }
    return true;
  }

  setSessionMcpTools(session: AgentSession, bindings: McpToolBinding[]): void {
    const before = toolDefinitionsFingerprint(this.sessionTools(session));
    session.mcpTools = bindings;
    this.rt.extensions.rebindPluginTools(session);
    const after = toolDefinitionsFingerprint(this.sessionTools(session));
    if (before !== after && session.providerPromptToolsFingerprint === undefined) {
      this.clearProviderMeasurement(session, { preserveResponseChain: true });
    }
  }

  repairSessionHistory(session: AgentSession): void {
    const repaired = repairWireMessages(session.messages);
    if (!repaired.repaired) return;
    session.messages = repaired.messages;
    this.clearProviderMeasurement(session);
    this.rt.compaction.resetPrecompute(session, true);
  }

  summaryContext(session: AgentSession): ConversationSummaryContext {
    const hasActiveTurnSummary = session.messages.some((message) => message.activeTurnSummary === true);
    let skills: CompactionSkillSummary[] | undefined;
    if (session.loadedSkills !== undefined) {
      if (
        session.loadedSkills.length === 0 ||
        (!session.historySummary?.trim() && !hasActiveTurnSummary)
      ) {
        skills = [];
      } else {
        const sessionCfgForSkills = this.configForSession(session);
        const byPath =
          session.workspace === undefined
            ? new Map<string, SkillInfo>()
            : loadSkillsByPaths(
                session.workspace.roots,
                session.loadedSkills.map((ref) => ref.path),
                this.rt.skillFileCache,
                undefined,
                {
                  ...(sessionCfgForSkills.skills === undefined
                    ? {}
                    : { configuredSkills: sessionCfgForSkills.skills }),
                  dataDir: sessionCfgForSkills.dataDir,
                  ...(session.remoteSkillCatalogs === undefined
                    ? {}
                    : { remoteSkillCatalogs: session.remoteSkillCatalogs }),
                  ...(session.remoteSkillCatalogStatus === undefined
                    ? {}
                    : { remoteSkillCatalogStatus: session.remoteSkillCatalogStatus }),
                },
              );
        const recentSkillOutputs = this.skillsPresentInMessages(session.messages);
        skills = session.loadedSkills.map((ref) => {
          const loaded = byPath.get(ref.path);
          if (loaded === undefined) return { id: ref.id, path: ref.path };
          const expectedOutput = `Skill ${loaded.id} (${loaded.path}):\n\n${loaded.body.trim()}`;
          const inRecentMessages = recentSkillOutputs.has(expectedOutput);
          return {
            id: loaded.id,
            ...(loaded.description.trim().length > 0 ? { description: loaded.description } : {}),
            path: loaded.path,
            body: loaded.body,
            ...(inRecentMessages ? { inRecentMessages: true } : {}),
          };
        });
      }
    }
    const subagents = this.rt.subagentState.listSubagentSnapshots(session);
    const jobs = session.shellJobs?.list().map((job) => ({
      id: job.id,
      command: job.command,
      status: job.status,
      exitCode: job.exitCode,
      ...(job.finishedAt === undefined ? {} : { finishedAt: job.finishedAt }),
      ...(job.unread ? { unread: true, stdoutBytes: job.stdoutBytes, stderrBytes: job.stderrBytes } : {}),
    }));
    const sessionCfg = this.configForSession(session);
    return {
      compaction: session.lastCompaction,
      hasActiveTurnSummary,
      todos: session.todos,
      jobs,
      contextWindow: this.effectiveWindow(session),
      ...(sessionCfg.summarySkillsTotalTokens === undefined
        ? {}
        : { summarySkillsTotalTokens: sessionCfg.summarySkillsTotalTokens }),
      ...(sessionCfg.summarySkillMaxTokens === undefined
        ? {}
        : { summarySkillMaxTokens: sessionCfg.summarySkillMaxTokens }),
      ...(subagents.length === 0 ? {} : { subagents }),
      ...(skills === undefined ? {} : { skills }),
      ...(session.instructionPaths === undefined || session.instructionPaths.length === 0
        ? {}
        : { instructionPaths: session.instructionPaths }),
    };
  }

  skillsPresentInMessages(messages: readonly WireMessage[]): Set<string> {
    const skillCallIds = new Set<string>();
    for (const message of messages) {
      if (message.role !== "assistant" || message.tool_calls === undefined) continue;
      for (const toolCall of message.tool_calls) {
        if (toolCall.function.name === "skill") skillCallIds.add(toolCall.id);
      }
    }
    const outputs = new Set<string>();
    if (skillCallIds.size === 0) return outputs;
    for (const message of messages) {
      if (
        message.role !== "tool" ||
        message.tool_call_id === undefined ||
        !skillCallIds.has(message.tool_call_id)
      ) {
        continue;
      }
      const content = wireContentText(message.content);
      const length = message.skillOutputLength;
      if (length !== undefined && (!Number.isSafeInteger(length) || length < 0 || length > content.length)) continue;
      const text = (length === undefined ? content : content.slice(0, length)).trim();
      if (isPrunedToolOutput(text)) continue;
      if (text.startsWith("Skill ")) {
        outputs.add(text);
      }
    }
    return outputs;
  }

  recordLoadedSkill(session: AgentSession, skillId: string, skillPath: string): void {
    const id = skillId.trim();
    const resolvedPath = skillPath.trim();
    if (id.length === 0 || resolvedPath.length === 0) return;
    const current = session.loadedSkills ?? (session.loadedSkills = []);
    const existingIndex = current.findIndex((entry) => entry.path === resolvedPath);
    if (existingIndex >= 0) current.splice(existingIndex, 1);
    current.push({ id, path: resolvedPath });
    session.workspace?.allowReadableSkillDir(path.dirname(resolvedPath));
  }

  recordCompaction(
    session: AgentSession,
    trigger: CompactionTrigger,
    compactedMessageCount: number,
    _keptMessages: readonly WireMessage[],
  ): void {
    // Never rewrite session.systemPrompt during compaction. Instead, strip any
    // surviving ambient live-update messages and reset ambientInstructions back
    // to openingAmbientInstructions so the next step reconciles cleanly against
    // the unchanged opening prompt (even if a file changed and later reverted).
    if (session.openingAmbientInstructions !== undefined) {
      session.messages = session.messages.filter((message) => message?.instructionUpdate !== true);
      session.ambientInstructions = session.openingAmbientInstructions.map((file) => ({ ...file }));
      session.instructionPaths = session.ambientInstructions.map((file) => file.path);
    }

    if (session.workspace !== undefined) {
      session.loadedNestedInstructions = extractLoadedNestedInstructions(
        session.messages,
        session.workspace,
      );
      // Keep live discoveredSkills consistent with resume and fork after compaction:
      // retain startup skills, skills still announced in surviving messages, and loadedSkills.
      const startupSet = new Set((session.startupSkillPaths ?? []).map(skillPathKey));
      const startupSkills = (session.discoveredSkills ?? []).filter((skill) =>
        startupSet.has(skillPathKey(skill.path)),
      );
      const activePaths = new Set<string>();
      for (const message of session.messages) {
        if (Array.isArray(message?.discoveredSkillPaths)) {
          for (const p of message.discoveredSkillPaths) {
            if (typeof p === "string") activePaths.add(p);
          }
        }
      }
      for (const loaded of session.loadedSkills ?? []) {
        if (typeof loaded?.path === "string") activePaths.add(loaded.path);
      }
      const sessionCfgForCompaction = this.configForSession(session);
      const activeExtra =
        activePaths.size > 0
          ? [
              ...loadSkillsByPaths(
                session.workspace.roots,
                [...activePaths],
                undefined,
                undefined,
                {
                  metadataOnly: true,
                  ...(sessionCfgForCompaction.skills === undefined
                    ? {}
                    : { configuredSkills: sessionCfgForCompaction.skills }),
                  dataDir: sessionCfgForCompaction.dataDir,
                  ...(session.remoteSkillCatalogs === undefined
                    ? {}
                    : { remoteSkillCatalogs: session.remoteSkillCatalogs }),
                  ...(session.remoteSkillCatalogStatus === undefined
                    ? {}
                    : { remoteSkillCatalogStatus: session.remoteSkillCatalogStatus }),
                },
              ).values(),
            ]
          : [];
      session.discoveredSkills = mergeDiscoveredSkills(startupSkills, activeExtra);
    }

    const finalKept = session.messages;
    const prunedToolOutputs = finalKept.some(
      (message) =>
        message.role === "tool" &&
        typeof message.content === "string" &&
        isPrunedToolOutput(message.content),
    );
    session.lastCompaction = {
      trigger,
      compactedAt: new Date().toISOString(),
      compactedMessageCount,
      keptMessageCount: finalKept.length,
      keptTurnCount: countUserTurns(finalKept),
      compactionCount: (session.lastCompaction?.compactionCount ?? 0) + 1,
      ...(prunedToolOutputs ? { prunedToolOutputs: true } : {}),
    };
  }

  localContextTokens(
    session: AgentSession,
    tools: readonly ToolDefinition[],
    summaryCtx?: ConversationSummaryContext,
  ): number {
    return estimateRequestTokens(
      session.systemPrompt,
      session.historySummary,
      session.messages,
      tools,
      summaryCtx ?? this.summaryContext(session),
    );
  }

  currentContextTokens(
    session: AgentSession,
    tools: readonly ToolDefinition[],
    localTokens?: number,
  ): number {
    if (!this.hasValidProviderMeasurement(session, tools)) {
      const base = localTokens ?? this.localContextTokens(session, tools);
      return base * Math.max(1, session.tokenEstimateRatio ?? 1);
    }
    const tokenScale = session.tokenEstimateRatio ?? 1;
    let extra = 0;
    for (let index = session.providerPromptMessageCount!; index < session.messages.length; index++) {
      extra += estimateMessageTokens(session.messages[index]!, tokenScale);
    }
    return session.providerPromptTokens! + extra;
  }

  estimatedContextTokens(session: AgentSession, tools: readonly ToolDefinition[]): number {
    return this.localContextTokens(session, tools) * Math.max(1, session.tokenEstimateRatio ?? 1);
  }

  requestPruningBudget(session: AgentSession): number | undefined {
    const configured = this.configForSession(session).maxRequestBytes;
    const learned = session.learnedRequestByteLimit;
    if (learned !== undefined && Number.isFinite(learned) && learned > 0) {
      return Math.min(configured ?? Infinity, Math.max(MIN_LEARNED_REQUEST_BYTES, Math.floor(learned)));
    }
    return configured;
  }

  estimatedRequestBytes(
    session: AgentSession,
    tools: readonly ToolDefinition[],
    summaryCtx?: ConversationSummaryContext,
    options?: { requestConfig?: HarnessConfig; respectChaining?: boolean },
  ): number {
    const cfg = options?.requestConfig ?? this.sessionConfig(session);
    const useChaining =
      options?.respectChaining === true &&
      shouldUseResponsesChaining(cfg) &&
      session.responsesChainingDisabled !== true &&
      session.providerResponseState !== undefined;
    const messages = useChaining
      ? session.messages.slice(session.providerResponseState!.nextInputIndex)
      : session.messages;
    return estimateRequestBytes(
      session.systemPrompt,
      session.historySummary,
      omitUnsupportedImages(cfg, messages),
      tools,
      summaryCtx ?? this.summaryContext(session),
    );
  }

  archivedMessageLimit(session?: AgentSession): number {
    const cfg = session === undefined ? this.rt.config : this.configForSession(session);
    return Math.max(
      1,
      Math.floor(cfg.archivedMessageLimit ?? DEFAULT_ARCHIVED_MESSAGE_LIMIT),
    );
  }

  appendArchivedMessages(session: AgentSession, messages: readonly WireMessage[]): void {
    const limit = this.archivedMessageLimit(session);
  trimArchivedMessages(session.archivedMessages, limit);
    const archived = archiveMessagesForStorage(session.archivedMessages, messages);
    for (const message of archived) {
      session.archivedMessages.push(message);
    }
  trimArchivedMessages(session.archivedMessages, limit);
  }

  archiveMessages(session: AgentSession, messages: readonly WireMessage[]): void {
    this.appendArchivedMessages(session, messages);
  }
}
