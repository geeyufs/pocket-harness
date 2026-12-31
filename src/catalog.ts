import * as NodeCrypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import type {
  ApiStyle,
  ChatModelCompatibility,
  HarnessConfig,
  ReasoningEffort,
  SavedModelCost,
  SavedModelMetadata,
} from "./config.js";
import { REASONING_EFFORTS, parseModelReasoningEffort } from "./config.js";
import { providerRequestHeaders, providerUrl } from "./llm.js";
import { modelReasoningOptions } from "./providerProfile.js";

export interface CatalogModel {
  id: string;
  name: string;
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
  chatCompatibility?: ChatModelCompatibility;
  cost?: SavedModelCost;
}

const MAX_ADVERTISED_MODELS = 256;
const MAX_CACHED_MODELS_PER_PROVIDER = 2_000;
const MAX_CACHED_PROVIDERS = 16;
const CATALOG_CACHE_FILENAME = "model-catalog-cache.json";
const CATALOG_TIMEOUT_MS = 15_000;
const CATALOG_FAILURE_RETRY_COOLDOWN_MS = 10_000;
export const STARTUP_CATALOG_GRACE_MS = 300;

function supportsApi(record: Record<string, unknown>, apiStyle: ApiStyle): boolean {
  const endpoints = record.supported_endpoints;
  if (!Array.isArray(endpoints) || endpoints.length === 0) return true;
  const wanted = apiStyle === "responses" ? "responses" : "chat/completions";
  return endpoints.some((entry) => {
    if (typeof entry !== "string") return false;
    return entry.replace(/^\//u, "").trim().toLowerCase() === wanted;
  });
}

function positiveInteger(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) return undefined;
  return Math.floor(value);
}

