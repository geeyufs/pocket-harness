import * as os from "node:os";
import * as path from "node:path";
import { DEFAULT_RESERVE_SHARE, validateCompactionBudgetConfig } from "../context.js";
import {
  DEFAULT_GIT_BACKUP_INTERVAL_MINUTES,
  DEFAULT_GIT_BACKUP_MAX_MB,
  DEFAULT_GIT_BACKUP_RETENTION,
  MAX_GIT_BACKUP_INTERVAL_MINUTES,
  MAX_GIT_BACKUP_MB,
  MAX_RECYCLE_FILE_MB,
} from "./types.js";
import { DEFAULT_INLINE_IMAGE_TRIGGER_BYTES, DEFAULT_TITLE_EFFORT, type HarnessConfig, type LoadedConfig, MAX_TIMER_DELAY_MS, MIN_MAX_REQUEST_BYTES, parseApiStyle, parseReasoningEffort, REASONING_EFFORTS } from "./types.js";
import { parseBoolean, pickBoolean, pickCompactBuffer, pickJsonObject, pickModelCatalog, pickModelEffort, pickModelRefList, pickModelRefMap, pickNumber, pickRawString, pickString, pickStringList, pickStringMap, pickTokenOrPercent, pickWebSearchProviders, PROJECT_ROOT, readJsonObject, resolveDefaultDataDir, USER_HOME_DIR } from "./parsers.js";

export function shouldUseResponsesChaining(
  config: Pick<HarnessConfig, "apiStyle" | "responsesPreviousResponseId">,
): boolean {
  if ((config.apiStyle ?? "chat") !== "responses") return false;
  return config.responsesPreviousResponseId === true;
}

export interface LoadConfigOptions {
  noConfig?: boolean;
}

export function isNoConfigEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.POCKET_HARNESS_NO_CONFIG;
  return raw !== undefined && raw.trim().length > 0 && parseBoolean(raw) === true;
}

