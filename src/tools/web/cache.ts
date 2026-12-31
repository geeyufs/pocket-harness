import * as crypto from "node:crypto";
import type { WebSearchProviderConfig, WebSearchProviderType } from "../../config/types.js";
import type { WebSearchInput, WebSearchResult } from "./html.js";

export const WEB_CACHE_TTL_MS = 15 * 60 * 1000;
export const WEB_SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 50;
const MAX_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_SEARCH_CACHE_ENTRIES = 100;
const MAX_SEARCH_CACHE_BYTES = 4 * 1024 * 1024;

export interface CachedWebPage {
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
  contentDisposition: string;
  contentLength?: number;
  charset: string;
  redirectSites: string[];
  kind: "text" | "image" | "pdf" | "binary";
  mimeType: string;
  text: string;
  bytes: Buffer;
  truncated: boolean;
  tooLarge: boolean;
  fetchedAt: number;
  expiresAt: number;
  sizeBytes: number;
}

const pageCache = new Map<string, CachedWebPage>();
let totalCachedBytes = 0;

function cacheKey(url: string, allowLocal: boolean): string {
  return `${allowLocal ? "1" : "0"}:${url}`;
}

function evictEntry(key: string): void {
  const existing = pageCache.get(key);
  if (existing === undefined) return;
  totalCachedBytes = Math.max(0, totalCachedBytes - existing.sizeBytes);
  pageCache.delete(key);
}

function pruneExpired(now: number): void {
  for (const [key, entry] of pageCache) {
    if (now >= entry.expiresAt) {
      evictEntry(key);
    }
  }
}

export function getCachedWebPage(
  url: string,
  allowLocal: boolean,
  isWebSiteApproved?: (siteKey: string) => boolean,
): CachedWebPage | undefined {
  const now = Date.now();
  const key = cacheKey(url, allowLocal);
  const entry = pageCache.get(key);
  if (entry === undefined) return undefined;
  if (now >= entry.expiresAt) {
    evictEntry(key);
    return undefined;
  }
  if (isWebSiteApproved !== undefined) {
    for (const site of entry.redirectSites) {
      if (!isWebSiteApproved(site)) return undefined;
    }
  }
  // Touch LRU order.
  pageCache.delete(key);
  pageCache.set(key, entry);
  return entry;
}

export function setCachedWebPage(
  url: string,
  allowLocal: boolean,
  entry: Omit<CachedWebPage, "fetchedAt" | "expiresAt" | "sizeBytes">,
  ttlMs: number = WEB_CACHE_TTL_MS,
): void {
  const key = cacheKey(url, allowLocal);
  const effectiveTtl = Math.min(WEB_CACHE_TTL_MS, Math.max(0, ttlMs));
  if (effectiveTtl === 0) {
    evictEntry(key);
    return;
  }
  const sizeBytes = entry.bytes.byteLength + entry.text.length * 2;
  if (sizeBytes > MAX_CACHE_BYTES / 2) {
    // Evict any prior cached copy so a fresh oversized replacement cannot resurrect stale data.
    evictEntry(key);
    return;
  }
  const now = Date.now();
  pruneExpired(now);

  evictEntry(key);

  while (
    (pageCache.size >= MAX_CACHE_ENTRIES || totalCachedBytes + sizeBytes > MAX_CACHE_BYTES) &&
    pageCache.size > 0
  ) {
    const oldestKey = pageCache.keys().next().value;
    if (oldestKey === undefined) break;
    evictEntry(oldestKey);
  }

  pageCache.set(key, {
    ...entry,
    fetchedAt: now,
    expiresAt: now + effectiveTtl,
    sizeBytes,
  });
  totalCachedBytes += sizeBytes;
}

export function deleteCachedWebPage(url: string, allowLocal: boolean): void {
  evictEntry(cacheKey(url, allowLocal));
}

export function clearWebPageCache(): void {
  pageCache.clear();
  totalCachedBytes = 0;
}

export interface CachedWebSearchOutcome {
  provider: WebSearchProviderType;
  label: string;
  results: WebSearchResult[];
  summary?: string;
  failures: Array<{ provider: WebSearchProviderType; label: string; error: string }>;
}

interface StoredWebSearchEntry {
  requestedLimit: number;
  outcome: CachedWebSearchOutcome;
  fetchedAt: number;
  expiresAt: number;
  sizeBytes: number;
}

const searchCache = new Map<string, StoredWebSearchEntry>();
let totalSearchCachedBytes = 0;

function normalizeDomainList(domains?: readonly string[]): string[] {
  if (domains === undefined || domains.length === 0) return [];
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const domain of domains) {
    const normalized = domain.trim().toLowerCase();
    if (!seen.has(normalized)) {
      seen.add(normalized);
      ordered.push(normalized);
    }
  }
  return ordered;
}

