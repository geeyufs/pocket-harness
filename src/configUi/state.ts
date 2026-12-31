import * as path from "node:path";
import { DEFAULT_TITLE_EFFORT, isNoConfigEnv, resolveDefaultDataDir, type ApiStyle, type CompactionEffortSetting, type HarnessConfig, type ReasoningEffort, type SavedModelMetadata, type WebSearchProviderConfig } from "../config.js";
import { listRunningAgents, type RunningAgentInfo } from "../runningAgents.js";
import { APP_TITLE, VERSION } from "../version.js";
import { ALL_CONFIG_KEYS, isPlainObject, normalizeEffectiveValue, readJsonFile, resolveRawKeyValue, validateAndSanitizePatch } from "./validation.js";

export type ConfigScope = "personal" | "project";

export interface ConfigUiOptions {
  port?: number;
  open?: boolean;
  /** Set false to require an idle harness before saving. */
  allowSaveWhileRunning?: boolean;
  projectDir?: string;
  userDir?: string;
  runningAgentsDir?: string;
  env?: NodeJS.ProcessEnv;
  providerCatalogUrl?: string;
  searchTestProviderTimeoutMs?: number;
  onReady?: (info: { url: string; port: number; token: string }) => void;
  onSaved?: () => void;
  recycleBinPage?: (key: string) => import("../recycleBin/browser.js").BrowserBin | undefined;
}

export interface ConfigUiServer {
  url: string;
  port: number;
  token: string;
  close(): Promise<void>;
  waitUntilClosed(): Promise<void>;
}

type OverrideSource = "env" | "project-json" | "personal-json" | "default";

export interface FieldOverrideInfo {
  source: OverrideSource;
  label: string;
  envKey: string;
}

interface ConfigStateResponse {
  saveNotice: string;
  appTitle: string;
  version: string;
  noConfig: boolean;
  defaultScope: ConfigScope;
  scopes: {
    personal: { path: string; exists: boolean; revision: string; values: Record<string, unknown> };
    project: { path: string; exists: boolean; revision: string; values: Record<string, unknown> };
  };
  effective: Record<string, unknown>;
  sources: Record<string, FieldOverrideInfo>;
  issues: string[];
  warnings: string[];
  runningAgents: RunningAgentInfo[];
  defaultDataDir: string;
}

export async function buildState(
  projectDir: string,
  userDir: string,
  env: NodeJS.ProcessEnv,
  runningAgentsDir: string,
  allowSaveWhileRunning: boolean,
  inChat: boolean,
): Promise<ConfigStateResponse> {
  const personalJsonPath = path.join(userDir, "config.json");
  const projectJsonPath = path.join(projectDir, "config.json");

  const personalJsonFile = readJsonFile(personalJsonPath);
  const projectJsonFile = readJsonFile(projectJsonPath);

  const issues: string[] = [];
  const warnings: string[] = [];
  if (personalJsonFile.issue) issues.push(personalJsonFile.issue);
  if (projectJsonFile.issue) issues.push(projectJsonFile.issue);

  const skipSavedFiles = isNoConfigEnv(env);
  if (skipSavedFiles) {
    warnings.push(
      "Clean-slate mode (--no-config / POCKET_HARNESS_NO_CONFIG) is active: saved config files are ignored by this run and by connection tests.",
    );
  }
  const effective: Record<string, unknown> = {};
  const sources: Record<string, FieldOverrideInfo> = {};

  for (const key of ALL_CONFIG_KEYS) {
    const resolved = resolveRawKeyValue(
      key,
      env,
      skipSavedFiles ? {} : projectJsonFile.data,
      skipSavedFiles ? {} : personalJsonFile.data,
    );
    sources[key] = resolved.info;
    if (resolved.value !== undefined) {
      effective[key] = normalizeEffectiveValue(key, resolved.value, resolved.fromEnvString);
    }
  }

  // Validate effective essentials for quick status display
  const baseUrl = typeof effective.baseUrl === "string" ? effective.baseUrl.trim() : "";
  const model = typeof effective.model === "string" ? effective.model.trim() : "";
  const apiKey = typeof effective.apiKey === "string" ? effective.apiKey.trim() : "";

  if (baseUrl.length === 0) {
    issues.push("Provider URL is not set.");
  } else {
    try {
      const parsedUrl = new URL(baseUrl);
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        issues.push("Provider URL must start with http:// or https://.");
      } else if (apiKey.length === 0) {
        const host = parsedUrl.hostname.toLowerCase();
        const local = host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
        if (!local) {
          warnings.push("API key is empty; remote providers usually require one.");
        }
      }
    } catch {
      issues.push("Provider URL is not a valid web address.");
    }
  }
  if (model.length === 0) {
    issues.push("Model is not set.");
  }

  const defaultScope: ConfigScope = projectJsonFile.exists && !personalJsonFile.exists ? "project" : "personal";

  return {
    appTitle: APP_TITLE,
    version: VERSION,
    noConfig: skipSavedFiles,
    defaultScope,
    scopes: {
      personal: {
        path: personalJsonPath,
        exists: personalJsonFile.exists,
        revision: personalJsonFile.revision,
        values: personalJsonFile.data,
      },
      project: {
        path: projectJsonPath,
        exists: projectJsonFile.exists,
        revision: projectJsonFile.revision,
        values: projectJsonFile.data,
      },
    },
    effective,
    sources,
    issues,
    warnings,
    saveNotice: inChat ? "Start a new thread to use these settings." : "Restart any running harness to use these settings.",
    runningAgents: allowSaveWhileRunning
      ? []
      : await (async () => {
          try {
            return await listRunningAgents(runningAgentsDir);
          } catch (error) {
            issues.push(
              `Could not inspect running agents: ${error instanceof Error ? error.message : String(error)}`,
            );
            return [];
          }
        })(),
    defaultDataDir: resolveDefaultDataDir(),
  };
}

