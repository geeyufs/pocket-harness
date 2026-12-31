import * as crypto from "node:crypto";
import fs from "node:fs";
import * as path from "node:path";
import { MAX_TIMER_DELAY_MS, MIN_MAX_REQUEST_BYTES, REASONING_EFFORTS, WEB_SEARCH_PROVIDER_TYPES, parseApiStyle, parseChatModelCompatibility, parseCompactionEffortSetting, parseModelReasoningEffort, parseReasoningEffort, parseWebSearchProviderType, type ReasoningEffort, type SavedModelCost, type SavedModelMetadata, type WebSearchProviderConfig } from "../config.js";
import { validateCompactionBudgetConfig, type CompactBuffer } from "../context.js";
import type { FieldOverrideInfo } from "./state.js";
import {
  MAX_GIT_BACKUP_INTERVAL_MINUTES,
  MAX_GIT_BACKUP_MB,
  MAX_RECYCLE_FILE_MB,
} from "../config/types.js";

export const ALL_CONFIG_KEYS = [
  "baseUrl",
  "apiKey",
  "model",
  "availableModels",
  "modelCatalog",
  "apiStyle",
  "reasoningEffort",
  "autoCompact",
  "precomputeCompaction",
  "contextWindow",
  "compactBuffer",
  "maxRequestBytes",
  "keepRecentTokens",
  "summaryMaxTokens",
  "summarySkillsTotalTokens",
  "summarySkillMaxTokens",
  "archivedMessageLimit",
  "compactionEffort",
  "compactionModel",
  "compactionModels",
  "modelRoles",
  "automaticSessionTitles",
  "titleModel",
  "titleEffort",
  "maxSteps",
  "maxTokens",
  "temperature",
  "requestRetries",
  "requestRetryDelayMs",
  "requestTimeoutMs",
  "shellTimeoutMs",
  "webSearchUrl",
  "webSearchProviders",
  "allowLocalWebRequests",
  "apiKeyHeader",
  "apiKeyPrefix",
  "apiKeyQueryParam",
  "includeStreamUsage",
  "responsesPreviousResponseId",
  "replayReasoningItems",
  "sessionIdHeaders",
  "serviceTier",
  "extraHeaders",
  "extraBody",
  "providerRouting",
  "dataDir",
  "gitBackups",
  "gitBackupTimed",
  "gitBackupIntervalMinutes",
  "gitBackupMaxMb",
  "gitBackupRetention",
  "recycleBinEnabled",
  "recycleBinDays",
  "recycleBinMaxFileMb",
  "recycleBinMaxMb",
  "instructions",
  "skills",
  "liveInstructionUpdates",
  "trustedExtensionDirs",
  "fullAccess",
  "efficientMode",
  "operatorMode",
  "yapMode",
  "steerMode",
  "steerRewindStep",
  "debug",
  "sessionsLog",
] as const;

export const KNOWN_KEY_SET = new Set<string>(ALL_CONFIG_KEYS);

const JSON_ONLY_KEYS = new Set<string>(["compactionModels", "modelRoles", "modelCatalog"]);
const JSON_STRING_LIST_KEYS = new Set<string>(["instructions", "skills", "trustedExtensionDirs"]);

const BOOLEAN_KEYS = new Set<string>([
  "automaticSessionTitles",
  "autoCompact",
  "precomputeCompaction",
  "includeStreamUsage",
  "responsesPreviousResponseId",
  "replayReasoningItems",
  "allowLocalWebRequests",
  "liveInstructionUpdates",
  "gitBackups",
  "gitBackupTimed",
  "recycleBinEnabled",
  "fullAccess",
  "efficientMode",
  "operatorMode",
  "yapMode",
  "steerMode",
  "steerRewindStep",
  "debug",
  "sessionsLog",
]);

function envKeyFor(key: string): string {
  return `POCKET_HARNESS_${key.replace(/[A-Z]/g, (letter) => `_${letter}`).toUpperCase()}`;
}