function extractEffortNames(value: unknown): ReasoningEffort[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const efforts: ReasoningEffort[] = [];
  for (const entry of value) {
    let raw: unknown = entry;
    if (isRecord(entry)) {
      raw = entry.value ?? entry.id ?? entry.effort ?? entry.name ?? entry.level;
    }
    const effort = parseModelReasoningEffort(raw);
    if (effort !== undefined && !efforts.includes(effort)) efforts.push(effort);
  }
  if (efforts.length === 0) return undefined;
  return REASONING_EFFORTS.filter((effort) => efforts.includes(effort));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseSupportedEfforts(record: Record<string, unknown>): ReasoningEffort[] | undefined {
  const containers: Array<Record<string, unknown>> = [record];
  for (const key of ["thinking", "reasoning", "effort", "capabilities", "compat", "limits"]) {
    const nested = record[key];
    if (isRecord(nested)) containers.push(nested);
  }
  const keys = [
    "supported_reasoning_efforts",
    "supported_efforts",
    "reasoning_efforts",
    "reasoningEfforts",
    "effort_levels",
    "efforts",
    "supported_effort_levels",
    "thinking_efforts",
    "supported_levels",
    "levels",
  ];
  for (const container of containers) {
    for (const key of keys) {
      const parsed = extractEffortNames(container[key]);
      if (parsed !== undefined) return parsed;
    }
    if (Array.isArray(container)) {
      continue;
    }
  }
  const thinking = record.thinking;
  if (isRecord(thinking)) {
    for (const key of ["efforts", "levels", "supported_efforts"]) {
      const parsed = extractEffortNames(thinking[key]);
      if (parsed !== undefined) return parsed;
    }
  }
  const capabilities = record.capabilities;
  if (isRecord(capabilities) && capabilities.reasoning === false) {
    return ["off"];
  }
  const compat = record.compat;
  if (isRecord(compat) && compat.supportsReasoningEffort === false) {
    return ["off"];
  }
  if (record.reasoning === false || record.supports_reasoning === false) {
    return ["off"];
  }
  return undefined;
}

function parseModel(entry: unknown, apiStyle: ApiStyle = "chat"): CatalogModel | undefined {
  if (typeof entry === "string" && entry.trim().length > 0) {
    return { id: entry.trim(), name: entry.trim() };
  }
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return undefined;
  const record = entry as Record<string, unknown>;
  const id =
    typeof record.id === "string" && record.id.trim().length > 0
      ? record.id.trim()
      : typeof record.model === "string" && record.model.trim().length > 0
        ? record.model.trim()
        : undefined;
  if (id === undefined || !supportsApi(record, apiStyle)) return undefined;
  const name =
    typeof record.name === "string" && record.name.trim().length > 0 ? record.name.trim() : id;
  const meta = isRecord(record.meta) ? record.meta : undefined;
  const contextLength =
    positiveInteger(record.context_length) ??
    positiveInteger(record.context_window) ??
    positiveInteger(record.max_model_len) ??
    positiveInteger(meta?.n_ctx) ??
    positiveInteger(record.max_context_length);
  const limits =
    record.limits !== null && typeof record.limits === "object"
      ? (record.limits as Record<string, unknown>)
      : undefined;
  const inputLimit =
    positiveInteger(record.input_limit) ??
    positiveInteger(record.max_input_tokens) ??
    positiveInteger(record.input_token_limit) ??
    positiveInteger(limits?.input) ??
    positiveInteger(limits?.max_input) ??
    positiveInteger(limits?.max_input_tokens);
  const topProvider =
    record.top_provider !== null && typeof record.top_provider === "object"
      ? (record.top_provider as Record<string, unknown>)
      : undefined;
  const maxOutputTokens =
    positiveInteger(record.max_output_tokens) ??
    positiveInteger(record.max_completion_tokens) ??
    positiveInteger(record.max_tokens) ??
    positiveInteger(record.output_tokens) ??
    positiveInteger(limits?.max_output) ??
    positiveInteger(limits?.output) ??
    positiveInteger(limits?.max_output_tokens) ??
    positiveInteger(topProvider?.max_completion_tokens);
  const capabilities = isRecord(record.capabilities) ? record.capabilities : undefined;
  const compat = isRecord(record.compat) ? record.compat : undefined;
  const reasoning =
    typeof record.reasoning === "boolean"
      ? record.reasoning
      : typeof record.supports_reasoning === "boolean"
        ? record.supports_reasoning
        : typeof capabilities?.reasoning === "boolean"
          ? capabilities.reasoning
          : typeof compat?.supportsReasoningEffort === "boolean"
            ? compat.supportsReasoningEffort
            : undefined;
  const supportedEfforts = parseSupportedEfforts(record);
  const architecture = isRecord(record.architecture) ? record.architecture : undefined;
  const modalities = isRecord(record.modalities) ? record.modalities : undefined;
  const input = modalities?.input ?? record.input_modalities ?? architecture?.input_modalities;
  const inputModalities =
    Array.isArray(input) && input.length > 0 && input.every((value) => typeof value === "string")
      ? input.map((value: string) => value.trim().toLowerCase()).filter((value: string) => value.length > 0)
      : undefined;
  const supportsImages = typeof record.supports_images === "boolean"
    ? record.supports_images
    : typeof record.supportsImages === "boolean"
      ? record.supportsImages
      : inputModalities !== undefined && inputModalities.length > 0
        ? inputModalities.some((value) => value === "image" || value.startsWith("image/"))
        : undefined;
  const supportsPdf = typeof record.supports_pdf === "boolean"
    ? record.supports_pdf
    : typeof record.supportsPdf === "boolean"
      ? record.supportsPdf
      : inputModalities !== undefined && inputModalities.length > 0
        ? inputModalities.some((value) => value === "pdf" || value === "application/pdf" || value === "file")
        : undefined;
  const supportsAudio = typeof record.supports_audio === "boolean"
    ? record.supports_audio
    : typeof record.supportsAudio === "boolean"
      ? record.supportsAudio
      : inputModalities !== undefined && inputModalities.length > 0
        ? inputModalities.some((value) => value === "audio" || value.startsWith("audio/"))
        : undefined;
  return {
    id,
    name,
    ...(contextLength === undefined ? {} : { contextLength }),
    ...(inputLimit === undefined ? {} : { inputLimit }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(supportedEfforts === undefined ? {} : { supportedEfforts }),
    ...(inputModalities === undefined || inputModalities.length === 0 ? {} : { inputModalities }),
    ...(supportsImages === undefined ? {} : { supportsImages }),
    ...(supportsPdf === undefined ? {} : { supportsPdf }),
    ...(supportsAudio === undefined ? {} : { supportsAudio }),
  };
}

function collectEntries(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (payload === null || typeof payload !== "object") return [];
  const record = payload as Record<string, unknown>;
  if (Array.isArray(record.data)) return record.data;
  if (Array.isArray(record.models)) return record.models;
  return [];
}

export function modelInputLimit(
  model: Pick<CatalogModel, "contextLength" | "inputLimit"> | undefined,
): number | undefined {
  if (model === undefined) return undefined;
  const contextLength = positiveInteger(model.contextLength);
  const inputLimit = positiveInteger(model.inputLimit);
  if (contextLength !== undefined && inputLimit !== undefined) {
    return Math.min(contextLength, inputLimit);
  }
  return inputLimit ?? contextLength;
}

export function modelTotalContextWindow(
  model: Pick<CatalogModel, "contextLength" | "inputLimit"> | undefined,
): number | undefined {
  const inputLimit = modelInputLimit(model);
  if (inputLimit === undefined) return undefined;
  const contextLength = positiveInteger(model?.contextLength);
  return contextLength !== undefined && contextLength > inputLimit ? contextLength : inputLimit;
}

export interface ModelMetadataTarget {
  model: string;
  contextWindow?: number;
  totalContextWindow?: number;
  maxOutputTokens?: number;
  supportsImages?: boolean;
  supportsPdf?: boolean;
  supportsAudio?: boolean;
  inputModalities?: readonly string[];
  supportedEfforts?: readonly ReasoningEffort[];
  reasoningEffort?: ReasoningEffort | "default";
}

export function applyModelMetadata(
  target: ModelMetadataTarget,
  config: HarnessConfig,
  models: readonly CatalogModel[],
): void {
  const model = models.find((candidate) => candidate.id === target.model);
  const inputLimit = modelInputLimit(model);
  if (config.contextWindow !== undefined) {
    target.contextWindow = config.contextWindow;
    target.totalContextWindow = config.contextWindow;
  } else if (inputLimit !== undefined) {
    target.contextWindow = inputLimit;
    target.totalContextWindow = modelTotalContextWindow(model);
  } else {
    target.contextWindow = undefined;
    target.totalContextWindow = undefined;
  }
  target.maxOutputTokens = model?.maxOutputTokens;
  target.supportsImages = model?.supportsImages;
  target.supportsPdf = model?.supportsPdf;
  target.supportsAudio = model?.supportsAudio;
  target.inputModalities = model?.inputModalities;
  target.supportedEfforts = model?.reasoning === false ? [] : model?.supportedEfforts;
  if (target.reasoningEffort !== undefined && target.reasoningEffort !== "default" &&
      !modelReasoningOptions(config, target.model, model).includes(target.reasoningEffort)) {
    target.reasoningEffort = "default";
  }
}

export interface CatalogLoadOptions {
  maxWaitMs?: number;
}

export interface CatalogLookup {
  ensureLoaded(options?: CatalogLoadOptions): Promise<CatalogModel[]>;
  hasLiveModels(): boolean;
  invalidate?(): void;
}

interface CachedCatalogEntry {
  updatedAt: string;
  inputLimitParsed?: boolean;
  modalitiesParsed?: boolean;
  models: CatalogModel[];
}

interface CachedCatalogFile {
  version: 1;
  entries: Record<string, CachedCatalogEntry>;
}

function sanitizeCachedModel(raw: unknown): CatalogModel | undefined {
  if (!isRecord(raw)) return undefined;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (id.length === 0) return undefined;
  const name = typeof raw.name === "string" && raw.name.trim().length > 0 ? raw.name.trim() : id;
  const contextLength = positiveInteger(raw.contextLength);
  const inputLimit = positiveInteger(raw.inputLimit);
  const maxOutputTokens = positiveInteger(raw.maxOutputTokens);
  const supportedEfforts = extractEffortNames(raw.supportedEfforts);
  const inputModalities = Array.isArray(raw.inputModalities)
    ? raw.inputModalities
        .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
        .map((value) => value.trim().toLowerCase())
    : undefined;
  return {
    id,
    name,
    ...(contextLength === undefined ? {} : { contextLength }),
    ...(inputLimit === undefined ? {} : { inputLimit }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(typeof raw.reasoning === "boolean" ? { reasoning: raw.reasoning } : {}),
    ...(supportedEfforts === undefined ? {} : { supportedEfforts }),
    ...(inputModalities === undefined || inputModalities.length === 0 ? {} : { inputModalities }),
    ...(typeof raw.supportsImages === "boolean" ? { supportsImages: raw.supportsImages } : {}),
    ...(typeof raw.supportsPdf === "boolean" ? { supportsPdf: raw.supportsPdf } : {}),
    ...(typeof raw.supportsAudio === "boolean" ? { supportsAudio: raw.supportsAudio } : {}),
  };
}

export class ModelCatalog implements CatalogLookup {
  private models: CatalogModel[] | undefined;
  private diskCacheLoaded = false;
  private diskCachedRawModels: CatalogModel[] | undefined;
  private diskCacheHasInputLimits = false;
  private diskCacheHasModalities = false;
  private pending: Promise<CatalogModel[]> | undefined;
  private fetchController: AbortController | undefined;
  private live = false;
  private singleModelSkipped = false;
  private servedBeforeLive = false;
  private lastFailureAt = 0;
  private retryTimer: NodeJS.Timeout | undefined;
  private disposed = false;
  private generation = 0;
  private updatedListener: ((models: CatalogModel[]) => void) | undefined;

  setUpdatedListener(listener: (models: CatalogModel[]) => void): void {
    this.updatedListener = listener;
  }

  invalidate(): void {
    this.generation += 1;
    this.models = undefined;
    this.diskCacheLoaded = false;
    this.diskCachedRawModels = undefined;
    this.diskCacheHasInputLimits = false;
    this.diskCacheHasModalities = false;
    this.pending = undefined;
    this.live = false;
    this.singleModelSkipped = false;
    this.servedBeforeLive = false;
    this.lastFailureAt = 0;
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    if (this.fetchController !== undefined) {
      this.fetchController.abort();
      this.fetchController = undefined;
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    if (this.fetchController !== undefined) {
      this.fetchController.abort();
      this.fetchController = undefined;
    }
  }

  constructor(
    private readonly config: HarnessConfig,
    private readonly log?: (message: string) => void,
    private readonly maxModels = MAX_ADVERTISED_MODELS,
  ) {}

  hasLiveModels(): boolean {
    return this.live;
  }

  private applySavedMetadata(model: CatalogModel): CatalogModel {
    const saved: SavedModelMetadata | undefined = this.config.modelCatalog?.[model.id];
    if (!saved) return model;
    const name = saved.name && saved.name.length > 0 ? saved.name : model.name;
    const contextLength = saved.contextLength ?? model.contextLength;
    const inputLimit = saved.inputLimit ?? model.inputLimit;
    const maxOutputTokens = saved.maxOutputTokens ?? model.maxOutputTokens;
    const reasoning = saved.reasoning ?? model.reasoning;
    const supportedEfforts =
      saved.supportedEfforts ??
      (saved.reasoning === false ? (["off"] as ReasoningEffort[]) : undefined) ??
      model.supportedEfforts;
    const attachment = saved.attachment ?? model.attachment;
    const toolCall = saved.toolCall ?? model.toolCall;
    const structuredOutput = saved.structuredOutput ?? model.structuredOutput;
    const temperature = saved.temperature ?? model.temperature;
    const inputModalities = saved.inputModalities ?? model.inputModalities;
    const outputModalities = saved.outputModalities ?? model.outputModalities;
    const supportsImages =
      saved.supportsImages ??
      model.supportsImages ??
      (inputModalities ? inputModalities.some((modality) => modality === "image" || modality.startsWith("image/")) : undefined);
    const supportsPdf =
      saved.supportsPdf ??
      model.supportsPdf ??
      (inputModalities
        ? inputModalities.some((modality) => modality === "pdf" || modality === "application/pdf" || modality === "file")
        : undefined);
    const supportsAudio =
      saved.supportsAudio ??
      model.supportsAudio ??
      (inputModalities ? inputModalities.some((modality) => modality === "audio" || modality.startsWith("audio/")) : undefined);
    const cost = saved.cost ?? model.cost;
    return {
      id: model.id,
      name,
      ...(contextLength === undefined ? {} : { contextLength }),
      ...(inputLimit === undefined ? {} : { inputLimit }),
      ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
      ...(reasoning === undefined ? {} : { reasoning }),
      ...(supportedEfforts === undefined ? {} : { supportedEfforts }),
      ...(attachment === undefined ? {} : { attachment }),
      ...(toolCall === undefined ? {} : { toolCall }),
      ...(structuredOutput === undefined ? {} : { structuredOutput }),
      ...(temperature === undefined ? {} : { temperature }),
      ...(inputModalities === undefined ? {} : { inputModalities }),
      ...(outputModalities === undefined ? {} : { outputModalities }),
      ...(supportsImages === undefined ? {} : { supportsImages }),
      ...(supportsPdf === undefined ? {} : { supportsPdf }),
      ...(supportsAudio === undefined ? {} : { supportsAudio }),
      ...(saved.chatCompatibility === undefined ? {} : { chatCompatibility: saved.chatCompatibility }),
      ...(cost === undefined ? {} : { cost }),
    };
  }

  private fallbackModels(): CatalogModel[] {
    if (this.config.availableModels && this.config.availableModels.length > 0) {
      const ids: string[] = [];
      if (this.config.model.length > 0) ids.push(this.config.model);
      for (const id of this.config.availableModels) {
        if (id.length > 0 && !ids.includes(id)) ids.push(id);
      }
      return ids
        .slice(0, this.maxModels)
        .map((id) => this.applySavedMetadata({ id, name: id }));
    }
    if (this.config.modelCatalog && Object.keys(this.config.modelCatalog).length > 0) {
      const ids: string[] = [];
      if (this.config.model.length > 0) ids.push(this.config.model);
      for (const id of Object.keys(this.config.modelCatalog)) {
        if (id.length > 0 && !ids.includes(id)) ids.push(id);
      }
      return ids
        .slice(0, this.maxModels)
        .map((id) => this.applySavedMetadata({ id, name: id }));
    }
    return this.config.model.length > 0
      ? [this.applySavedMetadata({ id: this.config.model, name: this.config.model })]
      : [];
  }

  private normalizeModels(models: CatalogModel[]): CatalogModel[] {
    const configured = this.config.model;
    if (this.config.availableModels && this.config.availableModels.length > 0) {
      const byId = new Map<string, CatalogModel>();
      for (const model of models) byId.set(model.id, model);
      const allowedIds: string[] = [];
      if (configured.length > 0) allowedIds.push(configured);
      for (const id of this.config.availableModels) {
        if (id.length > 0 && !allowedIds.includes(id)) allowedIds.push(id);
      }
      return allowedIds
        .slice(0, this.maxModels)
        .map((id) => this.applySavedMetadata(byId.get(id) ?? { id, name: id }));
    }
    const ordered = models.map((model) => this.applySavedMetadata(model));
    const configuredIndex = ordered.findIndex((model) => model.id === configured);
    if (configuredIndex > 0) {
      const [match] = ordered.splice(configuredIndex, 1);
      if (match !== undefined) ordered.unshift(match);
    } else if (configuredIndex < 0 && configured.length > 0) {
      ordered.unshift(this.applySavedMetadata({ id: configured, name: configured }));
    }
    return ordered.slice(0, this.maxModels);
  }

  private cacheFilePath(): string | undefined {
    const dir = this.config.dataDir?.trim();
    if (!dir || !path.isAbsolute(dir)) return undefined;
    const base = this.config.baseUrl?.trim();
    if (!base) return undefined;
    return path.join(dir, CATALOG_CACHE_FILENAME);
  }

  private cacheKey(): string {
    const style = this.config.apiStyle ?? "chat";
    const normalizedBase = this.config.baseUrl.trim().replace(/\/+$/u, "");
    return NodeCrypto.createHash("sha256").update(`${style}\0${normalizedBase}`).digest("hex");
  }

  private readDiskCache(): CatalogModel[] | undefined {
    if (this.diskCacheLoaded) return this.diskCachedRawModels;
    this.diskCacheLoaded = true;
    const filePath = this.cacheFilePath();
    if (filePath === undefined) return undefined;
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.entries)) return undefined;
      const entry = raw.entries[this.cacheKey()];
      if (!isRecord(entry) || !Array.isArray(entry.models)) return undefined;
      const parsed: CatalogModel[] = [];
      const seen = new Set<string>();
      for (const item of entry.models) {
        const model = sanitizeCachedModel(item);
        if (model === undefined || seen.has(model.id)) continue;
        seen.add(model.id);
        parsed.push(model);
        if (parsed.length >= MAX_CACHED_MODELS_PER_PROVIDER) break;
      }
      if (parsed.length > 0) {
        this.diskCachedRawModels = parsed;
        this.diskCacheHasInputLimits = entry.inputLimitParsed === true;
        this.diskCacheHasModalities = entry.modalitiesParsed === true;
      }
    } catch {
      // Missing, unreadable, or corrupt cache is ignored safely.
    }
    return this.diskCachedRawModels;
  }

  private writeDiskCache(rawModels: readonly CatalogModel[]): void {
    if (rawModels.length === 0) return;
    const filePath = this.cacheFilePath();
    if (filePath === undefined) return;
    const storedModels = rawModels.slice(0, MAX_CACHED_MODELS_PER_PROVIDER);
    this.diskCacheLoaded = true;
    this.diskCachedRawModels = storedModels;
    this.diskCacheHasInputLimits = true;
    this.diskCacheHasModalities = true;
    try {
      let entries: Record<string, CachedCatalogEntry> = {};
      try {
        const existing: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
        if (isRecord(existing) && existing.version === 1 && isRecord(existing.entries)) {
          for (const [key, value] of Object.entries(existing.entries)) {
            if (isRecord(value) && typeof value.updatedAt === "string" && Array.isArray(value.models)) {
              entries[key] = value as unknown as CachedCatalogEntry;
            }
          }
        }
      } catch {
        // Start a fresh cache file when none exists or it cannot be parsed.
      }
      entries[this.cacheKey()] = {
        updatedAt: new Date().toISOString(),
        inputLimitParsed: true,
        modalitiesParsed: true,
        models: storedModels,
      };
      const sorted = Object.entries(entries)
        .sort((left, right) => right[1].updatedAt.localeCompare(left[1].updatedAt))
        .slice(0, MAX_CACHED_PROVIDERS);
      entries = Object.fromEntries(sorted);
      const payload: CachedCatalogFile = { version: 1, entries };
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tempPath = `${filePath}.${process.pid}.${NodeCrypto.randomUUID()}.tmp`;
      try {
        fs.writeFileSync(tempPath, JSON.stringify(payload), "utf8");
        fs.renameSync(tempPath, filePath);
      } finally {
        try {
          fs.unlinkSync(tempPath);
        } catch {
          // Renamed or never created.
        }
      }
    } catch {
      // Best-effort cache; ignore disk write failures.
    }
  }

  private immediateModels(): { models: CatalogModel[]; source: "cache" | "fallback" } {
    const cached = this.readDiskCache();
    if (cached !== undefined && cached.length > 0) {
      return { models: this.normalizeModels(cached), source: "cache" };
    }
    return { models: this.fallbackModels(), source: "fallback" };
  }

  private async fetchModels(generation: number): Promise<CatalogModel[]> {
    const apiStyle = this.config.apiStyle ?? "chat";
    const endpoint = providerUrl(
      this.config,
      `${this.config.baseUrl.replace(/\/+$/u, "")}/models`,
    );
    const headers = providerRequestHeaders(this.config, "application/json");
    const controller = new AbortController();
    this.fetchController = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(CATALOG_TIMEOUT_MS)]);
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: "GET",
        headers,
        signal,
      });
      if (!response.ok) {
        const detail = (await response.text()).slice(0, 300);
        throw new Error(`HTTP ${response.status}${detail.trim().length > 0 ? `: ${detail.trim()}` : ""}`);
      }
      const payload: unknown = await response.json();
      if (controller.signal.aborted || this.generation !== generation) {
        return [];
      }
      const models: CatalogModel[] = [];
      const seen = new Set<string>();
      for (const entry of collectEntries(payload)) {
        const model = parseModel(entry, apiStyle);
        if (model === undefined || seen.has(model.id)) continue;
        seen.add(model.id);
        models.push(model);
      }
      if (models.length === 0) {
        const apiLabel = apiStyle === "responses" ? "responses" : "chat-completions";
        throw new Error(`The endpoint returned no ${apiLabel} models.`);
      }
      this.writeDiskCache(models);
      return this.normalizeModels(models);
    } finally {
      if (this.fetchController === controller) this.fetchController = undefined;
    }
  }

  private startRefresh(): Promise<CatalogModel[]> {
    if (this.pending === undefined) {
      const generation = this.generation;
      const started = performance.now();
      this.log?.("Performance: model catalog fetch started");
      if (this.retryTimer !== undefined) {
        clearTimeout(this.retryTimer);
        this.retryTimer = undefined;
      }
      this.pending = this.fetchModels(generation)
        .then((models) => {
          if (this.generation !== generation) {
            return this.models ?? this.immediateModels().models;
          }
          this.log?.(`Performance: model catalog fetch finished source=live models=${models.length} duration_ms=${Math.round(performance.now() - started)}`);
          const shouldNotify = (!this.live && this.models !== undefined) || this.servedBeforeLive;
          this.models = models;
          this.live = true;
          this.servedBeforeLive = false;
          this.lastFailureAt = 0;
          this.pending = undefined;
          if (shouldNotify && !this.disposed) this.updatedListener?.(models);
          return models;
        })
        .catch((error: unknown) => {
          if (this.generation !== generation) {
            return this.models ?? this.immediateModels().models;
          }
          this.pending = undefined;
          if (this.disposed) {
            return this.models ?? this.immediateModels().models;
          }
          this.lastFailureAt = Date.now();
          const message = error instanceof Error ? error.message : String(error);
          this.log?.(`Could not load the model catalog: ${message}. Using configured or saved models.`);
          const immediate = this.immediateModels();
          this.models = immediate.models;
          this.log?.(`Performance: model catalog fetch finished source=${immediate.source} models=${this.models.length} duration_ms=${Math.round(performance.now() - started)}`);
          this.live = false;
          this.servedBeforeLive = false;
          if (!this.disposed && this.updatedListener !== undefined) {
            this.retryTimer = setTimeout(() => {
              this.retryTimer = undefined;
              if (!this.disposed && !this.live && this.generation === generation) void this.startRefresh();
            }, CATALOG_FAILURE_RETRY_COOLDOWN_MS);
            this.retryTimer.unref?.();
          }
          return this.models;
        });
    }
    return this.pending;
  }

  private singleSelectedModelId(): string | undefined {
    const available = this.config.availableModels;
    if (!available || available.length === 0) return undefined;
    const allowed: string[] = [];
    for (const rawId of available) {
      const id = rawId.trim();
      if (id.length > 0 && !allowed.includes(id)) allowed.push(id);
    }
    if (allowed.length === 0) return undefined;
    const ids: string[] = [];
    const configured = this.config.model.trim();
    if (configured.length > 0) ids.push(configured);
    for (const id of allowed) {
      if (!ids.includes(id)) ids.push(id);
    }
    return ids.length === 1 ? ids[0] : undefined;
  }

  private canSkipSingleModelFetch(singleModelId: string, resolved: CatalogModel): boolean {
    if (
      typeof this.config.contextWindow === "number" &&
      Number.isFinite(this.config.contextWindow) &&
      this.config.contextWindow > 0
    ) {
      return true;
    }
    const saved = this.config.modelCatalog?.[singleModelId];
    if (positiveInteger(saved?.contextLength) !== undefined) {
      return true;
    }
    return this.diskCacheHasInputLimits && this.diskCacheHasModalities && modelInputLimit(resolved) !== undefined;
  }

  async ensureLoaded(options?: CatalogLoadOptions): Promise<CatalogModel[]> {
    const singleModelId = this.singleSelectedModelId();
    if (singleModelId !== undefined && this.models === undefined) {
      const cachedBase = this.readDiskCache()?.find((model) => model.id === singleModelId);
      const resolved = this.applySavedMetadata(cachedBase ?? { id: singleModelId, name: singleModelId });
      if (this.canSkipSingleModelFetch(singleModelId, resolved)) {
        this.models = [resolved];
        this.live = false;
        this.singleModelSkipped = true;
        this.log?.(
          `Performance: model catalog fetch skipped source=single_model model=${singleModelId}`,
        );
        return this.models;
      }
    }
    if (this.singleModelSkipped && this.models !== undefined) {
      return this.models;
    }
    if (this.models !== undefined) {
      if (!this.live && Date.now() - this.lastFailureAt >= CATALOG_FAILURE_RETRY_COOLDOWN_MS) {
        void this.startRefresh();
      }
      return this.models;
    }
    const pending = this.startRefresh();
    const maxWaitMs = options?.maxWaitMs;
    if (maxWaitMs === undefined) return pending;
    const waitMs = this.servedBeforeLive ? 0 : Math.max(0, Math.floor(maxWaitMs));
    if (waitMs > 0) {
      let timer: NodeJS.Timeout | undefined;
      try {
        const winner = await Promise.race([
          pending,
          new Promise<undefined>((resolve) => {
            timer = setTimeout(() => resolve(undefined), waitMs);
            timer.unref();
          }),
        ]);
        if (winner !== undefined) return winner;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    if (this.models !== undefined) return this.models;
    this.servedBeforeLive = true;
    const { models, source } = this.immediateModels();
    this.log?.(
      `Performance: model catalog returned early source=${source} models=${models.length} wait_ms=${waitMs}`,
    );
    return models;
  }
}
