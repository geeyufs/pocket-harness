import type { CompactBuffer } from "../context.js";

export const MAX_TIMER_DELAY_MS = 24 * 24 * 60 * 60 * 1000;

// When no request cap is configured, this is the trigger for inline image pruning.
export const DEFAULT_INLINE_IMAGE_TRIGGER_BYTES = 25 * 1024 * 1024;
export const DEFAULT_INLINE_IMAGE_TARGET_BYTES = 15 * 1024 * 1024;
export const MIN_MAX_REQUEST_BYTES = 256 * 1024;
export const DEFAULT_GIT_BACKUP_MAX_MB = 100;
export const DEFAULT_GIT_BACKUP_RETENTION = 10;
export const DEFAULT_GIT_BACKUP_INTERVAL_MINUTES = 15;
export const MAX_GIT_BACKUP_INTERVAL_MINUTES = 10_080;
export const BYTES_PER_MB = 1_000_000;
export const MAX_GIT_BACKUP_MB = Math.floor(Number.MAX_SAFE_INTEGER / BYTES_PER_MB);
export const MAX_RECYCLE_FILE_MB = MAX_GIT_BACKUP_MB;

export const REASONING_EFFORTS = ["off", "low", "medium", "high", "xhigh", "max"] as const;
export const DEFAULT_TITLE_EFFORT = "low";

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export type CompactionEffortSetting = "inherit" | ReasoningEffort;

export function parseReasoningEffort(value: unknown): ReasoningEffort | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return (REASONING_EFFORTS as readonly string[]).includes(normalized)
    ? (normalized as ReasoningEffort)
    : undefined;
}

export function parseModelReasoningEffort(value: unknown): ReasoningEffort | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase().replace(/[_\s]+/gu, "-");
  const aliases: Record<string, ReasoningEffort> = {
    none: "off",
    disabled: "off",
    minimal: "low",
    min: "low",
    "extra-high": "xhigh",
    "x-high": "xhigh",
    xhigh: "xhigh",
    maximum: "max",
  };
  const aliased = aliases[normalized];
  if (aliased !== undefined) return aliased;
  return parseReasoningEffort(normalized);
}

export function parseCompactionEffortSetting(value: unknown): CompactionEffortSetting | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "inherit") return "inherit";
  return parseReasoningEffort(normalized);
}

export type ApiStyle = "chat" | "responses";

export const WEB_SEARCH_PROVIDER_TYPES = [
  "duckduckgo",
  "duckduckgo_lite",
  "tavily",
  "exa",
  "brave",
  "serper",
  "serpapi",
  "kagi",
  "gemini",
  "custom",
] as const;

export type WebSearchProviderType = (typeof WEB_SEARCH_PROVIDER_TYPES)[number];

export interface WebSearchProviderConfig {
  type: WebSearchProviderType;
  apiKey?: string;
  url?: string;
  model?: string;
  apiKeyHeader?: string;
  apiKeyPrefix?: string;
}

export function parseWebSearchProviderType(value: unknown): WebSearchProviderType | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase().replace(/[\s-]+/gu, "_");
  return (WEB_SEARCH_PROVIDER_TYPES as readonly string[]).includes(normalized)
    ? (normalized as WebSearchProviderType)
    : undefined;
}

export type ChatMaxTokensField = "max_tokens" | "max_completion_tokens";

export interface ChatModelCompatibility {
  baseUrl: string;
  reasoningField?: "reasoning_content" | "reasoning_details";
  maxTokensField?: ChatMaxTokensField;
  explicitCache?: boolean;
}

export function parseChatModelCompatibility(value: unknown): ChatModelCompatibility | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entry = value as Record<string, unknown>;
  if (typeof entry.baseUrl !== "string" || entry.baseUrl.length === 0) return undefined;
  const { reasoningField, maxTokensField, explicitCache } = entry;
  return {
    baseUrl: entry.baseUrl,
    ...(reasoningField === "reasoning_content" || reasoningField === "reasoning_details" ? { reasoningField } : {}),
    ...(maxTokensField === "max_tokens" || maxTokensField === "max_completion_tokens" ? { maxTokensField } : {}),
    ...(typeof explicitCache === "boolean" ? { explicitCache } : {}),
  };
}

