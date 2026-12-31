import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { compactTranscriptForStorage } from "../acp/helpers.js";
import { modelInputLimit, modelTotalContextWindow } from "../catalog.js";
import { APP_TITLE } from "../version.js";
import { BYTES_PER_MB } from "../config/types.js";
import { isNoConfigEnv, loadConfig, parseReasoningEffort, projectRoot, userConfigDir, type HarnessConfig } from "../config.js";
import { DEFAULT_ARCHIVED_MESSAGE_LIMIT, trimArchivedMessages } from "../context.js";
import { canReadSkillCompanions, fetchRemoteSkillCatalogState, filterSkillDiscoveryMessages, loadSkillsByPaths, mergeDiscoveredSkills, pruneRemoteSkillsCache, remoteSkillsCacheRoot, remoteSkillToCatalogSkillInfo, type RemoteSkillCatalogEntry, type RemoteSkillCatalogOutcome, type SkillInfo } from "../extensibility.js";
import { applyEfficientModeToPrompt, applyOperatorModeToPrompt, applyYapModeToPrompt, buildSystemPrompt } from "../prompt.js";
import {
  fetchConfiguredRemoteInstructions,
  isDirectoryWithinWorkspace,
  isInstructionUrl,
  logicalPathKey,
  type InstructionFile,
} from "../instructions.js";
import { SessionNotFoundError, type StoredSession } from "../sessionStore.js";
import { ShellJobManager, type ForegroundCancelResult } from "../tools.js";
import type { AgentHost, ClientSystemPrompt, WireMessage } from "../types.js";

function extractReadFileToolBody(text: string): string | undefined {
  const firstNewline = text.indexOf("\n");
  if (firstNewline < 0) return undefined;
  const header = text.slice(0, firstNewline);
  // Only reconstruct full reads (`lines 1-N of N, B bytes` with no resume/continuation suffix).
  if (!/\(lines 1-(\d+) of \1, \d+ bytes\)$/u.test(header)) return undefined;
  const body = text
    .slice(firstNewline + 1)
    .split("\n")
    .map((line) => line.replace(/^\s*\d+ \| /u, ""))
    .join("\n")
    .trim();
  return body.length > 0 ? body : undefined;
}

export function extractLoadedNestedInstructions(
  messages: readonly WireMessage[],
  workspace: Workspace,
): Map<string, { directory: string; file: InstructionFile | undefined }> {
  const result = new Map<string, { directory: string; file: InstructionFile | undefined }>();
  for (const message of messages) {
    if (message === null || message === undefined || typeof message !== "object") continue;
    if (Array.isArray(message.removedInstructionPaths)) {
      for (const removedPath of message.removedInstructionPaths) {
        if (typeof removedPath !== "string" || isInstructionUrl(removedPath)) continue;
        const directory = path.dirname(removedPath);
        if (!isDirectoryWithinWorkspace(directory, workspace)) continue;
        result.set(logicalPathKey(directory), { directory, file: undefined });
      }
    }
    if (!Array.isArray(message.loadedInstructionPaths) || message.loadedInstructionPaths.length === 0) {
      continue;
    }
    const text = typeof message.content === "string" ? message.content : "";
    const paths = message.loadedInstructionPaths.filter(
      (entry): entry is string => typeof entry === "string" && !isInstructionUrl(entry),
    );
    let searchFrom = 0;
    for (let index = 0; index < paths.length; index++) {
      const filePath = paths[index]!;
      const directory = path.dirname(filePath);
      if (!isDirectoryWithinWorkspace(directory, workspace)) continue;
      const prefix = `Instructions from: ${filePath}\n`;
      const start = text.indexOf(prefix, searchFrom);
      let content: string | undefined;
      if (start >= 0) {
        const bodyStart = start + prefix.length;
        const nextPath = paths[index + 1];
        let nextHeader = -1;
        if (nextPath !== undefined) {
          const candidates = [
            `\n\nThe instructions changed:\nInstructions from: ${nextPath}\n`,
            `\n\nNew instructions apply from:\nInstructions from: ${nextPath}\n`,
            `\n\nInstructions from: ${nextPath}\n`,
          ];
          for (const marker of candidates) {
            const pos = text.indexOf(marker, bodyStart);
            if (pos >= 0 && (nextHeader < 0 || pos < nextHeader)) {
              nextHeader = pos;
            }
          }
        }
        content = (nextHeader < 0 ? text.slice(bodyStart) : text.slice(bodyStart, nextHeader)).trim();
        searchFrom = nextHeader < 0 ? text.length : nextHeader + 2;
      } else if (message.role === "tool") {
        // Reconstruct the exact text previously delivered by a full direct read_file tool result
        // without reading current disk state (which would mask offline edits).
        content = extractReadFileToolBody(text);
      }
      if (content !== undefined) {
        result.set(logicalPathKey(directory), {
          directory,
          file: { path: filePath, content },
        });
      }
    }
  }
  return result;
}
import { Workspace } from "../workspace.js";
import { binContext } from "./recycleBinFlow.js";
import { projectsOverlap } from "../recycleBin/activity.js";
import { BrowserBin } from "../recycleBin/browser.js";
import { binPath, projectFor } from "../recycleBin/store.js";
import { errorMessage, expandDisabledTools, newId, toStoredSession } from "./helpers.js";
import { type AgentSession, type SessionCheckpoint, SUBAGENT_TOOL_NAMES } from "./types.js";
import type { AgentRuntime } from "./runtime.js";

export function privateStoragePaths(dataDir: string | undefined): string[] {
  const paths: string[] = [
    path.resolve(userConfigDir(), "config.json"),
    path.resolve(userConfigDir(), "config.json.lock"),
    path.resolve(userConfigDir(), "config.json.lock.d"),
    path.resolve(userConfigDir(), "running"),
    path.resolve(projectRoot(), "config.json"),
    path.resolve(projectRoot(), "config.json.lock"),
    path.resolve(projectRoot(), "config.json.lock.d"),
  ];
  if (typeof dataDir === "string" && dataDir.trim().length > 0) {
    paths.push(
      binPath(dataDir),
      path.resolve(dataDir, "git-backups"),
      path.resolve(dataDir, "sessions"),
      path.resolve(dataDir, "config.json"),
      path.resolve(dataDir, "config.json.lock"),
      path.resolve(dataDir, "config.json.lock.d"),
      path.resolve(dataDir, "running"),
      remoteSkillsCacheRoot(dataDir),
    );
  }
  return paths;
}

export class SessionManager {
  private readonly binPages = new Map<string, { session: AgentSession; page: BrowserBin }>();
  constructor(private readonly rt: AgentRuntime) {}

  private activeSessionSkills(): string[] {
    return [
      ...(this.rt.config.skills ?? []),
      ...[...(this.rt.activeSessions?.() ?? [])].flatMap((session) => session.config?.skills ?? []),
    ];
  }

