import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import * as net from "node:net";
import * as zlib from "node:zlib";
import { abortError } from "../../abort.js";
import { isCompressibleImageMime } from "../../imageDecoders.js";
import { detectUtf16Bom, errorMessage, isBinary, MAX_READ_IMAGE_BYTES } from "../common.js";
import { detectImageMimeType, requiredImageHeaderBytes } from "../read/common.js";
import { WEB_CACHE_TTL_MS } from "./cache.js";
import { stripHtmlText, validateWebUrl, webFetchSiteKey } from "./html.js";

export const MAX_WEB_TEXT_BYTES = 5 * 1024 * 1024;
export const MAX_WEB_RESPONSE_CHARS = 2_000_000;
export const MAX_WEB_BINARY_BYTES = MAX_READ_IMAGE_BYTES;
export const MAX_WEB_REDIRECTS = 10;

const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";
const FALLBACK_USER_AGENT = "PocketHarness/0.1";

const SUPPORTED_ENCODINGS =
  typeof (zlib as { createZstdDecompress?: unknown }).createZstdDecompress === "function"
    ? "gzip, deflate, br, zstd"
    : "gzip, deflate, br";

const DEFAULT_ACCEPT_HEADER =
  "text/markdown;q=1.0, text/html;q=0.9, application/xhtml+xml;q=0.8, text/plain;q=0.7, */*;q=0.5";

function parseIpv4Octets(address: string): [number, number, number, number] | undefined {
  const parts = address.split(".");
  if (parts.length !== 4) return undefined;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/u.test(part)) return undefined;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return undefined;
    octets.push(value);
  }
  return octets as [number, number, number, number];
}

function isRestrictedIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function parseIpv6Groups(raw: string): number[] | undefined {
  const zoneIndex = raw.indexOf("%");
  const address = (zoneIndex >= 0 ? raw.slice(0, zoneIndex) : raw).toLowerCase();
  const doubleColonParts = address.split("::");
  if (doubleColonParts.length > 2) return undefined;
  const parseSide = (side: string): number[] | undefined => {
    if (side.length === 0) return [];
    const tokens = side.split(":");
    const groups: number[] = [];
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index]!;
      if (token.includes(".")) {
        if (index !== tokens.length - 1) return undefined;
        const octets = parseIpv4Octets(token);
        if (octets === undefined) return undefined;
        groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/u.test(token)) return undefined;
        groups.push(Number.parseInt(token, 16));
      }
    }
    return groups;
  };
  const left = parseSide(doubleColonParts[0]!);
  if (left === undefined) return undefined;
  if (doubleColonParts.length === 1) return left.length === 8 ? left : undefined;
  const right = parseSide(doubleColonParts[1]!);
  if (right === undefined) return undefined;
  const missing = 8 - left.length - right.length;
  if (missing < 0) return undefined;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isRestrictedIpAddress(rawAddress: string): boolean {
  const stripped = rawAddress.trim().replace(/^\[|\]$/gu, "");
  const zoneIndex = stripped.indexOf("%");
  const address = zoneIndex >= 0 ? stripped.slice(0, zoneIndex) : stripped;
  const family = net.isIP(address);
  if (family === 4) {
    const octets = parseIpv4Octets(address);
    return octets === undefined || isRestrictedIpv4(octets);
  }
  if (family === 6) {
    const groups = parseIpv6Groups(address);
    if (groups === undefined) return true;
    if (groups.every((group) => group === 0)) return true; // ::
    if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return true; // ::1
    const isIpv4Mapped =
      groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
    if (isIpv4Mapped) {
      return isRestrictedIpv4([
        (groups[6]! >> 8) & 0xff,
        groups[6]! & 0xff,
        (groups[7]! >> 8) & 0xff,
        groups[7]! & 0xff,
      ]);
    }
    const isNat64 =
      groups[0] === 0x0064 &&
      groups[1] === 0xff9b &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0;
    if (isNat64) {
      return isRestrictedIpv4([
        (groups[6]! >> 8) & 0xff,
        groups[6]! & 0xff,
        (groups[7]! >> 8) & 0xff,
        groups[7]! & 0xff,
      ]);
    }
    if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 1) return true;
    const first = groups[0]!;
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10
    if ((first & 0xffc0) === 0xfec0) return true; // fec0::/10
    if ((first & 0xff00) === 0xff00) return true; // ff00::/8
    if (groups.slice(0, 6).every((group) => group === 0)) {
      return isRestrictedIpv4([
        (groups[6]! >> 8) & 0xff,
        groups[6]! & 0xff,
        (groups[7]! >> 8) & 0xff,
        groups[7]! & 0xff,
      ]);
    }
    return false;
  }
  return true;
}

interface ResolvedWebTarget {
  url: string;
  parsed: URL;
  addresses: Array<{ address: string; family: number }> | undefined;
}

