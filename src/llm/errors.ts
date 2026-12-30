export const MAX_NON_STREAM_BODY_CHARS = 16 * 1024 * 1024;
export const MAX_TOOL_CALL_ENTRIES = 1_024;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class LlmError extends Error {
  override readonly name = "LlmError";
  readonly status: number | undefined;
  readonly code: string | undefined;
  readonly retryAfterMs: number | undefined;
  readonly retryable: boolean;
  readonly classificationText: string | undefined;
  readonly requestBytes: number | undefined;

  constructor(
    message: string,
    options: {
      status?: number;
      code?: string;
      retryAfterMs?: number;
      retryable?: boolean;
      classificationText?: string;
      requestBytes?: number;
    } = {},
  ) {
    super(message);
    this.status = options.status;
    this.code = options.code;
    this.retryAfterMs = options.retryAfterMs;
    this.retryable = options.retryable === true;
    this.classificationText = options.classificationText;
    this.requestBytes = options.requestBytes;
  }
}

export class RequestBodyLimitError extends Error {
  override readonly name = "RequestBodyLimitError";

  constructor(readonly requestBytes: number, readonly limit: number) {
    super(`Model request is ${requestBytes} bytes and exceeds maxRequestBytes (${limit} bytes). The request was not sent.`);
  }
}

export function errorClassificationMessage(error: LlmError): string {
  return error.classificationText ?? error.message;
}

const OUTPUT_LIMIT_FIELD_PATTERN =
  /max[_ -]?(?:output[_ -]|completion[_ -])?tokens?/i;

const OUTPUT_LIMIT_FIELD_REJECTED_PATTERN =
  /extra_forbidden|extra inputs? (?:are|is) not permitted|unknown (?:field|parameter|property|argument)|unrecognized (?:field|parameter|property|argument)|unexpected (?:field|parameter|property|argument)|unsupported (?:field|parameter|property|argument)|disallowed (?:field|parameter|property|argument)|(?:field|parameter|property|argument)[^.]{0,30}not allowed|not allowed as a (?:field|parameter|property|argument)/i;

export function isOutputLimitFieldRejectedError(error: unknown): boolean {
  if (!(error instanceof LlmError)) return false;
  if (error.status !== undefined && error.status !== 400 && error.status !== 422) {
    return false;
  }
  const text = `${error.code ?? ""} ${errorClassificationMessage(error)}`;
  return OUTPUT_LIMIT_FIELD_PATTERN.test(text) && OUTPUT_LIMIT_FIELD_REJECTED_PATTERN.test(text);
}

export function isCreditOutputLimitError(error: unknown): boolean {
  if (!(error instanceof LlmError)) return false;
  if (error.status !== 402) return false;
  const text = `${error.code ?? ""} ${errorClassificationMessage(error)}`;
  const mentionsAffordability =
    /can only afford|only afford|more credits|insufficient credits|fewer max[_ -]?(?:output[_ -]|completion[_ -])?tokens?/i.test(
      text,
    );
  const mentionsTokens =
    /tokens?|max[_ -]?(?:output[_ -]|completion[_ -])?tokens?/i.test(text);
  return mentionsAffordability && mentionsTokens;
}

function matchesOutputLimit(error: LlmError): boolean {
  if (error.status !== undefined && error.status !== 400 && error.status !== 422) {
    return false;
  }
  const text = `${error.code ?? ""} ${errorClassificationMessage(error)}`;
  const mentionsOutput =
    /max[_ -]?(?:output[_ -]|completion[_ -])?tokens?|maximum (?:number of )?output tokens?|output[_ -]?tokens?[_ -]?limit|output[_ -]?tokens?|output limit|max output|completion[_ -]?tokens?/i.test(
      text,
    );
  const mentionsBound =
    /<=|less than|at most|maximum|limit|too (?:large|big|high)|exceed|invalid|unsupported|must be|not supported|reduce|extra_forbidden|extra inputs? (?:are|is) not permitted|unknown (?:field|parameter|property)|unrecognized|not allowed|disallowed/i.test(
      text,
    );
  return mentionsOutput && mentionsBound;
}

export function isExplicitContextOverflowError(error: unknown): boolean {
  if (!(error instanceof LlmError)) return false;
  if (error.status === 401 || error.status === 403) return false;
  const text = `${error.code ?? ""} ${errorClassificationMessage(error)}`;
  if (error.status === 413) {
    return /context[_ -]?(?:length|window)|prompt[_ -]?tokens?|maximum context|exceeds?[^.]*context|too many tokens|(?<!(?:output|completion)[_ -])token[_ -]?limit/i.test(
      text,
    );
  }
  return /context[_ -]?(?:length|window)|prompt (?:is )?too long|prompt[_ -]?tokens?|maximum context|exceeds?[^.]*context|input[^.]*too (?:large|long)|input length/i.test(
    text,
  );
}