  async newSession(
    cwd: string,
    additionalDirectories: readonly string[] = [],
    clientSystemPrompt?: ClientSystemPrompt,
    options?: { disabledTools?: readonly string[]; fullAccess?: boolean; efficientMode?: boolean; operatorMode?: boolean; yapMode?: boolean; subagentParentSessionId?: string; persist?: boolean; config?: HarnessConfig; configGeneration?: number },
  ): Promise<AgentSession> {
    const effectiveConfig = options?.config ?? this.rt.config;
    const debug = this.rt.context.performanceLogger(effectiveConfig);
    const started = performance.now();
    debug?.(`Performance: session setup started roots=${1 + additionalDirectories.length}`);
    const fullAccess = options?.fullAccess ?? (effectiveConfig.fullAccess === true);
    const efficientModeOverride = options?.efficientMode;
    const effectiveEfficientMode = efficientModeOverride ?? (effectiveConfig.efficientMode === true);
    const operatorModeOverride = options?.operatorMode;
    const effectiveOperatorMode = operatorModeOverride ?? (effectiveConfig.operatorMode === true);
    const yapModeOverride = options?.yapMode;
    const effectiveYapMode = yapModeOverride ?? (effectiveConfig.yapMode === true);
    const workspaceStarted = performance.now();
    const workspace = new Workspace(cwd, additionalDirectories, {
      allowOutsideRoots: fullAccess,
      privateDirectories: privateStoragePaths(effectiveConfig.dataDir),
      ...(effectiveConfig.dataDir
        ? {
            privateSkillCacheRoot: remoteSkillsCacheRoot(effectiveConfig.dataDir),
            privateSessionsRoot: path.resolve(effectiveConfig.dataDir, "sessions"),
          }
        : {}),
      canReadSkillCompanions: (dir) => canReadSkillCompanions(effectiveConfig.dataDir, dir),
    });
    debug?.(`Performance: workspace setup duration_ms=${Math.round(performance.now() - workspaceStarted)}`);
    const now = new Date().toISOString();
    const disabledTools = expandDisabledTools(options?.disabledTools);
    const skillsDisabled = (disabledTools ?? []).includes("skill");
    const [remoteInstructionCache, remoteSkillState] = await Promise.all([
      fetchConfiguredRemoteInstructions(effectiveConfig.instructions, {
        allowLocalWebRequests: effectiveConfig.allowLocalWebRequests === true,
        debug,
      }),
      skillsDisabled
        ? Promise.resolve({ entries: [] as RemoteSkillCatalogEntry[], statusByHash: {} as Record<string, RemoteSkillCatalogOutcome> })
        : fetchRemoteSkillCatalogState(effectiveConfig.skills, {
            dataDir: effectiveConfig.dataDir,
            preserveSkills: this.activeSessionSkills(),
            allowLocalWebRequests: effectiveConfig.allowLocalWebRequests === true,
            debug,
          }),
    ]);
    const remoteSkillCatalogs = remoteSkillState.entries;
    const remoteSkillCatalogStatus = remoteSkillState.statusByHash;
    const remoteInstructionUrlsKey = JSON.stringify(
      (effectiveConfig.instructions ?? []).map((entry) => entry.trim()).filter(isInstructionUrl),
    );
    let instructionPaths: string[] = [];
    let ambientInstructions: InstructionFile[] = [];
    let discoveredSkills: SkillInfo[] = [];
    const savedModelMeta = effectiveConfig.modelCatalog?.[effectiveConfig.model];
    const initialContextWindow = effectiveConfig.contextWindow ?? modelInputLimit(savedModelMeta);
    const initialTotalContextWindow =
      effectiveConfig.contextWindow ?? modelTotalContextWindow(savedModelMeta);
    const session: AgentSession = {
      id: newId("ph"),
      cwd: workspace.cwd,
      additionalDirectories: [...workspace.roots.slice(1)],
      workspace,
      systemPrompt: buildSystemPrompt(workspace, clientSystemPrompt, {
        ...(disabledTools === undefined ? {} : { disabledTools }),
        ...(options?.subagentParentSessionId === undefined ? {} : { isSubagent: true }),
        fullAccess,
        efficientMode: effectiveEfficientMode,
        operatorMode: effectiveOperatorMode,
        yapMode: effectiveYapMode,
        dataDir: effectiveConfig.dataDir,
        ...(effectiveConfig.instructions === undefined ? {} : { instructions: effectiveConfig.instructions }),
        remoteInstructions: [...remoteInstructionCache.values()],
        ...(effectiveConfig.skills === undefined ? {} : { skills: effectiveConfig.skills }),
        remoteSkills: remoteSkillCatalogs.map(remoteSkillToCatalogSkillInfo),
        debug,
        onInstructionPaths: (paths) => {
          instructionPaths = paths;
        },
        onAmbientInstructions: (files) => {
          ambientInstructions = files;
        },
        onSkills: (skills) => {
          discoveredSkills = skills;
        },
      }),
      instructionPaths,
      openingAmbientInstructions: ambientInstructions.map((file) => ({ ...file })),
      ambientInstructions,
      loadedNestedInstructions: new Map(),
      remoteInstructionCache,
      remoteInstructionUrlsKey,
      startupSkillPaths: discoveredSkills.map((skill) => skill.path),
      discoveredSkills,
      remoteSkillCatalogs,
      remoteSkillCatalogStatus,
      createdAt: now,
      updatedAt: now,
      ...(clientSystemPrompt === undefined ? {} : { clientSystemPrompt }),
      ...(disabledTools === undefined ? {} : { disabledTools }),
      ...(options?.subagentParentSessionId === undefined ? {} : { subagentParentSessionId: options.subagentParentSessionId }),
      model: effectiveConfig.model,
      reasoningEffort: effectiveConfig.reasoningEffort ?? "default",
      config: structuredClone(effectiveConfig),
      configGeneration: options?.configGeneration ?? this.rt.configReloadGeneration,
      fullAccess,
      ...(efficientModeOverride === undefined ? {} : { efficientMode: efficientModeOverride }),
      efficientModeInjected: effectiveEfficientMode,
      ...(operatorModeOverride === undefined ? {} : { operatorMode: operatorModeOverride }),
      operatorModeInjected: effectiveOperatorMode,
      ...(yapModeOverride === undefined ? {} : { yapMode: yapModeOverride }),
      yapModeInjected: effectiveYapMode,
      ...(initialContextWindow === undefined ? {} : { contextWindow: initialContextWindow }),
      ...(initialTotalContextWindow === undefined
        ? {}
        : { totalContextWindow: initialTotalContextWindow }),
      messages: [],
      archivedMessages: [],
      transcript: [],
      mcpTools: [],
      shellJobs: new ShellJobManager(),
      todos: [],
      loadedSkills: [],
      childSessionIds: [],
      cursors: [],
      undoStack: [],
      redoStack: [],
      hooks: [],
      pluginTools: [],
      extensionsLoaded: false,
      // A new session cannot have saved subagents yet, so there is nothing to look up.
      storedSubagentsLoaded: true,
      storedSubagentSummaries: new Map(),
    };
    if (options?.persist !== false) {
      const saveStarted = performance.now();
      let saveStatus = "failed";
      try {
        await this.rt.store.saveAsync(toStoredSession(session));
        saveStatus = "completed";
      } finally {
        debug?.(`Performance: initial session save session=${session.id} status=${saveStatus} duration_ms=${Math.round(performance.now() - saveStarted)}`);
      }
    }
    debug?.(`Performance: session setup finished session=${session.id} duration_ms=${Math.round(performance.now() - started)}`);
    return session;
  }

