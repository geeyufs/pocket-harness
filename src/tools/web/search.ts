import { abortError, isAbortError } from "../../abort.js";
import type { HarnessConfig, WebSearchProviderConfig, WebSearchProviderType } from "../../config/types.js";
import type { ToolContext, ToolResult } from "../../types.js";
import { boundRawOutputText, errorMessage, MAX_MODEL_OUTPUT_CHARS, truncateMiddle } from "../common.js";
import { getCachedWebSearch, setCachedWebSearch, webSearchCacheKey } from "./cache.js";
import { parseRetryAfterMs, runWithDuckDuckGoGuard, SearchRateLimitError } from "./ddgGuard.js";
import {
  detectSearchBotBlock,
  parseDuckDuckGoLiteResults,
  parseJsonSearchResults,
  parseWebSearchArgs,
  parseWebSearchResults,
  stripHtmlCommentsAndInertBlocks,
  stripHtmlText,
  validateWebUrl,
  type WebSearchInput,
  type WebSearchResult,
} from "./html.js";
import { executeWebHttpRequest, formatHttpErrorMessage, headerValue, resolveRedirectLocation } from "./http.js";

export const DEFAULT_WEB_SEARCH_URL = "https://html.duckduckgo.com/html/?q={query}";
const DEFAULT_DDG_LITE_URL = "https://lite.duckduckgo.com/lite/?q={query}";
const DEFAULT_TAVILY_URL = "https://api.tavily.com/search";
const DEFAULT_EXA_URL = "https://api.exa.ai/search";
const DEFAULT_BRAVE_URL = "https://api.search.brave.com/res/v1/web/search";
const DEFAULT_SERPER_URL = "https://google.serper.dev/search";
const DEFAULT_SERPAPI_URL = "https://serpapi.com/search.json";
const DEFAULT_KAGI_URL = "https://kagi.com/api/v0/search";
const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";

const SEARCH_TIMEOUT_MS = 30_000;

export const WEB_SEARCH_PROVIDER_LABELS: Record<WebSearchProviderType, string> = {
  duckduckgo: "DuckDuckGo",
  duckduckgo_lite: "DuckDuckGo Lite",
  tavily: "Tavily",
  exa: "Exa",
  brave: "Brave Search",
  serper: "Serper (Google)",
  serpapi: "SerpApi (Google)",
  kagi: "Kagi",
  gemini: "Gemini (Google Search)",
  custom: "Custom",
};

function sanitizeSecretError(message: string, secrets: readonly (string | undefined)[]): string {
  let out = message;
  for (const secret of secrets) {
    if (secret !== undefined && secret.length >= 4) {
      out = out.replaceAll(secret, "[redacted]");
      out = out.replaceAll(encodeURIComponent(secret), "[redacted]");
    }
  }
  return out;
}

function buildQueryTemplateUrl(template: string, query: string): string {
  const encoded = encodeURIComponent(query);
  if (template.includes("{query}")) {
    return template.replaceAll("{query}", encoded);
  }
  const parsed = new URL(template);
  parsed.searchParams.set("q", query);
  return parsed.toString();
}

function withDomainOperators(
  query: string,
  allowedDomains?: readonly string[],
  blockedDomains?: readonly string[],
): string {
  const parts = [query];
  if (allowedDomains !== undefined && allowedDomains.length > 0 && allowedDomains.length <= 3) {
    const clause =
      allowedDomains.length === 1
        ? `site:${allowedDomains[0]}`
        : `(${allowedDomains.map((d) => `site:${d}`).join(" OR ")})`;
    parts.push(clause);
  }
  if (blockedDomains !== undefined && blockedDomains.length > 0) {
    for (const domain of blockedDomains.slice(0, 5)) {
      parts.push(`-site:${domain}`);
    }
  }
  return parts.join(" ");
}

function stripUrlQueryAndCredentials(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return rawUrl;
  }
}

function normalizeHostForMatch(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/\.+$/u, "");
  try {
    return new URL(`http://${cleaned}`).hostname.toLowerCase().replace(/\.+$/u, "");
  } catch {
    return cleaned;
  }
}

function hostMatchesDomain(hostname: string, domain: string): boolean {
  const h = normalizeHostForMatch(hostname);
  const d = normalizeHostForMatch(domain);
  return h.length > 0 && d.length > 0 && (h === d || h.endsWith(`.${d}`));
}

const OPAQUE_REDIRECT_HOSTS = new Set([
  "vertexaisearch.cloud.google.com",
  "grounding.googleapis.com",
]);

function isOpaqueRedirectUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (OPAQUE_REDIRECT_HOSTS.has(host)) return true;
    if (parsed.pathname.includes("/grounding-api-redirect/")) return true;
    if (host.endsWith(".googleusercontent.com") && parsed.pathname.includes("redirect")) return true;
    return false;
  } catch {
    return false;
  }
}