const CONTEXT_OVERFLOW_MESSAGE =
  /context[_ -]?(?:length|window)|too many tokens|prompt (?:is )?too long|maximum context|exceeds?[^.]*context|request_too_large|input[^.]*too large|(?<!(?:output|completion)[_ -])token[_ -]?limit|(?<!(?:output|completion)[_ -])tokens[^.]*exceed|input length/i;

export function isContextOverflowError(error: unknown): boolean {
  if (!(error instanceof LlmError)) return false;
  if (error.status === 413) return true;
  if (error.status === 401 || error.status === 403) return false;
  if (
    error.code !== undefined &&
    /(?:invalid|expired|missing|revoked)[_ -]?token|token[_ -]?(?:expired|invalid|missing|revoked)/i.test(
      error.code,
    )
  ) {
    return false;
  }
  const text = `${error.code ?? ""} ${errorClassificationMessage(error)}`;
  const mentionsContextOrPrompt =
    /context[_ -]?(?:length|window)|prompt (?:is )?too long|prompt[_ -]?tokens?|maximum context|exceeds?[^.]*context|request_too_large|input[^.]*too (?:large|long)|input length/i.test(
      text,
    );
  if (mentionsContextOrPrompt) return true;
  if (
    error.code !== undefined &&
    /(?:max|output|completion)[_ -]?tokens?/i.test(error.code)
  ) {
    return false;
  }
  if (matchesOutputLimit(error)) {
    return false;
  }
  if (
    error.code !== undefined &&
    /context|too_large|too_long|payload|too_many_tokens|(?:prompt|input)[_ -]?tokens?|token[_ -]?limit/i.test(
      error.code,
    )
  ) {
    return true;
  }
  return CONTEXT_OVERFLOW_MESSAGE.test(text);
}

export function isOutputLimitError(error: unknown): boolean {
  if (!(error instanceof LlmError)) return false;
  if (isContextOverflowError(error)) return false;
  return matchesOutputLimit(error);
}

export function isExplicitPreviousResponseIdError(error: unknown): boolean {
  if (!(error instanceof LlmError)) return false;
  if (
    error.status !== undefined &&
    ![400, 404, 409, 410, 422].includes(error.status)
  ) {
    return false;
  }
  const code = error.code ?? "";
  if (
    /previous[_ ]?response[_ ]?(?:id[_ ]?)?(?:not[_ ]?found|expired|invalid|unknown|missing)|invalid[_ ]?previous[_ ]?response|response[_ ]?not[_ ]?found|response[_ ]?expired/iu.test(
      code,
    )
  ) {
    return true;
  }
  const message = errorClassificationMessage(error);
  const text = `${code} ${message}`;
  if (
    /previous[_ ]?response(?:[_ ]?id)?/iu.test(text) &&
    /(?:not[_ ]?found|does not exist|doesn't exist|not exist|no such|expired|invalid|unknown|missing|stale|deleted|not stored|was not stored|cannot be found|could not be found|belongs to another|mismatch|unsupported|not supported|unrecognized|not allowed|unexpected)/iu.test(
      text,
    )
  ) {
    return true;
  }
  if (
    /\bprevious_response\./iu.test(message) &&
    /\b(?:not found|expired|invalid|does not exist)\b/iu.test(message)
  ) {
    return true;
  }
  return false;
}

export function isExplicitTrailingSystemRejectionError(error: unknown): boolean {
  if (!(error instanceof LlmError)) return false;
  if (isContextOverflowError(error) || isOutputLimitError(error) || isModelUnavailableError(error)) {
    return false;
  }
  if (error.status !== 400 && error.status !== 422) return false;
  const text = `${error.code ?? ""} ${error.message}`.toLowerCase();
  return /(?:system|developer)\s+(?:message|role|prompt)|role\s*['"`]?(?:system|developer)['"`]?|must be (?:at the )?(?:beginning|first|start)|roles?\s+must\s+alternate|unexpected\s+role|invalid\s+role|after\s+['"`]?tool['"`]?/u.test(
    text,
  );
}

export function isTrailingSystemRejectionError(error: unknown): boolean {
  if (isExplicitTrailingSystemRejectionError(error)) return true;
  if (!(error instanceof LlmError)) return false;
  if (isContextOverflowError(error) || isOutputLimitError(error) || isModelUnavailableError(error)) {
    return false;
  }
  if (error.status !== 400 && error.status !== 422) return false;
  return isGenericProviderRejectionError(error, error.code ?? "");
}

export function isExplicitPromptCacheKeyRejectionError(error: unknown): boolean {
  if (!(error instanceof LlmError)) return false;
  if (isContextOverflowError(error) || isOutputLimitError(error) || isModelUnavailableError(error)) {
    return false;
  }
  if (error.status !== undefined && error.status !== 400 && error.status !== 422) return false;
  const text = `${error.code ?? ""} ${errorClassificationMessage(error)}`;
  return /\bprompt[_ -]?cache[_ -]?key\b/iu.test(text);
}