  hydrateLoadedSession(
    stored: StoredSession,
    cwd?: string,
    additionalDirectories?: readonly string[],
    clientSystemPrompt?: ClientSystemPrompt,
    options?: {
      config?: HarnessConfig;
      configGeneration?: number;
      remoteInstructionCache?: Map<string, InstructionFile>;
      remoteSkillCatalogs?: RemoteSkillCatalogEntry[];
      remoteSkillCatalogStatus?: Record<string, RemoteSkillCatalogOutcome>;
    },
  ): AgentSession {
    const effectiveConfig = options?.config ?? this.rt.config;
    const effectiveCwd = cwd ?? stored.cwd;
    const effectiveAdditional =
      additionalDirectories !== undefined
        ? additionalDirectories
        : stored.additionalDirectories;
    const fullAccess = stored.fullAccess ?? (effectiveConfig.fullAccess === true);
    const efficientModeOverride = stored.efficientMode;
    const effectiveEfficientMode = efficientModeOverride ?? (effectiveConfig.efficientMode === true);
    const operatorModeOverride = stored.operatorMode;
    const effectiveOperatorMode = operatorModeOverride ?? (effectiveConfig.operatorMode === true);
    const yapModeOverride = stored.yapMode;
    const effectiveYapMode = yapModeOverride ?? (effectiveConfig.yapMode === true);
    const workspace = new Workspace(effectiveCwd, effectiveAdditional, {
      allowOutsideRoots: fullAccess,
      privateDirectories: privateStoragePaths(effectiveConfig.dataDir),
      ...(effectiveConfig.dataDir
        ? {
            privateSkillCacheRoot: remoteSkillsCacheRoot(effectiveConfig.dataDir),
            privateSessionsRoot: path.resolve(effectiveConfig.dataDir, "sessions"),
          }
        : {}),
      canReadSkillCompanions: (dir) => canReadSkillCompanions(effectiveConfig.dataDir, dir),
    });
    const effectiveSystemPrompt = clientSystemPrompt ?? stored.clientSystemPrompt;
    const archivedMessages = [...(stored.archivedMessages ?? [])];
  trimArchivedMessages(
      archivedMessages,
      Math.max(1, Math.floor(effectiveConfig.archivedMessageLimit ?? DEFAULT_ARCHIVED_MESSAGE_LIMIT)),
    );
    const remoteInstructionCache = options?.remoteInstructionCache ?? new Map<string, InstructionFile>();
    const remoteSkillCatalogs = options?.remoteSkillCatalogs ?? [];
    const remoteSkillCatalogStatus = options?.remoteSkillCatalogStatus;
    const remoteInstructionUrlsKey = JSON.stringify(
      (effectiveConfig.instructions ?? []).map((entry) => entry.trim()).filter(isInstructionUrl),
    );
    let instructionPaths: string[] = [];
    let ambientInstructions: InstructionFile[] = [];
    let discoveredSkills: SkillInfo[] = [];
    const hydratedMessages = stored.messages.filter((message) => message?.instructionUpdate !== true);
    const strippedInstructionUpdates = hydratedMessages.length !== stored.messages.length;
    const hydratedSkillPaths = new Set<string>();
    for (const message of hydratedMessages) {
      if (Array.isArray(message?.discoveredSkillPaths)) {
        for (const p of message.discoveredSkillPaths) {
          if (typeof p === "string") hydratedSkillPaths.add(p);
        }
      }
    }
    for (const loaded of stored.loadedSkills ?? []) {
      if (typeof loaded?.path === "string") hydratedSkillPaths.add(loaded.path);
    }
    const hydratedValidSkillsByPath =
      hydratedSkillPaths.size > 0
        ? loadSkillsByPaths(workspace.roots, [...hydratedSkillPaths], undefined, undefined, {
            metadataOnly: true,
            ...(effectiveConfig.skills === undefined ? {} : { configuredSkills: effectiveConfig.skills }),
            dataDir: effectiveConfig.dataDir,
            remoteSkillCatalogs,
            ...(remoteSkillCatalogStatus === undefined ? {} : { remoteSkillCatalogStatus }),
          })
        : new Map<string, SkillInfo>();
    const hydratedExtraSkills = [...hydratedValidSkillsByPath.values()];
    for (const loaded of stored.loadedSkills ?? []) {
      if (typeof loaded?.path === "string" && hydratedValidSkillsByPath.has(loaded.path)) {
        workspace.allowReadableSkillDir(path.dirname(loaded.path));
      }
    }
    workspace.allowReadableDir(this.rt.store.tempImageDirectory(stored.id));
    const isSubagentSession = stored.subagentParentSessionId !== undefined;
    // Standalone resume of a subagent has no live parent session, so keep both ask_user and message_parent disabled;
    // resolveManagedSubagent re-enables message_parent when attaching the subagent to its live parent.
    const loadedDisabledTools = isSubagentSession
      ? [...new Set([...SUBAGENT_TOOL_NAMES, "restore_git", "ask_user", "message_parent"])]
      : undefined;
    const systemPrompt = buildSystemPrompt(workspace, effectiveSystemPrompt, {
      ...(loadedDisabledTools === undefined ? {} : { disabledTools: loadedDisabledTools }),
      fullAccess,
      efficientMode: effectiveEfficientMode,
      operatorMode: effectiveOperatorMode,
      yapMode: effectiveYapMode,
      dataDir: effectiveConfig.dataDir,
      ...(effectiveConfig.instructions === undefined ? {} : { instructions: effectiveConfig.instructions }),
      remoteInstructions: [...remoteInstructionCache.values()],
      ...(effectiveConfig.skills === undefined ? {} : { skills: effectiveConfig.skills }),
      remoteSkills: remoteSkillCatalogs.map(remoteSkillToCatalogSkillInfo),
      debug: this.rt.context.performanceLogger(effectiveConfig),
      onInstructionPaths: (paths) => {
        instructionPaths = paths;
      },
      onAmbientInstructions: (files) => {
        ambientInstructions = files;
      },
      onSkills: (skills) => {
        discoveredSkills = skills;
      },
    });
    const mergedHydratedSkills = mergeDiscoveredSkills(discoveredSkills, hydratedExtraSkills);
    const filteredHydrated = filterSkillDiscoveryMessages(
      hydratedMessages,
      hydratedValidSkillsByPath,
      workspace.cwd,
      mergedHydratedSkills,
    );
    const strippedResumeMessages = strippedInstructionUpdates || filteredHydrated.changed;
    const compactedTranscript = compactTranscriptForStorage(stored.transcript);
    const pendingTranscriptSnapshotCompaction = compactedTranscript !== stored.transcript;
    const loadedModel = stored.model ?? effectiveConfig.model;
    const savedModelMeta = effectiveConfig.modelCatalog?.[loadedModel];
    const initialContextWindow = effectiveConfig.contextWindow ?? modelInputLimit(savedModelMeta);
    const initialTotalContextWindow =
      effectiveConfig.contextWindow ?? modelTotalContextWindow(savedModelMeta);
    const session: AgentSession = {
      ...stored,
      cwd: workspace.cwd,
      additionalDirectories: [...workspace.roots.slice(1)],
      workspace,
      systemPrompt,
      instructionPaths,
      openingAmbientInstructions: ambientInstructions.map((file) => ({ ...file })),
      ambientInstructions,
      loadedNestedInstructions: extractLoadedNestedInstructions(filteredHydrated.messages, workspace),
      remoteInstructionCache,
      remoteInstructionUrlsKey,
      startupSkillPaths: discoveredSkills.map((skill) => skill.path),
      discoveredSkills: mergedHydratedSkills,
      remoteSkillCatalogs,
      ...(remoteSkillCatalogStatus === undefined ? {} : { remoteSkillCatalogStatus }),
      ...(effectiveSystemPrompt === undefined
        ? { clientSystemPrompt: undefined }
        : { clientSystemPrompt: effectiveSystemPrompt }),
      model: loadedModel,
      // An old "off" omitted the setting on the wire. Only newly saved "disabled" is explicit.
      reasoningEffort: stored.reasoningEffort === "default" || stored.reasoningEffort === "off"
        ? "default"
        : stored.reasoningEffort === "disabled"
          ? "off"
          : parseReasoningEffort(stored.reasoningEffort) ?? effectiveConfig.reasoningEffort ?? "default",
      config: structuredClone(effectiveConfig),
      configGeneration: options?.configGeneration ?? this.rt.configReloadGeneration,
      fullAccess,
      ...(loadedDisabledTools === undefined ? {} : { disabledTools: loadedDisabledTools }),
      planMode: stored.planMode === true,
      approvedWebSites:
        stored.approvedWebSites !== undefined && stored.approvedWebSites.length > 0
          ? new Set(stored.approvedWebSites)
          : undefined,
      ...(efficientModeOverride === undefined ? { efficientMode: undefined } : { efficientMode: efficientModeOverride }),
      efficientModeInjected: effectiveEfficientMode,
      ...(operatorModeOverride === undefined ? { operatorMode: undefined } : { operatorMode: operatorModeOverride }),
      operatorModeInjected: effectiveOperatorMode,
      ...(yapModeOverride === undefined ? { yapMode: undefined } : { yapMode: yapModeOverride }),
      yapModeInjected: effectiveYapMode,
      ...(initialContextWindow === undefined ? {} : { contextWindow: initialContextWindow }),
      ...(initialTotalContextWindow === undefined
        ? {}
        : { totalContextWindow: initialTotalContextWindow }),
      ...(stored.tokenUsage === undefined ? {} : { tokenUsage: { ...stored.tokenUsage } }),
      ...(strippedResumeMessages
        ? {
            providerPromptTokens: undefined,
            providerPromptMessageCount: undefined,
            providerPromptToolsFingerprint: undefined,
            providerPromptToolsUnverified: undefined,
          }
        : stored.providerPromptTokens !== undefined &&
            stored.providerPromptToolsFingerprint === undefined
          ? { providerPromptToolsUnverified: true }
          : {}),
      messages: filteredHydrated.messages,
      archivedMessages: [...archivedMessages],
      transcript: compactedTranscript,
      ...(pendingTranscriptSnapshotCompaction ? { pendingTranscriptSnapshotCompaction: true } : {}),
      mcpTools: [],
      shellJobs: new ShellJobManager(),
      todos: stored.todos ?? [],
      loadedSkills: stored.loadedSkills ?? [],
      childSessionIds: stored.childSessionIds ?? [],
      cursors: stored.cursors ?? [],
      undoStack: [],
      redoStack: [],
      hooks: [],
      pluginTools: [],
      extensionsLoaded: false,
      providerResponseState:
        !strippedResumeMessages &&
        stored.responsesChainingDisabled !== true &&
        stored.providerResponseId !== undefined &&
        stored.providerResponseNextInputIndex !== undefined
          ? {
              responseId: stored.providerResponseId,
              nextInputIndex: stored.providerResponseNextInputIndex,
            }
          : undefined,
      ...(stored.responsesChainingDisabled === true ? { responsesChainingDisabled: true } : {}),
      deleted: false,
    };
    this.rt.context.repairSessionHistory(session);
    return session;
  }