function getRecognizedJsonSearchItems(payload: unknown): unknown[] | undefined {
  if (Array.isArray(payload)) return payload;
  if (payload === null || typeof payload !== "object") return undefined;
  const root = payload as Record<string, unknown>;
  if (Array.isArray(root.results)) return root.results;
  if (Array.isArray(root.organic)) return root.organic;
  if (Array.isArray(root.organic_results)) return root.organic_results;
  if (Array.isArray(root.data)) return root.data;
  if (Array.isArray(root.items)) return root.items;
  if (
    root.web !== null &&
    typeof root.web === "object" &&
    Array.isArray((root.web as Record<string, unknown>).results)
  ) {
    return (root.web as Record<string, unknown>).results as unknown[];
  }
  return undefined;
}

function filterResultsByDomains(
  results: WebSearchResult[],
  allowedDomains?: readonly string[],
  blockedDomains?: readonly string[],
): WebSearchResult[] {
  if (
    (allowedDomains === undefined || allowedDomains.length === 0) &&
    (blockedDomains === undefined || blockedDomains.length === 0)
  ) {
    return results;
  }
  return results.filter((result) => {
    if (isOpaqueRedirectUrl(result.url)) return false;
    let host: string;
    try {
      host = new URL(result.url).hostname.toLowerCase();
    } catch {
      return false;
    }
    if (
      allowedDomains !== undefined &&
      allowedDomains.length > 0 &&
      !allowedDomains.some((domain) => hostMatchesDomain(host, domain))
    ) {
      return false;
    }
    if (
      blockedDomains !== undefined &&
      blockedDomains.length > 0 &&
      blockedDomains.some((domain) => hostMatchesDomain(host, domain))
    ) {
      return false;
    }
    return true;
  });
}

function extractJsonApiErrorFromObject(payload: unknown): string | undefined {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const err = (payload as Record<string, unknown>).error;
  if (typeof err === "string" && err.trim().length > 0) return err.trim();
  if (err !== null && typeof err === "object" && !Array.isArray(err)) {
    const msg = (err as Record<string, unknown>).message ?? (err as Record<string, unknown>).msg;
    if (typeof msg === "string" && msg.trim().length > 0) return msg.trim();
  }
  if (Array.isArray(err) && err.length > 0) {
    const first = err[0];
    if (typeof first === "string" && first.trim().length > 0) return first.trim();
    if (first !== null && typeof first === "object") {
      const msg = (first as Record<string, unknown>).msg ?? (first as Record<string, unknown>).message;
      if (typeof msg === "string" && msg.trim().length > 0) return msg.trim();
    }
  }
  return undefined;
}

function parseStrictProviderJson(
  body: string,
  label: string,
  baseUrl: string,
  limit: number,
  isValidShape: (root: Record<string, unknown>) => boolean,
  rawArrayCount?: (root: Record<string, unknown>) => number,
): WebSearchResult[] {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error(`${label} returned invalid JSON.`);
  }
  const apiError = extractJsonApiErrorFromObject(payload);
  if (apiError !== undefined) {
    throw new Error(apiError);
  }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error(`${label} returned an unexpected response format.`);
  }
  const root = payload as Record<string, unknown>;
  if (!isValidShape(root)) {
    throw new Error(`${label} returned an unexpected response format.`);
  }
  const parsed = parseJsonSearchResults(body, stripUrlQueryAndCredentials(baseUrl), limit);
  if (parsed.length === 0 && rawArrayCount !== undefined && rawArrayCount(root) > 0) {
    throw new Error(`${label} returned results in an unrecognized format.`);
  }
  return parsed;
}

