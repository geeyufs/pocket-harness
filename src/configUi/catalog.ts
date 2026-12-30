import type { CatalogModel } from "../catalog.js";
import { modelReasoningEfforts, providerEndpoint } from "../providerProfile.js";
import { REASONING_EFFORTS, parseChatModelCompatibility, parseModelReasoningEffort, type ApiStyle, type ChatModelCompatibility, type ReasoningEffort, type SavedModelCost } from "../config.js";
import { isPlainObject } from "./validation.js";

export const MAX_BODY_BYTES = 2 * 1024 * 1024;

export const MODELS_DEV_URL = "https://models.dev/api.json";

const MODELS_DEV_CHAT_PROVIDERS = ["openai", "openrouter", "deepseek", "google"];

const PROVIDER_CATALOG_TIMEOUT_MS = 12_000;

interface SimpleProviderModel {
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

interface EnrichedCatalogModel extends CatalogModel {
  enrichedFromModelsDev?: boolean;
  liveModel?: CatalogModel;
}

interface SimpleProviderEntry {
  id: string;
  name: string;
  baseUrl: string;
  apiStyle: ApiStyle;
  doc?: string;
  envHint?: string;
  local?: boolean;
  popular?: boolean;
  models: SimpleProviderModel[];
}

export interface ProviderCatalogResponse {
  source: "models.dev" | "fallback";
  error?: string;
  providers: SimpleProviderEntry[];
}

const INCOMPATIBLE_NPMS = new Set<string>([
  "@ai-sdk/anthropic",
  "@ai-sdk/google",
  "@ai-sdk/google-vertex",
  "@ai-sdk/amazon-bedrock",
  "@ai-sdk/cohere",
  "@ai-sdk/azure",
]);

const KNOWN_PROVIDER_OVERRIDES: Record<string, { baseUrl: string; apiStyle: ApiStyle }> = {
  openai: { baseUrl: "https://api.openai.com/v1", apiStyle: "responses" },
  google: { baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", apiStyle: "chat" },
  groq: { baseUrl: "https://api.groq.com/openai/v1", apiStyle: "chat" },
  xai: { baseUrl: "https://api.x.ai/v1", apiStyle: "chat" },
  mistral: { baseUrl: "https://api.mistral.ai/v1", apiStyle: "chat" },
  togetherai: { baseUrl: "https://api.together.xyz/v1", apiStyle: "chat" },
  "fireworks-ai": { baseUrl: "https://api.fireworks.ai/inference/v1", apiStyle: "chat" },
  cerebras: { baseUrl: "https://api.cerebras.ai/v1", apiStyle: "chat" },
  perplexity: { baseUrl: "https://api.perplexity.ai", apiStyle: "chat" },
};

const POPULAR_PROVIDER_ORDER = [
  "openai",
  "openrouter",
  "deepseek",
  "command-code",
  "groq",
  "xai",
  "mistral",
  "togetherai",
  "fireworks-ai",
  "cerebras",
  "ollama-cloud",
  "ollama-local",
  "lmstudio-local",
];

const BUILTIN_EXTRA_PROVIDERS: SimpleProviderEntry[] = [
  {
    id: "command-code",
    name: "Command Code",
    baseUrl: "https://api.commandcode.ai/provider/v1",
    apiStyle: "chat",
    popular: true,
    models: [],
  },
  {
    id: "ollama-local",
    name: "Ollama (Local)",
    baseUrl: "http://127.0.0.1:11434/v1",
    apiStyle: "chat",
    local: true,
    popular: true,
    models: [],
  },
  {
    id: "lmstudio-local",
    name: "LM Studio (Local)",
    baseUrl: "http://127.0.0.1:1234/v1",
    apiStyle: "chat",
    local: true,
    popular: true,
    models: [],
  },
];

const OFFLINE_FALLBACK_PROVIDERS: SimpleProviderEntry[] = [
  {
    id: "openai",
    name: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    apiStyle: "responses",
    doc: "https://platform.openai.com/docs/models",
    envHint: "OPENAI_API_KEY",
    popular: true,
    models: [],
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    apiStyle: "chat",
    doc: "https://openrouter.ai/models",
    envHint: "OPENROUTER_API_KEY",
    popular: true,
    models: [],
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    apiStyle: "chat",
    doc: "https://api-docs.deepseek.com/",
    envHint: "DEEPSEEK_API_KEY",
    popular: true,
    models: [],
  },
  ...BUILTIN_EXTRA_PROVIDERS,
];

function parseModelsDevCatalog(payload: unknown, v2Providers: ReadonlyMap<string, unknown>): SimpleProviderEntry[] {
  if (!isPlainObject(payload)) {
    throw new Error("Provider catalog did not return a JSON object.");
  }
  const byId = new Map<string, SimpleProviderEntry>();

  for (const [key, rawEntry] of Object.entries(payload)) {
    if (!isPlainObject(rawEntry)) continue;
    const id = typeof rawEntry.id === "string" && rawEntry.id.trim().length > 0 ? rawEntry.id.trim() : key;
    const npm = typeof rawEntry.npm === "string" ? rawEntry.npm.trim() : "";
    const override = KNOWN_PROVIDER_OVERRIDES[id];
    if (override === undefined && INCOMPATIBLE_NPMS.has(npm)) continue;
    const rawApi = typeof rawEntry.api === "string" ? rawEntry.api.trim() : "";
    const baseUrl = id === "google" ? override!.baseUrl : rawApi || override?.baseUrl || "";
    if (baseUrl.length === 0) continue;
    try {
      const parsed = new URL(baseUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    } catch {
      continue;
    }

    const name = typeof rawEntry.name === "string" && rawEntry.name.trim().length > 0 ? rawEntry.name.trim() : id;
    const doc = typeof rawEntry.doc === "string" && rawEntry.doc.trim().length > 0 ? rawEntry.doc.trim() : undefined;
    const envHint =
      Array.isArray(rawEntry.env) && typeof rawEntry.env[0] === "string" ? rawEntry.env[0].trim() : undefined;
    const apiStyle: ApiStyle = override?.apiStyle ?? "chat";
    const v2Provider = v2Providers.get(id);
    const v2Models = isPlainObject(v2Provider) && isPlainObject(v2Provider.models) ? v2Provider.models : undefined;

    const models: SimpleProviderModel[] = [];
    if (isPlainObject(rawEntry.models)) {
      for (const [mKey, rawModel] of Object.entries(rawEntry.models)) {
        if (!isPlainObject(rawModel)) continue;
        const mId = typeof rawModel.id === "string" && rawModel.id.trim().length > 0 ? rawModel.id.trim() : mKey;
        const mName =
          typeof rawModel.name === "string" && rawModel.name.trim().length > 0 ? rawModel.name.trim() : mId;
        const v2Model = v2Models?.[mId];
        const chatCompatibility = modelsDevChatCompatibility(baseUrl, rawModel, v2Model);
        const limit = isPlainObject(rawModel.limit) ? rawModel.limit : undefined;
        const contextLength =
          limit && typeof limit.context === "number" && Number.isFinite(limit.context) && limit.context > 0
            ? Math.floor(limit.context)
            : undefined;
        const inputLimit =
          limit && typeof limit.input === "number" && Number.isFinite(limit.input) && limit.input > 0
            ? Math.floor(limit.input)
            : undefined;
        const maxOutputTokens =
          limit && typeof limit.output === "number" && Number.isFinite(limit.output) && limit.output > 0
            ? Math.floor(limit.output)
            : undefined;
        const reasoning = typeof rawModel.reasoning === "boolean" ? rawModel.reasoning : undefined;
        let supportedEfforts: ReasoningEffort[] | undefined;
        if (Array.isArray(rawModel.reasoning_options)) {
          const efforts: ReasoningEffort[] = [];
          for (const opt of rawModel.reasoning_options) {
            if (!isPlainObject(opt)) continue;
            if (opt.type !== "effort" || !Array.isArray(opt.values)) continue;
            for (const v of opt.values) {
              const parsedEffort = parseModelReasoningEffort(v);
              if (parsedEffort !== undefined && !efforts.includes(parsedEffort)) {
                efforts.push(parsedEffort);
              }
            }
          }
          const hasToggle = rawModel.reasoning_options.some((opt) => isPlainObject(opt) && opt.type === "toggle");
          if (hasToggle && efforts.length === 0) {
            const known = modelReasoningEfforts({ baseUrl, apiStyle, model: mId }, mId);
            efforts.push(...(known ?? ["off"]));
          } else if (hasToggle && !efforts.includes("off")) {
            efforts.push("off");
          }
          if (efforts.length > 0) {
            supportedEfforts = REASONING_EFFORTS.filter((e) => efforts.includes(e));
          }
        }
        const attachment = typeof rawModel.attachment === "boolean" ? rawModel.attachment : undefined;
        const toolCall = typeof rawModel.tool_call === "boolean" ? rawModel.tool_call : undefined;
        const structuredOutput =
          typeof rawModel.structured_output === "boolean" ? rawModel.structured_output : undefined;
        const temperature = typeof rawModel.temperature === "boolean" ? rawModel.temperature : undefined;
        const modalities = isPlainObject(rawModel.modalities) ? rawModel.modalities : undefined;
        const inputModalities =
          modalities && Array.isArray(modalities.input)
            ? modalities.input
                .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
                .map((v) => v.trim().toLowerCase())
            : undefined;
        const outputModalities =
          modalities && Array.isArray(modalities.output)
            ? modalities.output
                .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
                .map((v) => v.trim().toLowerCase())
            : undefined;
        const supportsImages =
          inputModalities && inputModalities.length > 0
            ? inputModalities.some((modality) => modality === "image" || modality.startsWith("image/"))
            : undefined;
        const supportsPdf =
          inputModalities && inputModalities.length > 0
            ? inputModalities.some(
                (modality) => modality === "pdf" || modality === "application/pdf" || modality === "file",
              )
            : undefined;
        const supportsAudio =
          inputModalities && inputModalities.length > 0
            ? inputModalities.some((modality) => modality === "audio" || modality.startsWith("audio/"))
            : undefined;
        let cost: SavedModelCost | undefined;
        if (isPlainObject(rawModel.cost)) {
          const c: SavedModelCost = {};
          if (typeof rawModel.cost.input === "number" && Number.isFinite(rawModel.cost.input) && rawModel.cost.input >= 0) {
            c.input = rawModel.cost.input;
          }
          if (typeof rawModel.cost.output === "number" && Number.isFinite(rawModel.cost.output) && rawModel.cost.output >= 0) {
            c.output = rawModel.cost.output;
          }
          if (
            typeof rawModel.cost.cache_read === "number" &&
            Number.isFinite(rawModel.cost.cache_read) &&
            rawModel.cost.cache_read >= 0
          ) {
            c.cacheRead = rawModel.cost.cache_read;
          }
          if (
            typeof rawModel.cost.cache_write === "number" &&
            Number.isFinite(rawModel.cost.cache_write) &&
            rawModel.cost.cache_write >= 0
          ) {
            c.cacheWrite = rawModel.cost.cache_write;
          }
          if (Object.keys(c).length > 0) cost = c;
        }
        models.push({
          id: mId,
          name: mName,
          ...(contextLength === undefined ? {} : { contextLength }),
          ...(inputLimit === undefined ? {} : { inputLimit }),
          ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
          ...(reasoning === undefined ? {} : { reasoning }),
          ...(supportedEfforts === undefined ? {} : { supportedEfforts }),
          ...(attachment === undefined ? {} : { attachment }),
          ...(toolCall === undefined ? {} : { toolCall }),
          ...(structuredOutput === undefined ? {} : { structuredOutput }),
          ...(temperature === undefined ? {} : { temperature }),
          ...(inputModalities && inputModalities.length > 0 ? { inputModalities } : {}),
          ...(outputModalities && outputModalities.length > 0 ? { outputModalities } : {}),
          ...(supportsImages === undefined ? {} : { supportsImages }),
          ...(supportsPdf === undefined ? {} : { supportsPdf }),
          ...(supportsAudio === undefined ? {} : { supportsAudio }),
          ...(chatCompatibility === undefined ? {} : { chatCompatibility }),
          ...(cost === undefined ? {} : { cost }),
        });
      }
    }
    models.sort((a, b) => a.id.localeCompare(b.id));

    const host = new URL(baseUrl).hostname.toLowerCase();
    const local = host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
    const popular = POPULAR_PROVIDER_ORDER.includes(id);

    byId.set(id, {
      id,
      name,
      baseUrl,
      apiStyle,
      ...(doc ? { doc } : {}),
      ...(envHint ? { envHint } : {}),
      ...(local ? { local: true } : {}),
      ...(popular ? { popular: true } : {}),
      models,
    });
  }

  for (const extra of BUILTIN_EXTRA_PROVIDERS) {
    if (!byId.has(extra.id)) {
      byId.set(extra.id, extra);
    }
  }

  const providers = [...byId.values()];
  providers.sort((a, b) => {
    const aPop = POPULAR_PROVIDER_ORDER.indexOf(a.id);
    const bPop = POPULAR_PROVIDER_ORDER.indexOf(b.id);
    if (aPop !== -1 && bPop !== -1) return aPop - bPop;
    if (aPop !== -1) return -1;
    if (bPop !== -1) return 1;
    return a.name.localeCompare(b.name);
  });
  return providers;
}

function modelsDevChatCompatibility(
  baseUrl: string,
  v1Model: Record<string, unknown>,
  v2Model: unknown,
): ChatModelCompatibility | undefined {
  const api = isPlainObject(v2Model) && isPlainObject(v2Model.api) ? v2Model.api["chat-completions"] : undefined;
  const matches = isPlainObject(api) && typeof api.base_url === "string" &&
    providerEndpoint(api.base_url) === providerEndpoint(baseUrl);
  const compat = matches && isPlainObject(api.compatibility) ? api.compatibility : undefined;
  const interleaved = isPlainObject(v1Model.interleaved) ? v1Model.interleaved.field : undefined;
  // The v1 Google row describes the native Gemini API.
  const reasoningField = compat?.reasoning_field ?? (new URL(baseUrl).hostname === "generativelanguage.googleapis.com" ? undefined : interleaved);
  const capabilities = matches && isPlainObject(v2Model) && isPlainObject(v2Model.capabilities) ? v2Model.capabilities : undefined;
  const cache = isPlainObject(capabilities?.cache) ? capabilities.cache : undefined;
  const explicitCache = typeof cache?.explicit === "boolean" ? cache.explicit :
    isPlainObject(cache?.explicit) ? true : undefined;
  const maxTokensField = compat?.max_tokens_field;
  if (reasoningField === undefined && maxTokensField === undefined && explicitCache === undefined) return undefined;
  return parseChatModelCompatibility({ baseUrl, reasoningField, maxTokensField, explicitCache });
}

export async function fetchProviderCatalog(catalogUrl: string): Promise<ProviderCatalogResponse> {
  try {
    const options = {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(PROVIDER_CATALOG_TIMEOUT_MS),
    };
    const v2Providers = new Map<string, unknown>();
    const compatibilityRequests = catalogUrl === MODELS_DEV_URL
      ? MODELS_DEV_CHAT_PROVIDERS.map(async (id) => {
          const response = await fetch(`https://models.dev/experimental/v2.0/providers/${id}.json`, options);
          if (response.ok) v2Providers.set(id, await response.json());
        })
      : [];
    const [response] = await Promise.all([fetch(catalogUrl, options), Promise.allSettled(compatibilityRequests)]);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const payload: unknown = await response.json();
    const providers = parseModelsDevCatalog(payload, v2Providers);
    if (providers.length === 0) {
      throw new Error("No compatible providers found in catalog.");
    }
    return { source: "models.dev", providers };
  } catch (error) {
    return {
      source: "fallback",
      error: `Could not reach models.dev (${error instanceof Error ? error.message : String(error)}). Showing built-in providers.`,
      providers: OFFLINE_FALLBACK_PROVIDERS,
    };
  }
}

export function enrichModelsWithCatalog(
  models: CatalogModel[],
  catalog: ProviderCatalogResponse | undefined,
  baseUrl: string,
): { models: EnrichedCatalogModel[]; enrichedCount: number } {
  if (!catalog || catalog.providers.length === 0) {
    return { models, enrichedCount: 0 };
  }

  const normalizedBase = providerEndpoint(baseUrl);
  const matchingProvider = catalog.providers.find(
    (p) => providerEndpoint(p.baseUrl) === normalizedBase,
  );

  const preferredExact = new Map<string, SimpleProviderModel>();
  const preferredSuffix = new Map<string, SimpleProviderModel>();
  const globalExact = new Map<string, SimpleProviderModel>();
  const globalSuffix = new Map<string, SimpleProviderModel>();

  for (const p of catalog.providers) {
    for (const m of p.models) {
      const lower = m.id.toLowerCase();
      const bare = lower.slice(lower.lastIndexOf("/") + 1);
      if (p === matchingProvider) {
        preferredExact.set(lower, m);
        if (!preferredSuffix.has(bare)) preferredSuffix.set(bare, m);
      }
      if (!globalExact.has(lower)) globalExact.set(lower, m);
      if (!globalSuffix.has(bare)) globalSuffix.set(bare, m);
    }
  }

  let enrichedCount = 0;
  const enriched: EnrichedCatalogModel[] = models.map((model) => {
    const lower = model.id.toLowerCase();
    const bare = lower.slice(lower.lastIndexOf("/") + 1);
    const preferred = preferredExact.get(lower) ?? preferredExact.get(bare) ?? preferredSuffix.get(bare);
    const match = preferred ?? globalExact.get(lower) ?? globalSuffix.get(bare);

    if (!match) return model;

    let changed = false;
    const next: EnrichedCatalogModel = { ...model };
    if ((!next.name || next.name === next.id) && match.name && match.name !== next.id) {
      next.name = match.name;
      changed = true;
    }
    if (next.contextLength === undefined && match.contextLength !== undefined) {
      next.contextLength = match.contextLength;
      changed = true;
    }
    if (next.inputLimit === undefined && match.inputLimit !== undefined) {
      next.inputLimit = match.inputLimit;
      changed = true;
    }
    if (next.maxOutputTokens === undefined && match.maxOutputTokens !== undefined) {
      next.maxOutputTokens = match.maxOutputTokens;
      changed = true;
    }
    if (next.reasoning === undefined && match.reasoning !== undefined) {
      next.reasoning = match.reasoning;
      changed = true;
    }
    if (next.supportedEfforts === undefined && match.supportedEfforts !== undefined) {
      next.supportedEfforts = match.supportedEfforts;
      changed = true;
    }
    if (next.attachment === undefined && match.attachment !== undefined) {
      next.attachment = match.attachment;
      changed = true;
    }
    if (next.toolCall === undefined && match.toolCall !== undefined) {
      next.toolCall = match.toolCall;
      changed = true;
    }
    if (next.structuredOutput === undefined && match.structuredOutput !== undefined) {
      next.structuredOutput = match.structuredOutput;
      changed = true;
    }
    if (next.temperature === undefined && match.temperature !== undefined) {
      next.temperature = match.temperature;
      changed = true;
    }
    if (next.inputModalities === undefined && match.inputModalities !== undefined) {
      next.inputModalities = match.inputModalities;
      changed = true;
    }
    if (next.outputModalities === undefined && match.outputModalities !== undefined) {
      next.outputModalities = match.outputModalities;
      changed = true;
    }
    if (next.supportsImages === undefined && match.supportsImages !== undefined) {
      next.supportsImages = match.supportsImages;
      changed = true;
    }
    if (next.supportsPdf === undefined && match.supportsPdf !== undefined) {
      next.supportsPdf = match.supportsPdf;
      changed = true;
    }
    if (next.supportsAudio === undefined && match.supportsAudio !== undefined) {
      next.supportsAudio = match.supportsAudio;
      changed = true;
    }
    if (next.cost === undefined && match.cost !== undefined) {
      next.cost = match.cost;
      changed = true;
    }
    if (next.chatCompatibility === undefined && preferredExact.get(lower) === match && match.chatCompatibility !== undefined) {
      next.chatCompatibility = match.chatCompatibility;
      changed = true;
    }
    if (changed) {
      next.enrichedFromModelsDev = true;
      next.liveModel = { ...model };
      enrichedCount += 1;
    }
    return next;
  });

  return { models: enriched, enrichedCount };
}
