import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as sea from "node:sea";
import { fileURLToPath } from "node:url";
import type { CompactBuffer } from "../context.js";
import { type CompactionEffortSetting, parseChatModelCompatibility, parseCompactionEffortSetting, parseModelReasoningEffort, parseWebSearchProviderType, type ReasoningEffort, type SavedModelCost, type SavedModelMetadata, type WebSearchProviderConfig, WEB_SEARCH_PROVIDER_TYPES } from "./types.js";

function resolveProjectRoot(): string {
  if (sea.isSea()) {
    return path.dirname(process.execPath);
  }
  if (typeof import.meta.url === "string" && import.meta.url.length > 0) {
    return fileURLToPath(new URL("../..", import.meta.url));
  }
  return path.dirname(process.execPath);
}

export const PROJECT_ROOT = resolveProjectRoot();

export const USER_HOME_DIR = path.join(os.homedir(), ".pocket-harness");

export function resolveDefaultDataDir(homeDir: string = os.homedir()): string {
  return path.join(homeDir, ".pocket-harness");
}

export function parseBoolean(value: string): boolean | undefined {
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return undefined;
}

export function buildChildEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  let hasNoDefaultCwd = false;
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (upper.startsWith("POCKET_HARNESS_")) continue;
    if (upper === "NODEFAULTCURRENTDIRECTORYINEXEPATH") {
      if (value.trim().length === 0) continue;
      hasNoDefaultCwd = true;
    }
    result[key] = value;
  }
  if (process.platform === "win32" && !hasNoDefaultCwd) {
    result.NoDefaultCurrentDirectoryInExePath = "1";
  }
  return result;
}

export function readJsonObject(filePath: string, loaded: string[], issues: string[]): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      issues.push(`${filePath} must contain a JSON object.`);
      return {};
    }
    loaded.push(filePath);
    return parsed as Record<string, unknown>;
  } catch (error) {
    issues.push(`Could not read ${filePath}: ${errorMessage(error)}`);
    return {};
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function envValue(name: string): string | undefined {
  const value = process.env[name];
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function envName(key: string): string {
  return `POCKET_HARNESS_${key.replace(/[A-Z]/g, (letter) => `_${letter}`).toUpperCase()}`;
}

export function pickString(
  key: string,
  raw: Record<string, unknown>,
  issues: string[],
): string | undefined {
  const fromEnv = envValue(envName(key));
  if (fromEnv !== undefined) return fromEnv;
  const value = raw[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    issues.push(`${envName(key)} must be a string.`);
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

export function pickNumber(
  key: string,
  raw: Record<string, unknown>,
  issues: string[],
  options: { integer?: boolean; min?: number; max?: number } = {},
): number | undefined {
  const fromEnv = envValue(envName(key));
  const candidate: unknown = fromEnv !== undefined ? Number(fromEnv) : raw[key];
  if (candidate === undefined) return undefined;
  if (typeof candidate !== "number" || !Number.isFinite(candidate)) {
    issues.push(`${envName(key)} must be a number.`);
    return undefined;
  }
  if (options.integer && !Number.isInteger(candidate)) {
    issues.push(`${envName(key)} must be an integer.`);
    return undefined;
  }
  if (options.min !== undefined && candidate < options.min) {
    issues.push(`${envName(key)} must be at least ${options.min}.`);
    return undefined;
  }
  if (options.max !== undefined && candidate > options.max) {
    issues.push(`${envName(key)} must be at most ${options.max}.`);
    return undefined;
  }
  return candidate;
}

export function pickTokenOrPercent(
  key: string,
  raw: Record<string, unknown>,
  issues: string[],
  options: { minTokens: number; minPercent: number },
): CompactBuffer | undefined {
  const eKey = envName(key);
  const fromEnv = envValue(eKey);
  const candidate: unknown = fromEnv !== undefined ? fromEnv : raw[key];
  if (candidate === undefined) return undefined;
  if (typeof candidate === "number") {
    if (Number.isFinite(candidate) && Number.isInteger(candidate) && candidate >= options.minTokens) {
      return candidate;
    }
    issues.push(
      `${eKey} must be a whole token count (>= ${options.minTokens}) or a percentage from ${options.minPercent}% to 99%.`,
    );
    return undefined;
  }
  if (typeof candidate !== "string") {
    issues.push(
      `${eKey} must be a whole token count (>= ${options.minTokens}) or a percentage from ${options.minPercent}% to 99%.`,
    );
    return undefined;
  }
  const trimmed = candidate.trim();
  if (trimmed.length === 0) return undefined;
  if (/^\d+$/u.test(trimmed)) {
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric >= options.minTokens) return numeric;
  }
  const percent = /^(\d+(?:\.\d+)?)%$/u.exec(trimmed);
  if (percent !== null) {
    const value = Number(percent[1]);
    if (Number.isFinite(value) && value >= options.minPercent && value < 100) return `${value}%`;
  }
  issues.push(
    `${eKey} must be a whole token count (>= ${options.minTokens}) or a percentage from ${options.minPercent}% to 99%.`,
  );
  return undefined;
}

export function pickCompactBuffer(
  raw: Record<string, unknown>,
  issues: string[],
): CompactBuffer | undefined {
  const fromEnv = envValue("POCKET_HARNESS_COMPACT_BUFFER");
  const candidate: unknown = fromEnv !== undefined ? fromEnv : raw.compactBuffer;
  if (candidate === undefined) return undefined;
  if (typeof candidate === "number") {
    if (Number.isFinite(candidate) && candidate >= 0) return candidate;
    issues.push(
      "POCKET_HARNESS_COMPACT_BUFFER must be a non-negative token count or a percentage from 1% to 99%.",
    );
    return undefined;
  }
  if (typeof candidate !== "string") {
    issues.push(
      "POCKET_HARNESS_COMPACT_BUFFER must be a non-negative token count or a percentage from 1% to 99%.",
    );
    return undefined;
  }
  const trimmed = candidate.trim();
  if (trimmed.length === 0) return undefined;
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric >= 0) return numeric;
  }
  const percent = /^(\d+(?:\.\d+)?)%$/u.exec(trimmed);
  if (percent !== null) {
    const value = Number(percent[1]);
    if (Number.isFinite(value) && value >= 1 && value < 100) return `${value}%`;
  }
  issues.push(
    "POCKET_HARNESS_COMPACT_BUFFER must be a non-negative token count or a percentage from 1% to 99%.",
  );
  return undefined;
}

function parseModelRefList(
  value: unknown,
  label: string,
  issues: string[],
): string[] | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) {
    const refs: string[] = [];
    for (const entry of value) {
      if (typeof entry !== "string" || entry.trim().length === 0) {
        issues.push(`${label} entries must be non-empty strings.`);
        continue;
      }
      refs.push(entry.trim());
    }
    return refs;
  }
  issues.push(`${label} must be an array of model ids.`);
  return undefined;
}