function detectLoginWallHtml(body: string, parsedResultCount: number): string | undefined {
  if (parsedResultCount > 0) return undefined;
  // Strip HTML comments and inert blocks (including nested <template> elements) before scanning live markup.
  const sample = stripHtmlCommentsAndInertBlocks(body.slice(0, 16_000));
  if (/<input\b[^>]*\btype\s*=\s*["']?password["']?/iu.test(sample)) {
    return "Search endpoint returned a sign-in page instead of search results.";
  }
  if (/<form\b[^>]*\baction\s*=\s*["'][^"']*(?:login|signin|sign-in|auth|sso)/iu.test(sample)) {
    return "Search endpoint returned a sign-in page instead of search results.";
  }
  const headingMatches = sample.matchAll(/<(?:title|h1|h2)\b[^>]*>([\s\S]{0,200})<\/(?:title|h1|h2)>/giu);
  let checkedHeadings = 0;
  for (const match of headingMatches) {
    checkedHeadings += 1;
    if (checkedHeadings > 12) break;
    const text = match[1];
    if (
      text !== undefined &&
      /\b(?:sign in|log in|login|single sign-on|authentication required|unauthorized|access denied)\b/iu.test(
        stripHtmlText(text),
      )
    ) {
      return "Search endpoint returned a sign-in or access-denied page instead of search results.";
    }
  }
  return undefined;
}

function parseGeminiGroundingResults(
  body: string,
  limit: number,
): { results: WebSearchResult[]; summary?: string } {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error("Gemini search returned invalid JSON.");
  }
  const apiError = extractJsonApiErrorFromObject(payload);
  if (apiError !== undefined) {
    throw new Error(apiError);
  }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Gemini search returned an unexpected response.");
  }
  const root = payload as Record<string, unknown>;
  const feedback = root.promptFeedback as Record<string, unknown> | undefined;
  if (typeof feedback?.blockReason === "string" && feedback.blockReason.trim().length > 0) {
    throw new Error(`Gemini blocked the search request (${feedback.blockReason.trim()}).`);
  }
  if (!Array.isArray(root.candidates)) {
    throw new Error("Gemini search returned an unexpected response format.");
  }
  const candidates = root.candidates;
  const first = candidates[0] as Record<string, unknown> | undefined;
  if (first === undefined) {
    throw new Error("Gemini returned no search candidates.");
  }

  const content = first.content as Record<string, unknown> | undefined;
  const parts = Array.isArray(content?.parts) ? content.parts : [];
  const summaryText = parts
    .map((part) =>
      part !== null && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string"
        ? ((part as Record<string, unknown>).text as string)
        : "",
    )
    .join("")
    .trim();

  const grounding = first.groundingMetadata as Record<string, unknown> | undefined;
  const chunks = Array.isArray(grounding?.groundingChunks) ? grounding.groundingChunks : [];
  const webSearchQueries = Array.isArray(grounding?.webSearchQueries)
    ? grounding.webSearchQueries.filter((q): q is string => typeof q === "string" && q.trim().length > 0)
    : [];
  const supports = Array.isArray(grounding?.groundingSupports) ? grounding.groundingSupports : [];

  if (chunks.length === 0 && webSearchQueries.length === 0) {
    throw new Error("Gemini answered without performing a web search.");
  }

  const snippetsByChunk = new Map<number, string[]>();
  for (const sup of supports) {
    if (sup === null || typeof sup !== "object") continue;
    const rec = sup as Record<string, unknown>;
    const segment = rec.segment as Record<string, unknown> | undefined;
    const segText = typeof segment?.text === "string" ? segment.text.trim() : "";
    const indices = Array.isArray(rec.groundingChunkIndices) ? rec.groundingChunkIndices : [];
    if (segText.length === 0) continue;
    for (const idx of indices) {
      if (typeof idx !== "number") continue;
      const list = snippetsByChunk.get(idx) ?? [];
      if (list.length < 2) list.push(segText);
      snippetsByChunk.set(idx, list);
    }
  }

  const results: WebSearchResult[] = [];
  const seenUrls = new Set<string>();
  for (let i = 0; i < chunks.length && results.length < limit; i++) {
    const chunk = chunks[i];
    if (chunk === null || typeof chunk !== "object") continue;
    const web = (chunk as Record<string, unknown>).web as Record<string, unknown> | undefined;
    if (web === undefined || typeof web.uri !== "string" || web.uri.trim().length === 0) continue;
    let url: string;
    try {
      const parsed = new URL(web.uri.trim());
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      url = parsed.toString();
    } catch {
      continue;
    }
    if (seenUrls.has(url)) continue;
    seenUrls.add(url);
    const title =
      typeof web.title === "string" && web.title.trim().length > 0 ? stripHtmlText(web.title) : url;
    const snippet = (snippetsByChunk.get(i) ?? []).join(" ");
    results.push({ title, url, snippet });
  }
  return {
    results,
    ...(summaryText.length > 0 ? { summary: summaryText } : {}),
  };
}

interface ProviderSearchOutcome {
  provider: WebSearchProviderType;
  label: string;
  results: WebSearchResult[];
  summary?: string;
  unresolvedOpaqueCount?: number;
}

