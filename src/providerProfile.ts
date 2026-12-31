import { REASONING_EFFORTS, type ChatMaxTokensField, type HarnessConfig, type ReasoningEffort, type SavedModelMetadata } from "./config.js";

type ThinkingControl = "deepseek" | "chat-effort" | "responses-effort" | "openrouter" | "together" | "commandcode";
type ProviderConfig = Pick<HarnessConfig, "baseUrl" | "apiStyle" | "modelCatalog" | "model" | "requestSupportedEfforts">;
const CHAT_EFFORT_PROVIDERS = new Set(["api.openai.com", "api.mistral.ai", "api.fireworks.ai", "api.cerebras.ai", "api.groq.com", "api.x.ai"]);

interface ProviderProfile {
  thinking?: ThinkingControl;
  efforts?: readonly ReasoningEffort[];
  reasoningField?: "reasoning_content" | "reasoning_details";
  thoughtSignatures?: boolean;
  maxTokensField?: ChatMaxTokensField;
  cacheControl?: boolean;
}

export function providerEndpoint(baseUrl: string): string {
  try {
    const url = new URL(baseUrl);
    return url.origin + url.pathname.replace(/\/+$/u, "");
  } catch {
    return "";
  }
}

function endpointProfile(endpoint: string, model: string, responses: boolean): ProviderProfile {
  const host = endpoint.split("/")[2];
  if (host === "api.deepseek.com") {
    if (responses) return { thinking: "responses-effort", efforts: ["off", "low", "high", "max"] };
    return { thinking: "deepseek", efforts: ["off", "low", "high", "max"], reasoningField: "reasoning_content" };
  }
  if (host === "generativelanguage.googleapis.com" && !responses) {
    if (/^gemini-(?:3|4)[.-]|^gemini-helium/u.test(model)) {
      const xhigh = /^gemini-(?:helium|4-neon|4-hydrogen)/u.test(model);
      return { thoughtSignatures: true, efforts: xhigh ? ["low", "medium", "high", "xhigh"] : ["low", "medium", "high"] };
    }
    if (/^gemini-2\.5-(?:flash|pro)/u.test(model)) {
      return { thinking: model.startsWith("gemini-2.5-pro") ? undefined : "chat-effort", efforts: model.startsWith("gemini-2.5-pro") ? ["low", "medium", "high"] : ["off", "low", "medium", "high"] };
    }
  }
  if (host === "openrouter.ai") {
    return responses ? { thinking: "responses-effort" } : {
      thinking: "openrouter",
      reasoningField: "reasoning_details",
      maxTokensField: "max_completion_tokens",
      cacheControl: /^~?anthropic\/claude-/u.test(model),
    };
  }
  if (host === "api.openai.com") {
    // Model families that accept an explicit "none" reasoning effort.
    const canDisable = (/^gpt-5\.[1-9]\d*(?:-|$)/u.test(model) && !/-pro(?:-|$)/u.test(model)) ||
      /^gpt-6(?:-luna|-sol|\.1-terra)(?:-|$)/u.test(model);
    return {
      ...(canDisable ? { thinking: responses ? "responses-effort" : "chat-effort" } : {}),
      ...(!responses ? { maxTokensField: "max_completion_tokens" } : {}),
    };
  }
  if (!responses && host === "api.groq.com" && /(?:^|\/)qwen3(?:[.-]|$)/u.test(model)) {
    return { thinking: "chat-effort" };
  }
  return {};
}

export function providerProfile(
  config: ProviderConfig,
  model: string,
  advertisedEfforts?: readonly ReasoningEffort[],
): ProviderProfile {
  const endpoint = providerEndpoint(config.baseUrl);
  const responses = config.apiStyle === "responses";
  const profile = endpointProfile(endpoint, model.toLowerCase(), responses);
  const metadata = config.modelCatalog?.[model];
  const efforts = metadata?.supportedEfforts ?? advertisedEfforts ??
    (model === config.model ? config.requestSupportedEfforts : undefined);
  const host = endpoint.split("/")[2];
  if (profile.thinking === undefined && efforts?.includes("off") && host !== undefined) {
    if (!responses && CHAT_EFFORT_PROVIDERS.has(host)) profile.thinking = "chat-effort";
    if (!responses && host === "api.together.xyz") profile.thinking = "together";
    if (!responses && host === "api.commandcode.ai") profile.thinking = "commandcode";
    if (responses && (host === "api.openai.com" || host === "api.x.ai" || host === "api.commandcode.ai")) profile.thinking = "responses-effort";
  }
  if (responses) return profile;
  const compatibility = metadata?.chatCompatibility;
  const imported = endpoint !== "" && compatibility && providerEndpoint(compatibility.baseUrl) === endpoint
    ? compatibility : undefined;
  return {
    ...profile,
    reasoningField: imported?.reasoningField ?? profile.reasoningField,
    maxTokensField: metadata?.maxTokensField ?? imported?.maxTokensField ?? profile.maxTokensField,
    cacheControl: profile.cacheControl === true && imported?.explicitCache !== false,
  };
}