export function pickModelRefList(
  key: string,
  raw: Record<string, unknown>,
  issues: string[],
): string[] {
  const fromEnv = envValue(envName(key));
  if (fromEnv !== undefined) {
    const refs = fromEnv
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    if (refs.length > 0) return refs;
  }
  if (key === "titleModel" && typeof raw[key] === "string") {
    return raw[key].split(",").map((entry) => entry.trim()).filter(Boolean);
  }
  return parseModelRefList(raw[key], envName(key), issues) ?? [];
}

export function pickModelRefMap(
  key: string,
  raw: Record<string, unknown>,
  issues: string[],
): Record<string, string[]> {
  const value = raw[key];
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    issues.push(`${key} must be an object mapping names to arrays of model ids.`);
    return {};
  }
  const result: Record<string, string[]> = {};
  for (const [name, entry] of Object.entries(value as Record<string, unknown>)) {
    const trimmedName = name.trim();
    if (trimmedName.length === 0) continue;
    const refs = parseModelRefList(entry, `${key}.${name}`, issues);
    if (refs !== undefined && refs.length > 0) result[trimmedName] = refs;
  }
  return result;
}

export function pickModelCatalog(
  raw: Record<string, unknown>,
  issues: string[],
): Record<string, SavedModelMetadata> | undefined {
  const value = raw.modelCatalog;
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    issues.push("modelCatalog must be an object mapping model ids to metadata objects.");
    return undefined;
  }
  const result: Record<string, SavedModelMetadata> = {};
  for (const [modelId, entry] of Object.entries(value as Record<string, unknown>)) {
    const trimmedId = modelId.trim();
    if (trimmedId.length === 0) continue;
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      issues.push(`modelCatalog.${modelId} must be an object.`);
      continue;
    }
    const rec = entry as Record<string, unknown>;
    const meta: SavedModelMetadata = {};
    if (typeof rec.name === "string" && rec.name.trim().length > 0) {
      meta.name = rec.name.trim();
    }
    if (typeof rec.contextLength === "number" && Number.isFinite(rec.contextLength) && rec.contextLength > 0) {
      meta.contextLength = Math.floor(rec.contextLength);
    }
    if (typeof rec.inputLimit === "number" && Number.isFinite(rec.inputLimit) && rec.inputLimit > 0) {
      meta.inputLimit = Math.floor(rec.inputLimit);
    }
    if (
      typeof rec.maxOutputTokens === "number" &&
      Number.isFinite(rec.maxOutputTokens) &&
      rec.maxOutputTokens > 0
    ) {
      meta.maxOutputTokens = Math.floor(rec.maxOutputTokens);
    }
    if (typeof rec.reasoning === "boolean") {
      meta.reasoning = rec.reasoning;
    }
    if (Array.isArray(rec.supportedEfforts)) {
      const efforts: ReasoningEffort[] = [];
      for (const effortValue of rec.supportedEfforts) {
        const effort = parseModelReasoningEffort(effortValue);
        if (effort !== undefined && !efforts.includes(effort)) efforts.push(effort);
      }
      if (efforts.length > 0) meta.supportedEfforts = efforts;
    }
    if (typeof rec.attachment === "boolean") meta.attachment = rec.attachment;
    if (typeof rec.toolCall === "boolean") meta.toolCall = rec.toolCall;
    if (typeof rec.structuredOutput === "boolean") meta.structuredOutput = rec.structuredOutput;
    if (typeof rec.temperature === "boolean") meta.temperature = rec.temperature;
    if (Array.isArray(rec.inputModalities)) {
      const mods = rec.inputModalities
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .map((v) => v.trim().toLowerCase());
      if (mods.length > 0) meta.inputModalities = mods;
    }
    if (Array.isArray(rec.outputModalities)) {
      const mods = rec.outputModalities
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .map((v) => v.trim().toLowerCase());
      if (mods.length > 0) meta.outputModalities = mods;
    }
    if (typeof rec.supportsImages === "boolean") {
      meta.supportsImages = rec.supportsImages;
    } else if (meta.inputModalities) {
      meta.supportsImages = meta.inputModalities.some((modality) => modality === "image" || modality.startsWith("image/"));
    }
    if (typeof rec.supportsPdf === "boolean") {
      meta.supportsPdf = rec.supportsPdf;
    }
    if (typeof rec.supportsAudio === "boolean") {
      meta.supportsAudio = rec.supportsAudio;
    }
    if (rec.maxTokensField === "max_tokens" || rec.maxTokensField === "max_completion_tokens") {
      meta.maxTokensField = rec.maxTokensField;
    }
    const chatCompatibility = parseChatModelCompatibility(rec.chatCompatibility);
    if (chatCompatibility !== undefined) meta.chatCompatibility = chatCompatibility;
    if (rec.cost !== null && typeof rec.cost === "object" && !Array.isArray(rec.cost)) {
      const c = rec.cost as Record<string, unknown>;
      const cost: SavedModelCost = {};
      if (typeof c.input === "number" && Number.isFinite(c.input) && c.input >= 0) cost.input = c.input;
      if (typeof c.output === "number" && Number.isFinite(c.output) && c.output >= 0) cost.output = c.output;
      if (typeof c.cacheRead === "number" && Number.isFinite(c.cacheRead) && c.cacheRead >= 0) {
        cost.cacheRead = c.cacheRead;
      }
      if (typeof c.cacheWrite === "number" && Number.isFinite(c.cacheWrite) && c.cacheWrite >= 0) {
        cost.cacheWrite = c.cacheWrite;
      }
      if (Object.keys(cost).length > 0) meta.cost = cost;
    }
    if (Object.keys(meta).length > 0) result[trimmedId] = meta;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function pickModelEffort(
  key: "compactionEffort" | "titleEffort",
  raw: Record<string, unknown>,
  issues: string[],
  fallback: CompactionEffortSetting,
): CompactionEffortSetting {
  const env = envName(key);
  const candidate = envValue(env) ?? raw[key];
  if (candidate === undefined) return fallback;
  const parsed = parseCompactionEffortSetting(candidate);
  if (parsed !== undefined) return parsed;
  issues.push(
    `${env} must be inherit, off, low, medium, high, xhigh, or max.`,
  );
  return fallback;
}