async function runSingleSearchProvider(
  provider: WebSearchProviderConfig,
  input: WebSearchInput,
  fetchLimit: number,
  allowLocal: boolean,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<ProviderSearchOutcome> {
  const label = WEB_SEARCH_PROVIDER_LABELS[provider.type];
  const apiKey = provider.apiKey?.trim();
  const requireKey = (): string => {
    if (!apiKey) {
      throw new Error(`${label} requires an API key.`);
    }
    return apiKey;
  };

  try {
    switch (provider.type) {
      case "duckduckgo":
      case "duckduckgo_lite": {
        const template =
          provider.url?.trim() ||
          (provider.type === "duckduckgo_lite" ? DEFAULT_DDG_LITE_URL : DEFAULT_WEB_SEARCH_URL);
        const query = withDomainOperators(input.query, input.allowedDomains, input.blockedDomains);
        const url = buildQueryTemplateUrl(template, query);
        validateWebUrl(url);
        return await runWithDuckDuckGoGuard(signal, timeoutMs, async (remainingTimeoutMs) => {
          const res = await executeWebHttpRequest({
            url,
            method: "GET",
            headers: { Accept: "text/html, application/xhtml+xml, application/json;q=0.9" },
            timeoutMs: remainingTimeoutMs,
            signal,
            allowLocal,
            binaryMode: "text_only",
            allowNon2xx: true,
            onResponseHeaders: (status, headers) => {
              if (status === 202 || status === 429 || status === 403) {
                const statusBlockReason = detectSearchBotBlock(status, "", 0);
                if (statusBlockReason !== undefined) {
                  const retryAfterMs = parseRetryAfterMs(headerValue(headers, "retry-after"));
                  throw new SearchRateLimitError(statusBlockReason, retryAfterMs);
                }
              }
            },
          });
          const looksJson =
            res.contentType.toLowerCase().includes("json") || /^\s*[[{]/u.test(res.text);
          let parsed: WebSearchResult[];
          if (looksJson) {
            let jsonPayload: unknown;
            try {
              jsonPayload = JSON.parse(res.text);
            } catch {
              throw new Error(`${label} returned invalid JSON.`);
            }
            const apiError = extractJsonApiErrorFromObject(jsonPayload);
            if (apiError !== undefined) throw new Error(apiError);
            const containerItems = getRecognizedJsonSearchItems(jsonPayload);
            if (containerItems === undefined) {
              throw new Error(`${label} returned an unexpected JSON response format.`);
            }
            parsed = parseJsonSearchResults(res.text, stripUrlQueryAndCredentials(res.finalUrl), fetchLimit);
            if (parsed.length === 0 && containerItems.length > 0) {
              throw new Error(`${label} returned results in an unrecognized JSON format.`);
            }
          } else {
            parsed =
              provider.type === "duckduckgo_lite"
                ? parseDuckDuckGoLiteResults(res.text, res.finalUrl, fetchLimit)
                : parseWebSearchResults(res.text, res.finalUrl, fetchLimit);
          }
          const botBlockReason = detectSearchBotBlock(res.status, res.text, parsed.length);
          if (botBlockReason !== undefined) {
            const retryAfterMs = parseRetryAfterMs(headerValue(res.headers, "retry-after"));
            throw new SearchRateLimitError(botBlockReason, retryAfterMs);
          }
          const loginWallReason = detectLoginWallHtml(res.text, parsed.length);
          if (loginWallReason !== undefined) {
            throw new Error(loginWallReason);
          }
          if (res.status < 200 || res.status >= 300) {
            throw new Error(
              formatHttpErrorMessage(res.status, res.statusText, res.headers, res.contentType, res.text),
            );
          }
          return { provider: provider.type, label, results: parsed };
        });
      }

      case "tavily": {
        const key = requireKey();
        const url = provider.url?.trim() || DEFAULT_TAVILY_URL;
        validateWebUrl(url);
        const body: Record<string, unknown> = {
          query: input.query,
          search_depth: "basic",
          max_results: Math.min(fetchLimit, 20),
          ...(input.allowedDomains !== undefined && input.allowedDomains.length > 0
            ? { include_domains: input.allowedDomains }
            : {}),
          ...(input.blockedDomains !== undefined && input.blockedDomains.length > 0
            ? { exclude_domains: input.blockedDomains }
            : {}),
        };
        const res = await executeWebHttpRequest({
          url,
          method: "POST",
          headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify(body),
          timeoutMs,
          signal,
          allowLocal,
          binaryMode: "text_only",
        });
        const results = parseStrictProviderJson(
          res.text,
          label,
          res.finalUrl,
          fetchLimit,
          (root) => Array.isArray(root.results),
          (root) => (Array.isArray(root.results) ? root.results.length : 0),
        );
        return { provider: provider.type, label, results };
      }

      case "exa": {
        const key = requireKey();
        const url = provider.url?.trim() || DEFAULT_EXA_URL;
        validateWebUrl(url);
        const body: Record<string, unknown> = {
          query: input.query,
          type: "auto",
          numResults: Math.min(fetchLimit, 20),
          contents: { highlights: true },
          ...(input.allowedDomains !== undefined && input.allowedDomains.length > 0
            ? { includeDomains: input.allowedDomains }
            : {}),
          ...(input.blockedDomains !== undefined && input.blockedDomains.length > 0
            ? { excludeDomains: input.blockedDomains }
            : {}),
        };
        const res = await executeWebHttpRequest({
          url,
          method: "POST",
          headers: {
            "x-api-key": key,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify(body),
          timeoutMs,
          signal,
          allowLocal,
          binaryMode: "text_only",
        });
        const results = parseStrictProviderJson(
          res.text,
          label,
          res.finalUrl,
          fetchLimit,
          (root) => Array.isArray(root.results),
          (root) => (Array.isArray(root.results) ? root.results.length : 0),
        );
        return { provider: provider.type, label, results };
      }

      case "brave": {
        const key = requireKey();
        const base = provider.url?.trim() || DEFAULT_BRAVE_URL;
        const query = withDomainOperators(input.query, input.allowedDomains, input.blockedDomains);
        const parsedBase = new URL(validateWebUrl(base));
        parsedBase.searchParams.set("q", query);
        parsedBase.searchParams.set("count", String(Math.min(fetchLimit, 20)));
        const res = await executeWebHttpRequest({
          url: parsedBase.toString(),
          method: "GET",
          headers: {
            "X-Subscription-Token": key,
            Accept: "application/json",
          },
          timeoutMs,
          signal,
          allowLocal,
          binaryMode: "text_only",
        });
        const results = parseStrictProviderJson(
          res.text,
          label,
          res.finalUrl,
          fetchLimit,
          (root) => {
            if (root.web === undefined) return root.type === "search";
            if (root.web === null || typeof root.web !== "object" || Array.isArray(root.web)) return false;
            const webResults = (root.web as Record<string, unknown>).results;
            return webResults === undefined ? root.type === "search" : Array.isArray(webResults);
          },
          (root) => {
            const w = root.web as Record<string, unknown> | undefined;
            return Array.isArray(w?.results) ? w.results.length : 0;
          },
        );
        return { provider: provider.type, label, results };
      }

      case "serper": {
        const key = requireKey();
        const url = provider.url?.trim() || DEFAULT_SERPER_URL;
        validateWebUrl(url);
        const query = withDomainOperators(input.query, input.allowedDomains, input.blockedDomains);
        const res = await executeWebHttpRequest({
          url,
          method: "POST",
          headers: {
            "X-API-KEY": key,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({ q: query, num: Math.min(fetchLimit, 20) }),
          timeoutMs,
          signal,
          allowLocal,
          binaryMode: "text_only",
        });
        const results = parseStrictProviderJson(
          res.text,
          label,
          res.finalUrl,
          fetchLimit,
          (root) =>
            root.organic === undefined ? root.searchParameters !== undefined : Array.isArray(root.organic),
          (root) => (Array.isArray(root.organic) ? root.organic.length : 0),
        );
        return { provider: provider.type, label, results };
      }

      case "serpapi": {
        const key = requireKey();
        const base = provider.url?.trim() || DEFAULT_SERPAPI_URL;
        const query = withDomainOperators(input.query, input.allowedDomains, input.blockedDomains);
        const parsedBase = new URL(validateWebUrl(base));
        if (!parsedBase.searchParams.has("engine")) parsedBase.searchParams.set("engine", "google");
        parsedBase.searchParams.set("q", query);
        parsedBase.searchParams.set("api_key", key);
        const res = await executeWebHttpRequest({
          url: parsedBase.toString(),
          method: "GET",
          headers: { Accept: "application/json" },
          timeoutMs,
          signal,
          allowLocal,
          binaryMode: "text_only",
        });
        const results = parseStrictProviderJson(
          res.text,
          label,
          res.finalUrl,
          fetchLimit,
          (root) =>
            root.organic_results === undefined
              ? root.search_metadata !== undefined
              : Array.isArray(root.organic_results),
          (root) => (Array.isArray(root.organic_results) ? root.organic_results.length : 0),
        );
        return { provider: provider.type, label, results };
      }

      case "kagi": {
        const key = requireKey();
        const base = provider.url?.trim() || DEFAULT_KAGI_URL;
        const query = withDomainOperators(input.query, input.allowedDomains, input.blockedDomains);
        const parsedBase = new URL(validateWebUrl(base));
        parsedBase.searchParams.set("q", query);
        parsedBase.searchParams.set("limit", String(Math.min(fetchLimit, 20)));
        const res = await executeWebHttpRequest({
          url: parsedBase.toString(),
          method: "GET",
          headers: {
            Authorization: `Bot ${key}`,
            Accept: "application/json",
          },
          timeoutMs,
          signal,
          allowLocal,
          binaryMode: "text_only",
        });
        const results = parseStrictProviderJson(
          res.text,
          label,
          res.finalUrl,
          fetchLimit,
          (root) => Array.isArray(root.data),
          (root) =>
            Array.isArray(root.data)
              ? root.data.filter(
                  (item) =>
                    item !== null &&
                    typeof item === "object" &&
                    !Array.isArray(item) &&
                    ((item as Record<string, unknown>).t === undefined ||
                      (item as Record<string, unknown>).t === 0),
                ).length
              : 0,
        );
        return { provider: provider.type, label, results };
      }

      case "gemini": {
        const key = requireKey();
        const deadline = Date.now() + timeoutMs;
        const model = provider.model?.trim() || DEFAULT_GEMINI_MODEL;
        const url =
          provider.url?.trim() ||
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
        validateWebUrl(url);
        const query = withDomainOperators(input.query, input.allowedDomains, input.blockedDomains);
        const res = await executeWebHttpRequest({
          url,
          method: "POST",
          headers: {
            "x-goog-api-key": key,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            contents: [{ parts: [{ text: query }] }],
            tools: [{ google_search: {} }],
          }),
          timeoutMs: Math.max(1, deadline - Date.now()),
          signal,
          allowLocal,
          binaryMode: "text_only",
        });
        const parsed = parseGeminiGroundingResults(res.text, fetchLimit);
        const hasOpaque = parsed.results.some((item) => isOpaqueRedirectUrl(item.url));
        if (hasOpaque && deadline - Date.now() <= 0) {
          throw new Error(`Web request timed out after ${timeoutMs} ms.`);
        }
        const resolveTimeoutMs = Math.min(5_000, Math.max(1, deadline - Date.now()));
        let unresolvedOpaqueCount = 0;
        const resolvedResults = await Promise.all(
          parsed.results.map(async (item) => {
            if (!isOpaqueRedirectUrl(item.url)) {
              return item;
            }
            const resolved = await resolveRedirectLocation({
              url: item.url,
              timeoutMs: resolveTimeoutMs,
              signal,
              allowLocal,
              shouldKeepFollowing: isOpaqueRedirectUrl,
            });
            if (resolved !== undefined && !isOpaqueRedirectUrl(resolved)) {
              return { ...item, url: resolved };
            }
            unresolvedOpaqueCount += 1;
            return item;
          }),
        );
        if (signal.aborted) throw abortError();
        return {
          provider: provider.type,
          label,
          results: resolvedResults,
          ...(parsed.summary === undefined ? {} : { summary: parsed.summary }),
          ...(unresolvedOpaqueCount > 0 ? { unresolvedOpaqueCount } : {}),
        };
      }

      case "custom": {
        const template = provider.url?.trim();
        if (!template) {
          throw new Error("Custom web search provider requires a URL template.");
        }
        const query = withDomainOperators(input.query, input.allowedDomains, input.blockedDomains);
        const url = buildQueryTemplateUrl(template, query);
        validateWebUrl(url);
        const headers: Record<string, string> = {
          Accept: "text/html, application/xhtml+xml, application/json;q=0.9",
        };
        if (apiKey) {
          const headerName = provider.apiKeyHeader?.trim() || "Authorization";
          const prefix =
            provider.apiKeyPrefix !== undefined
              ? provider.apiKeyPrefix
              : headerName.toLowerCase() === "authorization"
                ? "Bearer "
                : "";
          headers[headerName] = `${prefix}${apiKey}`;
        }
        const res = await executeWebHttpRequest({
          url,
          method: "GET",
          headers,
          timeoutMs,
          signal,
          allowLocal,
          binaryMode: "text_only",
          allowNon2xx: true,
        });
        const contentTypeIsJson = res.contentType.toLowerCase().includes("json");
        const looksJson = contentTypeIsJson || /^\s*[[{]/u.test(res.text);
        let results: WebSearchResult[];
        if (looksJson) {
          let jsonPayload: unknown;
          try {
            jsonPayload = JSON.parse(res.text);
          } catch {
            if (contentTypeIsJson || res.status < 200 || res.status >= 300) {
              throw new Error(`${label} returned invalid JSON.`);
            }
            jsonPayload = undefined;
          }
          if (jsonPayload !== undefined) {
            const apiError = extractJsonApiErrorFromObject(jsonPayload);
            if (apiError !== undefined) throw new Error(apiError);
            const containerItems = getRecognizedJsonSearchItems(jsonPayload);
            if (containerItems === undefined) {
              throw new Error(`${label} returned an unexpected JSON response format.`);
            }
            results = parseJsonSearchResults(res.text, stripUrlQueryAndCredentials(res.finalUrl), fetchLimit);
            if (results.length === 0 && containerItems.length > 0) {
              throw new Error(`${label} returned results in an unrecognized JSON format.`);
            }
          } else {
            results = parseWebSearchResults(res.text, stripUrlQueryAndCredentials(res.finalUrl), fetchLimit);
          }
        } else {
          results = parseWebSearchResults(res.text, stripUrlQueryAndCredentials(res.finalUrl), fetchLimit);
        }
        const blockReason =
          detectSearchBotBlock(res.status, res.text, results.length) ??
          detectLoginWallHtml(res.text, results.length);
        if (blockReason !== undefined) {
          throw new Error(blockReason);
        }
        if (res.status < 200 || res.status >= 300) {
          throw new Error(
            formatHttpErrorMessage(res.status, res.statusText, res.headers, res.contentType, res.text),
          );
        }
        return { provider: provider.type, label, results };
      }
    }
  } catch (error) {
    if (signal.aborted || isAbortError(error)) throw error;
    throw new Error(sanitizeSecretError(errorMessage(error), [apiKey]));
  }
}

export function resolveConfiguredSearchProviders(
  config: Pick<HarnessConfig, "webSearchProviders" | "webSearchUrl">,
): WebSearchProviderConfig[] {
  if (Array.isArray(config.webSearchProviders) && config.webSearchProviders.length > 0) {
    return config.webSearchProviders;
  }
  const configuredUrl = (config.webSearchUrl ?? "").trim();
  if (configuredUrl.length > 0 && configuredUrl !== DEFAULT_WEB_SEARCH_URL) {
    if (/lite\.duckduckgo\.com/iu.test(configuredUrl)) {
      return [{ type: "duckduckgo_lite", url: configuredUrl }];
    }
    return [{ type: "custom", url: configuredUrl }];
  }
  return [{ type: "duckduckgo" }, { type: "duckduckgo_lite" }];
}

interface WebSearchQueryOutcome {
  provider: WebSearchProviderType;
  label: string;
  results: WebSearchResult[];
  summary?: string;
  failures: Array<{ provider: WebSearchProviderType; label: string; error: string }>;
}

interface InFlightSearchEntry {
  promise: Promise<void>;
  requestedLimit: number;
  providerTimeoutMs: number;
  outcome?: WebSearchQueryOutcome;
  error?: Error;
}

const inFlightSearches = new Map<string, InFlightSearchEntry>();

function normalizeSearchInput(input: WebSearchInput): WebSearchInput {
  const dedupeDomains = (domains?: readonly string[]): string[] | undefined => {
    if (domains === undefined || domains.length === 0) return undefined;
    const seen = new Set<string>();
    const ordered: string[] = [];
    for (const domain of domains) {
      const normalized = domain.trim().toLowerCase();
      if (normalized.length > 0 && !seen.has(normalized)) {
        seen.add(normalized);
        ordered.push(normalized);
      }
    }
    return ordered.length > 0 ? ordered : undefined;
  };
  const allowedDomains = dedupeDomains(input.allowedDomains);
  const blockedDomains = dedupeDomains(input.blockedDomains);
  return {
    query: input.query.trim(),
    ...(input.limit === undefined ? {} : { limit: input.limit }),
    ...(allowedDomains === undefined ? {} : { allowedDomains }),
    ...(blockedDomains === undefined ? {} : { blockedDomains }),
  };
}

function cloneOutcomeForLimit(outcome: WebSearchQueryOutcome, limit: number): WebSearchQueryOutcome {
  return {
    provider: outcome.provider,
    label: outcome.label,
    results: outcome.results.slice(0, limit).map((item) => ({ ...item })),
    ...(outcome.summary === undefined ? {} : { summary: outcome.summary }),
    failures: outcome.failures.map((failure) => ({ ...failure })),
  };
}

async function waitForInFlightSearch(promise: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw abortError();
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.finally(() => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}

export async function executeWebSearchQuery(
  input: WebSearchInput,
  config: Pick<HarnessConfig, "webSearchProviders" | "webSearchUrl" | "allowLocalWebRequests">,
  signal: AbortSignal,
  options?: { providerTimeoutMs?: number; bypassCache?: boolean },
): Promise<WebSearchQueryOutcome> {
  if (signal.aborted) throw abortError();
  const effectiveInput = normalizeSearchInput(input);
  const limit = effectiveInput.limit ?? 5;
  const hasDomainFilter =
    (effectiveInput.allowedDomains !== undefined && effectiveInput.allowedDomains.length > 0) ||
    (effectiveInput.blockedDomains !== undefined && effectiveInput.blockedDomains.length > 0);
  const fetchLimit = hasDomainFilter ? Math.min(20, Math.max(limit * 3, 12)) : limit;
  const allowLocal = config.allowLocalWebRequests === true;
  const providerTimeoutMs = options?.providerTimeoutMs ?? SEARCH_TIMEOUT_MS;
  const providers = resolveConfiguredSearchProviders(config);
  const useCache = options?.bypassCache !== true;
  const cacheKey = useCache ? webSearchCacheKey(effectiveInput, providers, allowLocal) : undefined;

  if (useCache && cacheKey !== undefined) {
    while (true) {
      if (signal.aborted) throw abortError();
      const cached = getCachedWebSearch(effectiveInput, limit, providers, allowLocal);
      if (cached !== undefined) {
        return cached;
      }
      const existing = inFlightSearches.get(cacheKey);
      if (
        existing === undefined ||
        existing.requestedLimit < limit ||
        existing.providerTimeoutMs !== providerTimeoutMs
      ) {
        break;
      }
      await waitForInFlightSearch(existing.promise, signal);
      if (signal.aborted) throw abortError();
      if (existing.outcome !== undefined && existing.requestedLimit >= limit) {
        return cloneOutcomeForLimit(existing.outcome, limit);
      }
      if (existing.error !== undefined) {
        throw existing.error;
      }
    }
  }

  let finishInFlight: (() => void) | undefined;
  let inFlightEntry: InFlightSearchEntry | undefined;
  if (cacheKey !== undefined) {
    const existing = inFlightSearches.get(cacheKey);
    if (
      existing === undefined ||
      (existing.providerTimeoutMs === providerTimeoutMs && existing.requestedLimit < limit)
    ) {
      const promise = new Promise<void>((resolve) => {
        finishInFlight = resolve;
      });
      inFlightEntry = { promise, requestedLimit: limit, providerTimeoutMs };
      inFlightSearches.set(cacheKey, inFlightEntry);
    }
  }

  try {
    const failures: Array<{ provider: WebSearchProviderType; label: string; error: string }> = [];

    for (const provider of providers) {
      try {
        const outcome = await runSingleSearchProvider(
          provider,
          effectiveInput,
          fetchLimit,
          allowLocal,
          providerTimeoutMs,
          signal,
        );
        const filtered = filterResultsByDomains(
          outcome.results,
          effectiveInput.allowedDomains,
          effectiveInput.blockedDomains,
        ).slice(0, limit);
        if (hasDomainFilter && filtered.length === 0 && (outcome.unresolvedOpaqueCount ?? 0) > 0) {
          throw new Error("Could not resolve Gemini grounding redirect URLs to verify domain filters.");
        }
        const summary = hasDomainFilter ? undefined : outcome.summary;
        const finalOutcome: WebSearchQueryOutcome = {
          provider: outcome.provider,
          label: outcome.label,
          results: filtered,
          ...(summary === undefined ? {} : { summary }),
          failures,
        };
        if (inFlightEntry !== undefined) {
          inFlightEntry.outcome = finalOutcome;
        }
        if (useCache && failures.length === 0) {
          setCachedWebSearch(effectiveInput, limit, providers, allowLocal, finalOutcome);
        }
        return finalOutcome;
      } catch (error) {
        if (signal.aborted || isAbortError(error)) throw error;
        failures.push({
          provider: provider.type,
          label: WEB_SEARCH_PROVIDER_LABELS[provider.type],
          error: errorMessage(error),
        });
      }
    }

    const terminalError =
      failures.length === 1
        ? new Error(`Web search failed (${failures[0]!.label}): ${failures[0]!.error}`)
        : new Error(
            `All configured web search providers failed:\n${failures.map((f) => `- ${f.label}: ${f.error}`).join("\n")}`,
          );
    if (inFlightEntry !== undefined) {
      inFlightEntry.error = terminalError;
    }
    throw terminalError;
  } finally {
    if (cacheKey !== undefined && inFlightEntry !== undefined && inFlightSearches.get(cacheKey) === inFlightEntry) {
      inFlightSearches.delete(cacheKey);
    }
    finishInFlight?.();
  }
}

export async function toolWebSearch(
  args: Record<string, unknown>,
  context: ToolContext,
): Promise<ToolResult> {
  const input = parseWebSearchArgs(args);
  const outcome = await executeWebSearchQuery(input, context.config, context.signal);

  if (outcome.results.length === 0 && outcome.summary === undefined) {
    const output = `No web results for "${input.query}" (via ${outcome.label}).`;
    return {
      output,
      isError: false,
      rawOutput: {
        query: input.query,
        provider: outcome.provider,
        results: [],
        action: { type: "search", query: input.query, sources: [] },
      },
    };
  }

  const sections: string[] = [];
  if (outcome.failures.length > 0) {
    const failedNames = outcome.failures.map((f) => f.label).join(", ");
    sections.push(`[Search via ${outcome.label} after fallback from ${failedNames}]`);
  }
  if (outcome.summary !== undefined) {
    sections.push(`Summary (${outcome.label}):\n${outcome.summary}`);
  }
  if (outcome.results.length > 0) {
    const lines = outcome.results.map(
      (result, index) =>
        `${index + 1}. ${result.title}\n${result.url}${result.snippet.length > 0 ? `\n${result.snippet}` : ""}`,
    );
    sections.push(lines.join("\n\n"));
  }

  const output = truncateMiddle(sections.join("\n\n"), MAX_MODEL_OUTPUT_CHARS);
  return {
    output,
    isError: false,
    rawOutput: {
      query: input.query,
      provider: outcome.provider,
      ...(outcome.summary === undefined ? {} : { summary: outcome.summary }),
      results: outcome.results,
      action: {
        type: "search",
        query: input.query,
        sources: outcome.results.map((result) => ({ url: result.url })),
      },
      output: boundRawOutputText(output),
    },
  };
}