async function lookupWithSignal(
  hostname: string,
  userSignal: AbortSignal,
  timeoutSignal: AbortSignal,
  timeoutMs: number,
): Promise<Array<{ address: string; family: number }>> {
  if (userSignal.aborted) throw abortError();
  if (timeoutSignal.aborted) {
    throw new WebTransportError(`Web request timed out after ${timeoutMs} ms.`, "timeout");
  }
  return await new Promise<Array<{ address: string; family: number }>>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      userSignal.removeEventListener("abort", onUserAbort);
      timeoutSignal.removeEventListener("abort", onTimeout);
    };
    const onUserAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(abortError());
    };
    const onTimeout = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new WebTransportError(`Web request timed out after ${timeoutMs} ms.`, "timeout"));
    };
    userSignal.addEventListener("abort", onUserAbort, { once: true });
    timeoutSignal.addEventListener("abort", onTimeout, { once: true });
    dns.lookup(hostname, { all: true, verbatim: true }).then(
      (addresses) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(addresses);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

async function resolveSafeWebTarget(
  rawUrl: string,
  allowLocal: boolean,
  userSignal: AbortSignal,
  timeoutSignal: AbortSignal,
  timeoutMs: number,
): Promise<ResolvedWebTarget> {
  const validated = validateWebUrl(rawUrl);
  const parsed = new URL(validated);
  const rawHost = parsed.hostname.toLowerCase();
  const host =
    rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  const normalizedHost = host.endsWith(".") ? host.slice(0, -1) : host;
  const zoneTrimmed = normalizedHost.includes("%")
    ? normalizedHost.slice(0, normalizedHost.indexOf("%"))
    : normalizedHost;
  const ipFamily = net.isIP(zoneTrimmed);

  if (allowLocal) {
    return {
      url: validated,
      parsed,
      addresses: ipFamily !== 0 ? [{ address: zoneTrimmed, family: ipFamily }] : undefined,
    };
  }
  if (normalizedHost === "localhost" || normalizedHost.endsWith(".localhost")) {
    throw new Error(
      `Blocked web request to local host "${host}". Set allowLocalWebRequests (POCKET_HARNESS_ALLOW_LOCAL_WEB_REQUESTS) to true to allow local or private network requests.`,
    );
  }
  if (ipFamily !== 0) {
    if (isRestrictedIpAddress(zoneTrimmed)) {
      throw new Error(
        `Blocked web request to local or private network address "${host}". Set allowLocalWebRequests (POCKET_HARNESS_ALLOW_LOCAL_WEB_REQUESTS) to true to allow local or private network requests.`,
      );
    }
    return {
      url: validated,
      parsed,
      addresses: [{ address: zoneTrimmed, family: ipFamily }],
    };
  }
  let resolved: Array<{ address: string; family: number }>;
  try {
    resolved = await lookupWithSignal(normalizedHost, userSignal, timeoutSignal, timeoutMs);
  } catch (error) {
    if (userSignal.aborted) throw abortError();
    if (timeoutSignal.aborted) {
      throw new WebTransportError(`Web request timed out after ${timeoutMs} ms.`, "timeout");
    }
    throw new WebTransportError(`Could not resolve host "${host}": ${errorMessage(error)}`, "dns", {
      cause: error,
    });
  }
  if (resolved.length === 0) {
    throw new WebTransportError(`Could not resolve host "${host}".`, "dns");
  }
  for (const entry of resolved) {
    if (isRestrictedIpAddress(entry.address)) {
      throw new Error(
        `Blocked web request to local or private network address "${host}" (${entry.address}). Set allowLocalWebRequests (POCKET_HARNESS_ALLOW_LOCAL_WEB_REQUESTS) to true to allow local or private network requests.`,
      );
    }
  }
  return { url: validated, parsed, addresses: resolved };
}

function pinnedHttpRequest(
  target: ResolvedWebTarget,
  method: "GET" | "POST" | "HEAD",
  headers: Record<string, string>,
  body: string | undefined,
  signal: AbortSignal,
): Promise<http.IncomingMessage> {
  const isHttps = target.parsed.protocol === "https:";
  const rawHost = target.parsed.hostname;
  const hostname =
    rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  const lookup: http.RequestOptions["lookup"] | undefined =
    target.addresses === undefined
      ? undefined
      : (_host, options, callback) => {
          const opts = typeof options === "number" ? { family: options } : options ?? {};
          const family =
            typeof opts.family === "number" && (opts.family === 4 || opts.family === 6)
              ? opts.family
              : 0;
          const matches =
            family === 0
              ? target.addresses!
              : target.addresses!.filter((entry) => entry.family === family);
          if (matches.length === 0) {
            callback(
              new Error(`No validated IPv${family} address available for "${hostname}".`),
              "",
              0,
            );
            return;
          }
          if (opts.all === true) {
            callback(null, matches);
            return;
          }
          const chosen = matches[0]!;
          callback(null, chosen.address, chosen.family);
        };

  const finalHeaders: Record<string, string> = { ...headers };
  const bodyBuf = body === undefined ? undefined : Buffer.from(body, "utf8");
  if (bodyBuf !== undefined && !Object.keys(finalHeaders).some((k) => k.toLowerCase() === "content-length")) {
    finalHeaders["Content-Length"] = String(bodyBuf.byteLength);
  }

  const requestOptions: https.RequestOptions = {
    protocol: target.parsed.protocol,
    hostname,
    port: target.parsed.port.length > 0 ? Number(target.parsed.port) : undefined,
    path: `${target.parsed.pathname}${target.parsed.search}`,
    method,
    headers: finalHeaders,
    // Disable keep-alive socket pooling so every request uses a fresh socket bound to its validated lookup.
    agent: false,
    signal,
    ...(lookup === undefined ? {} : { lookup }),
    ...(isHttps && net.isIP(hostname) === 0 ? { servername: hostname } : {}),
  };
  return new Promise<http.IncomingMessage>((resolve, reject) => {
    const req = isHttps
      ? https.request(requestOptions, (res) => resolve(res))
      : http.request(requestOptions, (res) => resolve(res));
    req.on("error", reject);
    if (bodyBuf !== undefined) req.write(bodyBuf);
    req.end();
  });
}

export function headerValue(headers: http.IncomingHttpHeaders, name: string): string {
  const value = headers[name.toLowerCase()];
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.join(", ");
  return "";
}

export function parseContentType(raw: string): { mimeType: string; charset?: string } {
  const parts = raw.split(";").map((part) => part.trim());
  const mimeType = (parts[0] ?? "").toLowerCase();
  let charset: string | undefined;
  for (let i = 1; i < parts.length; i++) {
    const match = /^charset\s*=\s*"?([^";\s]+)"?/iu.exec(parts[i]!);
    if (match !== null && match[1]) {
      charset = match[1].trim().toLowerCase();
      break;
    }
  }
  return { mimeType, ...(charset === undefined ? {} : { charset }) };
}