  cancelForegroundCommand(session: AgentSession, commandId: string): ForegroundCancelResult {
    const direct = session.shellJobs.cancelForeground(commandId);
    if (direct.status !== "not_found") return direct;
    for (const subagent of session.subagents?.values() ?? []) {
      const nested = this.cancelForegroundCommand(subagent.session, commandId);
      if (nested.status !== "not_found") return nested;
    }
    return direct;
  }

  async loadSessionAsync(
    id: string,
    cwd?: string,
    additionalDirectories?: readonly string[],
    clientSystemPrompt?: ClientSystemPrompt,
    options?: { persist?: boolean; config?: HarnessConfig; configGeneration?: number },
  ): Promise<AgentSession> {
    const effectiveConfig = options?.config ?? this.rt.config;
    const [remoteInstructionCache, remoteSkillState] = await Promise.all([
      fetchConfiguredRemoteInstructions(effectiveConfig.instructions, {
        allowLocalWebRequests: effectiveConfig.allowLocalWebRequests === true,
        debug: this.rt.context.performanceLogger(effectiveConfig),
      }),
      fetchRemoteSkillCatalogState(effectiveConfig.skills, {
        dataDir: effectiveConfig.dataDir,
        preserveSkills: this.activeSessionSkills(),
        allowLocalWebRequests: effectiveConfig.allowLocalWebRequests === true,
        debug: this.rt.context.performanceLogger(effectiveConfig),
      }),
    ]);
    const hydrateOptions = {
      ...options,
      remoteInstructionCache,
      remoteSkillCatalogs: remoteSkillState.entries,
      remoteSkillCatalogStatus: remoteSkillState.statusByHash,
    };
    if (options?.persist === false) {
      const stored = await this.rt.store.loadAsync(id);
      return this.hydrateLoadedSession(stored, cwd, additionalDirectories, clientSystemPrompt, hydrateOptions);
    }
    let session!: AgentSession;
    await this.rt.store.updateAsync(id, (stored) => {
      session = this.hydrateLoadedSession(stored, cwd, additionalDirectories, clientSystemPrompt, hydrateOptions);
      session.updatedAt = new Date().toISOString();
      const hydrated = toStoredSession(session);
      Object.assign(stored, hydrated);
      for (const key of ["providerResponseId", "providerResponseNextInputIndex", "providerPromptTokens", "providerPromptMessageCount", "providerPromptToolsFingerprint"] as const) {
        if (hydrated[key] === undefined) delete stored[key];
      }
      session.pendingTokenUsagePersist = false;
      return true;
    });
    return session;
  }