export function readJsonFile(filePath: string): { exists: boolean; revision: string; data: Record<string, unknown>; issue?: string } {
  if (!fs.existsSync(filePath)) return { exists: false, revision: "", data: {} };
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const revision = crypto.createHash("sha256").update(raw).digest("hex");
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { exists: true, revision, data: {}, issue: `${filePath} must contain a JSON object.` };
    }
    return { exists: true, revision, data: parsed as Record<string, unknown> };
  } catch (error) {
    return {
      exists: true,
      revision: "",
      data: {},
      issue: `Could not read ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

const UNSUPPORTED_DIR_FSYNC_CODES = new Set(["EINVAL", "EBADF", "EPERM", "EROFS", "ENOTSUP", "EOPNOTSUPP", "EISDIR"]);
const TRANSIENT_RENAME_CODES = new Set(["EBUSY", "EPERM", "EACCES", "UNKNOWN"]);
const RENAME_RETRY_DELAYS_MS = [20, 40, 80, 160] as const;
const SYNC_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const pendingDirParentSyncs = new Set<string>();

function syncParentDirSync(filePath: string): void {
  if (process.platform === "win32") return;
  let fd: number | undefined;
  try {
    fd = fs.openSync(path.dirname(filePath), "r");
    fs.fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "";
    if (!UNSUPPORTED_DIR_FSYNC_CODES.has(code)) throw error;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function renameSyncWithWindowsRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "";
      const delayMs = process.platform === "win32" ? RENAME_RETRY_DELAYS_MS[attempt] : undefined;
      if (delayMs === undefined || !TRANSIENT_RENAME_CODES.has(code)) throw error;
      Atomics.wait(SYNC_SLEEP_BUFFER, 0, 0, delayMs);
    }
  }
}

export function ensureDirDurableSync(dirPath: string): void {
  const resolved = path.resolve(dirPath);
  const firstCreated = fs.mkdirSync(resolved, { recursive: true });
  if (firstCreated !== undefined) {
    let current = resolved;
    const topCreated = path.resolve(firstCreated);
    while (true) {
      pendingDirParentSyncs.add(current);
      if (current === topCreated) break;
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  if (pendingDirParentSyncs.size === 0) return;
  let current = resolved;
  while (true) {
    if (pendingDirParentSyncs.has(current)) {
      syncParentDirSync(current);
      pendingDirParentSyncs.delete(current);
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

export function writeFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  ensureDirDurableSync(dir);
  let fileMode = 0o600;
  try {
    fileMode = fs.statSync(filePath).mode & 0o777;
  } catch {
    // New file defaults to owner read/write only.
  }
  const tempPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  let renamed = false;
  try {
    const fd = fs.openSync(tempPath, "wx", fileMode);
    try {
      fs.writeFileSync(fd, content, "utf8");
      try {
        fs.fchmodSync(fd, fileMode);
      } catch {
        // Ignore on filesystems/platforms that do not support POSIX fchmod.
      }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    renameSyncWithWindowsRetry(tempPath, filePath);
    renamed = true;
    syncParentDirSync(filePath);
  } catch (error) {
    if (!renamed) {
      try {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch {
        // Ignore cleanup failures.
      }
      throw error;
    }
    const wrapped = error instanceof Error ? error : new Error(String(error));
    (wrapped as Error & { fileReplaced?: boolean }).fileReplaced = true;
    throw wrapped;
  }
}

function parseBoolString(value: string): boolean | undefined {
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return undefined;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function resolveRawKeyValue(
  key: string,
  env: NodeJS.ProcessEnv,
  projectJson: Record<string, unknown>,
  personalJson: Record<string, unknown>,
): { value: unknown; fromEnvString: boolean; info: FieldOverrideInfo } {
  const eKey = envKeyFor(key);
  if (!JSON_ONLY_KEYS.has(key)) {
    const rawEnv = env[eKey];
    if (rawEnv !== undefined && (key === "apiKeyPrefix" || rawEnv.trim().length > 0)) {
      return {
        value: key === "apiKeyPrefix" ? rawEnv : rawEnv.trim(),
        fromEnvString: true,
        info: { source: "env", label: "Environment", envKey: eKey },
      };
    }
  }
  if (projectJson[key] !== undefined) {
    return {
      value: projectJson[key],
      fromEnvString: false,
      info: { source: "project-json", label: "Project settings", envKey: eKey },
    };
  }
  if (personalJson[key] !== undefined) {
    return {
      value: personalJson[key],
      fromEnvString: false,
      info: { source: "personal-json", label: "Personal settings", envKey: eKey },
    };
  }
  return {
    value: undefined,
    fromEnvString: false,
    info: { source: "default", label: "Default", envKey: eKey },
  };
}

function parseJsonStringList(raw: string): string[] | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[")) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed) && parsed.every((entry) => typeof entry === "string")) {
      return parsed.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
    }
  } catch {
    // Fall back to comma/newline splitting or caller error reporting.
  }
  return undefined;
}

export function normalizeEffectiveValue(key: string, value: unknown, fromEnvString: boolean): unknown {
  if (!fromEnvString || typeof value !== "string") return value;
  if (BOOLEAN_KEYS.has(key)) {
    const parsed = parseBoolString(value);
    return parsed === undefined ? value : parsed;
  }
  if (key === "apiStyle") {
    return parseApiStyle(value) ?? value;
  }
  if (key === "reasoningEffort") {
    return parseReasoningEffort(value) ?? value;
  }
  if (key === "compactionEffort" || key === "titleEffort") {
    return parseCompactionEffortSetting(value) ?? value;
  }
  if (key === "webSearchProviders") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // Leave invalid env string as-is for validation reporting.
    }
  }
  if (JSON_STRING_LIST_KEYS.has(key)) {
    return parseJsonStringList(value) ?? value;
  }
  return value;
}

export function validateAndSanitizePatch(
  input: Record<string, unknown>,
): { sanitized: Record<string, unknown>; errors: string[] } {
  const sanitized: Record<string, unknown> = {};
  const errors: string[] = [];

  const checkString = (key: string, allowEmptyRaw = false): void => {
    const value = input[key];
    if (value === undefined || value === null) return;
    if (typeof value !== "string") {
      errors.push(`${key} must be text.`);
      return;
    }
    if (allowEmptyRaw) {
      sanitized[key] = value;
      return;
    }
    const trimmed = value.trim();
    if (trimmed.length > 0) sanitized[key] = trimmed;
  };

  const checkNumber = (
    key: string,
    opts: { integer?: boolean; min?: number; max?: number } = {},
  ): void => {
    const raw = input[key];
    if (raw === undefined || raw === null || raw === "") return;
    const num = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw.trim()) : Number.NaN;
    if (!Number.isFinite(num)) {
      errors.push(`${key} must be a valid number.`);
      return;
    }
    if (opts.integer && !Number.isInteger(num)) {
      errors.push(`${key} must be a whole number.`);
      return;
    }
    if (opts.min !== undefined && num < opts.min) {
      errors.push(`${key} must be at least ${opts.min}.`);
      return;
    }
    if (opts.max !== undefined && num > opts.max) {
      errors.push(`${key} must be at most ${opts.max}.`);
      return;
    }
    sanitized[key] = num;
  };

  const checkBoolean = (key: string): void => {
    const raw = input[key];
    if (raw === undefined || raw === null || raw === "") return;
    if (typeof raw === "boolean") {
      sanitized[key] = raw;
      return;
    }
    if (typeof raw === "string") {
      const parsed = parseBoolString(raw);
      if (parsed !== undefined) {
        sanitized[key] = parsed;
        return;
      }
    }
    errors.push(`${key} must be true or false.`);
  };

  const checkStringList = (key: string): void => {
    const raw = input[key];
    if (raw === undefined || raw === null) return;
    if (typeof raw === "string") {
      if (JSON_STRING_LIST_KEYS.has(key)) {
        const parsedJson = parseJsonStringList(raw);
        if (parsedJson !== undefined) {
          sanitized[key] = parsedJson;
          return;
        }
      }
      const list = raw
        .split(/[,\r\n]+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      sanitized[key] = list;
      return;
    }
    if (Array.isArray(raw)) {
      if (!raw.every((entry) => typeof entry === "string")) {
        errors.push(`${key} must be a list of text items.`);
        return;
      }
      const list = raw.map((s) => s.trim()).filter((s) => s.length > 0);
      sanitized[key] = list;
      return;
    }
    errors.push(`${key} must be a list of text items.`);
  };

  const checkJsonObject = (key: string, stringValuesOnly = false): void => {
    const raw = input[key];
    if (raw === undefined || raw === null || raw === "") return;
    let parsed: unknown = raw;
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed.length === 0) return;
      try {
        parsed = JSON.parse(trimmed);
      } catch (error) {
        errors.push(`${key} must be valid JSON: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
    }
    if (!isPlainObject(parsed)) {
      errors.push(`${key} must be a JSON object.`);
      return;
    }
    if (stringValuesOnly) {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v !== "string") {
          errors.push(`${key}.${k} must be a string.`);
          return;
        }
        out[k] = v;
      }
      sanitized[key] = out;
      return;
    }
    sanitized[key] = parsed;
  };

  const checkModelRefMap = (key: string): void => {
    const raw = input[key];
    if (raw === undefined || raw === null || raw === "") return;
    let parsed: unknown = raw;
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed.length === 0) return;
      try {
        parsed = JSON.parse(trimmed);
      } catch (error) {
        errors.push(`${key} must be valid JSON: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
    }
    if (!isPlainObject(parsed)) {
      errors.push(`${key} must be a JSON object mapping names to model IDs.`);
      return;
    }
    const out: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(parsed)) {
      const name = k.trim();
      if (name.length === 0) continue;
      if (typeof v === "string") {
        const trimmed = v.trim();
        if (trimmed.length > 0) out[name] = [trimmed];
      } else if (Array.isArray(v)) {
        const refs: string[] = [];
        for (const item of v) {
          if (typeof item !== "string" || item.trim().length === 0) {
            errors.push(`${key}.${name} entries must be non-empty model names.`);
            return;
          }
          refs.push(item.trim());
        }
        if (refs.length > 0) out[name] = refs;
      } else {
        errors.push(`${key}.${name} must be a model name or a list of model names.`);
        return;
      }
    }
    sanitized[key] = out;
  };

  const checkModelCatalog = (): void => {
    const raw = input.modelCatalog;
    if (raw === undefined || raw === null || raw === "") return;
    let parsed: unknown = raw;
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed.length === 0) return;
      try {
        parsed = JSON.parse(trimmed);
      } catch (error) {
        errors.push(`modelCatalog must be valid JSON: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
    }
    if (!isPlainObject(parsed)) {
      errors.push("modelCatalog must be a JSON object mapping model IDs to metadata objects.");
      return;
    }
    const out: Record<string, SavedModelMetadata> = {};
    for (const [modelId, entry] of Object.entries(parsed)) {
      const trimmedId = modelId.trim();
      if (trimmedId.length === 0) continue;
      if (!isPlainObject(entry)) {
        errors.push(`modelCatalog.${modelId} must be an object.`);
        return;
      }
      const meta: SavedModelMetadata = {};
      if (typeof entry.name === "string" && entry.name.trim().length > 0) {
        meta.name = entry.name.trim();
      }
      if (typeof entry.contextLength === "number" && Number.isFinite(entry.contextLength) && entry.contextLength > 0) {
        meta.contextLength = Math.floor(entry.contextLength);
      }
      if (typeof entry.inputLimit === "number" && Number.isFinite(entry.inputLimit) && entry.inputLimit > 0) {
        meta.inputLimit = Math.floor(entry.inputLimit);
      }
      if (
        typeof entry.maxOutputTokens === "number" &&
        Number.isFinite(entry.maxOutputTokens) &&
        entry.maxOutputTokens > 0
      ) {
        meta.maxOutputTokens = Math.floor(entry.maxOutputTokens);
      }
      if (typeof entry.reasoning === "boolean") {
        meta.reasoning = entry.reasoning;
      }
      if (Array.isArray(entry.supportedEfforts)) {
        const efforts: ReasoningEffort[] = [];
        for (const value of entry.supportedEfforts) {
          const effort = parseModelReasoningEffort(value);
          if (effort !== undefined && !efforts.includes(effort)) efforts.push(effort);
        }
        if (efforts.length > 0) meta.supportedEfforts = efforts;
      }
      if (typeof entry.attachment === "boolean") meta.attachment = entry.attachment;
      if (typeof entry.toolCall === "boolean") meta.toolCall = entry.toolCall;
      if (typeof entry.structuredOutput === "boolean") meta.structuredOutput = entry.structuredOutput;
      if (typeof entry.temperature === "boolean") meta.temperature = entry.temperature;
      if (Array.isArray(entry.inputModalities)) {
        const mods = entry.inputModalities
          .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
          .map((v) => v.trim().toLowerCase());
        if (mods.length > 0) meta.inputModalities = mods;
      }
      if (Array.isArray(entry.outputModalities)) {
        const mods = entry.outputModalities
          .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
          .map((v) => v.trim().toLowerCase());
        if (mods.length > 0) meta.outputModalities = mods;
      }
      if (typeof entry.supportsImages === "boolean") {
        meta.supportsImages = entry.supportsImages;
      } else if (meta.inputModalities) {
        meta.supportsImages = meta.inputModalities.some((modality) => modality === "image" || modality.startsWith("image/"));
      }
      if (typeof entry.supportsPdf === "boolean") {
        meta.supportsPdf = entry.supportsPdf;
      }
      if (typeof entry.supportsAudio === "boolean") {
        meta.supportsAudio = entry.supportsAudio;
      }
      if (entry.maxTokensField === "max_tokens" || entry.maxTokensField === "max_completion_tokens") {
        meta.maxTokensField = entry.maxTokensField;
      }
      const chatCompatibility = parseChatModelCompatibility(entry.chatCompatibility);
      if (chatCompatibility !== undefined) meta.chatCompatibility = chatCompatibility;
      if (isPlainObject(entry.cost)) {
        const cost: SavedModelCost = {};
        if (typeof entry.cost.input === "number" && Number.isFinite(entry.cost.input) && entry.cost.input >= 0) {
          cost.input = entry.cost.input;
        }
        if (typeof entry.cost.output === "number" && Number.isFinite(entry.cost.output) && entry.cost.output >= 0) {
          cost.output = entry.cost.output;
        }
        if (
          typeof entry.cost.cacheRead === "number" &&
          Number.isFinite(entry.cost.cacheRead) &&
          entry.cost.cacheRead >= 0
        ) {
          cost.cacheRead = entry.cost.cacheRead;
        }
        if (
          typeof entry.cost.cacheWrite === "number" &&
          Number.isFinite(entry.cost.cacheWrite) &&
          entry.cost.cacheWrite >= 0
        ) {
          cost.cacheWrite = entry.cost.cacheWrite;
        }
        if (Object.keys(cost).length > 0) meta.cost = cost;
      }
      if (Object.keys(meta).length > 0) out[trimmedId] = meta;
    }
    sanitized.modelCatalog = out;
  };

  // Validate baseUrl
  checkString("baseUrl");
  if (typeof sanitized.baseUrl === "string") {
    try {
      const parsedUrl = new URL(sanitized.baseUrl);
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        errors.push("Provider URL must start with http:// or https://.");
      }
    } catch {
      errors.push("Provider URL is not a valid web address.");
    }
  }

  checkString("apiKey");
  checkString("model");
  checkStringList("availableModels");
  checkModelCatalog();

  // apiStyle
  if (input.apiStyle !== undefined && input.apiStyle !== null && input.apiStyle !== "") {
    const parsed = parseApiStyle(input.apiStyle);
    if (parsed === undefined) {
      errors.push("API style must be chat or responses.");
    } else {
      sanitized.apiStyle = parsed;
    }
  }

  // reasoningEffort
  if (input.reasoningEffort !== undefined && input.reasoningEffort !== null && input.reasoningEffort !== "") {
    const parsed = parseReasoningEffort(input.reasoningEffort);
    if (parsed === undefined) {
      errors.push(`Reasoning effort must be one of: ${REASONING_EFFORTS.join(", ")}.`);
    } else {
      sanitized.reasoningEffort = parsed;
    }
  }

  for (const [key, label] of [["compactionEffort", "Compaction effort"], ["titleEffort", "Title effort"]] as const) {
    if (input[key] === undefined || input[key] === null || input[key] === "") continue;
    const parsed = parseCompactionEffortSetting(input[key]);
    if (parsed === undefined) {
      errors.push(`${label} must be inherit, off, low, medium, high, xhigh, or max.`);
    } else {
      sanitized[key] = parsed;
    }
  }

  // compactBuffer
  if (input.compactBuffer !== undefined && input.compactBuffer !== null && input.compactBuffer !== "") {
    const raw = input.compactBuffer;
    if (typeof raw === "number") {
      if (Number.isFinite(raw) && raw >= 0) {
        sanitized.compactBuffer = raw;
      } else {
        errors.push("Compact buffer must be a non-negative token count or a percentage from 1% to 99%.");
      }
    } else if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed.length > 0) {
        if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
          sanitized.compactBuffer = Number(trimmed);
        } else {
          const pct = /^(\d+(?:\.\d+)?)%$/u.exec(trimmed);
          if (pct !== null && Number(pct[1]) >= 1 && Number(pct[1]) < 100) {
            sanitized.compactBuffer = `${Number(pct[1])}%`;
          } else {
            errors.push("Compact buffer must be a non-negative token count or a percentage from 1% to 99%.");
          }
        }
      }
    } else {
      errors.push("Compact buffer must be a non-negative token count or a percentage from 1% to 99%.");
    }
  }

  const checkTokenOrPercent = (
    key: string,
    label: string,
    opts: { minTokens: number; minPercent: number },
  ): void => {
    const raw = input[key];
    if (raw === undefined || raw === null || raw === "") return;
    if (typeof raw === "number") {
      if (Number.isFinite(raw) && Number.isInteger(raw) && raw >= opts.minTokens) {
        sanitized[key] = raw;
      } else {
        errors.push(
          `${label} must be a whole token count (>= ${opts.minTokens}) or a percentage from ${opts.minPercent}% to 99%.`,
        );
      }
      return;
    }
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed.length === 0) return;
      if (/^\d+$/u.test(trimmed)) {
        const numeric = Number(trimmed);
        if (Number.isFinite(numeric) && numeric >= opts.minTokens) {
          sanitized[key] = numeric;
          return;
        }
      }
      const pct = /^(\d+(?:\.\d+)?)%$/u.exec(trimmed);
      if (pct !== null && Number(pct[1]) >= opts.minPercent && Number(pct[1]) < 100) {
        sanitized[key] = `${Number(pct[1])}%`;
        return;
      }
    }
    errors.push(
      `${label} must be a whole token count (>= ${opts.minTokens}) or a percentage from ${opts.minPercent}% to 99%.`,
    );
  };

  checkBoolean("autoCompact");
  checkBoolean("precomputeCompaction");
  checkNumber("contextWindow", { integer: true, min: 256 });
  checkNumber("maxRequestBytes", { integer: true, min: MIN_MAX_REQUEST_BYTES });
  checkTokenOrPercent("keepRecentTokens", "Keep recent history", { minTokens: 0, minPercent: 0 });
  checkTokenOrPercent("summaryMaxTokens", "Maximum summary size", { minTokens: 1, minPercent: 1 });
  checkTokenOrPercent("summarySkillsTotalTokens", "Post-compaction skills total budget", { minTokens: 0, minPercent: 0 });
  checkTokenOrPercent("summarySkillMaxTokens", "Post-compaction per-skill limit", { minTokens: 0, minPercent: 0 });
  checkNumber("archivedMessageLimit", { integer: true, min: 1, max: 100_000 });
  checkStringList("compactionModel");
  checkStringList("titleModel");
  checkBoolean("automaticSessionTitles");
  checkModelRefMap("compactionModels");
  checkModelRefMap("modelRoles");

  checkNumber("maxSteps", { integer: true, min: 1 });
  checkNumber("maxTokens", { integer: true, min: 1 });
  checkNumber("temperature", { min: 0, max: 2 });
  checkNumber("requestRetries", { integer: true, min: 0, max: 10 });
  checkNumber("requestRetryDelayMs", { integer: true, min: 0 });
  checkNumber("requestTimeoutMs", { integer: true, min: 1000, max: MAX_TIMER_DELAY_MS });
  checkNumber("shellTimeoutMs", { integer: true, min: 1000, max: MAX_TIMER_DELAY_MS });
  checkString("webSearchUrl");
  if (typeof sanitized.webSearchUrl === "string") {
    try {
      const parsedUrl = new URL(sanitized.webSearchUrl.replaceAll("{query}", "test"));
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        errors.push("Web Search URL must start with http:// or https://.");
      }
    } catch {
      errors.push("Web Search URL is not a valid web address.");
    }
  }
  if (input.webSearchProviders !== undefined && input.webSearchProviders !== null && input.webSearchProviders !== "") {
    let parsed: unknown = input.webSearchProviders;
    if (typeof parsed === "string") {
      try {
        parsed = JSON.parse(parsed.trim());
      } catch (error) {
        errors.push(`webSearchProviders must be valid JSON: ${error instanceof Error ? error.message : String(error)}`);
        parsed = null;
      }
    }
    if (parsed !== null) {
      if (!Array.isArray(parsed)) {
        errors.push("webSearchProviders must be a list of search provider entries.");
      } else {
        const list: WebSearchProviderConfig[] = [];
        for (let i = 0; i < parsed.length; i++) {
          const entry = parsed[i];
          if (!isPlainObject(entry)) {
            errors.push(`Search provider #${i + 1} must be an object.`);
            continue;
          }
          const type = parseWebSearchProviderType(entry.type);
          if (type === undefined) {
            errors.push(
              `Search provider #${i + 1} has an invalid type. Must be one of: ${WEB_SEARCH_PROVIDER_TYPES.join(", ")}.`,
            );
            continue;
          }
          const clean: WebSearchProviderConfig = { type };
          if (typeof entry.apiKey === "string" && entry.apiKey.trim().length > 0) {
            clean.apiKey = entry.apiKey.trim();
          } else if (entry.apiKey !== undefined && entry.apiKey !== null && typeof entry.apiKey !== "string") {
            errors.push(`Search provider #${i + 1} API key must be text.`);
            continue;
          }
          if (typeof entry.url === "string" && entry.url.trim().length > 0) {
            const trimmedUrl = entry.url.trim();
            try {
              const parsedUrl = new URL(trimmedUrl.replaceAll("{query}", "test"));
              if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
                errors.push(`Search provider #${i + 1} URL must start with http:// or https://.`);
                continue;
              }
              clean.url = trimmedUrl;
            } catch {
              errors.push(`Search provider #${i + 1} URL is not a valid web address.`);
              continue;
            }
          } else if (entry.url !== undefined && entry.url !== null && typeof entry.url !== "string") {
            errors.push(`Search provider #${i + 1} URL must be text.`);
            continue;
          }
          if (type === "custom" && !clean.url) {
            errors.push(`Custom search provider #${i + 1} requires a URL.`);
            continue;
          }
          if (typeof entry.model === "string" && entry.model.trim().length > 0) {
            clean.model = entry.model.trim();
          }
          if (typeof entry.apiKeyHeader === "string" && entry.apiKeyHeader.trim().length > 0) {
            clean.apiKeyHeader = entry.apiKeyHeader.trim();
          }
          if (typeof entry.apiKeyPrefix === "string") {
            clean.apiKeyPrefix = entry.apiKeyPrefix;
          }
          list.push(clean);
        }
        sanitized.webSearchProviders = list;
      }
    }
  }
  checkBoolean("allowLocalWebRequests");

  checkString("apiKeyHeader");
  checkString("apiKeyPrefix", true);
  checkString("apiKeyQueryParam");

  checkBoolean("includeStreamUsage");
  checkBoolean("responsesPreviousResponseId");
  checkBoolean("replayReasoningItems");
  checkStringList("sessionIdHeaders");

  checkString("serviceTier");

  checkJsonObject("extraHeaders", true);
  checkJsonObject("extraBody");
  checkJsonObject("providerRouting");

  checkString("dataDir");
  checkStringList("instructions");
  checkStringList("skills");
  checkBoolean("liveInstructionUpdates");
  checkStringList("trustedExtensionDirs");
  checkBoolean("fullAccess");
  checkBoolean("efficientMode");
  checkBoolean("operatorMode");
  checkBoolean("yapMode");
  checkBoolean("steerMode");
  checkBoolean("steerRewindStep");
  checkBoolean("debug");
  checkBoolean("sessionsLog");
  checkBoolean("gitBackups");
  checkBoolean("gitBackupTimed");
  checkNumber("gitBackupIntervalMinutes", { integer: true, min: 1, max: MAX_GIT_BACKUP_INTERVAL_MINUTES });
  checkNumber("gitBackupMaxMb", { integer: true, min: 1, max: MAX_GIT_BACKUP_MB });
  checkNumber("gitBackupRetention", { integer: true, min: 1, max: Number.MAX_SAFE_INTEGER });
  checkBoolean("recycleBinEnabled");
  checkNumber("recycleBinDays", { integer: true, min: 1, max: 30 });
  checkNumber("recycleBinMaxFileMb", { min: 0, max: MAX_RECYCLE_FILE_MB });
  checkNumber("recycleBinMaxMb", { min: 0, max: MAX_RECYCLE_FILE_MB });

  if (errors.length === 0) {
    errors.push(
      ...validateCompactionBudgetConfig({
        contextWindow: typeof sanitized.contextWindow === "number" ? sanitized.contextWindow : undefined,
        compactBuffer: sanitized.compactBuffer as CompactBuffer | undefined,
        keepRecentTokens: sanitized.keepRecentTokens as CompactBuffer | undefined,
        summaryMaxTokens: sanitized.summaryMaxTokens as CompactBuffer | undefined,
        maxTokens: typeof sanitized.maxTokens === "number" ? sanitized.maxTokens : undefined,
      }),
    );
  }

  return { sanitized, errors };
}