export function loadConfig(options?: LoadConfigOptions): LoadedConfig {
  const sources: string[] = [];
  const issues: string[] = [];
  const warnings: string[] = [];

  const noConfigRaw = process.env.POCKET_HARNESS_NO_CONFIG;
  let noConfigEnv: boolean | undefined;
  if (noConfigRaw !== undefined && noConfigRaw.trim().length > 0) {
    noConfigEnv = parseBoolean(noConfigRaw);
    if (noConfigEnv === undefined) {
      issues.push("POCKET_HARNESS_NO_CONFIG must be true or false.");
    }
  }
  const skipConfigFiles = options?.noConfig === true || noConfigEnv === true;

  const raw: Record<string, unknown> = skipConfigFiles
    ? {}
    : {
        ...readJsonObject(path.join(USER_HOME_DIR, "config.json"), sources, issues),
        ...readJsonObject(path.join(PROJECT_ROOT, "config.json"), sources, issues),
      };

  const dataDirInput = pickString("dataDir", raw, issues) ?? resolveDefaultDataDir();
  const dataDir = path.isAbsolute(dataDirInput)
    ? dataDirInput
    : path.resolve(os.homedir(), dataDirInput);

  const reasoningRaw = pickString("reasoningEffort", raw, issues);
  const reasoningEffort = parseReasoningEffort(reasoningRaw);
  if (reasoningRaw !== undefined && reasoningEffort === undefined) {
    issues.push(`POCKET_HARNESS_REASONING_EFFORT must be one of ${REASONING_EFFORTS.join(", ")}.`);
  }

  const apiStyleRaw = pickString("apiStyle", raw, issues);
  const apiStyle = apiStyleRaw === undefined ? "chat" : parseApiStyle(apiStyleRaw);
  if (apiStyleRaw !== undefined && apiStyle === undefined) {
    issues.push("POCKET_HARNESS_API_STYLE must be chat or responses.");
  }

  const apiKeyHeader = pickString("apiKeyHeader", raw, issues) ?? "Authorization";
  const apiKeyPrefix =
    pickRawString("apiKeyPrefix", raw, issues) ??
    (apiKeyHeader.toLowerCase() === "authorization" ? "Bearer " : "");
  const providerRouting = pickJsonObject("providerRouting", raw, issues);
  const responsesPreviousResponseId = pickBoolean("responsesPreviousResponseId", raw, issues);

  const availableModelsRaw = pickStringList("availableModels", raw, issues, []);
  const modelCatalog = pickModelCatalog(raw, issues);
  const webSearchProviders = pickWebSearchProviders(raw, issues);
  const maxSteps = pickNumber("maxSteps", raw, issues, { integer: true, min: 1 });
  const maxRequestBytes = pickNumber("maxRequestBytes", raw, issues, { integer: true, min: MIN_MAX_REQUEST_BYTES });
  const parsed: HarnessConfig = {
    baseUrl: pickString("baseUrl", raw, issues) ?? "",
    apiKey: pickString("apiKey", raw, issues) ?? "",
    model: pickString("model", raw, issues) ?? "",
    ...(availableModelsRaw.length === 0 ? {} : { availableModels: availableModelsRaw }),
    ...(modelCatalog === undefined ? {} : { modelCatalog }),
    apiStyle: apiStyle ?? "chat",
    apiKeyHeader,
    apiKeyPrefix,
    ...(pickString("apiKeyQueryParam", raw, issues) === undefined
      ? {}
      : { apiKeyQueryParam: pickString("apiKeyQueryParam", raw, issues)! }),
    includeStreamUsage: pickBoolean("includeStreamUsage", raw, issues) ?? true,
    ...(responsesPreviousResponseId === undefined ? {} : { responsesPreviousResponseId }),
    replayReasoningItems: pickBoolean("replayReasoningItems", raw, issues) ?? true,
    sessionIdHeaders: pickStringList("sessionIdHeaders", raw, issues, [
      "CommandCode-Session-Id",
      "x-session-id",
      "x-opencode-session",
    ]),
    extraHeaders: pickStringMap("extraHeaders", raw, issues),
    extraBody: pickJsonObject("extraBody", raw, issues) ?? {},
    ...(pickString("serviceTier", raw, issues) === undefined
      ? {}
      : { serviceTier: pickString("serviceTier", raw, issues)! }),
    ...(providerRouting === undefined ? {} : { providerRouting }),
    requestRetries:
      pickNumber("requestRetries", raw, issues, { integer: true, min: 0, max: 10 }) ?? 3,
    requestRetryDelayMs:
      pickNumber("requestRetryDelayMs", raw, issues, { integer: true, min: 0 }) ?? 500,
    reasoningEffort,
    compactionModel: pickModelRefList("compactionModel", raw, issues),
    compactionModels: pickModelRefMap("compactionModels", raw, issues),
    modelRoles: pickModelRefMap("modelRoles", raw, issues),
    compactionEffort: pickModelEffort("compactionEffort", raw, issues, "inherit"),
    automaticSessionTitles: pickBoolean("automaticSessionTitles", raw, issues) ?? true,
    titleModel: pickModelRefList("titleModel", raw, issues),
    titleEffort: pickModelEffort("titleEffort", raw, issues, DEFAULT_TITLE_EFFORT),
    contextWindow: pickNumber("contextWindow", raw, issues, { integer: true, min: 256 }),
    autoCompact: pickBoolean("autoCompact", raw, issues) ?? true,
    precomputeCompaction: pickBoolean("precomputeCompaction", raw, issues) ?? true,
    compactBuffer: pickCompactBuffer(raw, issues),
    ...(maxRequestBytes === undefined ? {} : { maxRequestBytes }),
    archivedMessageLimit:
      pickNumber("archivedMessageLimit", raw, issues, {
        integer: true,
        min: 1,
        max: 100_000,
      }) ?? 200,
    keepRecentTokens: pickTokenOrPercent("keepRecentTokens", raw, issues, {
      minTokens: 0,
      minPercent: 0,
    }),
    summaryMaxTokens: pickTokenOrPercent("summaryMaxTokens", raw, issues, {
      minTokens: 1,
      minPercent: 1,
    }),
    summarySkillsTotalTokens: pickTokenOrPercent("summarySkillsTotalTokens", raw, issues, {
      minTokens: 0,
      minPercent: 0,
    }),
    summarySkillMaxTokens: pickTokenOrPercent("summarySkillMaxTokens", raw, issues, {
      minTokens: 0,
      minPercent: 0,
    }),
    ...(maxSteps === undefined ? {} : { maxSteps }),
    maxTokens: pickNumber("maxTokens", raw, issues, { integer: true, min: 1 }),
    temperature: pickNumber("temperature", raw, issues, { min: 0, max: 2 }),
    requestTimeoutMs:
      pickNumber("requestTimeoutMs", raw, issues, { integer: true, min: 1000, max: MAX_TIMER_DELAY_MS }) ?? 180_000,
    shellTimeoutMs:
      pickNumber("shellTimeoutMs", raw, issues, { integer: true, min: 1000, max: MAX_TIMER_DELAY_MS }) ?? 120_000,
    webSearchUrl:
      pickString("webSearchUrl", raw, issues) ?? "https://html.duckduckgo.com/html/?q={query}",
    ...(webSearchProviders === undefined ? {} : { webSearchProviders }),
    allowLocalWebRequests: pickBoolean("allowLocalWebRequests", raw, issues) ?? false,
    dataDir,
    gitBackups: pickBoolean("gitBackups", raw, issues) ?? true,
    gitBackupTimed: pickBoolean("gitBackupTimed", raw, issues) ?? false,
    gitBackupIntervalMinutes:
      pickNumber("gitBackupIntervalMinutes", raw, issues, { integer: true, min: 1, max: MAX_GIT_BACKUP_INTERVAL_MINUTES }) ??
      DEFAULT_GIT_BACKUP_INTERVAL_MINUTES,
    gitBackupMaxMb: pickNumber("gitBackupMaxMb", raw, issues, { integer: true, min: 1, max: MAX_GIT_BACKUP_MB }) ?? DEFAULT_GIT_BACKUP_MAX_MB,
    gitBackupRetention: pickNumber("gitBackupRetention", raw, issues, { integer: true, min: 1, max: Number.MAX_SAFE_INTEGER }) ?? DEFAULT_GIT_BACKUP_RETENTION,
    recycleBinEnabled: pickBoolean("recycleBinEnabled", raw, issues) ?? true,
    recycleBinDays: pickNumber("recycleBinDays", raw, issues, { integer: true, min: 1, max: 30 }) ?? 1,
    recycleBinMaxFileMb: pickNumber("recycleBinMaxFileMb", raw, issues, { min: 0, max: MAX_RECYCLE_FILE_MB }),
    recycleBinMaxMb: pickNumber("recycleBinMaxMb", raw, issues, { min: 0, max: MAX_RECYCLE_FILE_MB }),
    instructions: pickStringList("instructions", raw, issues, [], {
      allowJsonString: true,
    }),
    skills: pickStringList("skills", raw, issues, [], {
      allowJsonString: true,
    }),
    liveInstructionUpdates: pickBoolean("liveInstructionUpdates", raw, issues) ?? false,
    trustedExtensionDirs: pickStringList("trustedExtensionDirs", raw, issues, [], {
      allowJsonString: true,
    }),
    fullAccess: pickBoolean("fullAccess", raw, issues) ?? false,
    efficientMode: pickBoolean("efficientMode", raw, issues) ?? false,
    operatorMode: pickBoolean("operatorMode", raw, issues) ?? false,
    yapMode: pickBoolean("yapMode", raw, issues) ?? false,
    steerMode: pickBoolean("steerMode", raw, issues) ?? true,
    steerRewindStep: pickBoolean("steerRewindStep", raw, issues) ?? false,
    debug: pickBoolean("debug", raw, issues) ?? false,
    sessionsLog: pickBoolean("sessionsLog", raw, issues) ?? false,
  };

  if (parsed.baseUrl.length === 0) {
    issues.push("POCKET_HARNESS_BASE_URL is not set.");
  } else {
    try {
      const url = new URL(parsed.baseUrl);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        issues.push("POCKET_HARNESS_BASE_URL must start with http:// or https://.");
      }
    } catch {
      issues.push("POCKET_HARNESS_BASE_URL is not a valid URL.");
    }
  }
  if (parsed.model.length === 0) {
    issues.push("POCKET_HARNESS_MODEL is not set.");
  }
  if (parsed.apiKey.length === 0 && parsed.baseUrl.length > 0) {
    try {
      const host = new URL(parsed.baseUrl).hostname.toLowerCase();
      const local = host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
      if (!local) warnings.push("POCKET_HARNESS_API_KEY is empty; remote endpoints usually need one.");
    } catch {
      // The URL issue is already reported above.
    }
  }
  warnings.push(
    ...validateCompactionBudgetConfig({
      contextWindow: parsed.contextWindow,
      compactBuffer: parsed.compactBuffer,
      keepRecentTokens: parsed.keepRecentTokens,
      summaryMaxTokens: parsed.summaryMaxTokens,
      maxTokens: parsed.maxTokens,
    }),
  );

  return { config: parsed, sources, issues, warnings };
}

