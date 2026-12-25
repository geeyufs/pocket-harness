import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import * as net from "node:net";
import * as zlib from "node:zlib";
import { abortError } from "../../abort.js";
import type { ToolContext, ToolResult } from "../../types.js";
import { boundRawOutputText, errorMessage, MAX_MODEL_OUTPUT_CHARS, truncateMiddle } from "../common.js";
import { htmlToMarkdown, htmlToPlainText, parseJsonSearchResults, parseWebFetchArgs, parseWebSearchArgs, parseWebSearchResults, validateWebUrl, webFetchSiteKey } from "./html.js";

const MAX_WEB_RESPONSE_CHARS = 2_000_000;

const MAX_WEB_REDIRECTS = 10;

const DEFAULT_WEB_SEARCH_URL = "https://html.duckduckgo.com/html/?q={query}";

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
  if (a === 0) return true; // 0.0.0.0/8 (unspecified / this network)
  if (a === 10) return true; // 10.0.0.0/8 (private)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (private)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (private)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a >= 224) return true; // 224.0.0.0/4 multicast and 240.0.0.0/4 reserved/broadcast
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
    if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 1) return true; // local-use NAT64
    const first = groups[0]!;
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((first & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
    if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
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
  if (timeoutSignal.aborted) throw new Error(`Web request timed out after ${timeoutMs} ms.`);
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
      reject(new Error(`Web request timed out after ${timeoutMs} ms.`));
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
  const host = rawHost.startsWith("[") && rawHost.endsWith("]")
    ? rawHost.slice(1, -1)
    : rawHost;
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
    if (timeoutSignal.aborted) throw new Error(`Web request timed out after ${timeoutMs} ms.`);
    throw new Error(`Could not resolve host "${host}": ${errorMessage(error)}`);
  }
  if (resolved.length === 0) {
    throw new Error(`Could not resolve host "${host}".`);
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

function pinnedHttpGet(
  target: ResolvedWebTarget,
  accept: string,
  signal: AbortSignal,
): Promise<http.IncomingMessage> {
  const isHttps = target.parsed.protocol === "https:";
  const rawHost = target.parsed.hostname;
  const hostname = rawHost.startsWith("[") && rawHost.endsWith("]")
    ? rawHost.slice(1, -1)
    : rawHost;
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
  const requestOptions: https.RequestOptions = {
    protocol: target.parsed.protocol,
    hostname,
    port: target.parsed.port.length > 0 ? Number(target.parsed.port) : undefined,
    path: `${target.parsed.pathname}${target.parsed.search}`,
    method: "GET",
    headers: {
      Accept: accept,
      "Accept-Encoding": "gzip, deflate, br",
      "User-Agent": "PocketHarness/0.1",
    },
    signal,
    ...(lookup === undefined ? {} : { lookup }),
    ...(isHttps && net.isIP(hostname) === 0 ? { servername: hostname } : {}),
  };
  return new Promise<http.IncomingMessage>((resolve, reject) => {
    const req = isHttps
      ? https.request(requestOptions, (res) => resolve(res))
      : http.request(requestOptions, (res) => resolve(res));
    req.on("error", reject);
    req.end();
  });
}

function headerValue(headers: http.IncomingHttpHeaders, name: string): string {
  const value = headers[name.toLowerCase()];
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.join(", ");
  return "";
}

async function readIncomingBody(
  response: http.IncomingMessage,
  signal: AbortSignal,
): Promise<string> {
  const encoding = headerValue(response.headers, "content-encoding").toLowerCase().trim();
  let stream: NodeJS.ReadableStream = response;
  let decompressor: (NodeJS.ReadWriteStream & { destroy(error?: Error): unknown; destroyed?: boolean }) | undefined;
  if (encoding === "gzip" || encoding === "x-gzip") {
    decompressor = zlib.createGunzip();
    stream = response.pipe(decompressor);
  } else if (encoding === "deflate") {
    decompressor = zlib.createInflate();
    stream = response.pipe(decompressor);
  } else if (encoding === "br") {
    decompressor = zlib.createBrotliDecompress();
    stream = response.pipe(decompressor);
  }

  const destroyDecompressor = (error?: Error): void => {
    if (decompressor !== undefined && decompressor.destroyed !== true) {
      decompressor.destroy(error);
    }
  };
  const onSourceError = (err: unknown): void => {
    destroyDecompressor(err instanceof Error ? err : new Error(String(err)));
  };
  const onSourceAborted = (): void => {
    destroyDecompressor(new Error("Web response aborted."));
  };
  const onAbort = (): void => {
    const reason = signal.reason instanceof Error ? signal.reason : abortError();
    response.destroy(reason);
    destroyDecompressor(reason);
  };
  if (decompressor !== undefined) {
    response.on("error", onSourceError);
    response.on("aborted", onSourceAborted);
  }
  signal.addEventListener("abort", onAbort, { once: true });

  const decoder = new TextDecoder();
  const parts: string[] = [];
  let total = 0;
  let truncated = false;
  let completed = false;
  try {
    if (signal.aborted) onAbort();
    for await (const chunk of stream) {
      const bytes = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
      const text = decoder.decode(bytes, { stream: true });
      if (text.length === 0) continue;
      const remaining = MAX_WEB_RESPONSE_CHARS - total;
      if (text.length > remaining) {
        if (remaining > 0) parts.push(text.slice(0, remaining));
        total = MAX_WEB_RESPONSE_CHARS;
        truncated = true;
        break;
      }
      parts.push(text);
      total += text.length;
    }
    if (!truncated) {
      const tail = decoder.decode();
      if (tail.length > 0) {
        const remaining = MAX_WEB_RESPONSE_CHARS - total;
        if (tail.length > remaining) {
          if (remaining > 0) parts.push(tail.slice(0, remaining));
          truncated = true;
        } else {
          parts.push(tail);
        }
      }
    }
    completed = true;
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (decompressor !== undefined) {
      response.off("error", onSourceError);
      response.off("aborted", onSourceAborted);
    }
    if (truncated || !completed) {
      response.destroy();
      destroyDecompressor();
    }
  }
  const bodyText = parts.join("");
  return truncated
    ? `${bodyText}\n... (response truncated at ${MAX_WEB_RESPONSE_CHARS} chars)`
    : bodyText;
}

async function fetchWebResource(
  url: string,
  timeoutMs: number,
  signal: AbortSignal,
  accept: string,
  allowLocal = false,
  isWebSiteApproved?: (siteKey: string) => boolean,
): Promise<{ status: number; contentType: string; finalUrl: string; text: string }> {
  if (signal.aborted) throw abortError();
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combined = AbortSignal.any([signal, timeoutSignal]);
  let target = await resolveSafeWebTarget(url, allowLocal, signal, timeoutSignal, timeoutMs);
  let response!: http.IncomingMessage;
  for (let redirects = 0; ; redirects++) {
    try {
      response = await pinnedHttpGet(target, accept, combined);
    } catch (error) {
      if (signal.aborted) throw abortError();
      if (timeoutSignal.aborted) throw new Error(`Web request timed out after ${timeoutMs} ms.`);
      throw new Error(`Web request failed: ${errorMessage(error)}`);
    }
    const status = response.statusCode ?? 0;
    const isRedirect =
      status === 301 ||
      status === 302 ||
      status === 303 ||
      status === 307 ||
      status === 308;
    const location = headerValue(response.headers, "location");
    if (!isRedirect || location.length === 0) break;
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
    if (isWebSiteApproved !== undefined) {
      const nextSite = webFetchSiteKey(nextUrl);
      if (!isWebSiteApproved(nextSite)) {
        throw new Error(
          `Blocked redirect to unapproved website ${nextUrl}. Call web_fetch directly with that URL to request approval.`,
        );
      }
    }
    target = await resolveSafeWebTarget(nextUrl, allowLocal, signal, timeoutSignal, timeoutMs);
  }
  const contentType = headerValue(response.headers, "content-type");
  const status = response.statusCode ?? 0;
  const statusText = response.statusMessage ?? "";
  let bodyText: string;
  try {
    bodyText = await readIncomingBody(response, combined);
  } catch (error) {
    if (signal.aborted) throw abortError();
    if (timeoutSignal.aborted) throw new Error(`Web request timed out after ${timeoutMs} ms.`);
    throw new Error(`Could not read web response: ${errorMessage(error)}`);
  }
  if (status < 200 || status >= 300) {
    const detail = bodyText.trim().slice(0, 500);
    throw new Error(
      `Web request failed with HTTP ${status} ${statusText}${detail.length > 0 ? `: ${detail}` : ""}`,
    );
  }
  return { status, contentType, finalUrl: target.url, text: bodyText };
}

export async function toolWebFetch(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
  const input = parseWebFetchArgs(args);
  const format = input.format ?? "markdown";
  const timeoutMs = input.timeoutMs ?? 30_000;
  const response = await fetchWebResource(
    input.url,
    timeoutMs,
    context.signal,
    "text/markdown, text/html, text/plain, application/xhtml+xml;q=0.9, */*;q=0.5",
    context.config.allowLocalWebRequests === true,
    context.isWebSiteApproved,
  );
  const isHtml =
    response.contentType.toLowerCase().includes("html") ||
    /^\s*(?:<!doctype html|<html\b|<body\b|<div\b)/iu.test(response.text);
  let content: string;
  if (format === "html") content = response.text;
  else if (format === "text") content = isHtml ? htmlToPlainText(response.text) : response.text;
  else content = isHtml ? htmlToMarkdown(response.text) : response.text;
  if (content.trim().length === 0) content = "(empty response)";
  const output = truncateMiddle(
    `URL: ${response.finalUrl}\nStatus: ${response.status}\nContent-Type: ${response.contentType || "(none)"}\nFormat: ${format}\n\n${content}`,
    MAX_MODEL_OUTPUT_CHARS,
  );
  return {
    output,
    isError: false,
    rawOutput: {
      url: response.finalUrl,
      status: response.status,
      contentType: response.contentType,
      format,
      length: content.length,
      output: boundRawOutputText(output),
    },
  };
}

export async function toolWebSearch(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
  const input = parseWebSearchArgs(args);
  const limit = input.limit ?? 5;
  const configured = (context.config.webSearchUrl ?? DEFAULT_WEB_SEARCH_URL).trim() || DEFAULT_WEB_SEARCH_URL;
  const encoded = encodeURIComponent(input.query);
  let searchUrl: string;
  if (configured.includes("{query}")) {
    searchUrl = configured.replaceAll("{query}", encoded);
  } else {
    const separator = configured.includes("?") ? "&" : "?";
    searchUrl = `${configured}${separator}q=${encoded}`;
  }
  validateWebUrl(searchUrl);
  const response = await fetchWebResource(
    searchUrl,
    30_000,
    context.signal,
    "text/html, application/xhtml+xml, application/json;q=0.9",
    context.config.allowLocalWebRequests === true,
  );
  const contentType = response.contentType.toLowerCase();
  const looksJson =
    contentType.includes("json") ||
    /^\s*[[{]/u.test(response.text);
  const results = (
    looksJson
      ? parseJsonSearchResults(response.text, response.finalUrl, limit)
      : parseWebSearchResults(response.text, response.finalUrl, limit)
  ).slice(0, limit);
  if (results.length === 0) {
    const output = `No web results for "${input.query}".`;
    return {
      output,
      isError: false,
      rawOutput: {
        query: input.query,
        results: [],
        action: { type: "search", query: input.query, sources: [] },
      },
    };
  }
  const lines = results.map(
    (result, index) =>
      `${index + 1}. ${result.title}\n${result.url}${result.snippet.length > 0 ? `\n${result.snippet}` : ""}`,
  );
  const output = truncateMiddle(lines.join("\n\n"), MAX_MODEL_OUTPUT_CHARS);
  return {
    output,
    isError: false,
    rawOutput: {
      query: input.query,
      results,
      action: {
        type: "search",
        query: input.query,
        sources: results.map((result) => ({ url: result.url })),
      },
      output: boundRawOutputText(output),
    },
  };
}
