export { LlmError, isContextOverflowError, isExplicitContextOverflowError, isOutputLimitError, isOutputLimitFieldRejectedError, isCreditOutputLimitError, isExplicitPreviousResponseIdError, isExplicitTrailingSystemRejectionError, isTrailingSystemRejectionError, isExplicitPromptCacheKeyRejectionError, isPromptCacheKeyRejectionError, isExplicitReasoningIncludeRejectionError, isReasoningIncludeRejectionError, isPreviousResponseIdError, isModelUnavailableError, extractMaxOutputLimit } from "./llm/errors.js";
export { toTokenUsage, addTokenUsage, totalPromptTokens } from "./llm/stream.js";
export type { LlmToolCall, LlmUsage, LlmResult, LlmDelta } from "./llm/stream.js";
export {
  effectiveRequestMaxOutputTokens,
  hasExplicitExtraBodyOutputLimit,
  providerRequestHeaders,
  providerUrl,
  stripExtraBodyOutputLimits,
} from "./llm/request.js";
export { hasVisibleWireContent, normalizeMimeType, normalizeAudioMime } from "./llm/chat.js";
export { streamChatCompletion, omitUnsupportedImages, sentRequestModel, formatModelUsageLog, toolCallsToWire } from "./llm/client.js";