  async forkSession(
    source: AgentSession,
    cwd?: string,
    additionalDirectories?: readonly string[],
    clientSystemPrompt?: ClientSystemPrompt,
    options?: { linkParent?: boolean; persist?: boolean; checkpoint?: SessionCheckpoint },
  ): Promise<AgentSession> {
    const now = new Date().toISOString();
    const sourceCfg = this.rt.context.configForSession(source);
    const fullAccess = source.fullAccess === true;
    const efficientModeOverride = source.efficientMode;
    const effectiveEfficientMode = efficientModeOverride ?? (sourceCfg.efficientMode === true);
    const operatorModeOverride = source.operatorMode;
    const effectiveOperatorMode = operatorModeOverride ?? (sourceCfg.operatorMode === true);
    const yapModeOverride = source.yapMode;
    const effectiveYapMode = yapModeOverride ?? (sourceCfg.yapMode === true);
    const workspace = new Workspace(
      cwd ?? source.cwd,
      additionalDirectories !== undefined
        ? additionalDirectories
        : source.additionalDirectories,
      {
        allowOutsideRoots: fullAccess,
        privateDirectories: privateStoragePaths(sourceCfg.dataDir),
        ...(sourceCfg.dataDir
          ? {
              privateSkillCacheRoot: remoteSkillsCacheRoot(sourceCfg.dataDir),
              privateSessionsRoot: path.resolve(sourceCfg.dataDir, "sessions"),
            }
          : {}),
        canReadSkillCompanions: (dir) => canReadSkillCompanions(sourceCfg.dataDir, dir),
      },
    );
    const effectiveSystemPrompt = clientSystemPrompt ?? source.clientSystemPrompt;
    const forkedArchived = structuredClone(source.archivedMessages);
  trimArchivedMessages(forkedArchived, this.rt.context.archivedMessageLimit(source));
    const forkSkillsDisabled = (source.disabledTools ?? []).includes("skill");
    const [remoteInstructionCache, remoteSkillState] = await Promise.all([
      fetchConfiguredRemoteInstructions(sourceCfg.instructions, {
        allowLocalWebRequests: sourceCfg.allowLocalWebRequests === true,
        previousCache: source.remoteInstructionCache,
        debug: this.rt.context.performanceLogger(sourceCfg),
      }),
      forkSkillsDisabled
        ? Promise.resolve({
            entries: [] as RemoteSkillCatalogEntry[],
            statusByHash: {} as Record<string, RemoteSkillCatalogOutcome> | undefined,
          })
        : source.remoteSkillCatalogs !== undefined
          ? Promise.resolve({
              entries: [...source.remoteSkillCatalogs],
              statusByHash:
                source.remoteSkillCatalogStatus === undefined
                  ? undefined
                  : { ...source.remoteSkillCatalogStatus },
            })
          : fetchRemoteSkillCatalogState(sourceCfg.skills, {
              dataDir: sourceCfg.dataDir,
              preserveSkills: this.activeSessionSkills(),
              allowLocalWebRequests: sourceCfg.allowLocalWebRequests === true,
              debug: this.rt.context.performanceLogger(sourceCfg),
            }),
    ]);
    const remoteSkillCatalogs = remoteSkillState.entries;
    const remoteSkillCatalogStatus = remoteSkillState.statusByHash;
    const remoteInstructionUrlsKey = JSON.stringify(
      (sourceCfg.instructions ?? []).map((entry) => entry.trim()).filter(isInstructionUrl),
    );
    let instructionPaths: string[] = [];
    let ambientInstructions: InstructionFile[] = [];
    let discoveredSkills: SkillInfo[] = [];
    const forkedCandidateMessages = source.messages.filter((message) => message?.instructionUpdate !== true);
    const forkedSkillPaths = new Set<string>();
    for (const message of forkedCandidateMessages) {
      if (Array.isArray(message?.discoveredSkillPaths)) {
        for (const p of message.discoveredSkillPaths) {
          if (typeof p === "string") forkedSkillPaths.add(p);
        }
      }
    }
    for (const loaded of source.loadedSkills ?? []) {
      if (typeof loaded?.path === "string") forkedSkillPaths.add(loaded.path);
    }
    const forkedValidSkillsByPath =
      forkedSkillPaths.size > 0
        ? loadSkillsByPaths(workspace.roots, [...forkedSkillPaths], undefined, undefined, {
            metadataOnly: true,
            ...(sourceCfg.skills === undefined ? {} : { configuredSkills: sourceCfg.skills }),
            dataDir: sourceCfg.dataDir,
            remoteSkillCatalogs,
            ...(remoteSkillCatalogStatus === undefined ? {} : { remoteSkillCatalogStatus }),
          })
        : new Map<string, SkillInfo>();
    const forkedExtraSkills = [...forkedValidSkillsByPath.values()];
    for (const loaded of source.loadedSkills ?? []) {
      if (typeof loaded?.path === "string" && forkedValidSkillsByPath.has(loaded.path)) {
        workspace.allowReadableSkillDir(path.dirname(loaded.path));
      }
    }
    const forkedSystemPrompt = buildSystemPrompt(workspace, effectiveSystemPrompt, {
      ...(source.disabledTools === undefined ? {} : { disabledTools: source.disabledTools }),
      fullAccess,
      efficientMode: effectiveEfficientMode,
      operatorMode: effectiveOperatorMode,
      yapMode: effectiveYapMode,
      dataDir: sourceCfg.dataDir,
      ...(sourceCfg.instructions === undefined ? {} : { instructions: sourceCfg.instructions }),
      remoteInstructions: [...remoteInstructionCache.values()],
      ...(sourceCfg.skills === undefined ? {} : { skills: sourceCfg.skills }),
      remoteSkills: remoteSkillCatalogs.map(remoteSkillToCatalogSkillInfo),
      debug: this.rt.context.performanceLogger(sourceCfg),
      onInstructionPaths: (paths) => {
        instructionPaths = paths;
      },
      onAmbientInstructions: (files) => {
        ambientInstructions = files;
      },
      onSkills: (skills) => {
        discoveredSkills = skills;
      },
    });
    const mergedForkedSkills = mergeDiscoveredSkills(discoveredSkills, forkedExtraSkills);
    const forkedSourceMessages = filterSkillDiscoveryMessages(
      forkedCandidateMessages,
      forkedValidSkillsByPath,
      workspace.cwd,
      mergedForkedSkills,
    ).messages;
    const session: AgentSession = {
      id: newId("ph"),
      cwd: workspace.cwd,
      additionalDirectories: [...workspace.roots.slice(1)],
      workspace,
      systemPrompt: forkedSystemPrompt,
      instructionPaths,
      openingAmbientInstructions: ambientInstructions.map((file) => ({ ...file })),
      ambientInstructions,
      loadedNestedInstructions: extractLoadedNestedInstructions(
        forkedSourceMessages,
        workspace,
      ),
      remoteInstructionCache,
      remoteInstructionUrlsKey,
      startupSkillPaths: discoveredSkills.map((skill) => skill.path),
      discoveredSkills: mergedForkedSkills,
      remoteSkillCatalogs,
      ...(remoteSkillCatalogStatus === undefined ? {} : { remoteSkillCatalogStatus }),
      ...(effectiveSystemPrompt === undefined
        ? {}
        : { clientSystemPrompt: effectiveSystemPrompt }),
      ...(source.disabledTools === undefined
        ? {}
        : { disabledTools: [...source.disabledTools] }),
      createdAt: now,
      updatedAt: now,
      ...(source.title === undefined ? {} : { title: source.title }),
      ...(source.titleManuallySet === true ? { titleManuallySet: true } : {}),
      model: source.model,
      reasoningEffort: source.reasoningEffort,
      supportsImages: source.supportsImages,
      supportsPdf: source.supportsPdf,
      supportsAudio: source.supportsAudio,
      inputModalities: source.inputModalities,
      supportedEfforts: source.supportedEfforts,
      fullAccess,
      planMode: source.planMode === true,
      ...(source.approvedWebSites !== undefined && source.approvedWebSites.size > 0
        ? { approvedWebSites: new Set(source.approvedWebSites) }
        : {}),
      ...(efficientModeOverride === undefined ? {} : { efficientMode: efficientModeOverride }),
      efficientModeInjected: effectiveEfficientMode,
      ...(operatorModeOverride === undefined ? {} : { operatorMode: operatorModeOverride }),
      operatorModeInjected: effectiveOperatorMode,
      ...(yapModeOverride === undefined ? {} : { yapMode: yapModeOverride }),
      yapModeInjected: effectiveYapMode,
      ...(source.contextWindow === undefined ? {} : { contextWindow: source.contextWindow }),
      ...(source.totalContextWindow === undefined
        ? {}
        : { totalContextWindow: source.totalContextWindow }),
      ...(source.maxOutputTokens === undefined
        ? {}
        : { maxOutputTokens: source.maxOutputTokens }),
      ...(source.historySummary === undefined
        ? {}
        : { historySummary: source.historySummary }),
      ...(source.lastCompaction === undefined
        ? {}
        : { lastCompaction: { ...source.lastCompaction } }),
      ...(source.contextUsedTokens === undefined
        ? {}
        : { contextUsedTokens: source.contextUsedTokens }),
      ...(source.providerPromptTokens === undefined
        ? {}
        : { providerPromptTokens: source.providerPromptTokens }),
      ...(source.providerPromptMessageCount === undefined
        ? {}
        : { providerPromptMessageCount: source.providerPromptMessageCount }),
      ...(source.providerPromptToolsFingerprint === undefined
        ? {}
        : { providerPromptToolsFingerprint: source.providerPromptToolsFingerprint }),
      ...(source.providerPromptToolsUnverified === true
        ? { providerPromptToolsUnverified: true }
        : {}),
      ...(source.tokenEstimateRatio === undefined
        ? {}
        : { tokenEstimateRatio: source.tokenEstimateRatio }),
      ...(source.learnedRequestByteLimit === undefined
        ? {}
        : { learnedRequestByteLimit: source.learnedRequestByteLimit }),
      ...(source.lastCacheUsage === undefined ? {} : { lastCacheUsage: { ...source.lastCacheUsage } }),
      messages: structuredClone(forkedSourceMessages),
      archivedMessages: forkedArchived,
      // Child session IDs are owned by the original session; do not reparent
      // historical child streams when a conversation is forked.
      transcript: structuredClone(source.transcript.filter((entry) => !entry.event?.type.startsWith("subagent_"))),
      mcpTools: [],
      shellJobs: new ShellJobManager(),
      todos: structuredClone(source.todos ?? []),
      loadedSkills: (source.loadedSkills ?? []).map((skill) => ({ ...skill })),
      parentSessionId: source.id,
      childSessionIds: [],
      cursors: [],
      undoStack: [],
      redoStack: [],
      hooks: [],
      pluginTools: [],
      extensionsLoaded: false,
      config: structuredClone(this.rt.context.configForSession(source)),
      configGeneration: source.configGeneration ?? this.rt.configReloadGeneration,
      storedSubagentsLoaded: true,
      storedSubagentSummaries: new Map(),
      deleted: false,
    };
    if (options?.checkpoint !== undefined) {
      this.rt.checkpoints.applyCursorCheckpoint(session, structuredClone(options.checkpoint));
      session.transcript = session.transcript.filter((entry) => !entry.event?.type.startsWith("subagent_"));
    }
    const sourceTempDir = this.rt.store.tempImageDirectory(source.id);
    const forkTempDir = this.rt.store.tempImageDirectory(session.id);
    const forkReferences = {
      messages: session.messages,
      archivedMessages: session.archivedMessages,
      transcript: session.transcript,
      historySummary: session.historySummary,
      todos: session.todos,
    };
    try {
      await this.rt.store.copyShellOutputAsync(source.id, session.id, { referencedBy: forkReferences });
      await this.rt.store.copyTempImagesAsync(source.id, session.id, { referencedBy: forkReferences });
      session.workspace.allowReadableDir(forkTempDir);
      if (sourceTempDir !== forkTempDir) {
        const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
        const canonicalizeDir = (dir: string): string => {
          try {
            return path.join(fs.realpathSync.native(path.dirname(dir)), path.basename(dir));
          } catch {
            return dir;
          }
        };
        const pairs: Array<[string, string]> = [[sourceTempDir, forkTempDir]];
        const canonicalSource = canonicalizeDir(sourceTempDir);
        const canonicalFork = canonicalizeDir(forkTempDir);
        if (canonicalSource !== sourceTempDir && canonicalSource !== canonicalFork) {
          pairs.push([canonicalSource, canonicalFork]);
        }
        const rewriters = pairs.map(([fromDir, toDir]) => {
          const fromJson = JSON.stringify(fromDir).slice(1, -1);
          const toJson = JSON.stringify(toDir).slice(1, -1);
          const toPosix = path.sep === "/" ? toDir : toDir.replaceAll(path.sep, "/");
          const winPathPattern =
            process.platform === "win32"
              ? new RegExp(
                  escapeRegex(fromDir).replace(/(?:\\\\|\/)+/gu, "(?:\\\\\\\\|[\\\\/])+"),
                  "giu",
                )
              : undefined;
          return (text: string): string => {
            if (winPathPattern !== undefined) {
              return text.replace(winPathPattern, (match) =>
                match.slice(2).includes("\\\\") ? toJson : match.includes("\\") ? toDir : toPosix,
              );
            }
            let next = text;
            if (fromJson !== fromDir && next.includes(fromJson)) {
              next = next.replaceAll(fromJson, toJson);
            }
            if (next.includes(fromDir)) {
              next = next.replaceAll(fromDir, toDir);
            }
            return next;
          };
        });
        const rewriteTempDir = (text: string): string => {
          let next = text;
          for (const rewrite of rewriters) next = rewrite(next);
          return next;
        };
        const rewriteValue = (value: unknown): void => {
          if (value === null || typeof value !== "object") return;
          if (Array.isArray(value)) {
            for (let i = 0; i < value.length; i++) {
              const item = value[i];
              if (typeof item === "string") value[i] = rewriteTempDir(item);
              else rewriteValue(item);
            }
            return;
          }
          const record = value as Record<string, unknown>;
          const isMediaPart = record.type === "image" || record.type === "audio" || record.type === "file";
          for (const key of Object.keys(record)) {
            if (isMediaPart && key === "data") continue;
            const nested = record[key];
            if (typeof nested === "string") record[key] = rewriteTempDir(nested);
            else rewriteValue(nested);
          }
        };
        rewriteValue(session.messages);
        rewriteValue(session.archivedMessages);
        if (session.historySummary !== undefined) {
          session.historySummary = rewriteTempDir(session.historySummary);
        }
        rewriteValue(session.transcript);
        rewriteValue(session.todos);
      }
      if (options?.persist !== false) {
        await this.rt.store.saveAsync(toStoredSession(session));
      }
      if (options?.linkParent !== false) await this.linkForkAsync(source, session);
    } catch (error) {
      await this.rt.store.deleteAsync(session.id).catch(() => {});
      throw error;
    }
    return session;
  }