function isTextMimeType(mimeType: string): boolean {
  if (mimeType.length === 0) return true;
  if (mimeType.startsWith("text/")) return true;
  if (
    mimeType === "application/json" ||
    mimeType === "application/xml" ||
    mimeType === "application/xhtml+xml" ||
    mimeType === "application/javascript" ||
    mimeType === "application/ecmascript" ||
    mimeType === "application/x-www-form-urlencoded" ||
    mimeType === "application/rss+xml" ||
    mimeType === "application/atom+xml" ||
    mimeType === "image/svg+xml"
  ) {
    return true;
  }
  if (mimeType.endsWith("+json") || mimeType.endsWith("+xml")) return true;
  return false;
}

function isSupportedImageMime(mimeType: string): boolean {
  return isCompressibleImageMime(mimeType);
}

function isPdfMime(mimeType: string): boolean {
  return mimeType === "application/pdf";
}

function isDefinitelyUnsupportedBinaryMime(mimeType: string): boolean {
  if (mimeType.length === 0) return false;
  if (isTextMimeType(mimeType) || isSupportedImageMime(mimeType) || isPdfMime(mimeType)) return false;
  if (
    mimeType.startsWith("audio/") ||
    mimeType.startsWith("video/") ||
    mimeType.startsWith("font/") ||
    mimeType.startsWith("image/")
  ) {
    return true;
  }
  return (
    mimeType === "application/zip" ||
    mimeType === "application/gzip" ||
    mimeType === "application/x-gzip" ||
    mimeType === "application/x-tar" ||
    mimeType === "application/x-7z-compressed" ||
    mimeType === "application/x-rar-compressed" ||
    mimeType === "application/x-bzip2" ||
    mimeType === "application/x-xz" ||
    mimeType === "application/wasm" ||
    mimeType === "application/vnd.ms-excel" ||
    mimeType === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
    mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    mimeType === "application/msword" ||
    mimeType === "application/x-executable" ||
    mimeType === "application/x-msdownload" ||
    mimeType === "application/x-shockwave-flash"
  );
}

function isExplicitWideTextCharset(charset: string | undefined): boolean {
  if (charset === undefined) return false;
  const normalized = charset.trim().toLowerCase();
  return (
    normalized === "utf-16" ||
    normalized === "utf-16le" ||
    normalized === "utf-16be" ||
    normalized === "utf16" ||
    normalized === "utf16le" ||
    normalized === "utf16be" ||
    normalized === "ucs-2"
  );
}

export function detectBinaryKind(
  head: Buffer,
  contentTypeMime: string,
  charset?: string,
): { kind: "image"; mimeType: string } | { kind: "pdf"; mimeType: "application/pdf" } | { kind: "binary"; mimeType: string } | { kind: "text" } {
  const sniffedImage = detectImageMimeType(head);
  if (sniffedImage !== undefined) {
    return { kind: "image", mimeType: sniffedImage };
  }
  if (head.length >= 5 && head.subarray(0, 5).toString("ascii") === "%PDF-") {
    return { kind: "pdf", mimeType: "application/pdf" };
  }
  if (isDefinitelyUnsupportedBinaryMime(contentTypeMime)) {
    return { kind: "binary", mimeType: contentTypeMime };
  }
  // Check BOM or explicit UTF-16/UTF-32 charset before NUL test (wide encodings contain NUL bytes).
  if (detectUtf16Bom(head) !== undefined || (isTextMimeType(contentTypeMime) && isExplicitWideTextCharset(charset))) {
    return { kind: "text" };
  }
  if (head.length > 0 && isBinary(head)) {
    return {
      kind: "binary",
      mimeType: contentTypeMime || "application/octet-stream",
    };
  }
  if (contentTypeMime === "application/octet-stream" && head.length > 0) {
    let controlCount = 0;
    const sampleLen = Math.min(head.length, 512);
    for (let i = 0; i < sampleLen; i++) {
      const b = head[i]!;
      if (b <= 0x08 || (b >= 0x0e && b <= 0x1a) || (b >= 0x1c && b <= 0x1f)) controlCount++;
    }
    if (controlCount / sampleLen > 0.05) {
      return { kind: "binary", mimeType: contentTypeMime };
    }
  }
  return { kind: "text" };
}

