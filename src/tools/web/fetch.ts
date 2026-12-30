import * as path from "node:path";
import { compressImageBufferAsync } from "../../imageCompress.js";
import { isProviderNativeImageMime } from "../../imageDecoders.js";
import type { ToolContext, ToolResult } from "../../types.js";
import { boundRawOutputText, errorMessage, MAX_MODEL_OUTPUT_CHARS, MAX_READ_IMAGE_BYTES } from "../common.js";
import { deleteCachedWebPage, getCachedWebPage, setCachedWebPage, WEB_CACHE_TTL_MS, type CachedWebPage } from "./cache.js";
import {
  detectJsRequiredPage,
  extractHtmlTitle,
  htmlToMarkdown,
  htmlToPlainText,
  parseWebFetchArgs,
} from "./html.js";
import { executeWebHttpRequest, parseContentType, WebHttpError } from "./http.js";

const DEFAULT_FETCH_PAGE_CHARS = 44_000;
const SEARCH_CONTEXT_BEFORE = 140;
const SEARCH_CONTEXT_AFTER = 260;
const MAX_SEARCH_WINDOWS = 12;

function extractFilename(contentDisposition: string, url: string, fallback: string): string {
  const starMatch = /filename\*\s*=\s*(?:utf-8''|UTF-8'')?([^;\r\n]+)/iu.exec(contentDisposition);
  if (starMatch?.[1]) {
    try {
      const decoded = decodeURIComponent(starMatch[1].trim().replace(/^["']|["']$/gu, ""));
      const base = path.basename(decoded);
      if (base.length > 0 && base !== "." && base !== "..") return base;
    } catch {
      // Ignore malformed filename*
    }
  }
  const plainMatch = /filename\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\r\n]+))/iu.exec(contentDisposition);
  const rawName = plainMatch?.[1] ?? plainMatch?.[2] ?? plainMatch?.[3];
  if (rawName !== undefined) {
    const base = path.basename(rawName.trim());
    if (base.length > 0 && base !== "." && base !== "..") return base;
  }
  try {
    const pathname = new URL(url).pathname;
    const base = path.basename(decodeURIComponent(pathname));
    if (base.length > 0 && base !== "/" && base !== "." && base !== "..") return base;
  } catch {
    // Ignore invalid URL pathname
  }
  return fallback;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function maybePrettyPrintJson(text: string, contentType: string): string {
  const { mimeType } = parseContentType(contentType);
  const looksJson = mimeType === "application/json" || mimeType.endsWith("+json");
  if (!looksJson || text.length > 500_000) return text;
  try {
    const parsed: unknown = JSON.parse(text);
    return JSON.stringify(parsed, null, 2);
  } catch {
    return text;
  }
}

function snapSliceEnd(content: string, start: number, maxEnd: number): number {
  if (maxEnd >= content.length) return content.length;
  let end = maxEnd;
  const lastCode = content.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  // Prefer snapping back to a newline inside the final 15% without ever exceeding maxEnd.
  const floor = start + Math.floor((end - start) * 0.85);
  const nl = content.lastIndexOf("\n", end - 1);
  if (nl > floor && nl + 1 <= maxEnd) return nl + 1;
  return end;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function extractMarkdownHeadings(content: string): Array<{ offset: number; title: string }> {
  const headings: Array<{ offset: number; title: string }> = [];
  const headingRe = /^#{1,6}[ \t]+(.+?)[ \t]*$/gmu;
  let match: RegExpExecArray | null;
  while ((match = headingRe.exec(content)) !== null) {
    const title = match[1]!.replace(/\s*\[#\]\([^)]*\)\s*$/u, "").trim();
    if (title.length > 0) {
      headings.push({ offset: match.index, title: title.slice(0, 80) });
    }
  }
  return headings;
}

function nearestHeadingBefore(
  headings: readonly { offset: number; title: string }[],
  position: number,
): string | undefined {
  let lo = 0;
  let hi = headings.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (headings[mid]!.offset <= position) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best >= 0 ? headings[best]!.title : undefined;
}

function searchWithinContent(
  content: string,
  query: string,
  maxChars: number,
  startOffset = 0,
): { text: string; matchCount: number; shownWindows: number; nextOffset?: number } {
  if (startOffset >= content.length) {
    return {
      text: `Offset ${startOffset} is past the end of this page (${content.length} chars total).`,
      matchCount: 0,
      shownWindows: 0,
    };
  }
  // Match directly against the original string so Unicode case folding (e.g. "İ") never shifts offsets.
  const pattern = new RegExp(escapeRegExp(query), "giu");
  pattern.lastIndex = startOffset;
  const matches: Array<{ start: number; end: number }> = [];
  let nextUnprocessedOffset: number | undefined;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(content)) !== null) {
    if (matches.length >= 500) {
      nextUnprocessedOffset = match.index;
      break;
    }
    const len = match[0].length;
    matches.push({ start: match.index, end: match.index + len });
    if (len === 0) pattern.lastIndex += 1;
  }
  const hasMoreMatches = nextUnprocessedOffset !== undefined;
  const displayQuery = query.length > 80 ? `${query.slice(0, 77)}...` : query;
  if (matches.length === 0) {
    const scopeNote = startOffset > 0 ? ` from offset ${startOffset}` : "";
    return {
      text: `No matches for "${displayQuery}"${scopeNote} in this page (${content.length} chars total).`,
      matchCount: 0,
      shownWindows: 0,
    };
  }

  const headings = extractMarkdownHeadings(content);
  // Keep merged windows compact and disjoint so nearby hits in one paragraph merge cleanly without overlapping or repeating excerpts.
  const maxMergedWindowChars = Math.max(80, Math.min(360, Math.floor((maxChars - 180) / 5)));
  const contextBefore = Math.min(SEARCH_CONTEXT_BEFORE, Math.floor(maxMergedWindowChars / 3));
  const contextAfter = Math.min(SEARCH_CONTEXT_AFTER, Math.floor(maxMergedWindowChars / 2));

  // Merge nearby matches into compact, non-overlapping windows.
  const windows: Array<{
    start: number;
    end: number;
    firstMatchStart: number;
    firstMatchEnd: number;
    hits: Array<{ start: number; end: number }>;
    heading?: string;
  }> = [];
  for (const hit of matches) {
    const matchLen = hit.end - hit.start;
    const prev = windows.at(-1);
    const minStart = prev !== undefined ? Math.max(startOffset, prev.end) : startOffset;
    if (
      prev !== undefined &&
      hit.start <= prev.end + 60 &&
      hit.end <= prev.start + maxMergedWindowChars
    ) {
      prev.end = Math.min(
        content.length,
        Math.max(prev.end, Math.min(hit.end + contextAfter, prev.start + maxMergedWindowChars)),
      );
      prev.hits.push(hit);
    } else {
      let winStart = Math.max(minStart, hit.start - contextBefore);
      let winEnd = Math.min(content.length, Math.max(hit.end, hit.end + contextAfter));
      if (winEnd - winStart > maxMergedWindowChars) {
        const lead = Math.max(0, Math.floor((maxMergedWindowChars - matchLen) / 3));
        winStart = Math.max(minStart, hit.start - lead);
        winEnd = Math.min(content.length, Math.max(hit.end, winStart + maxMergedWindowChars));
      }
      const heading = nearestHeadingBefore(headings, hit.start);
      windows.push({
        start: winStart,
        end: winEnd,
        firstMatchStart: hit.start,
        firstMatchEnd: hit.end,
        hits: [hit],
        ...(heading === undefined ? {} : { heading }),
      });
    }
  }

  const countLabel = hasMoreMatches ? `${matches.length}+` : `${matches.length}`;
  const fromNote = startOffset > 0 ? ` from offset ${startOffset}` : "";
  const header = `Found ${countLabel} match${matches.length === 1 && !hasMoreMatches ? "" : "es"} for "${displayQuery}"${fromNote} across ${windows.length}${hasMoreMatches ? "+" : ""} section${windows.length === 1 && !hasMoreMatches ? "" : "s"} (page length: ${content.length} chars):`;
  const parts: string[] = [header];
  let used = header.length;
  let shownWindows = 0;

  const firstMatchLen = matches[0]!.end - matches[0]!.start;
  const mayNeedMap =
    windows.length > 1 || (windows.length === 1 && windows[0]!.hits.length > 1) || hasMoreMatches;
  const mapReserve = !mayNeedMap
    ? 0
    : Math.min(
        Math.floor(maxChars * 0.35),
        Math.max(120, Math.min(Math.max(1, windows.length - 1), 10) * 65 + 70),
      );
  const excerptBudget = Math.max(120, maxChars - used - mapReserve);
  const fairPerWindowCap =
    windows.length <= 1
      ? excerptBudget
      : Math.max(
          Math.min(firstMatchLen + 120, excerptBudget),
          Math.min(700, Math.floor(excerptBudget / Math.min(windows.length, 4))),
        );

  interface OmittedSection {
    offset: number;
    hits: number;
    heading?: string;
  }
  const omittedSections: OmittedSection[] = [];

  const maxHeadingChars = Math.min(48, Math.max(16, Math.floor(maxChars / 15)));
  const formatHeading = (title: string): string =>
    title.length > maxHeadingChars ? `${title.slice(0, maxHeadingChars - 3)}...` : title;

  let lastRenderedEnd = startOffset;
  const maxShownWindows = Math.min(windows.length, MAX_SEARCH_WINDOWS);
  for (let wi = 0; wi < maxShownWindows; wi++) {
    const win = windows[wi]!;
    const nextWin = windows[wi + 1];
    const matchLen = win.firstMatchEnd - win.firstMatchStart;
    const headingTag = win.heading !== undefined ? `, under "${formatHeading(win.heading)}"` : "";
    const worstLabelLen = `--- [chars ${content.length}-${content.length}, ${win.hits.length} matches, clipped${headingTag}] ---\n`.length;
    const needsMapReserve =
      shownWindows < windows.length - 1 ||
      omittedSections.length > 0 ||
      hasMoreMatches ||
      win.hits.length > 1;
    const remainingForExcerpts = maxChars - used - 2 - (needsMapReserve ? mapReserve : 0);
    if (shownWindows > 0 && remainingForExcerpts < worstLabelLen + Math.min(80, matchLen + 24)) {
      break;
    }

    const minExcerptStart = Math.max(startOffset, lastRenderedEnd);
    let s = Math.max(minExcerptStart, win.start);
    if (s > minExcerptStart) {
      const prevNl = content.lastIndexOf("\n", s);
      if (prevNl >= Math.max(minExcerptStart, s - 60)) s = prevNl + 1;
    }
    const maxExcerptEnd = nextWin !== undefined ? Math.min(content.length, nextWin.firstMatchStart) : content.length;
    let e = Math.min(maxExcerptEnd, win.end);
    if (e < maxExcerptEnd) {
      const nextNl = content.indexOf("\n", e);
      if (nextNl >= 0 && nextNl <= Math.min(maxExcerptEnd, e + 60)) e = nextNl;
    }

    const hardAvail = Math.max(24, remainingForExcerpts - worstLabelLen - 6);
    const availableForExcerpt =
      shownWindows === 0 && windows.length > 1
        ? Math.min(hardAvail, Math.max(fairPerWindowCap, matchLen + 40))
        : Math.min(hardAvail, fairPerWindowCap);

    if (e - s > availableForExcerpt) {
      if (matchLen >= availableForExcerpt) {
        s = Math.max(minExcerptStart, win.firstMatchStart);
        e = Math.min(maxExcerptEnd, s + availableForExcerpt);
      } else {
        const leadBudget = Math.floor((availableForExcerpt - matchLen) / 3);
        s = Math.max(minExcerptStart, win.start, win.firstMatchStart - leadBudget);
        e = Math.min(maxExcerptEnd, s + availableForExcerpt);
        if (e < win.firstMatchEnd) {
          e = Math.min(maxExcerptEnd, win.firstMatchEnd);
          s = Math.max(minExcerptStart, e - availableForExcerpt);
        }
      }
    }

    let actualStart = s;
    let actualEnd = e;
    while (actualStart < actualEnd && /\s/u.test(content[actualStart]!)) actualStart += 1;
    while (actualEnd > actualStart && /\s/u.test(content[actualEnd - 1]!)) actualEnd -= 1;

    // Count only matches fully visible inside the trimmed excerpt (always counting the window's first match so pagination always advances).
    const visibleHits = win.hits.filter(
      (h, idx) => idx === 0 || (h.start >= actualStart && h.end <= actualEnd),
    );
    const visibleCount = visibleHits.length;
    const droppedHits = win.hits.filter((h, idx) => idx > 0 && h.end > actualEnd);

    const excerpt = content.slice(actualStart, actualEnd);
    const prefix = actualStart > 0 ? "..." : "";
    const suffix = actualEnd < content.length ? "..." : "";
    const matchClipped = actualEnd < win.firstMatchEnd;
    const clippedNote = matchClipped ? ", clipped" : "";
    const label = `--- [chars ${actualStart}-${actualEnd}, ${visibleCount} match${visibleCount === 1 ? "" : "es"}${clippedNote}${headingTag}] ---\n`;
    const block = `${label}${prefix}${excerpt}${suffix}`;
    const effectiveReserve =
      shownWindows < windows.length - 1 ||
      omittedSections.length > 0 ||
      droppedHits.length > 0 ||
      hasMoreMatches
        ? mapReserve
        : 0;
    if (shownWindows > 0 && used + 2 + block.length > maxChars - effectiveReserve) break;
    parts.push(block);
    used += 2 + block.length;
    shownWindows += 1;
    lastRenderedEnd = Math.max(lastRenderedEnd, actualEnd);

    if (droppedHits.length > 0) {
      const firstDropped = droppedHits[0]!;
      const droppedHeading = nearestHeadingBefore(headings, firstDropped.start);
      omittedSections.push({
        offset: firstDropped.start,
        hits: droppedHits.length,
        ...(droppedHeading === undefined ? {} : { heading: droppedHeading }),
      });
    }
  }

  for (const win of windows.slice(shownWindows)) {
    // Use the exact match offset (not leading context) so continuation always strictly advances past startOffset.
    omittedSections.push({
      offset: win.firstMatchStart,
      hits: win.hits.length,
      ...(win.heading === undefined ? {} : { heading: win.heading }),
    });
  }

  const nextContinuationOffset =
    omittedSections.length > 0
      ? omittedSections[0]!.offset
      : nextUnprocessedOffset;

  const appendContinuationNote = (note: string): void => {
    if (used + 2 + note.length <= maxChars) {
      parts.push(note);
      used += 2 + note.length;
      return;
    }
    // Trim the last excerpt slightly if needed so the continuation offset is always visible in text output.
    if (parts.length > 1) {
      const last = parts[parts.length - 1]!;
      const nl = last.indexOf("\n");
      const overflow = used + 2 + note.length - maxChars;
      if (nl >= 0 && last.length - nl - 1 - overflow >= 24) {
        const trimmed = `${last.slice(0, last.length - overflow - 3)}...`;
        used -= last.length - trimmed.length;
        parts[parts.length - 1] = trimmed;
        parts.push(note);
        used += 2 + note.length;
        return;
      }
    }
    if (parts.length === 1 && parts[0]!.length + 2 + note.length <= maxChars) {
      parts.push(note);
      used += 2 + note.length;
    }
  };

  if (omittedSections.length > 0) {
    const mapHeading = `More matching sections (${omittedSections.length}${hasMoreMatches ? "+" : ""} omitted — call web_fetch with offset):`;
    const mapLines: string[] = [mapHeading];
    let mapLen = mapHeading.length;
    let listed = 0;
    for (const sec of omittedSections) {
      const baseLine = `- offset ${sec.offset} (${sec.hits} match${sec.hits === 1 ? "" : "es"})`;
      const fullLine = sec.heading !== undefined ? `${baseLine} — ${formatHeading(sec.heading)}` : baseLine;
      const reserveTail = listed < omittedSections.length - 1 || hasMoreMatches ? 36 : 0;
      const chosenLine =
        used + 2 + mapLen + 1 + fullLine.length <= maxChars - reserveTail
          ? fullLine
          : used + 2 + mapLen + 1 + baseLine.length <= maxChars - reserveTail
            ? baseLine
            : undefined;
      if (chosenLine === undefined) break;
      mapLines.push(chosenLine);
      mapLen += 1 + chosenLine.length;
      listed += 1;
    }
    if (listed > 0 && (listed < omittedSections.length || hasMoreMatches)) {
      const extraCount = omittedSections.length - listed;
      const extraLine =
        extraCount > 0
          ? `- ...and ${extraCount}${hasMoreMatches ? "+" : ""} more section${extraCount === 1 && !hasMoreMatches ? "" : "s"}${nextUnprocessedOffset !== undefined ? ` (additional matches continue at offset ${nextUnprocessedOffset})` : ""}`
          : `- additional matches continue at offset ${nextUnprocessedOffset}`;
      if (used + 2 + mapLen + 1 + extraLine.length <= maxChars) {
        mapLines.push(extraLine);
        mapLen += 1 + extraLine.length;
      }
    }
    if (listed > 0 && used + 2 + mapLen <= maxChars) {
      parts.push(mapLines.join("\n"));
    } else {
      const shortNote = `(${omittedSections.length}${hasMoreMatches ? "+" : ""} more matching sections; next offset: ${omittedSections[0]!.offset})`;
      appendContinuationNote(shortNote);
    }
  } else if (nextUnprocessedOffset !== undefined) {
    const capNote = `(More than ${matches.length} matches found; call web_fetch with search and offset: ${nextUnprocessedOffset} to continue.)`;
    appendContinuationNote(capNote);
  }

  const combined = parts.join("\n\n");
  return {
    text: combined.length <= maxChars ? combined : combined.slice(0, maxChars),
    matchCount: matches.length,
    shownWindows,
    ...(nextContinuationOffset === undefined ? {} : { nextOffset: nextContinuationOffset }),
  };
}

export async function toolWebFetch(
  args: Record<string, unknown>,
  context: ToolContext,
): Promise<ToolResult> {
  const input = parseWebFetchArgs(args);
  const format = input.format ?? "markdown";
  const timeoutMs = input.timeoutMs ?? 30_000;
  const allowLocal = context.config.allowLocalWebRequests === true;
  const fullPage = input.fullPage === true;
  const offset = input.offset ?? 0;

  let page: CachedWebPage | undefined;
  let fromCache = false;

  if (input.noCache !== true) {
    page = getCachedWebPage(input.url, allowLocal, context.isWebSiteApproved);
    if (page !== undefined) fromCache = true;
  }

  if (page === undefined) {
    const response = await executeWebHttpRequest({
      url: input.url,
      method: "GET",
      timeoutMs,
      signal: context.signal,
      allowLocal,
      isWebSiteApproved: context.isWebSiteApproved,
      binaryMode: "sniff",
      retryOnBotBlock: true,
    });
    const entry: Omit<CachedWebPage, "fetchedAt" | "expiresAt" | "sizeBytes"> = {
      url: input.url,
      finalUrl: response.finalUrl,
      status: response.status,
      contentType: response.contentType,
      contentDisposition: response.contentDisposition,
      ...(response.contentLength === undefined ? {} : { contentLength: response.contentLength }),
      charset: response.charset,
      redirectSites: response.redirectSites,
      kind: response.kind,
      mimeType: response.mimeType,
      text: response.text,
      bytes: response.bytes,
      truncated: response.truncated,
      tooLarge: response.tooLarge,
    };
    const nowMs = Date.now();
    const ttlMs = response.cacheExpiresAt > nowMs ? response.cacheExpiresAt - nowMs : 0;
    if (ttlMs > 0) {
      setCachedWebPage(input.url, allowLocal, entry, ttlMs);
    } else {
      deleteCachedWebPage(input.url, allowLocal);
    }
    page = { ...entry, fetchedAt: nowMs, expiresAt: nowMs + ttlMs, sizeBytes: 0 };
  }

  const maxLimitMb = Math.round(MAX_READ_IMAGE_BYTES / (1024 * 1024));

  // Image handling
  if (page.kind === "image") {
    if (page.tooLarge) {
      throw new Error(
        `Fetched image (${page.mimeType}) exceeds the ${maxLimitMb} MB limit${page.contentLength !== undefined ? ` (${formatByteSize(page.contentLength)})` : ""}. Use the shell tool (for example with ffmpeg, python/Pillow, or ImageMagick) to download and resize or convert it to a smaller JPEG first.`,
      );
    }
    if (context.supportsImages === false) {
      throw new Error(
        `URL returned an image (${page.mimeType}, ${formatByteSize(page.bytes.byteLength)}). The current model does not support image input.`,
      );
    }
    const compressed = await compressImageBufferAsync(page.bytes, page.mimeType, {
      signal: context.signal,
    });
    if (compressed.exceedsResolutionLimit) {
      throw new Error(
        `Fetched image (${page.mimeType}) exceeds supported resolution limits for automatic resizing. Use the shell tool to download and crop or resize it before viewing.`,
      );
    }
    if (!compressed.converted && !isProviderNativeImageMime(compressed.mimeType)) {
      throw new Error(
        `Fetched image (${page.mimeType}) could not be decoded or converted to a model-supported format. Use the shell tool (for example with ffmpeg, python/Pillow, or ImageMagick) to download and convert it to PNG or JPEG first.`,
      );
    }
    if (compressed.rawBytes > MAX_READ_IMAGE_BYTES) {
      throw new Error(
        `Fetched image (${compressed.mimeType}) remains larger than the ${maxLimitMb} MB limit after compression (${formatByteSize(compressed.rawBytes)}).`,
      );
    }
    const sizeLine = compressed.converted
      ? `Size: ${formatByteSize(compressed.rawBytes)} (${compressed.rawBytes} bytes; original ${page.mimeType}, ${formatByteSize(page.bytes.byteLength)})`
      : `Size: ${formatByteSize(page.bytes.byteLength)} (${page.bytes.byteLength} bytes)`;
    const noteSuffix = compressed.note === undefined ? "" : ` ${compressed.note}`;
    const output = `URL: ${page.finalUrl}\nStatus: ${page.status}${fromCache ? " (cached)" : ""}\nContent-Type: ${compressed.mimeType}\n${sizeLine}\n\nFetched image (${compressed.mimeType}).${noteSuffix}`;
    return {
      output,
      isError: false,
      images: [{ mimeType: compressed.mimeType, data: compressed.data }],
      acpContent: [
        { type: "content", content: { type: "text", text: output } },
        { type: "content", content: { type: "image", mimeType: compressed.mimeType, data: compressed.data } },
      ],
      rawOutput: {
        url: page.finalUrl,
        status: page.status,
        contentType: compressed.mimeType,
        bytes: compressed.rawBytes,
        cached: fromCache,
        output: boundRawOutputText(output),
      },
    };
  }

  // PDF handling
  if (page.kind === "pdf") {
    if (page.tooLarge) {
      throw new Error(
        `Fetched PDF exceeds the ${maxLimitMb} MB limit${page.contentLength !== undefined ? ` (${formatByteSize(page.contentLength)})` : ""}.`,
      );
    }
    if (context.supportsPdf === false) {
      throw new Error(
        `URL returned a PDF (${formatByteSize(page.bytes.byteLength)}). The current model does not support PDF input.`,
      );
    }
    const filename = extractFilename(page.contentDisposition, page.finalUrl, "document.pdf");
    const data = page.bytes.toString("base64");
    const output = `URL: ${page.finalUrl}\nStatus: ${page.status}${fromCache ? " (cached)" : ""}\nContent-Type: application/pdf\nFilename: ${filename}\nSize: ${formatByteSize(page.bytes.byteLength)} (${page.bytes.byteLength} bytes)\n\nFetched PDF document (${filename}).`;
    return {
      output,
      isError: false,
      file: {
        type: "file",
        mimeType: "application/pdf",
        filename,
        uri: page.finalUrl,
        data,
      },
      rawOutput: {
        url: page.finalUrl,
        status: page.status,
        contentType: "application/pdf",
        filename,
        bytes: page.bytes.byteLength,
        cached: fromCache,
        output: boundRawOutputText(output),
      },
    };
  }

  // Unsupported binary file download
  if (page.kind === "binary") {
    const filename = extractFilename(page.contentDisposition, page.finalUrl, "");
    const sizeText =
      page.contentLength !== undefined
        ? `${formatByteSize(page.contentLength)} (${page.contentLength} bytes)`
        : "unknown";
    const lines = [
      `URL: ${page.finalUrl}`,
      `Status: ${page.status}${fromCache ? " (cached)" : ""}`,
      `Content-Type: ${page.mimeType || page.contentType || "application/octet-stream"}`,
      ...(filename.length > 0 ? [`Filename: ${filename}`] : []),
      `Size: ${sizeText}`,
      "",
      "Binary file download cannot be displayed as text.",
    ];
    const output = lines.join("\n");
    return {
      output,
      isError: false,
      rawOutput: {
        url: page.finalUrl,
        status: page.status,
        contentType: page.mimeType || page.contentType,
        ...(filename.length > 0 ? { filename } : {}),
        ...(page.contentLength === undefined ? {} : { bytes: page.contentLength }),
        binary: true,
        cached: fromCache,
        output: boundRawOutputText(output),
      },
    };
  }

  // Text / HTML / JSON content
  const isHtml =
    page.contentType.toLowerCase().includes("html") ||
    /^\s*(?:<!doctype html|<html\b|<head\b|<body\b|<div\b|<main\b|<article\b)/iu.test(page.text);
  const title = isHtml ? extractHtmlTitle(page.text) : undefined;

  let content: string;
  if (format === "html") {
    content = page.text;
  } else if (format === "text") {
    content = isHtml
      ? htmlToPlainText(page.text, { baseUrl: page.finalUrl, fullPage })
      : maybePrettyPrintJson(page.text, page.contentType);
  } else {
    content = isHtml
      ? htmlToMarkdown(page.text, { baseUrl: page.finalUrl, fullPage })
      : maybePrettyPrintJson(page.text, page.contentType);
  }

  const jsNote = isHtml && format !== "html" ? detectJsRequiredPage(page.text, content) : undefined;
  if (content.trim().length === 0) content = "(empty response)";
  if (jsNote !== undefined) {
    content = `${content}\n\n${jsNote}`;
  }
  if (page.truncated) {
    content = `${content}\n\n[Note: Raw server response exceeded the download size cap and was truncated before conversion.]`;
  }

  const headerLines = [
    ...(title !== undefined ? [`Title: ${title}`] : []),
    `URL: ${page.finalUrl}`,
    `Status: ${page.status}${fromCache ? " (cached)" : ""}`,
    `Content-Type: ${page.contentType || "(none)"}`,
    `Format: ${format}${isHtml && format !== "html" && fullPage ? " (full page)" : ""}`,
  ];
  const headerPrefix = `${headerLines.join("\n")}\n\n`;
  const maxBodyBudget = Math.min(
    input.maxChars ?? DEFAULT_FETCH_PAGE_CHARS,
    Math.max(1000, MAX_MODEL_OUTPUT_CHARS - headerPrefix.length - 400),
  );

  let renderedBody: string;
  let returnedEnd = content.length;
  let hasMore = false;

  if (input.search !== undefined) {
    const searchRes = searchWithinContent(content, input.search, maxBodyBudget, offset);
    renderedBody = searchRes.text;
    if (searchRes.nextOffset !== undefined) {
      returnedEnd = searchRes.nextOffset;
      hasMore = true;
    }
  } else if (offset >= content.length) {
    renderedBody = `Offset ${offset} is past the end of this page (${content.length} chars total).`;
  } else if (offset === 0 && content.length <= maxBodyBudget) {
    renderedBody = content;
  } else {
    returnedEnd = snapSliceEnd(content, offset, Math.min(content.length, offset + maxBodyBudget));
    hasMore = returnedEnd < content.length;
    const chunk = content.slice(offset, returnedEnd);
    const pct = Math.min(100, Math.round((returnedEnd / Math.max(1, content.length)) * 100));
    const navHint = hasMore
      ? ` Call web_fetch again with offset: ${returnedEnd} to continue, or pass search: "..." to jump to a section.`
      : "";
    renderedBody = `${chunk}\n\n[Showing chars ${offset}-${returnedEnd} of ${content.length} (${pct}%).${navHint}]`;
  }

  const output = `${headerPrefix}${renderedBody}`;
  return {
    output,
    isError: false,
    rawOutput: {
      url: page.finalUrl,
      ...(title === undefined ? {} : { title }),
      status: page.status,
      contentType: page.contentType,
      format,
      length: content.length,
      offset,
      endOffset: returnedEnd,
      hasMore,
      cached: fromCache,
      output: boundRawOutputText(output),
    },
  };
}

export type FetchInstructionUrlResult =
  | { kind: "ok"; text: string }
  | { kind: "missing" }
  | { kind: "oversized" }
  | { kind: "error"; message: string };

export async function fetchInstructionUrl(
  url: string,
  options: {
    timeoutMs: number;
    allowLocal?: boolean;
    maxBytes?: number;
    signal?: AbortSignal;
  },
): Promise<FetchInstructionUrlResult> {
  const signal = options.signal ?? new AbortController().signal;
  const maxBytes = options.maxBytes ?? 512 * 1024;
  try {
    const response = await executeWebHttpRequest({
      url,
      timeoutMs: options.timeoutMs,
      signal,
      allowLocal: options.allowLocal === true,
      headers: { Accept: "text/markdown, text/plain;q=0.9, */*;q=0.5" },
      binaryMode: "text_only",
    });
    if (response.truncated || response.tooLarge || Buffer.byteLength(response.text, "utf8") > maxBytes) {
      return { kind: "oversized" };
    }
    return { kind: "ok", text: response.text };
  } catch (error) {
    if (error instanceof WebHttpError && (error.status === 404 || error.status === 410)) {
      return { kind: "missing" };
    }
    return { kind: "error", message: errorMessage(error) };
  }
}