export function modelReasoningEfforts(
  config: ProviderConfig,
  model: string,
  catalogModel?: Pick<SavedModelMetadata, "supportedEfforts" | "reasoning">,
): readonly ReasoningEffort[] | undefined {
  const metadata = config.modelCatalog?.[model];
  if ((metadata?.reasoning ?? catalogModel?.reasoning) === false) return [];
  const efforts = metadata?.supportedEfforts ?? catalogModel?.supportedEfforts ??
    (model === config.model ? config.requestSupportedEfforts : undefined);
  const profile = providerProfile(config, model, efforts);
  if (efforts === undefined) return profile.efforts;
  const supported = profile.efforts;
  const levels = efforts.filter((effort) => effort !== "off" && (supported === undefined || supported.includes(effort)));
  const supportsOff = supported?.includes("off") ?? (profile.thinking !== undefined);
  return supportsOff ? ["off", ...levels] : levels;
}

export function modelReasoningOptions(
  config: ProviderConfig,
  model: string,
  catalogModel?: Pick<SavedModelMetadata, "supportedEfforts" | "reasoning">,
): readonly ReasoningEffort[] {
  return modelReasoningEfforts(config, model, catalogModel) ?? (providerProfile(config, model).thinking !== undefined
    ? REASONING_EFFORTS
    : REASONING_EFFORTS.filter((effort) => effort !== "off"));
}

export function inputModalitiesSupportImage(modalities: readonly string[] | undefined): boolean | undefined {
  if (modalities === undefined || modalities.length === 0) return undefined;
  return modalities.some((modality) => {
    const normalized = modality.trim().toLowerCase();
    return normalized === "image" || normalized.startsWith("image/");
  });
}

export function inputModalitiesSupportPdf(modalities: readonly string[] | undefined): boolean | undefined {
  if (modalities === undefined || modalities.length === 0) return undefined;
  return modalities.some((modality) => {
    const normalized = modality.trim().toLowerCase();
    return normalized === "pdf" || normalized === "application/pdf" || normalized === "file";
  });
}

export function inputModalitiesSupportAudio(modalities: readonly string[] | undefined): boolean | undefined {
  if (modalities === undefined || modalities.length === 0) return undefined;
  return modalities.some((modality) => {
    const normalized = modality.trim().toLowerCase();
    return normalized === "audio" || normalized.startsWith("audio/");
  });
}

export function modelSupportsImages(config: HarnessConfig, model: string): boolean | undefined {
  const saved = config.modelCatalog?.[model];
  return (
    saved?.supportsImages ??
    inputModalitiesSupportImage(saved?.inputModalities) ??
    (model === config.model
      ? (config.requestSupportsImages ?? inputModalitiesSupportImage(config.requestInputModalities))
      : undefined)
  );
}

export function modelSupportsPdf(config: HarnessConfig, model: string): boolean | undefined {
  const saved = config.modelCatalog?.[model];
  const livePdf =
    model === config.model
      ? (config.requestSupportsPdf ?? inputModalitiesSupportPdf(config.requestInputModalities))
      : undefined;
  return saved?.supportsPdf ?? livePdf ?? inputModalitiesSupportPdf(saved?.inputModalities);
}

export function modelSupportsAudio(config: HarnessConfig, model: string): boolean | undefined {
  const saved = config.modelCatalog?.[model];
  const liveAudio =
    model === config.model
      ? (config.requestSupportsAudio ?? inputModalitiesSupportAudio(config.requestInputModalities))
      : undefined;
  return saved?.supportsAudio ?? liveAudio ?? inputModalitiesSupportAudio(saved?.inputModalities);
}

export function applyThinkingOptions(
  body: Record<string, unknown>,
  config: HarnessConfig,
  model: string,
  profile: ProviderProfile,
): void {
  const effort = config.reasoningEffort;
  if (effort === undefined || modelReasoningEfforts(config, model)?.includes(effort) === false) return;
  if (profile.thinking === "deepseek") {
    body.thinking = { type: effort === "off" ? "disabled" : "enabled" };
  } else if (profile.thinking === "together" && effort === "off") {
    body.reasoning = { enabled: false };
    return;
  } else if (profile.thinking === "openrouter") {
    body.reasoning = { effort: effort === "off" ? "none" : effort };
    return;
  } else if (profile.thinking === "commandcode" && effort === "off") {
    body.reasoning_effort = "off";
    return;
  } else if (effort === "off" && profile.thinking !== "chat-effort" && profile.thinking !== "responses-effort") {
    return;
  }
  if (config.apiStyle === "responses") {
    body.reasoning = effort === "off" ? { effort: "none" } : { effort, ...(config.bareRequest ? {} : { summary: "auto" }) };
  } else if (effort !== "off" || profile.thinking === "chat-effort") {
    body.reasoning_effort = effort === "off" ? "none" : effort;
  }
}