export function pickBoolean(
  key: string,
  raw: Record<string, unknown>,
  issues: string[],
): boolean | undefined {  const fromEnv = envValue(envName(key));
  if (fromEnv !== undefined) {
    const parsed = parseBoolean(fromEnv);
    if (parsed === undefined) {
      issues.push(`${envName(key)} must be true/false or 1/0.`);
      return undefined;
    }
    return parsed;
  }
  const value = raw[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    issues.push(`${envName(key)} must be a boolean.`);
    return undefined;
  }
  return value;
}

export function pickJsonObject(
  key: string,
  raw: Record<string, unknown>,
  issues: string[],
): Record<string, unknown> | undefined {
  const fromEnv = envValue(envName(key));
  let candidate: unknown;
  if (fromEnv !== undefined) {
    try {
      candidate = JSON.parse(fromEnv);
    } catch (error) {
      issues.push(`${envName(key)} must be a valid JSON object: ${errorMessage(error)}`);
      return undefined;
    }
  } else {
    candidate = raw[key];
  }
  if (candidate === undefined) return undefined;
  if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) {
    issues.push(`${envName(key)} must be a JSON object.`);
    return undefined;
  }
  return candidate as Record<string, unknown>;
}

export function pickStringMap(
  key: string,
  raw: Record<string, unknown>,
  issues: string[],
): Record<string, string> {
  const object = pickJsonObject(key, raw, issues);
  if (object === undefined) return {};
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(object)) {
    if (typeof value !== "string") {
      issues.push(`${envName(key)} values must be strings.`);
      continue;
    }
    result[name] = value;
  }
  return result;
}