  async linkForkAsync(source: AgentSession, forked: AgentSession): Promise<void> {
    if (source.deleted === true) {
      throw new SessionNotFoundError(`Unknown session: ${source.id}`);
    }
    const previous = source.childSessionIds;
    source.childSessionIds = [...(previous ?? []), forked.id];
    try {
      await this.persistSessionAsync(source, undefined, { requireExisting: true });
    } catch (error) {
      source.childSessionIds = previous;
      throw error;
    }
  }

  async branchSessionAsync(source: AgentSession, title?: string): Promise<AgentSession> {
    const branch = await this.forkSession(source, undefined, undefined, undefined, {
      linkParent: false,
      persist: false,
    });
    const requested = title?.trim();
    if (requested !== undefined && requested.length > 0) {
      branch.title = requested.length <= 100 ? requested : `${requested.slice(0, 97)}...`;
      branch.titleManuallySet = true;
    }
    try {
      await this.persistSessionAsync(branch);
      await this.linkForkAsync(source, branch);
    } catch (error) {
      await this.rt.store.deleteAsync(branch.id).catch(() => {});
      throw error;
    }
    return branch;
  }

  async persistSessionAsync(
    session: AgentSession,
    host?: AgentHost,
    options?: { requireExisting?: boolean; writeSummary?: boolean },
  ): Promise<void> {
    if (session.deleted === true) return;
    const tokenUsageAtStart = session.tokenUsage;
    try {
      session.updatedAt = new Date().toISOString();
      const compactSnapshot = session.pendingTranscriptSnapshotCompaction === true;
      await this.rt.store.saveAsync(
        toStoredSession(session),
        compactSnapshot ? { ...options, compactSnapshot: true } : options,
      );
      if (compactSnapshot) {
        session.pendingTranscriptSnapshotCompaction = undefined;
      }
      if (session.tokenUsage === tokenUsageAtStart) {
        session.pendingTokenUsagePersist = false;
      }
    } catch (error) {
      host?.debug?.(`Could not save session ${session.id}: ${errorMessage(error)}`);
      throw error;
    }
  }

