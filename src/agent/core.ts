import type { CatalogLookup } from "../catalog.js";
import type { HarnessConfig, ReasoningEffort } from "../config.js";
import type { CachedSkillFile } from "../extensibility.js";
import type { LlmResult } from "../llm.js";
import type { SessionStore } from "../sessionStore.js";
import type { ForegroundCancelResult } from "../tools.js";
import type { AgentHost, ClientSystemPrompt, McpToolBinding, PromptContent, StopReason, TokenUsage, WireMessage } from "../types.js";
import type { AgentSession, ManagedSubagent, SessionCheckpoint, SteerSessionResult } from "./types.js";
import type { AgentRuntime } from "./runtime.js";
import { ContextUsageManager, toolDefinitionsFingerprint } from "./contextUsage.js";
import { CompactionManager } from "./compaction.js";
import { AutoCompactionManager } from "./autoCompaction.js";
import { ExtensionsManager } from "./extensions.js";
import { CheckpointManager } from "./checkpoints.js";
import { SessionManager } from "./sessions.js";
import { SubagentStateManager } from "./subagentState.js";
import { SubagentExecManager } from "./subagentExec.js";
import { SubagentToolsManager } from "./subagentTools.js";
import { ToolPermissionsManager } from "./toolPermissions.js";
import { ToolRunnerManager } from "./toolRunner.js";
import { PromptToolBatchManager } from "./promptToolBatch.js";
import { PromptRunner } from "./promptRunner.js";
import { SessionTitleManager, type SessionTitleOutcome } from "./sessionTitles.js";

class HarnessRuntime implements AgentRuntime {
  readonly core: HarnessCore;
  config: HarnessConfig;
  readonly store: SessionStore;
  readonly catalog?: CatalogLookup;
  readonly forceFullAccess: boolean;
  readonly runCompaction: CompactionManager["runCompaction"];
  readonly runningSubagentIds = new Map<string, Promise<void>>();
  readonly failedActiveCompactions = new WeakMap<
    AgentSession,
    {
      request: WireMessage;
      first: WireMessage;
      previous: WireMessage | undefined;
      historySummary: string | undefined;
      config: HarnessConfig;
      model: string;
      effort: ReasoningEffort | "default";
    }
  >();
  readonly turnSubagentsBySignal = new WeakMap<AbortSignal, Set<string>>();
  readonly skillFileCache = new Map<string, CachedSkillFile>();
  configUiServer: import("../configUi.js").ConfigUiServer | undefined;
  configUiStarting: Promise<import("../configUi.js").ConfigUiServer | undefined> | undefined;
  configUiGeneration = 0;
  configReloadGeneration = 0;
  configUiStartupWaiters = new Set<{ signal: AbortSignal | undefined }>();
  readonly context: ContextUsageManager;
  readonly compaction: CompactionManager;
  readonly autoCompaction: AutoCompactionManager;
  readonly extensions: ExtensionsManager;
  readonly checkpoints: CheckpointManager;
  readonly sessions: SessionManager;
  readonly subagentState: SubagentStateManager;
  readonly subagentExec: SubagentExecManager;
  readonly subagentTools: SubagentToolsManager;
  readonly toolPermissions: ToolPermissionsManager;
  readonly toolRunner: ToolRunnerManager;
  readonly promptToolBatch: PromptToolBatchManager;
  readonly promptRunner: PromptRunner;
  readonly titles: SessionTitleManager;

  constructor(
    core: HarnessCore,
    config: HarnessConfig,
    store: SessionStore,
    catalog: CatalogLookup | undefined,
    forceFullAccess: boolean,
    runCompaction: CompactionManager["runCompaction"],
    readonly activeSessions?: () => Iterable<AgentSession>,
  ) {
    this.core = core;
    this.config = config;
    this.store = store;
    this.catalog = catalog;
    this.forceFullAccess = forceFullAccess;
    this.runCompaction = runCompaction;
    this.context = new ContextUsageManager(this);
    this.compaction = new CompactionManager(this);
    this.autoCompaction = new AutoCompactionManager(this);
    this.extensions = new ExtensionsManager(this);
    this.checkpoints = new CheckpointManager(this);
    this.sessions = new SessionManager(this);
    this.subagentState = new SubagentStateManager(this);
    this.subagentExec = new SubagentExecManager(this);
    this.subagentTools = new SubagentToolsManager(this);
    this.toolPermissions = new ToolPermissionsManager(this);
    this.toolRunner = new ToolRunnerManager(this);
    this.promptToolBatch = new PromptToolBatchManager(this);
    this.promptRunner = new PromptRunner(this);
    this.titles = new SessionTitleManager(this);
  }
}

export class HarnessCore {
  private readonly rt: AgentRuntime;

  constructor(
    config: HarnessConfig,
    readonly store: SessionStore,
    readonly catalog?: CatalogLookup,
    options?: { forceFullAccess?: boolean; activeSessions?: () => Iterable<AgentSession> },
  ) {
    this.rt = new HarnessRuntime(
      this,
      config,
      store,
      catalog,
      options?.forceFullAccess === true,
      (...args) => this.runCompaction(...args),
      options?.activeSessions,
    );
  }