export function isPromptCacheKeyRejectionError(error: unknown): boolean {
  if (isExplicitPromptCacheKeyRejectionError(error)) return true;
  if (!(error instanceof LlmError)) return false;
  if (isContextOverflowError(error) || isOutputLimitError(error) || isModelUnavailableError(error)) {
    return false;
  }
  if (error.status !== undefined && error.status !== 400 && error.status !== 422) return false;
  return isGenericProviderRejectionError(error, error.code ?? "");
}

export function isExplicitReasoningIncludeRejectionError(error: unknown): boolean {
  if (!(error instanceof LlmError)) return false;
  if (isContextOverflowError(error) || isOutputLimitError(error) || isModelUnavailableError(error)) {
    return false;
  }
  if (error.status !== undefined && error.status !== 400 && error.status !== 422) return false;
  const text = `${error.code ?? ""} ${errorClassificationMessage(error)}`;
  return /\breasoning\.encrypted_content\b/iu.test(text) ||
    (/\binclude\b/iu.test(text) && /(?:unsupported|not supported|unrecognized|unknown|invalid|unexpected|not allowed)/iu.test(text));
}

export function isReasoningIncludeRejectionError(error: unknown): boolean {
  if (isExplicitReasoningIncludeRejectionError(error)) return true;
  if (!(error instanceof LlmError)) return false;
  if (isContextOverflowError(error) || isOutputLimitError(error) || isModelUnavailableError(error)) {
    return false;
  }
  if (error.status !== undefined && error.status !== 400 && error.status !== 422) return false;
  return isGenericProviderRejectionError(error, error.code ?? "");
}

export function isPreviousResponseIdError(error: unknown): boolean {
  if (isExplicitPreviousResponseIdError(error)) return true;
  if (!(error instanceof LlmError)) return false;
  if (
    error.status !== undefined &&
    ![400, 404, 409, 410, 422].includes(error.status)
  ) {
    return false;
  }
  return isGenericProviderRejectionError(error, error.code ?? "");
}

function isGenericProviderRejectionError(error: LlmError, code: string): boolean {
  if (
    !/\bthe provider rejected this request(?:\s*\(type:\s*invalid_request_error\))?\.?(?:["}]|\s*$)/iu.test(
      errorClassificationMessage(error),
    )
  ) {
    return false;
  }
  if (code !== "" && code !== "invalid_request_error") return false;
  if (
    isContextOverflowError(error) ||
    isOutputLimitError(error) ||
    isModelUnavailableError(error)
  ) {
    return false;
  }
  const jsonStart = error.message.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const parsed: unknown = JSON.parse(error.message.slice(jsonStart));
      if (isRecord(parsed)) {
        const errorRecord = isRecord(parsed.error) ? parsed.error : parsed;
        if (
          (errorRecord.param !== undefined && errorRecord.param !== null) ||
          (errorRecord.details !== undefined && errorRecord.details !== null)
        ) {
          return false;
        }
      }
    } catch {
      // Ignore non-JSON trailing text.
    }
  }
  return true;
}

export function isModelUnavailableError(error: unknown): boolean {
  if (!(error instanceof LlmError)) return false;
  if (error.status !== undefined && ![400, 403, 404, 422].includes(error.status)) {
    return false;
  }
  if (
    error.code !== undefined &&
    /unsupported[_ ]model|model[_ ]not[_ ]found|model[_ ]unavailable|unknown[_ ]model|model[_ ]region[_ ]unavailable|model[_ ]temporarily[_ ]unavailable/i.test(
      error.code,
    )
  ) {
    return true;
  }
  const text = `${error.code ?? ""} ${errorClassificationMessage(error)}`;
  return /\b(?:unsupported|unknown|invalid|unavailable|missing)\s+model\b|\bmodel\b[^.]{0,80}\b(?:not found|not available|not supported|unsupported|does not exist|doesn't exist|not exist|unavailable|not allowed|unknown)\b|no such model|model_region_unavailable|model_temporarily_unavailable|unsupported_model/i.test(
    text,
  );
}

export function extractMaxOutputLimit(error: unknown): number | undefined {
  if (!(error instanceof LlmError)) return undefined;
  const text = errorClassificationMessage(error);
  const patterns = [
    /(?:can only afford|only afford)[^0-9]{0,30}(\d[\d,]*)/iu,
    /(?:<=?|at most|maximum of|limit of|max(?:imum)? is|must be at most|greater than (?:the )?(?:maximum|limit)(?: of)?|exceeds? (?:the )?(?:maximum|limit)(?: of)?|no more than|values? above)[^0-9]{0,30}(\d[\d,]*)/iu,
    /(\d[\d,]*)\s+(?:is the\s+)?(?:max(?:imum)?|allowed)\s+(?:output\s+|completion\s+)?tokens?/iu,
    /(?:max_tokens|max_completion_tokens|max_output_tokens|max output tokens?|maximum (?:number of )?output tokens?|output token limit|output limit)[^0-9]{0,60}(\d[\d,]*)/iu,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match === null) continue;
    const limit = Number(match[1]!.replace(/,/gu, ""));
    if (Number.isFinite(limit) && limit > 0 && limit <= 10_000_000) {
      return Math.floor(limit);
    }
  }
  return undefined;
}