  setSessionModel(session: AgentSession, model: string): void {
    if (session.model === model) return;
    session.model = model;
    const sessionCfg = this.rt.context.configForSession(session);
    const savedModelMeta = sessionCfg.modelCatalog?.[model];
    session.contextWindow = sessionCfg.contextWindow ?? modelInputLimit(savedModelMeta);
    session.totalContextWindow =
      sessionCfg.contextWindow ?? modelTotalContextWindow(savedModelMeta);
    session.maxOutputTokens = savedModelMeta?.maxOutputTokens;
    session.supportsImages = undefined;
    session.supportsPdf = undefined;
    session.supportsAudio = undefined;
    session.inputModalities = undefined;
    session.supportedEfforts = undefined;
    session.compactionOutputCap = undefined;
    session.learnedMaxOutputTokens = undefined;
    session.providerPromptTokens = undefined;
    session.providerPromptMessageCount = undefined;
    session.providerPromptToolsFingerprint = undefined;
    session.providerPromptToolsUnverified = undefined;
    session.tokenEstimateRatio = undefined;
    session.learnedRequestByteLimit = undefined;
    session.providerResponseState = undefined;
    session.responsesChainingDisabled = false;
    session.reasoningIncludeDisabled = false;
    session.promptCacheKeyDisabled = false;
    this.rt.compaction.resetPrecompute(session, true);
  }

  setSessionFullAccess(session: AgentSession, fullAccess: boolean): void {
    if (session.fullAccess === fullAccess && session.workspace.allowOutsideRoots === fullAccess) {
      return;
    }
    session.fullAccess = fullAccess;
    session.workspace.allowOutsideRoots = fullAccess;
    if (session.messages.length === 0) {
      session.fullAccessToggledMidSession = undefined;
      const effectiveEfficientMode = this.rt.context.effectiveEfficientMode(session);
      const effectiveOperatorMode = this.rt.context.effectiveOperatorMode(session);
      const effectiveYapMode = this.rt.context.effectiveYapMode(session);
      const sessionCfg = this.rt.context.configForSession(session);
      session.systemPrompt = buildSystemPrompt(session.workspace, session.clientSystemPrompt, {
        ...(session.disabledTools === undefined ? {} : { disabledTools: session.disabledTools }),
        fullAccess,
        efficientMode: effectiveEfficientMode,
        operatorMode: effectiveOperatorMode,
        yapMode: effectiveYapMode,
        dataDir: sessionCfg.dataDir,
        ...(sessionCfg.instructions === undefined ? {} : { instructions: sessionCfg.instructions }),
        ...(session.remoteInstructionCache === undefined
          ? {}
          : { remoteInstructions: [...session.remoteInstructionCache.values()] }),
        ...(sessionCfg.skills === undefined ? {} : { skills: sessionCfg.skills }),
        ...(session.remoteSkillCatalogs === undefined
          ? {}
          : { remoteSkills: session.remoteSkillCatalogs.map(remoteSkillToCatalogSkillInfo) }),
        debug: this.rt.context.performanceLogger(sessionCfg),
        onInstructionPaths: (paths) => {
          session.instructionPaths = paths;
        },
        onAmbientInstructions: (files) => {
          session.openingAmbientInstructions = files.map((file) => ({ ...file }));
          session.ambientInstructions = files;
        },
        onSkills: (skills) => {
          session.startupSkillPaths = skills.map((skill) => skill.path);
          session.discoveredSkills = skills;
        },
      });
      session.efficientModeInjected = effectiveEfficientMode;
      session.operatorModeInjected = effectiveOperatorMode;
      session.yapModeInjected = effectiveYapMode;
    } else {
      session.fullAccessToggledMidSession = true;
    }
    for (const child of session.activeSubagents ?? []) {
      this.setSessionFullAccess(child, fullAccess);
    }
    for (const entry of session.subagents?.values() ?? []) {
      this.setSessionFullAccess(entry.session, fullAccess);
    }
  }

  reloadConfig(nextConfig?: HarnessConfig): void {
    const reloaded = nextConfig ?? loadConfig().config;
    const currentDataDir = this.rt.config.dataDir;
    const mutable = this.rt.config as unknown as Record<string, unknown>;
    for (const key of Object.keys(mutable)) {
      delete mutable[key];
    }
    Object.assign(this.rt.config, reloaded, {
      dataDir: currentDataDir,
      ...(this.rt.forceFullAccess ? { fullAccess: true } : {}),
    });
    this.rt.configReloadGeneration += 1;
    this.rt.catalog?.invalidate?.();
    if (this.rt.config.dataDir) {
      const keepSkills = [
        ...(this.rt.config.skills ?? []),
        ...[...(this.rt.activeSessions?.() ?? [])].flatMap((session) => session.config?.skills ?? []),
      ];
      void pruneRemoteSkillsCache(this.rt.config.dataDir, keepSkills).catch(() => {});
    }
  }

  setSessionEfficientMode(session: AgentSession, efficientMode: boolean): void {
    const updated = applyEfficientModeToPrompt(
      session.systemPrompt,
      efficientMode,
      session.efficientModeInjected === true,
    );
    if (
      session.efficientMode === efficientMode &&
      session.systemPrompt === updated.systemPrompt &&
      session.efficientModeInjected === updated.injected
    ) {
      return;
    }
    session.efficientMode = efficientMode;
    session.systemPrompt = updated.systemPrompt;
    session.efficientModeInjected = updated.injected;
    for (const child of session.activeSubagents ?? []) {
      this.setSessionEfficientMode(child, efficientMode);
    }
    for (const entry of session.subagents?.values() ?? []) {
      this.setSessionEfficientMode(entry.session, efficientMode);
    }
  }

  setSessionOperatorMode(session: AgentSession, operatorMode: boolean): void {
    const updated = applyOperatorModeToPrompt(
      session.systemPrompt,
      operatorMode,
      session.operatorModeInjected === true,
      session.efficientModeInjected === true,
    );
    if (
      session.operatorMode === operatorMode &&
      session.systemPrompt === updated.systemPrompt &&
      session.operatorModeInjected === updated.injected
    ) {
      return;
    }
    session.operatorMode = operatorMode;
    session.systemPrompt = updated.systemPrompt;
    session.operatorModeInjected = updated.injected;
    for (const child of session.activeSubagents ?? []) {
      this.setSessionOperatorMode(child, operatorMode);
    }
    for (const entry of session.subagents?.values() ?? []) {
      this.setSessionOperatorMode(entry.session, operatorMode);
    }
  }

  setSessionYapMode(session: AgentSession, yapMode: boolean): void {
    const updated = applyYapModeToPrompt(
      session.systemPrompt,
      yapMode,
      session.yapModeInjected === true,
      session.efficientModeInjected === true,
      session.operatorModeInjected === true,
    );
    if (
      session.yapMode === yapMode &&
      session.systemPrompt === updated.systemPrompt &&
      session.yapModeInjected === updated.injected
    ) {
      return;
    }
    session.yapMode = yapMode;
    session.systemPrompt = updated.systemPrompt;
    session.yapModeInjected = updated.injected;
    for (const child of session.activeSubagents ?? []) {
      this.setSessionYapMode(child, yapMode);
    }
    for (const entry of session.subagents?.values() ?? []) {
      this.setSessionYapMode(entry.session, yapMode);
    }
  }

  async closeConfigUi(): Promise<void> {
    this.binPages.clear();
    this.rt.configUiGeneration += 1;
    const starting = this.rt.configUiStarting;
    const existing = this.rt.configUiServer;
    this.rt.configUiStarting = undefined;
    this.rt.configUiServer = undefined;
    this.rt.configUiStartupWaiters.clear();
    const active = existing ?? (starting !== undefined ? await starting.catch(() => undefined) : undefined);
    if (active !== undefined) {
      await active.close();
    }
  }