  get config(): HarnessConfig {
    return this.rt.config;
  }

  set config(value: HarnessConfig) {
    this.rt.config = value;
  }

  isLiveConfigSession(session: AgentSession): boolean {
    return this.rt.context.isLiveConfigSession(session);
  }

  contextWindowSize(session: AgentSession): number {
    return this.rt.context.contextWindowSize(session);
  }

  usageWindow(session: AgentSession): { size: number; inputLimit?: number } {
    return this.rt.context.usageWindow(session);
  }

  recordTokenUsage(session: AgentSession, usage: TokenUsage | undefined, options?: { persist?: boolean; host?: AgentHost }): void {
    return this.rt.context.recordTokenUsage(session, usage, options);
  }

  cancelPrecompute(session: AgentSession): void {
    return this.rt.compaction.cancelPrecompute(session);
  }

  cancelBackgroundWork(session: AgentSession): void {
    this.rt.titles.cancel(session);
    return this.rt.compaction.cancelBackgroundWork(session);
  }

  markSessionTitleManual(session: AgentSession, title: string): void {
    this.rt.titles.markManual(session, title);
  }

  regenerateSessionTitle(session: AgentSession, host: AgentHost): Promise<SessionTitleOutcome> | undefined {
    return this.rt.titles.regenerate(session, host);
  }

  waitForSessionTitle(session: AgentSession, signal: AbortSignal): Promise<void> {
    return this.rt.titles.waitFor(session, signal);
  }

  sampleMcp(session: AgentSession, request: unknown, signal: AbortSignal, onUsage?: (result: LlmResult, meta: { background: boolean; sessionId: string; isSubagent: boolean }) => Promise<void>, callerSessionId?: string): Promise<Record<string, unknown>> {
    return this.rt.extensions.sampleMcp(session, request, signal, onUsage, callerSessionId);
  }

  rebindPluginTools(session: AgentSession): void {
    return this.rt.extensions.rebindPluginTools(session);
  }

  setSessionMcpTools(session: AgentSession, bindings: McpToolBinding[]): void {
    return this.rt.context.setSessionMcpTools(session, bindings);
  }

  setSessionPlanMode(session: AgentSession, planMode: boolean): void {
    if (Boolean(session.planMode) === planMode) return;
    const before = toolDefinitionsFingerprint(this.rt.context.sessionTools(session));
    session.planMode = planMode;
    const after = toolDefinitionsFingerprint(this.rt.context.sessionTools(session));
    if (before !== after && session.providerPromptToolsFingerprint === undefined) {
      this.rt.context.clearProviderMeasurement(session, { preserveResponseChain: true });
    }
  }

  publishEndCursor(session: AgentSession, host: AgentHost): Promise<void> {
    return this.rt.checkpoints.publishEndCursor(session, host);
  }

  cursorCheckpoint(session: AgentSession, cursorId: string): Promise<SessionCheckpoint> {
    return this.rt.checkpoints.cursorCheckpoint(session, cursorId);
  }

  applyCursorCheckpoint(session: AgentSession, checkpoint: SessionCheckpoint, preservePlan = false): void {
    return this.rt.checkpoints.applyCursorCheckpoint(session, checkpoint, preservePlan);
  }

  rewindToCursor(session: AgentSession, cursorId: string, options?: { allowEndCursor?: boolean }): Promise<void> {
    return this.rt.checkpoints.rewindToCursor(session, cursorId, options);
  }

  undoSession(session: AgentSession, options?: { persist?: boolean }): Promise<string> {
    return this.rt.checkpoints.undoSession(session, options);
  }

  redoSession(session: AgentSession, options?: { persist?: boolean }): Promise<string> {
    return this.rt.checkpoints.redoSession(session, options);
  }

  newSession(cwd: string, additionalDirectories: readonly string[] = [], clientSystemPrompt?: ClientSystemPrompt, options?: { disabledTools?: readonly string[]; fullAccess?: boolean; efficientMode?: boolean; operatorMode?: boolean; yapMode?: boolean; subagentParentSessionId?: string; persist?: boolean; config?: HarnessConfig; configGeneration?: number }): Promise<AgentSession> {
    return this.rt.sessions.newSession(cwd, additionalDirectories, clientSystemPrompt, options);
  }

  cancelForegroundCommand(session: AgentSession, commandId: string): ForegroundCancelResult {
    return this.rt.sessions.cancelForegroundCommand(session, commandId);
  }

  loadSessionAsync(id: string, cwd?: string, additionalDirectories?: readonly string[], clientSystemPrompt?: ClientSystemPrompt, options?: { persist?: boolean; config?: HarnessConfig; configGeneration?: number }): Promise<AgentSession> {
    return this.rt.sessions.loadSessionAsync(id, cwd, additionalDirectories, clientSystemPrompt, options);
  }