export function webSearchCacheKey(
  input: WebSearchInput,
  providers: readonly WebSearchProviderConfig[],
  allowLocal: boolean,
): string {
  const payload = JSON.stringify({
    q: input.query.trim(),
    allow: normalizeDomainList(input.allowedDomains),
    block: normalizeDomainList(input.blockedDomains),
    local: allowLocal,
    providers: providers.map((p) => ({
      type: p.type,
      url: p.url?.trim() ?? "",
      model: p.model?.trim() ?? "",
      apiKey: p.apiKey?.trim() ?? "",
      apiKeyHeader: p.apiKeyHeader?.trim() ?? "",
      apiKeyPrefix: p.apiKeyPrefix ?? null,
    })),
  });
  return crypto.createHash("sha256").update(payload).digest("hex");
}

function estimateSearchOutcomeBytes(outcome: CachedWebSearchOutcome): number {
  let chars = outcome.provider.length + outcome.label.length + (outcome.summary?.length ?? 0);
  for (const item of outcome.results) {
    chars += item.title.length + item.url.length + item.snippet.length;
  }
  for (const failure of outcome.failures) {
    chars += failure.provider.length + failure.label.length + failure.error.length;
  }
  return chars * 2;
}

function evictSearchEntry(key: string): void {
  const existing = searchCache.get(key);
  if (existing === undefined) return;
  totalSearchCachedBytes = Math.max(0, totalSearchCachedBytes - existing.sizeBytes);
  searchCache.delete(key);
}

function pruneExpiredSearches(now: number): void {
  for (const [key, entry] of searchCache) {
    if (now >= entry.expiresAt) {
      evictSearchEntry(key);
    }
  }
}

export function getCachedWebSearch(
  input: WebSearchInput,
  limit: number,
  providers: readonly WebSearchProviderConfig[],
  allowLocal: boolean,
): CachedWebSearchOutcome | undefined {
  const now = Date.now();
  const key = webSearchCacheKey(input, providers, allowLocal);
  const entry = searchCache.get(key);
  if (entry === undefined) return undefined;
  if (now >= entry.expiresAt) {
    evictSearchEntry(key);
    return undefined;
  }
  if (entry.requestedLimit < limit) {
    return undefined;
  }
  // Touch LRU order.
  searchCache.delete(key);
  searchCache.set(key, entry);
  return {
    provider: entry.outcome.provider,
    label: entry.outcome.label,
    results: entry.outcome.results.slice(0, limit).map((item) => ({ ...item })),
    ...(entry.outcome.summary === undefined ? {} : { summary: entry.outcome.summary }),
    failures: entry.outcome.failures.map((failure) => ({ ...failure })),
  };
}

export function setCachedWebSearch(
  input: WebSearchInput,
  requestedLimit: number,
  providers: readonly WebSearchProviderConfig[],
  allowLocal: boolean,
  outcome: CachedWebSearchOutcome,
  ttlMs: number = WEB_SEARCH_CACHE_TTL_MS,
): void {
  const key = webSearchCacheKey(input, providers, allowLocal);
  const effectiveTtl = Math.min(WEB_SEARCH_CACHE_TTL_MS, Math.max(0, ttlMs));
  if (effectiveTtl === 0) {
    evictSearchEntry(key);
    return;
  }
  const now = Date.now();
  pruneExpiredSearches(now);
  const existing = searchCache.get(key);
  if (existing !== undefined && now < existing.expiresAt && existing.requestedLimit > requestedLimit) {
    return;
  }
  const sizeBytes = estimateSearchOutcomeBytes(outcome);
  if (sizeBytes > MAX_SEARCH_CACHE_BYTES / 2) {
    evictSearchEntry(key);
    return;
  }
  evictSearchEntry(key);

  while (
    (searchCache.size >= MAX_SEARCH_CACHE_ENTRIES ||
      totalSearchCachedBytes + sizeBytes > MAX_SEARCH_CACHE_BYTES) &&
    searchCache.size > 0
  ) {
    const oldestKey = searchCache.keys().next().value;
    if (oldestKey === undefined) break;
    evictSearchEntry(oldestKey);
  }

  searchCache.set(key, {
    requestedLimit,
    outcome: {
      provider: outcome.provider,
      label: outcome.label,
      results: outcome.results.map((item) => ({ ...item })),
      ...(outcome.summary === undefined ? {} : { summary: outcome.summary }),
      failures: outcome.failures.map((failure) => ({ ...failure })),
    },
    fetchedAt: now,
    expiresAt: now + effectiveTtl,
    sizeBytes,
  });
  totalSearchCachedBytes += sizeBytes;
}

export function clearWebSearchCache(): void {
  searchCache.clear();
  totalSearchCachedBytes = 0;
}