function sniffHtmlCharset(bytes: Buffer): string | undefined {
  const sample = bytes.subarray(0, Math.min(bytes.length, 4096)).toString("latin1");
  const metaCharset = /<meta\b[^>]*\bcharset\s*=\s*["']?\s*([a-z0-9._-]+)/iu.exec(sample);
  if (metaCharset?.[1]) return metaCharset[1].trim().toLowerCase();
  const httpEquiv = /<meta\b[^>]*\bcontent\s*=\s*["'][^"']*charset\s*=\s*([a-z0-9._-]+)/iu.exec(sample);
  if (httpEquiv?.[1]) return httpEquiv[1].trim().toLowerCase();
  return undefined;
}

export function decodeWebBytes(
  bytes: Buffer,
  contentType: string,
): { text: string; charset: string } {
  const bomUtf16 = detectUtf16Bom(bytes);
  const { mimeType, charset: headerCharset } = parseContentType(contentType);
  let chosen = bomUtf16 ?? headerCharset;
  if (chosen === undefined && (mimeType.includes("html") || mimeType.length === 0)) {
    chosen = sniffHtmlCharset(bytes);
  }
  const normalized = (chosen ?? "utf-8").trim().toLowerCase();
  try {
    const decoder = new TextDecoder(normalized, { fatal: false });
    return { text: decoder.decode(bytes), charset: decoder.encoding };
  } catch {
    const fallback = new TextDecoder("utf-8", { fatal: false });
    return { text: fallback.decode(bytes), charset: "utf-8" };
  }
}

type DecompressorStream = NodeJS.ReadWriteStream & {
  destroy(error?: Error): unknown;
  destroyed?: boolean;
};

function createDecompressor(encoding: string): DecompressorStream | undefined {
  if (encoding === "gzip" || encoding === "x-gzip") return zlib.createGunzip();
  if (encoding === "deflate") return zlib.createInflate();
  if (encoding === "br") return zlib.createBrotliDecompress();
  if (encoding === "zstd") {
    const createZstd = (zlib as { createZstdDecompress?: () => DecompressorStream }).createZstdDecompress;
    if (typeof createZstd === "function") return createZstd();
  }
  return undefined;
}

async function readIncomingBytes(
  response: http.IncomingMessage,
  signal: AbortSignal,
  options: {
    maxTextBytes: number;
    maxBinaryBytes: number;
    binaryMode: "sniff" | "text_only";
  },
): Promise<{
  bytes: Buffer;
  kind: "text" | "image" | "pdf" | "binary";
  mimeType: string;
  truncated: boolean;
  tooLarge: boolean;
}> {
  const rawEncoding = headerValue(response.headers, "content-encoding").toLowerCase().trim();
  const encodings = rawEncoding
    .split(",")
    .map((e) => e.trim())
    .filter((e) => e.length > 0 && e !== "identity");

  const { mimeType: headerMime, charset: headerCharset } = parseContentType(
    headerValue(response.headers, "content-type"),
  );

  const decompressors: DecompressorStream[] = [];
  let stream: NodeJS.ReadableStream = response;
  for (let i = encodings.length - 1; i >= 0; i--) {
    const dec = createDecompressor(encodings[i]!);
    if (dec !== undefined) {
      decompressors.push(dec);
      stream = stream.pipe(dec);
    }
  }

  const finalDecompressor = decompressors.at(-1);
  const destroyAll = (error?: Error): void => {
    if (!response.destroyed) response.destroy(error);
    for (const dec of decompressors) {
      if (dec.destroyed !== true) dec.destroy(error);
    }
  };
  const stageErrorHandlers: Array<{ target: DecompressorStream; fn: (err: unknown) => void }> = [];
  const onSourceError = (err: unknown): void => {
    const error = err instanceof Error ? err : new Error(String(err));
    for (const dec of decompressors) {
      if (dec.destroyed !== true) dec.destroy(error);
    }
  };
  const onSourceAborted = (): void => {
    const error = new Error("Web response aborted.");
    for (const dec of decompressors) {
      if (dec.destroyed !== true) dec.destroy(error);
    }
  };
  const onAbort = (): void => {
    const reason = signal.reason instanceof Error ? signal.reason : abortError();
    destroyAll(reason);
  };
  if (decompressors.length > 0) {
    response.on("error", onSourceError);
    response.on("aborted", onSourceAborted);
    // Propagate errors from every intermediate decoder to the final stream so no stage emits an uncaught error.
    for (let i = 0; i < decompressors.length - 1; i++) {
      const stage = decompressors[i]!;
      const fn = (err: unknown): void => {
        const error = err instanceof Error ? err : new Error(String(err));
        if (!response.destroyed) response.destroy();
        for (const other of decompressors) {
          if (other !== stage && other !== finalDecompressor && other.destroyed !== true) {
            other.destroy();
          }
        }
        if (finalDecompressor !== undefined && finalDecompressor.destroyed !== true) {
          finalDecompressor.destroy(error);
        }
      };
      stage.on("error", fn);
      stageErrorHandlers.push({ target: stage, fn });
    }
  }
  signal.addEventListener("abort", onAbort, { once: true });

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let truncated = false;
  let tooLarge = false;
  let completed = false;
  let detectedKind: "text" | "image" | "pdf" | "binary" | undefined =
    options.binaryMode === "text_only" ? "text" : undefined;
  let detectedMime = headerMime;

  const contentLengthRaw = headerValue(response.headers, "content-length");
  const advertisedLength = /^\d+$/u.test(contentLengthRaw.trim())
    ? Number(contentLengthRaw.trim())
    : undefined;

  try {
    if (signal.aborted) onAbort();
    // Fast-path: clearly unsupported binary type (zip, video, audio, etc.) — no need to stream whole body.
    if (options.binaryMode === "sniff" && isDefinitelyUnsupportedBinaryMime(headerMime)) {
      detectedKind = "binary";
      detectedMime = headerMime;
      truncated = true;
      completed = true;
      return {
        bytes: Buffer.alloc(0),
        kind: "binary",
        mimeType: headerMime,
        truncated: false,
        tooLarge: false,
      };
    }
    if (
      options.binaryMode === "sniff" &&
      (isSupportedImageMime(headerMime) || isPdfMime(headerMime)) &&
      advertisedLength !== undefined &&
      advertisedLength > options.maxBinaryBytes
    ) {
      tooLarge = true;
      completed = true;
      return {
        bytes: Buffer.alloc(0),
        kind: isPdfMime(headerMime) ? "pdf" : "image",
        mimeType: headerMime,
        truncated: false,
        tooLarge: true,
      };
    }

    for await (const chunk of stream) {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
      if (buf.length === 0) continue;

      if (detectedKind === undefined) {
        const preview = chunks.length === 0 ? buf : Buffer.concat([...chunks, buf]);
        if (preview.length >= requiredImageHeaderBytes(preview)) {
          const detected = detectBinaryKind(preview, headerMime, headerCharset);
          detectedKind = detected.kind;
          if (detected.kind !== "text") detectedMime = detected.mimeType;
          if (detectedKind === "binary") {
            chunks.push(buf.subarray(0, Math.min(buf.length, 64)));
            totalBytes += chunks.at(-1)!.length;
            truncated = true;
            break;
          }
        }
      }

      const limit =
        detectedKind === "image" || detectedKind === "pdf"
          ? options.maxBinaryBytes
          : options.maxTextBytes;

      if (totalBytes + buf.length > limit) {
        if (detectedKind === "image" || detectedKind === "pdf") {
          tooLarge = true;
          break;
        }
        const remaining = limit - totalBytes;
        if (remaining > 0) {
          chunks.push(buf.subarray(0, remaining));
          totalBytes += remaining;
        }
        truncated = true;
        break;
      }
      chunks.push(buf);
      totalBytes += buf.length;
    }
    completed = true;
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (decompressors.length > 0) {
      response.off("error", onSourceError);
      response.off("aborted", onSourceAborted);
      for (const { target, fn } of stageErrorHandlers) {
        target.off("error", fn);
      }
    }
    if (truncated || tooLarge || !completed) {
      destroyAll();
    }
  }

  const finalBytes = Buffer.concat(chunks, totalBytes);
  if (detectedKind === undefined) {
    const detected = detectBinaryKind(finalBytes, headerMime, headerCharset);
    detectedKind = detected.kind;
    if (detected.kind !== "text") detectedMime = detected.mimeType;
  }
  return {
    bytes: finalBytes,
    kind: detectedKind,
    mimeType: detectedMime || headerMime,
    truncated,
    tooLarge,
  };
}

export interface WebHttpRequestOptions {
  url: string;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs: number;
  signal: AbortSignal;
  allowLocal?: boolean;
  isWebSiteApproved?: (siteKey: string) => boolean;
  binaryMode?: "sniff" | "text_only";
  retryOnBotBlock?: boolean;
  allowNon2xx?: boolean;
  onResponseHeaders?: (status: number, headers: http.IncomingHttpHeaders) => void;
}

export interface WebHttpResponse {
  status: number;
  statusText: string;
  headers: http.IncomingHttpHeaders;
  contentType: string;
  contentDisposition: string;
  cacheControl: string;
  cacheExpiresAt: number;
  contentLength?: number;
  finalUrl: string;
  redirectSites: string[];
  kind: "text" | "image" | "pdf" | "binary";
  mimeType: string;
  text: string;
  charset: string;
  bytes: Buffer;
  truncated: boolean;
  tooLarge: boolean;
}

export class WebHttpError extends Error {
  override readonly name = "WebHttpError";
  constructor(
    message: string,
    readonly status: number,
    readonly headers: http.IncomingHttpHeaders,
    readonly bodyText: string,
  ) {
    super(message);
  }
}

export class WebTransportError extends Error {
  override readonly name = "WebTransportError";
  constructor(
    message: string,
    readonly kind: "timeout" | "dns" | "network" | "read",
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

const TRANSIENT_SOCKET_ERROR_CODES = new Set([
  "EAI_AGAIN",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTDOWN",
  "EHOSTUNREACH",
  "ENETDOWN",
  "ENETRESET",
  "ENETUNREACH",
  "ENOTFOUND",
  "EPIPE",
  "ETIMEDOUT",
  "ERR_STREAM_PREMATURE_CLOSE",
]);

export function isTransientWebError(error: unknown): boolean {
  if (error instanceof WebTransportError) {
    if (error.kind === "timeout" || error.kind === "dns") return true;
    const code = (error.cause as NodeJS.ErrnoException | undefined)?.code;
    // Certificate and TLS protocol failures also arrive as request errors.
    return code !== undefined && TRANSIENT_SOCKET_ERROR_CODES.has(code);
  }
  if (error instanceof WebHttpError) {
    return (
      error.status === 408 ||
      error.status === 429 ||
      (error.status >= 500 && error.status <= 599)
    );
  }
  return false;
}

function isBotChallengeResponse(status: number, headers: http.IncomingHttpHeaders, bodyPreview: string): boolean {
  if (status === 403) {
    if (headerValue(headers, "cf-mitigated").toLowerCase().includes("challenge")) return true;
    if (
      /just a moment|cf-challenge|challenge-platform|attention required|verify you are human|access denied|enable javascript and cookies/iu.test(
        bodyPreview,
      )
    ) {
      return true;
    }
  }
  return false;
}

export function formatHttpErrorMessage(
  status: number,
  statusText: string,
  headers: http.IncomingHttpHeaders,
  contentType: string,
  bodyText: string,
): string {
  const isHtml =
    contentType.toLowerCase().includes("html") ||
    /^\s*(?:<!doctype html|<html\b|<head\b|<body\b)/iu.test(bodyText);
  const cleanDetail = (isHtml ? stripHtmlText(bodyText) : bodyText.trim())
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 350);

  const hints: string[] = [];
  const retryAfter = headerValue(headers, "retry-after").trim();
  if (retryAfter.length > 0 && (status === 429 || status === 503)) {
    hints.push(`Retry-After: ${retryAfter}`);
  }
  if (status === 401) {
    hints.push("authentication or sign-in required");
  } else if (status === 429) {
    hints.push("rate limited by the server");
  } else if (isBotChallengeResponse(status, headers, bodyText.slice(0, 4000))) {
    hints.push("site blocked automated access or presented a bot challenge");
  } else if (status === 403) {
    hints.push("access forbidden by the site");
  }

  const hintSuffix = hints.length > 0 ? ` (${hints.join("; ")})` : "";
  const detailSuffix = cleanDetail.length > 0 ? `: ${cleanDetail}` : "";
  return `Web request failed with HTTP ${status}${statusText ? ` ${statusText}` : ""}${hintSuffix}${detailSuffix}`;
}

export async function resolveRedirectLocation(options: {
  url: string;
  timeoutMs: number;
  signal: AbortSignal;
  allowLocal?: boolean;
  shouldKeepFollowing?: (nextUrl: string) => boolean;
  maxHops?: number;
}): Promise<string | undefined> {
  const { signal, timeoutMs } = options;
  if (signal.aborted) throw abortError();
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combined = AbortSignal.any([signal, timeoutSignal]);
  const allowLocal = options.allowLocal === true;
  const maxHops = options.maxHops ?? 3;
  let currentUrl = options.url;
  let resolvedUrl: string | undefined;

  for (let hop = 0; hop < maxHops; hop++) {
    if (signal.aborted) throw abortError();
    let target: ResolvedWebTarget;
    try {
      target = await resolveSafeWebTarget(currentUrl, allowLocal, signal, timeoutSignal, timeoutMs);
    } catch (error) {
      if (signal.aborted) throw abortError();
      return resolvedUrl;
    }
    const headers: Record<string, string> = {
      Accept: "*/*",
      "User-Agent": BROWSER_USER_AGENT,
    };
    let response: http.IncomingMessage;
    try {
      response = await pinnedHttpRequest(target, "HEAD", headers, undefined, combined);
      if (response.statusCode === 405 || response.statusCode === 501) {
        response.destroy();
        response = await pinnedHttpRequest(target, "GET", headers, undefined, combined);
      }
    } catch {
      if (signal.aborted) throw abortError();
      return resolvedUrl;
    }
    if (signal.aborted) {
      response.destroy();
      throw abortError();
    }
    const status = response.statusCode ?? 0;
    const location = headerValue(response.headers, "location");
    response.destroy();
    const isRedirect =
      status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
    if (!isRedirect || location.length === 0) {
      return resolvedUrl;
    }
    let nextUrl: string;
    try {
      const parsed = new URL(location, target.url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return resolvedUrl;
      nextUrl = parsed.toString();
    } catch {
      return resolvedUrl;
    }
    resolvedUrl = nextUrl;
    if (options.shouldKeepFollowing === undefined || !options.shouldKeepFollowing(nextUrl)) {
      return nextUrl;
    }
    currentUrl = nextUrl;
  }
  return resolvedUrl;
}

function parseNonNegativeIntSeconds(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return undefined;
  const value = Number.parseInt(trimmed, 10);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

function resolveSingleResponseExpiresAt(
  headers: http.IncomingHttpHeaders,
  responseTimeMs: number,
  responseDelayMs = 0,
): number {
  const vary = headerValue(headers, "vary");
  if (vary.length > 0 && vary.split(",").some((token) => token.trim() === "*")) {
    return 0;
  }
  const cacheControl = headerValue(headers, "cache-control");
  const dateRaw = headerValue(headers, "date").trim();
  const dateMs = dateRaw.length > 0 ? Date.parse(dateRaw) : Number.NaN;
  const apparentAgeMs = Number.isFinite(dateMs) ? Math.max(0, responseTimeMs - dateMs) : 0;
  const ageSeconds = parseNonNegativeIntSeconds(headerValue(headers, "age")) ?? 0;
  // RFC 9111 §4.2.3: corrected_age_value = age_value + response_delay; corrected_initial_age = max(apparent_age, corrected_age_value).
  const correctedAgeMs = ageSeconds * 1000 + Math.max(0, responseDelayMs);
  const currentAgeMs = Math.max(apparentAgeMs, correctedAgeMs);

  if (cacheControl.trim().length > 0) {
    const lower = cacheControl.toLowerCase();
    if (/\bno-store\b|\bno-cache\b/u.test(lower)) return 0;
    const maxAgeMatch = /(?:^|[,\s])max-age\s*=\s*"?([^",\s]+)"?/u.exec(lower);
    if (maxAgeMatch?.[1] !== undefined) {
      const seconds = parseNonNegativeIntSeconds(maxAgeMatch[1]);
      if (seconds === undefined || seconds <= 0) return 0;
      const remainingMs = seconds * 1000 - currentAgeMs;
      return remainingMs <= 0 ? 0 : responseTimeMs + Math.min(WEB_CACHE_TTL_MS, remainingMs);
    }
  }
  const expiresRaw = headerValue(headers, "expires").trim();
  if (expiresRaw.length > 0) {
    const expiresMs = Date.parse(expiresRaw);
    if (!Number.isFinite(expiresMs)) return 0;
    // RFC 9111 §4.2.1: freshness lifetime from Expires relative to Date (or response time if Date is absent).
    const freshnessMs = Number.isFinite(dateMs) ? expiresMs - dateMs : expiresMs - responseTimeMs;
    const remainingMs = freshnessMs - currentAgeMs;
    return remainingMs <= 0 ? 0 : responseTimeMs + Math.min(WEB_CACHE_TTL_MS, remainingMs);
  }
  if (cacheControl.trim().length === 0) {
    const pragma = headerValue(headers, "pragma").toLowerCase();
    if (/\bno-cache\b/u.test(pragma)) return 0;
  }
  return responseTimeMs + WEB_CACHE_TTL_MS;
}

export async function executeWebHttpRequest(options: WebHttpRequestOptions): Promise<WebHttpResponse> {
  const deadline = Date.now() + options.timeoutMs;
  const runOnce = async (userAgent: string): Promise<WebHttpResponse> => {
    const { signal } = options;
    if (signal.aborted) throw abortError();
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new WebTransportError(`Web request timed out after ${options.timeoutMs} ms.`, "timeout");
    }
    const timeoutSignal = AbortSignal.timeout(remainingMs);
    const combined = AbortSignal.any([signal, timeoutSignal]);
    const allowLocal = options.allowLocal === true;

    let method: "GET" | "POST" = options.method ?? "GET";
    let body = options.body;
    const baseDefaultHeaders = (): Record<string, string> => ({
      Accept: DEFAULT_ACCEPT_HEADER,
      "Accept-Language": "en-US,en;q=0.9",
      "Accept-Encoding": SUPPORTED_ENCODINGS,
      "User-Agent": userAgent,
    });
    let headers: Record<string, string> = {
      ...baseDefaultHeaders(),
      ...options.headers,
    };
    if (options.headers !== undefined) {
      const hasCallerUa = Object.keys(options.headers).some((k) => k.toLowerCase() === "user-agent");
      if (!hasCallerUa) headers["User-Agent"] = userAgent;
    }

    let target = await resolveSafeWebTarget(options.url, allowLocal, signal, timeoutSignal, options.timeoutMs);
    const initialSite = webFetchSiteKey(target.url);
    const redirectSites: string[] = [initialSite];
    let chainExpiresAt = Date.now() + WEB_CACHE_TTL_MS;
    let response!: http.IncomingMessage;
    let lastResponseTimeMs = Date.now();
    let lastResponseDelayMs = 0;

    for (let redirects = 0; ; redirects++) {
      const requestStartMs = Date.now();
      try {
        response = await pinnedHttpRequest(target, method, headers, body, combined);
      } catch (error) {
        if (signal.aborted) throw abortError();
        if (timeoutSignal.aborted) {
          throw new WebTransportError(`Web request timed out after ${options.timeoutMs} ms.`, "timeout");
        }
        throw new WebTransportError(`Web request failed: ${errorMessage(error)}`, "network", {
          cause: error,
        });
      }
      lastResponseTimeMs = Date.now();
      lastResponseDelayMs = Math.max(0, lastResponseTimeMs - requestStartMs);
      const status = response.statusCode ?? 0;
      const isRedirect =
        status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
      const location = headerValue(response.headers, "location");
      if (!isRedirect || location.length === 0) break;
      chainExpiresAt = Math.min(
        chainExpiresAt,
        resolveSingleResponseExpiresAt(response.headers, lastResponseTimeMs, lastResponseDelayMs),
      );
      response.destroy();
      if (redirects >= MAX_WEB_REDIRECTS) {
        throw new Error(`Web request exceeded ${MAX_WEB_REDIRECTS} redirects.`);
      }
      let nextUrl: string;
      try {
        nextUrl = new URL(location, target.url).toString();
      } catch {
        throw new Error(`Web request redirected to an invalid URL: ${location}`);
      }
      const prevOrigin = target.parsed.origin;
      const nextOrigin = new URL(nextUrl).origin;
      const nextSite = webFetchSiteKey(nextUrl);
      if (options.isWebSiteApproved !== undefined && !options.isWebSiteApproved(nextSite)) {
        throw new Error(
          `Blocked redirect to unapproved website ${nextUrl}. Call web_fetch directly with that URL to request approval.`,
        );
      }
      if (!redirectSites.includes(nextSite)) redirectSites.push(nextSite);

      // Recreate clean default headers whenever the URL origin changes so no caller-supplied credential header can leak.
      if (nextOrigin !== prevOrigin) {
        const recreated = baseDefaultHeaders();
        if ((status === 307 || status === 308) && body !== undefined) {
          for (const [key, value] of Object.entries(headers)) {
            if (key.toLowerCase() === "content-type") {
              recreated["Content-Type"] = value;
              break;
            }
          }
        }
        headers = recreated;
      }
      if (status === 303 || ((status === 301 || status === 302) && method === "POST")) {
        method = "GET";
        body = undefined;
        const nextHeaders: Record<string, string> = {};
        for (const [key, value] of Object.entries(headers)) {
          const lower = key.toLowerCase();
          if (lower !== "content-type" && lower !== "content-length") nextHeaders[key] = value;
        }
        headers = nextHeaders;
      }
      target = await resolveSafeWebTarget(nextUrl, allowLocal, signal, timeoutSignal, options.timeoutMs);
    }

    const contentType = headerValue(response.headers, "content-type");
    const contentDisposition = headerValue(response.headers, "content-disposition");
    const cacheControl = headerValue(response.headers, "cache-control");
    chainExpiresAt = Math.min(
      chainExpiresAt,
      resolveSingleResponseExpiresAt(response.headers, lastResponseTimeMs, lastResponseDelayMs),
    );
    const contentLengthRaw = headerValue(response.headers, "content-length").trim();
    const contentLength = /^\d+$/u.test(contentLengthRaw) ? Number(contentLengthRaw) : undefined;
    const status = response.statusCode ?? 0;
    const statusText = response.statusMessage ?? "";
    if (options.onResponseHeaders !== undefined) {
      try {
        options.onResponseHeaders(status, response.headers);
      } catch (error) {
        if (!response.destroyed) response.destroy();
        throw error;
      }
    }

    let rawResult: Awaited<ReturnType<typeof readIncomingBytes>>;
    try {
      rawResult = await readIncomingBytes(response, combined, {
        maxTextBytes: MAX_WEB_TEXT_BYTES,
        maxBinaryBytes: MAX_WEB_BINARY_BYTES,
        binaryMode: status >= 200 && status < 300 ? (options.binaryMode ?? "sniff") : "text_only",
      });
    } catch (error) {
      if (signal.aborted) throw abortError();
      if (timeoutSignal.aborted) {
        throw new WebTransportError(`Web request timed out after ${options.timeoutMs} ms.`, "timeout");
      }
      throw new WebTransportError(`Could not read web response: ${errorMessage(error)}`, "read", {
        cause: error,
      });
    }

    let text = "";
    let charset = "utf-8";
    let textTruncated = rawResult.truncated;
    if (rawResult.kind === "text") {
      const decoded = decodeWebBytes(rawResult.bytes, contentType);
      charset = decoded.charset;
      if (decoded.text.length > MAX_WEB_RESPONSE_CHARS) {
        text = decoded.text.slice(0, MAX_WEB_RESPONSE_CHARS);
        textTruncated = true;
      } else {
        text = decoded.text;
      }
    }

    if (!options.allowNon2xx && (status < 200 || status >= 300)) {
      const msg = formatHttpErrorMessage(status, statusText, response.headers, contentType, text);
      throw new WebHttpError(msg, status, response.headers, text);
    }

    return {
      status,
      statusText,
      headers: response.headers,
      contentType,
      contentDisposition,
      cacheControl,
      cacheExpiresAt: chainExpiresAt,
      ...(contentLength === undefined ? {} : { contentLength }),
      finalUrl: target.url,
      redirectSites,
      kind: rawResult.kind,
      mimeType: rawResult.mimeType,
      text,
      charset,
      bytes: rawResult.bytes,
      truncated: textTruncated,
      tooLarge: rawResult.tooLarge,
    };
  };

  try {
    return await runOnce(BROWSER_USER_AGENT);
  } catch (error) {
    if (
      options.retryOnBotBlock === true &&
      error instanceof WebHttpError &&
      !options.signal.aborted &&
      Date.now() < deadline &&
      isBotChallengeResponse(error.status, error.headers, error.bodyText.slice(0, 4000))
    ) {
      try {
        return await runOnce(FALLBACK_USER_AGENT);
      } catch (retryError) {
        if (options.signal.aborted) throw abortError();
        if (Date.now() >= deadline || (retryError instanceof Error && /timed out/iu.test(retryError.message))) {
          throw retryError;
        }
        throw error;
      }
    }
    throw error;
  }
}
