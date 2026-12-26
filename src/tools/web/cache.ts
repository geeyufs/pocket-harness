export const WEB_CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_CACHE_ENTRIES = 50;
const MAX_CACHE_BYTES = 32 * 1024 * 1024;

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