export function configIssues(config: HarnessConfig, issues: string[]): string[] {
  const all = [...issues];
  if (config.baseUrl.length === 0 && !all.some((issue) => issue.includes("BASE_URL"))) {
    all.push("POCKET_HARNESS_BASE_URL is not set.");
  }
  if (config.model.length === 0 && !all.some((issue) => issue.includes("_MODEL"))) {
    all.push("POCKET_HARNESS_MODEL is not set.");
  }
  return all;
}

export function formatConfigForDoctor(loaded: LoadedConfig): string {
  const { config } = loaded;
  const lines = [
    `baseUrl:            ${config.baseUrl || "(unset)"}`,
    `model:              ${config.model || "(unset)"}`,
    `availableModels:    ${config.availableModels && config.availableModels.length > 0 ? config.availableModels.join(", ") : "(all provider models)"}`,
    `modelCatalog:       ${config.modelCatalog ? `${Object.keys(config.modelCatalog).length} saved model(s)` : "(none)"}`,
    `apiKey:             ${config.apiKey ? `set (${config.apiKey.length} chars)` : "(unset)"}`,
    `apiStyle:           ${config.apiStyle}`,
    `requestRetries:     ${config.requestRetries} (transient retries per model request)`,
    `requestRetryDelayMs: ${config.requestRetryDelayMs}`,
    `reasoningEffort:    ${config.reasoningEffort ?? "(provider default)"}`,
    `compactionModel:    ${config.compactionModel.length > 0 ? config.compactionModel.join(", ") : "(active session model)"}`,
    `compactionModels:   ${
      Object.keys(config.compactionModels).length > 0
        ? Object.entries(config.compactionModels)
            .map(([source, targets]) => `${source} -> ${targets.join(", ")}`)
            .join("; ")
        : "(none)"
    }`,
    `modelRoles:         ${
      Object.keys(config.modelRoles).length > 0
        ? Object.entries(config.modelRoles)
            .map(([role, targets]) => `${role} -> ${targets.join(", ")}`)
            .join("; ")
        : "(none)"
    }`,
    `compactionEffort:   ${config.compactionEffort}`,
    `automaticSessionTitles: ${config.automaticSessionTitles}`,
    `titleModel:          ${config.titleModel.join(", ") || "(active session model)"}`,
    `titleEffort:         ${config.titleEffort}`,
    `contextWindow:      ${config.contextWindow ?? "(from model catalog when available)"}`,
    `autoCompact:        ${config.autoCompact}`,
    `precomputeCompaction: ${config.precomputeCompaction}`,
    `compactBuffer:      ${config.compactBuffer ?? `(${DEFAULT_RESERVE_SHARE * 100}% of window, more if needed for output)`}`,
    `maxRequestBytes:    ${config.maxRequestBytes ?? `(automatic, inline image pruning above ${DEFAULT_INLINE_IMAGE_TRIGGER_BYTES} bytes, HTTP 413 recovery enabled)`}`,
    `archivedMessageLimit: ${config.archivedMessageLimit}`,
    `keepRecentTokens:   ${config.keepRecentTokens ?? "(1/16 of window, 65536 at 1048576)"}`,
    `summaryMaxTokens:   ${config.summaryMaxTokens ?? "(1/32 of window, 32768 at 1048576)"}`,
    `summarySkillsTotalTokens: ${config.summarySkillsTotalTokens ?? "(8% of window)"}`,
    `summarySkillMaxTokens: ${config.summarySkillMaxTokens ?? "(4% of window)"}`,
    `maxSteps:           ${config.maxSteps ?? "unlimited"} (completed agent steps per prompt)`,
    `maxTokens:          ${config.maxTokens ?? "(model catalog limit, or provider default)"}`,
    `temperature:        ${config.temperature ?? "(provider default)"}`,
    `requestTimeoutMs:   ${config.requestTimeoutMs}`,
    `shellTimeoutMs:     ${config.shellTimeoutMs}`,
    `webSearchUrl:       ${config.webSearchUrl}`,
    `webSearchProviders: ${
      config.webSearchProviders && config.webSearchProviders.length > 0
        ? config.webSearchProviders
            .map((p) => `${p.type}${p.apiKey ? " (key set)" : ""}${p.model ? ` [${p.model}]` : ""}`)
            .join(" -> ")
        : config.webSearchUrl && config.webSearchUrl !== "https://html.duckduckgo.com/html/?q={query}"
          ? `(from webSearchUrl: ${config.webSearchUrl})`
          : "(default: duckduckgo -> duckduckgo_lite)"
    }`,
    `allowLocalWebRequests: ${config.allowLocalWebRequests === true}`,
    `apiKeyHeader:       ${config.apiKeyHeader}`,
    `apiKeyPrefix:       ${JSON.stringify(config.apiKeyPrefix)}`,
    `apiKeyQueryParam:   ${config.apiKeyQueryParam ?? "(unset)"}`,
    `includeStreamUsage: ${config.includeStreamUsage}`,
    `responsesPreviousResponseId: ${String(config.responsesPreviousResponseId === true)}`,
    `replayReasoningItems: ${config.replayReasoningItems}`,
    `sessionIdHeaders:   ${config.sessionIdHeaders.join(", ") || "(none)"}`,
    `extraHeaders:       ${Object.keys(config.extraHeaders).join(", ") || "(none)"}`,
    `extraBody:          ${Object.keys(config.extraBody).join(", ") || "(none)"}`,
    `serviceTier:        ${config.serviceTier ?? "(unset)"}`,
    `providerRouting:    ${config.providerRouting === undefined ? "(unset)" : Object.keys(config.providerRouting).join(", ") || "(empty object)"}`,
    `dataDir:            ${config.dataDir}`,
    `instructions:       ${config.instructions?.join(", ") || "(none)"}`,
    `skills:             ${config.skills?.join(", ") || "(none)"}`,
    `liveInstructionUpdates: ${config.liveInstructionUpdates === true}`,
    `trustedExtensionDirs: ${config.trustedExtensionDirs?.join(", ") || "(none)"}`,
    `fullAccess:         ${config.fullAccess === true}`,
    `efficientMode:      ${config.efficientMode === true}`,
    `operatorMode:       ${config.operatorMode === true}`,
    `yapMode:            ${config.yapMode === true}`,
    `steerMode:          ${config.steerMode !== false}`,
    `steerRewindStep:    ${config.steerRewindStep === true}`,
    `debug:              ${config.debug}`,
    `sessionsLog:        ${config.sessionsLog}`,
    `gitBackups:         ${config.gitBackups ?? true}`,
    `gitBackupTimed:     ${config.gitBackupTimed ?? false}`,
    `gitBackupInterval:  ${config.gitBackupIntervalMinutes ?? DEFAULT_GIT_BACKUP_INTERVAL_MINUTES}m`,
    `gitBackupMaxMb:     ${config.gitBackupMaxMb ?? DEFAULT_GIT_BACKUP_MAX_MB}`,
    `gitBackupRetention: ${config.gitBackupRetention ?? DEFAULT_GIT_BACKUP_RETENTION}`,
    `config sources:     ${loaded.sources.length > 0 ? loaded.sources.join(", ") : "(none)"}`,
  ];
  if (loaded.issues.length > 0) {
    lines.push("", "Issues:");
    for (const issue of loaded.issues) lines.push(`  - ${issue}`);
  }
  if (loaded.warnings.length > 0) {
    lines.push("", "Warnings:");
    for (const warning of loaded.warnings) lines.push(`  - ${warning}`);
  }
  return lines.join("\n");
}

export function projectRoot(): string {
  return PROJECT_ROOT;
}

export function userConfigDir(): string {
  return USER_HOME_DIR;
}