export function pickStringList(
  key: string,
  raw: Record<string, unknown>,
  issues: string[],
  defaultValue: string[],
  options: { allowJsonString?: boolean } = {},
): string[] {
  const fromEnv = envValue(envName(key));
  if (fromEnv !== undefined) {
    if (fromEnv.startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(fromEnv);
        if (Array.isArray(parsed) && parsed.every((entry) => typeof entry === "string")) {
          return parsed.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
        }
      } catch {
        // Fall through to report an invalid list value.
      }
      issues.push(`${envName(key)} must be a comma-separated string or JSON array of strings.`);
      return defaultValue;
    }
    return fromEnv
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }
  const value = raw[key];
  if (value === undefined) return defaultValue;
  if (options.allowJsonString && typeof value === "string") {
    return value
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
    return value.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  }
  issues.push(
    options.allowJsonString
      ? `${envName(key)} must be a comma-separated string or array of strings.`
      : `${envName(key)} must be an array of strings.`,
  );
  return defaultValue;
}

export function pickRawString(
  key: string,
  raw: Record<string, unknown>,
  issues: string[],
): string | undefined {
  const envRaw = process.env[envName(key)];
  if (envRaw !== undefined) return envRaw;
  const value = raw[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    issues.push(`${envName(key)} must be a string.`);
    return undefined;
  }
  return value;
}

export function pickWebSearchProviders(
  raw: Record<string, unknown>,
  issues: string[],
): WebSearchProviderConfig[] | undefined {
  const fromEnv = envValue("POCKET_HARNESS_WEB_SEARCH_PROVIDERS");
  let candidate: unknown;
  if (fromEnv !== undefined) {
    try {
      candidate = JSON.parse(fromEnv);
    } catch (error) {
      issues.push(`POCKET_HARNESS_WEB_SEARCH_PROVIDERS must be a valid JSON array: ${errorMessage(error)}`);
      return undefined;
    }
  } else {
    candidate = raw.webSearchProviders;
  }
  if (candidate === undefined) return undefined;
  if (!Array.isArray(candidate)) {
    issues.push("POCKET_HARNESS_WEB_SEARCH_PROVIDERS must be an array of provider objects.");
    return undefined;
  }
  const result: WebSearchProviderConfig[] = [];
  for (let i = 0; i < candidate.length; i++) {
    const entry = candidate[i];
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      issues.push(`webSearchProviders[${i}] must be an object.`);
      continue;
    }
    const rec = entry as Record<string, unknown>;
    const type = parseWebSearchProviderType(rec.type);
    if (type === undefined) {
      issues.push(
        `webSearchProviders[${i}].type must be one of: ${WEB_SEARCH_PROVIDER_TYPES.join(", ")}.`,
      );
      continue;
    }
    const item: WebSearchProviderConfig = { type };
    if (typeof rec.apiKey === "string" && rec.apiKey.trim().length > 0) {
      item.apiKey = rec.apiKey.trim();
    }
    if (typeof rec.url === "string" && rec.url.trim().length > 0) {
      const trimmedUrl = rec.url.trim();
      try {
        const parsed = new URL(trimmedUrl.replaceAll("{query}", "test"));
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          issues.push(`webSearchProviders[${i}].url must start with http:// or https://.`);
          continue;
        }
        item.url = trimmedUrl;
      } catch {
        issues.push(`webSearchProviders[${i}].url is not a valid URL.`);
        continue;
      }
    }
    if (typeof rec.model === "string" && rec.model.trim().length > 0) {
      item.model = rec.model.trim();
    }
    if (typeof rec.apiKeyHeader === "string" && rec.apiKeyHeader.trim().length > 0) {
      item.apiKeyHeader = rec.apiKeyHeader.trim();
    }
    if (typeof rec.apiKeyPrefix === "string") {
      item.apiKeyPrefix = rec.apiKeyPrefix;
    }
    result.push(item);
  }
  return result.length > 0 ? result : undefined;
}