  async handleConfigCommand(arg?: string, signal?: AbortSignal, binSession?: AgentSession): Promise<string> {
    if (signal?.aborted) return "";
    const normalized = (arg ?? "").trim().toLowerCase();
    if (normalized === "close" || normalized === "stop") {
      if (this.rt.configUiServer === undefined && this.rt.configUiStarting === undefined) {
        return `${APP_TITLE} settings helper is not running.`;
      }
      await this.closeConfigUi();
      return `Closed the ${APP_TITLE} settings helper.`;
    }
    const noOpen = normalized === "--no-open" || normalized === "no-open";
    if (normalized.length > 0 && !noOpen) {
      return "Usage: /config [--no-open|close]";
    }
    let handle = this.rt.configUiServer;
    if (handle === undefined) {
      const waiter = { signal };
      this.rt.configUiStartupWaiters.add(waiter);
      if (this.rt.configUiStarting === undefined) {
        const generation = this.rt.configUiGeneration;
        this.rt.configUiStarting = (async () => {
          const { startConfigUiServer } = await import("../configUi.js");
          const started = await startConfigUiServer({
            open: false,
            allowSaveWhileRunning: true,
            recycleBinPage: (key) => this.binPages.get(key)?.page,
            onSaved: () => {
              this.reloadConfig();
            },
          });
          const hasLiveWaiter = [...this.rt.configUiStartupWaiters].some((entry) => !entry.signal?.aborted);
          if (this.rt.configUiGeneration !== generation || !hasLiveWaiter) {
            await started.close();
            return undefined;
          }
          this.rt.configUiServer = started;
          void started.waitUntilClosed().then(() => {
            if (this.rt.configUiServer === started) {
              this.rt.configUiServer = undefined;
              this.binPages.clear();
            }
          });
          return started;
        })().finally(() => {
          if (this.rt.configUiGeneration === generation) {
            this.rt.configUiStarting = undefined;
            this.rt.configUiStartupWaiters.clear();
          }
        });
      }
      try {
        handle = await this.rt.configUiStarting;
      } finally {
        this.rt.configUiStartupWaiters.delete(waiter);
      }
    }
    if (signal?.aborted) return "";
    if (handle === undefined || this.rt.configUiServer !== handle) {
      return `Closed the ${APP_TITLE} settings helper.`;
    }
    let url = handle.url;
    if (binSession !== undefined) {
      let key = [...this.binPages].find(([, entry]) => entry.session === binSession)?.[0];
      if (key === undefined) {
        key = randomUUID();
        const page = new BrowserBin({
          dataDir: () => this.rt.config.dataDir,
          days: () => this.rt.config.recycleBinDays ?? 1,
          maxTotalBytes: () => this.rt.config.recycleBinMaxMb === undefined ? undefined : this.rt.config.recycleBinMaxMb * BYTES_PER_MB,
          context: () => binContext(binSession),
          isBusy: async (affected) => {
            const sessions = new Set([binSession, ...(this.rt.activeSessions?.() ?? []),
              ...[...this.binPages.values()].map((entry) => entry.session)]);
            for (const session of sessions) {
              if (!session.shellJobs.hasRunningJobs() && session.shellJobs.listForegroundIds().length === 0 &&
                  !session.activeSubagents?.size) continue;
              const roots = await Promise.all(session.workspace.roots.map(projectFor));
              if (projectsOverlap(affected, roots)) return true;
              for (const child of session.activeSubagents ?? []) {
                const childRoots = await Promise.all(child.workspace.roots.map(projectFor));
                if (projectsOverlap(affected, childRoots)) return true;
              }
            }
            return false;
          },
        });
        this.binPages.set(key, { session: binSession, page });
      }
      url = new URL(`recycle-bin?session=${key}`, handle.url).href;
    }
    let opened = false;
    if (!noOpen) {
      const { openBrowser } = await import("../configUi.js");
      if (signal?.aborted) return "";
      if (this.rt.configUiServer !== handle) {
        return `Closed the ${APP_TITLE} settings helper.`;
      }
      opened = openBrowser(url);
    }
    if (binSession !== undefined) {
      return `${APP_TITLE} Recycle Bin running at ${url}` +
        (noOpen ? "" : opened ? " (opened in your browser)." : " (open this URL in your browser).") +
        " Click 'Close helper' in the page or run /recycle-bin close when finished.";
    }
    return (
      `${APP_TITLE} settings helper running at ${handle.url}` +
      (noOpen
        ? ""
        : opened
          ? " (opened in your browser)."
          : " (open this URL in your browser).") +
      (isNoConfigEnv()
        ? " Saved changes will not apply in this run because clean-slate mode (--no-config / POCKET_HARNESS_NO_CONFIG) is active; restart normally to use them."
        : " Start a new thread after saving. Running sessions keep their current settings. Recycle Bin retention applies immediately to the shared bin. Changing dataDir requires a restart.") +
      " Click 'Close helper' in the page or run /config close when finished."
    );
  }

  handleEfficientModeCommand(session: AgentSession, arg?: string): { changed: boolean; notice: string } {
    const normalized = (arg ?? "").trim().toLowerCase();
    const current = this.rt.context.effectiveEfficientMode(session);
    if (normalized === "status") {
      return {
        changed: false,
        notice: `Efficient mode is currently ${current ? "enabled" : "disabled"}.`,
      };
    }
    let next: boolean;
    if (normalized.length === 0) {
      next = !current;
    } else if (normalized === "on" || normalized === "enable" || normalized === "true") {
      next = true;
    } else if (normalized === "off" || normalized === "disable" || normalized === "false") {
      next = false;
    } else {
      return {
        changed: false,
        notice: "Usage: /efficient-mode [on|off|status]",
      };
    }
    const previousOverride = session.efficientMode;
    this.setSessionEfficientMode(session, next);
    return {
      changed: previousOverride !== next,
      notice: `Efficient mode ${next ? "enabled" : "disabled"}.`,
    };
  }

  handleOperatorModeCommand(session: AgentSession, arg?: string): { changed: boolean; notice: string } {
    const normalized = (arg ?? "").trim().toLowerCase();
    const current = this.rt.context.effectiveOperatorMode(session);
    if (normalized === "status") {
      return {
        changed: false,
        notice: `Operator mode is currently ${current ? "enabled" : "disabled"}.`,
      };
    }
    let next: boolean;
    if (normalized.length === 0) {
      next = !current;
    } else if (normalized === "on" || normalized === "enable" || normalized === "true") {
      next = true;
    } else if (normalized === "off" || normalized === "disable" || normalized === "false") {
      next = false;
    } else {
      return {
        changed: false,
        notice: "Usage: /operator-mode [on|off|status]",
      };
    }
    const previousOverride = session.operatorMode;
    this.setSessionOperatorMode(session, next);
    return {
      changed: previousOverride !== next,
      notice: `Operator mode ${next ? "enabled" : "disabled"}.`,
    };
  }

  handleYapModeCommand(session: AgentSession, arg?: string): { changed: boolean; notice: string } {
    const normalized = (arg ?? "").trim().toLowerCase();
    const current = this.rt.context.effectiveYapMode(session);
    if (normalized === "status") {
      return {
        changed: false,
        notice: `Yap mode is currently ${current ? "enabled" : "disabled"}.`,
      };
    }
    let next: boolean;
    if (normalized.length === 0) {
      next = !current;
    } else if (normalized === "on" || normalized === "enable" || normalized === "true") {
      next = true;
    } else if (normalized === "off" || normalized === "disable" || normalized === "false") {
      next = false;
    } else {
      return {
        changed: false,
        notice: "Usage: /yap-mode [on|off|status]",
      };
    }
    const previousOverride = session.yapMode;
    this.setSessionYapMode(session, next);
    return {
      changed: previousOverride !== next,
      notice: `Yap mode ${next ? "enabled" : "disabled"}.`,
    };
  }
}
