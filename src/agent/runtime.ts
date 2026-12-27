import type { CatalogLookup } from "../catalog.js";
import type { HarnessConfig, ReasoningEffort } from "../config.js";
import type { CachedSkillFile } from "../extensibility.js";
import type { SessionStore } from "../sessionStore.js";
import type { WireMessage } from "../types.js";
import type { AgentSession } from "./types.js";
import type { HarnessCore } from "./core.js";
import type { ContextUsageManager } from "./contextUsage.js";
import type { CompactionManager } from "./compaction.js";
import type { AutoCompactionManager } from "./autoCompaction.js";
import type { ExtensionsManager } from "./extensions.js";
import type { CheckpointManager } from "./checkpoints.js";
import type { SessionManager } from "./sessions.js";
import type { SubagentStateManager } from "./subagentState.js";
import type { SubagentExecManager } from "./subagentExec.js";
import type { SubagentToolsManager } from "./subagentTools.js";
import type { ToolPermissionsManager } from "./toolPermissions.js";
import type { ToolRunnerManager } from "./toolRunner.js";
import type { PromptToolBatchManager } from "./promptToolBatch.js";
import type { PromptRunner } from "./promptRunner.js";
import type { SessionTitleManager } from "./sessionTitles.js";

export interface AgentRuntime {
  readonly core: HarnessCore;
  config: HarnessConfig;
  readonly store: SessionStore;
  readonly catalog?: CatalogLookup;
  readonly forceFullAccess: boolean;
  readonly activeSessions?: () => Iterable<AgentSession>;
  readonly runCompaction: CompactionManager["runCompaction"];
  readonly runningSubagentIds: Map<string, Promise<void>>;
  readonly failedActiveCompactions: WeakMap<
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
  >;
  readonly turnSubagentsBySignal: WeakMap<AbortSignal, Set<string>>;
  readonly skillFileCache: Map<string, CachedSkillFile>;
  configUiServer: import("../configUi.js").ConfigUiServer | undefined;
  configUiStarting: Promise<import("../configUi.js").ConfigUiServer | undefined> | undefined;
  configUiGeneration: number;
  configReloadGeneration: number;
  configUiStartupWaiters: Set<{ signal: AbortSignal | undefined }>;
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
}