export function parseApiStyle(value: unknown): ApiStyle | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "chat") return "chat";
  if (normalized === "responses") return "responses";
  return undefined;
}

export interface SavedModelCost {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface SavedModelMetadata {
  name?: string;
  contextLength?: number;
  inputLimit?: number;
  maxOutputTokens?: number;
  reasoning?: boolean;
  supportedEfforts?: ReasoningEffort[];
  attachment?: boolean;
  toolCall?: boolean;
  structuredOutput?: boolean;
  temperature?: boolean;
  inputModalities?: string[];
  outputModalities?: string[];
  supportsImages?: boolean;
  supportsPdf?: boolean;
  supportsAudio?: boolean;
  maxTokensField?: ChatMaxTokensField;
  chatCompatibility?: ChatModelCompatibility;
  cost?: SavedModelCost;
}

export interface HarnessConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  availableModels?: string[];
  modelCatalog?: Record<string, SavedModelMetadata>;
  apiStyle: ApiStyle;
  requestRetries: number;
  requestRetryDelayMs: number;
  reasoningEffort: ReasoningEffort | undefined;
  compactionModel: string[];
  compactionModels: Record<string, string[]>;
  modelRoles: Record<string, string[]>;
  compactionEffort: CompactionEffortSetting;
  automaticSessionTitles: boolean;
  titleModel: string[];
  titleEffort: CompactionEffortSetting;
  contextWindow: number | undefined;
  autoCompact: boolean;
  precomputeCompaction: boolean;
  compactBuffer: CompactBuffer | undefined;
  /** Maximum UTF-8 JSON body size for model requests. */
  maxRequestBytes?: number;
  archivedMessageLimit: number;
  keepRecentTokens: CompactBuffer | undefined;
  summaryMaxTokens: CompactBuffer | undefined;
  summarySkillsTotalTokens?: CompactBuffer | undefined;
  summarySkillMaxTokens?: CompactBuffer | undefined;
  maxSteps?: number;
  maxTokens: number | undefined;
  temperature: number | undefined;
  requestTimeoutMs: number;
  shellTimeoutMs: number;
  webSearchUrl: string;
  webSearchProviders?: WebSearchProviderConfig[];
  allowLocalWebRequests?: boolean;
  dataDir: string;
  gitBackups?: boolean;
  gitBackupTimed?: boolean;
  gitBackupIntervalMinutes?: number;
  gitBackupMaxMb?: number;
  gitBackupRetention?: number;
  recycleBinEnabled?: boolean;
  recycleBinDays?: number;
  recycleBinMaxFileMb?: number;
  recycleBinMaxMb?: number;
  instructions?: string[];
  skills?: string[];
  liveInstructionUpdates?: boolean;
  trustedExtensionDirs?: string[];
  fullAccess?: boolean;
  efficientMode?: boolean;
  operatorMode?: boolean;
  yapMode?: boolean;
  steerMode?: boolean;
  steerRewindStep?: boolean;
  debug: boolean;
  sessionsLog: boolean;
  sessionId?: string;
  /** Capability of the configured request model when discovered from its live catalog. */
  requestSupportsImages?: boolean;
  requestSupportsPdf?: boolean;
  requestSupportsAudio?: boolean;
  requestInputModalities?: readonly string[];
  requestSupportedEfforts?: readonly ReasoningEffort[];
  logSessionId?: string;
  previousResponseId?: string;
  sendPromptCacheKey?: boolean;
  bareRequest?: boolean;
  includeEncryptedReasoning?: boolean;
  sessionIdHeaders: string[];
  extraHeaders: Record<string, string>;
  extraBody: Record<string, unknown>;
  serviceTier?: string;
  providerRouting?: Record<string, unknown>;
  apiKeyHeader: string;
  apiKeyPrefix: string;
  apiKeyQueryParam?: string;
  includeStreamUsage: boolean;
  responsesPreviousResponseId?: boolean;
  replayReasoningItems: boolean;
}

export interface LoadedConfig {
  config: HarnessConfig;
  sources: string[];
  issues: string[];
  warnings: string[];
}