  forkSession(source: AgentSession, cwd?: string, additionalDirectories?: readonly string[], clientSystemPrompt?: ClientSystemPrompt, options?: { linkParent?: boolean; persist?: boolean; checkpoint?: SessionCheckpoint }): Promise<AgentSession> {
    return this.rt.sessions.forkSession(source, cwd, additionalDirectories, clientSystemPrompt, options);
  }

  linkForkAsync(source: AgentSession, forked: AgentSession): Promise<void> {
    return this.rt.sessions.linkForkAsync(source, forked);
  }

  branchSessionAsync(source: AgentSession, title?: string): Promise<AgentSession> {
    return this.rt.sessions.branchSessionAsync(source, title);
  }

  persistSessionAsync(session: AgentSession, host?: AgentHost, options?: { requireExisting?: boolean; writeSummary?: boolean }): Promise<void> {
    return this.rt.sessions.persistSessionAsync(session, host, options);
  }

  setSessionModel(session: AgentSession, model: string): void {
    return this.rt.sessions.setSessionModel(session, model);
  }

  setSessionFullAccess(session: AgentSession, fullAccess: boolean): void {
    return this.rt.sessions.setSessionFullAccess(session, fullAccess);
  }

  reloadConfig(nextConfig?: HarnessConfig): void {
    return this.rt.sessions.reloadConfig(nextConfig);
  }

  setSessionEfficientMode(session: AgentSession, efficientMode: boolean): void {
    return this.rt.sessions.setSessionEfficientMode(session, efficientMode);
  }

  setSessionOperatorMode(session: AgentSession, operatorMode: boolean): void {
    return this.rt.sessions.setSessionOperatorMode(session, operatorMode);
  }

  setSessionYapMode(session: AgentSession, yapMode: boolean): void {
    return this.rt.sessions.setSessionYapMode(session, yapMode);
  }

  closeConfigUi(): Promise<void> {
    return this.rt.sessions.closeConfigUi();
  }

  handleConfigCommand(arg?: string, signal?: AbortSignal): Promise<string> {
    return this.rt.sessions.handleConfigCommand(arg, signal);
  }

  handleEfficientModeCommand(session: AgentSession, arg?: string): { changed: boolean; notice: string } {
    return this.rt.sessions.handleEfficientModeCommand(session, arg);
  }

  handleOperatorModeCommand(session: AgentSession, arg?: string): { changed: boolean; notice: string } {
    return this.rt.sessions.handleOperatorModeCommand(session, arg);
  }

  handleYapModeCommand(session: AgentSession, arg?: string): { changed: boolean; notice: string } {
    return this.rt.sessions.handleYapModeCommand(session, arg);
  }

  prompt(session: AgentSession, prompt: PromptContent, host: AgentHost, signal: AbortSignal): Promise<StopReason> {
    return this.rt.promptRunner.prompt(session, prompt, host, signal);
  }

  persistSubagentState(session: AgentSession, entry: ManagedSubagent): Promise<void> {
    return this.rt.subagentState.persistSubagentState(session, entry);
  }

  steerSession(
    session: AgentSession,
    prompt: PromptContent,
    options?: { force?: boolean; noRewind?: boolean; rejectAtMaxSteps?: boolean },
  ): SteerSessionResult {
    return this.rt.promptRunner.steer(session, prompt, options);
  }

  // Retained as private delegates so existing JavaScript unit tests can still
  // exercise these internal seams directly on HarnessCore instances.
  private compactActiveTurn(...args: Parameters<AutoCompactionManager["compactActiveTurn"]>) {
    return this.rt.autoCompaction.compactActiveTurn(...args);
  }

  private compactOlderCompletedTurns(...args: Parameters<AutoCompactionManager["compactOlderCompletedTurns"]>) {
    return this.rt.autoCompaction.compactOlderCompletedTurns(...args);
  }

  private runCompaction(...args: Parameters<CompactionManager["runCompaction"]>) {
    return this.rt.compaction.runCompaction(...args);
  }

  private maybeSchedulePrecompute(...args: Parameters<AutoCompactionManager["maybeSchedulePrecompute"]>) {
    return this.rt.autoCompaction.maybeSchedulePrecompute(...args);
  }

  private awaitPrecompute(...args: Parameters<AutoCompactionManager["awaitPrecompute"]>) {
    return this.rt.autoCompaction.awaitPrecompute(...args);
  }

  private pruneOldToolOutputs(...args: Parameters<CompactionManager["pruneOldToolOutputs"]>) {
    return this.rt.compaction.pruneOldToolOutputs(...args);
  }

  private currentContextTokens(...args: Parameters<ContextUsageManager["currentContextTokens"]>) {
    return this.rt.context.currentContextTokens(...args);
  }

  private summaryContext(...args: Parameters<ContextUsageManager["summaryContext"]>) {
    return this.rt.context.summaryContext(...args);
  }

  private runToolCall(...args: Parameters<ToolRunnerManager["runToolCall"]>) {
    return this.rt.toolRunner.runToolCall(...args);
  }
}