export function buildTestConfig(draft: Record<string, unknown>): { config?: HarnessConfig; error?: string } {
  const { sanitized, errors } = validateAndSanitizePatch(draft);
  if (errors.length > 0) {
    return { error: errors[0]! };
  }
  const baseUrl = typeof sanitized.baseUrl === "string" ? sanitized.baseUrl : "";
  if (baseUrl.length === 0) {
    return { error: "Enter a Provider URL before testing the connection." };
  }
  const apiKeyHeader = typeof sanitized.apiKeyHeader === "string" ? sanitized.apiKeyHeader : "Authorization";
  const apiKeyPrefix =
    typeof sanitized.apiKeyPrefix === "string"
      ? sanitized.apiKeyPrefix
      : apiKeyHeader.toLowerCase() === "authorization"
        ? "Bearer "
        : "";
  const config: HarnessConfig = {
    baseUrl,
    apiKey: typeof sanitized.apiKey === "string" ? sanitized.apiKey : "",
    model: typeof sanitized.model === "string" ? sanitized.model : "",
    ...(Array.isArray(sanitized.availableModels) && sanitized.availableModels.length > 0
      ? { availableModels: sanitized.availableModels as string[] }
      : {}),
    ...(isPlainObject(sanitized.modelCatalog) && Object.keys(sanitized.modelCatalog).length > 0
      ? { modelCatalog: sanitized.modelCatalog as Record<string, SavedModelMetadata> }
      : {}),
    apiStyle: (sanitized.apiStyle as ApiStyle | undefined) ?? "chat",
    apiKeyHeader,
    apiKeyPrefix,
    ...(typeof sanitized.apiKeyQueryParam === "string"
      ? { apiKeyQueryParam: sanitized.apiKeyQueryParam }
      : {}),
    includeStreamUsage: typeof sanitized.includeStreamUsage === "boolean" ? sanitized.includeStreamUsage : true,
    ...(typeof sanitized.responsesPreviousResponseId === "boolean"
      ? { responsesPreviousResponseId: sanitized.responsesPreviousResponseId }
      : {}),
    replayReasoningItems:
      typeof sanitized.replayReasoningItems === "boolean" ? sanitized.replayReasoningItems : true,
    sessionIdHeaders: Array.isArray(sanitized.sessionIdHeaders)
      ? (sanitized.sessionIdHeaders as string[])
      : ["CommandCode-Session-Id", "x-session-id", "x-opencode-session"],
    extraHeaders: isPlainObject(sanitized.extraHeaders)
      ? (sanitized.extraHeaders as Record<string, string>)
      : {},
    extraBody: isPlainObject(sanitized.extraBody) ? sanitized.extraBody : {},
    ...(typeof sanitized.serviceTier === "string" ? { serviceTier: sanitized.serviceTier } : {}),
    ...(isPlainObject(sanitized.providerRouting) ? { providerRouting: sanitized.providerRouting } : {}),
    requestRetries: typeof sanitized.requestRetries === "number" ? sanitized.requestRetries : 3,
    requestRetryDelayMs: typeof sanitized.requestRetryDelayMs === "number" ? sanitized.requestRetryDelayMs : 500,
    reasoningEffort: sanitized.reasoningEffort as ReasoningEffort | undefined,
    compactionModel: Array.isArray(sanitized.compactionModel) ? (sanitized.compactionModel as string[]) : [],
    compactionModels: isPlainObject(sanitized.compactionModels)
      ? (sanitized.compactionModels as Record<string, string[]>)
      : {},
    modelRoles: isPlainObject(sanitized.modelRoles)
      ? (sanitized.modelRoles as Record<string, string[]>)
      : {},
    compactionEffort: (sanitized.compactionEffort as CompactionEffortSetting | undefined) ?? "inherit",
    automaticSessionTitles: sanitized.automaticSessionTitles !== false,
    titleModel: Array.isArray(sanitized.titleModel) ? (sanitized.titleModel as string[]) : [],
    titleEffort: (sanitized.titleEffort as CompactionEffortSetting | undefined) ?? DEFAULT_TITLE_EFFORT,
    contextWindow: typeof sanitized.contextWindow === "number" ? sanitized.contextWindow : undefined,
    autoCompact: typeof sanitized.autoCompact === "boolean" ? sanitized.autoCompact : true,
    precomputeCompaction:
      typeof sanitized.precomputeCompaction === "boolean" ? sanitized.precomputeCompaction : true,
    compactBuffer: sanitized.compactBuffer as HarnessConfig["compactBuffer"],
    ...(typeof sanitized.maxRequestBytes === "number" ? { maxRequestBytes: sanitized.maxRequestBytes } : {}),
    archivedMessageLimit:
      typeof sanitized.archivedMessageLimit === "number" ? sanitized.archivedMessageLimit : 200,
    keepRecentTokens: sanitized.keepRecentTokens as HarnessConfig["keepRecentTokens"],
    summaryMaxTokens: sanitized.summaryMaxTokens as HarnessConfig["summaryMaxTokens"],
    summarySkillsTotalTokens: sanitized.summarySkillsTotalTokens as HarnessConfig["summarySkillsTotalTokens"],
    summarySkillMaxTokens: sanitized.summarySkillMaxTokens as HarnessConfig["summarySkillMaxTokens"],
    maxTokens: typeof sanitized.maxTokens === "number" ? sanitized.maxTokens : undefined,
    temperature: typeof sanitized.temperature === "number" ? sanitized.temperature : undefined,
    requestTimeoutMs: typeof sanitized.requestTimeoutMs === "number" ? sanitized.requestTimeoutMs : 180_000,
    shellTimeoutMs: typeof sanitized.shellTimeoutMs === "number" ? sanitized.shellTimeoutMs : 120_000,
    webSearchUrl:
      typeof sanitized.webSearchUrl === "string"
        ? sanitized.webSearchUrl
        : "https://html.duckduckgo.com/html/?q={query}",
    ...(Array.isArray(sanitized.webSearchProviders) && sanitized.webSearchProviders.length > 0
      ? { webSearchProviders: sanitized.webSearchProviders as WebSearchProviderConfig[] }
      : {}),
    allowLocalWebRequests:
      typeof sanitized.allowLocalWebRequests === "boolean" ? sanitized.allowLocalWebRequests : false,
    dataDir: typeof sanitized.dataDir === "string" ? sanitized.dataDir : resolveDefaultDataDir(),
    ...(Array.isArray(sanitized.instructions) ? { instructions: sanitized.instructions as string[] } : {}),
    ...(Array.isArray(sanitized.skills) ? { skills: sanitized.skills as string[] } : {}),
    liveInstructionUpdates:
      typeof sanitized.liveInstructionUpdates === "boolean" ? sanitized.liveInstructionUpdates : false,
    fullAccess: typeof sanitized.fullAccess === "boolean" ? sanitized.fullAccess : false,
    efficientMode: typeof sanitized.efficientMode === "boolean" ? sanitized.efficientMode : false,
    operatorMode: typeof sanitized.operatorMode === "boolean" ? sanitized.operatorMode : false,
    yapMode: typeof sanitized.yapMode === "boolean" ? sanitized.yapMode : false,
    steerMode: typeof sanitized.steerMode === "boolean" ? sanitized.steerMode : true,
    steerRewindStep: typeof sanitized.steerRewindStep === "boolean" ? sanitized.steerRewindStep : false,
    debug: typeof sanitized.debug === "boolean" ? sanitized.debug : false,
    sessionsLog: typeof sanitized.sessionsLog === "boolean" ? sanitized.sessionsLog : false,
  };
  return { config };
}
