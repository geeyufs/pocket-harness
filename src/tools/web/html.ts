import { integerArg, requiredString, stringArg, ToolInputError } from "../common.js";

interface WebFetchInput {
  url: string;
  format?: "markdown" | "text" | "html";
  timeoutMs?: number;
}

interface WebSearchInput {
  query: string;
  limit?: number;
}

export function validateWebUrl(raw: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ToolInputError(`Argument "url" is not a valid URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ToolInputError(`Argument "url" must use http:// or https://.`);
  }
  return trimmed;
}

export function webFetchSiteKey(rawUrl: string): string {
  const parsed = new URL(validateWebUrl(rawUrl));
  const protocol = parsed.protocol.toLowerCase();
  const rawHost = parsed.hostname.toLowerCase();
  const host = rawHost.endsWith(".") ? rawHost.slice(0, -1) : rawHost;
  const port = parsed.port.length > 0 ? `:${parsed.port}` : "";
  return `${protocol}//${host}${port}`;
}

export function parseWebFetchArgs(args: Record<string, unknown>): WebFetchInput {
  const url = validateWebUrl(requiredString(args, "url"));
  const rawFormat = stringArg(args, "format", { optional: true });
  if (rawFormat !== undefined && rawFormat !== "markdown" && rawFormat !== "text" && rawFormat !== "html") {
    throw new ToolInputError('Argument "format" must be markdown, text, or html.');
  }
  const timeoutMs = integerArg(args, "timeout_ms", { optional: true, min: 1000, max: 120_000 });
  return {
    url,
    ...(rawFormat === undefined ? {} : { format: rawFormat }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

export function parseWebSearchArgs(args: Record<string, unknown>): WebSearchInput {
  const query = requiredString(args, "query").trim();
  if (query.length === 0) throw new ToolInputError('Argument "query" cannot be empty.');
  const limit = integerArg(args, "limit", { optional: true, min: 1, max: 10 });
  return { query, ...(limit === undefined ? {} : { limit }) };
}

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "-",
  mdash: "-",
  hellip: "...",
  copy: "(c)",
  reg: "(R)",
  trade: "(TM)",
  rsquo: "'",
  lsquo: "'",
  rdquo: '"',
  ldquo: '"',
};

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/giu, (match, entity: string) => {
    if (entity.startsWith("#")) {
      const hex = entity[1]?.toLowerCase() === "x";
      const value = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (Number.isFinite(value) && value >= 0 && value <= 0x10ffff) {
        try {
          return String.fromCodePoint(value);
        } catch {
          return match;
        }
      }
      return match;
    }
    return NAMED_HTML_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

function attrValue(attrs: string, name: string): string | undefined {
  const pattern = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "iu");
  const match = pattern.exec(attrs);
  if (match === null) return undefined;
  return decodeHtmlEntities(match[1] ?? match[2] ?? match[3] ?? "");
}

function normalizeHtmlLines(text: string): string {
  return text
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v]+/gu, " ").trim())
    .join("\n")
    .replace(/[ \t]+\n/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

function htmlAttribute(attrs: string, wanted: string): string | undefined {
  let index = 0;
  while (index < attrs.length) {
    while (index < attrs.length && /[\s/]/u.test(attrs[index]!)) index++;
    const start = index;
    while (index < attrs.length && !/[\s=/>]/u.test(attrs[index]!)) index++;
    if (start === index) { index++; continue; }
    const name = attrs.slice(start, index).toLowerCase();
    while (index < attrs.length && /\s/u.test(attrs[index]!)) index++;
    if (attrs[index] !== "=") continue;
    index++;
    while (index < attrs.length && /\s/u.test(attrs[index]!)) index++;
    const quote = attrs[index] === '"' || attrs[index] === "'" ? attrs[index++] : undefined;
    const valueStart = index;
    if (quote !== undefined) while (index < attrs.length && attrs[index] !== quote) index++;
    else while (index < attrs.length && !/[\s>]/u.test(attrs[index]!)) index++;
    const value = attrs.slice(valueStart, index);
    if (quote !== undefined && index < attrs.length) index++;
    if (name === wanted) return decodeHtmlEntities(value);
  }
  return undefined;
}

function formatMarkdownCodeFence(code: string, lang?: string): string {
  let longestRun = 0;
  for (const match of code.matchAll(/`+/gu)) {
    if (match[0].length > longestRun) longestRun = match[0].length;
  }
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `${fence}${lang ?? ""}\n${code}\n${fence}`;
}

function extractCodeLanguage(attrs: string): string | undefined {
  const className = htmlAttribute(attrs, "class");
  if (className === undefined) return undefined;
  const match = /(?:^|\s)(?:language-|lang-)([a-z0-9_+#.-]+)/iu.exec(className);
  return match?.[1];
}

function renderHtml(html: string, markdown: boolean): string {
  type Segment = { kind: "text" | "pre"; value: string };
  type Frame = { name: string; parts: string[]; href?: string; lang?: string };
  const rootSegments: Segment[] = [];
  const frames: Frame[] = [{ name: "root", parts: [] }];
  let preDepth = 0;
  const flushRootText = (): void => {
    const root = frames[0]!;
    if (root.parts.length === 0) return;
    rootSegments.push({ kind: "text", value: root.parts.join("") });
    root.parts.length = 0;
  };
  const append = (value: string): void => { frames[frames.length - 1]!.parts.push(value); };
  const finish = (): void => {
    const frame = frames.pop()!;
    const inner = frame.parts.join("");
    if (frame.name === "pre") {
      preDepth = Math.max(0, preDepth - 1);
      // Strip at most one leading newline (HTML parser rule for <pre>\n) and one trailing newline.
      const decoded = decodeHtmlEntities(inner)
        .replace(/\r\n?/gu, "\n")
        .replace(/^\n/u, "")
        .replace(/\n$/u, "");
      if (decoded.trim().length === 0) return;
      const block = markdown ? formatMarkdownCodeFence(decoded, frame.lang) : decoded;
      if (frames.length === 1) {
        flushRootText();
        rootSegments.push({ kind: "pre", value: block });
      } else {
        append(`\n\n${block}\n\n`);
      }
      return;
    }
    const cleaned = inner.replace(/\s+/gu, " ").trim();
    let rendered = inner;
    if (frame.name === "a") rendered = frame.href ? `[${cleaned || frame.href}](${frame.href})` : cleaned;
    else if (/^h[1-6]$/u.test(frame.name)) rendered = `\n\n${"#".repeat(Number(frame.name[1]))} ${cleaned}\n\n`;
    else if (frame.name === "strong" || frame.name === "b") rendered = `**${inner}**`;
    else if (frame.name === "em" || frame.name === "i") rendered = `*${inner}*`;
    else if (frame.name === "code") rendered = `\`${inner}\``;
    append(rendered);
  };
  let pos = 0;
  while (pos < html.length) {
    const open = html.indexOf("<", pos);
    if (open < 0) { append(html.slice(pos)); break; }
    append(html.slice(pos, open));
    if (html.startsWith("<!--", open)) {
      const end = html.indexOf("-->", open + 4);
      if (end < 0) break;
      pos = end + 3;
      continue;
    }
    let end = open + 1;
    let quote = "";
    for (; end < html.length; end++) {
      const char = html[end]!;
      if (quote.length > 0) { if (char === quote) quote = ""; }
      else if (char === '"' || char === "'") quote = char;
      else if (char === ">") break;
    }
    if (end >= html.length) { append(html.slice(open)); break; }
    const tag = html.slice(open + 1, end);
    pos = end + 1;
    let tagIndex = 0;
    while (tagIndex < tag.length && /\s/u.test(tag[tagIndex]!)) tagIndex++;
    const closing = tag[tagIndex] === "/";
    if (closing) {
      tagIndex++;
      while (tagIndex < tag.length && /\s/u.test(tag[tagIndex]!)) tagIndex++;
    }
    if (tagIndex >= tag.length || !/[a-z]/iu.test(tag[tagIndex]!)) continue;
    const nameStart = tagIndex++;
    while (tagIndex < tag.length && /[a-z0-9-]/iu.test(tag[tagIndex]!)) tagIndex++;
    const name = tag.slice(nameStart, tagIndex).toLowerCase();
    const attrs = tag.slice(tagIndex);
    if (!closing && ["script", "style", "noscript", "svg", "template"].includes(name)) {
      const close = new RegExp(`<\\/\\s*${name}\\s*>`, "giu");
      close.lastIndex = pos;
      const found = close.exec(html);
      if (found === null) break;
      pos = close.lastIndex;
      continue;
    }
    if (!closing && name === "pre") {
      if (preDepth === 0) {
        // Close open inline frames (such as <a>) so <pre> is never collapsed by inline text formatting,
        // discarding empty wrappers so they do not emit stray links or formatting markers.
        while (frames.length > 1) {
          const top = frames[frames.length - 1]!;
          if (top.parts.join("").trim().length === 0) {
            frames.pop();
          } else {
            finish();
          }
        }
        const lang = extractCodeLanguage(attrs);
        frames.push({ name: "pre", parts: [], ...(lang === undefined ? {} : { lang }) });
      }
      preDepth += 1;
      continue;
    }
    if (closing && name === "pre") {
      if (preDepth > 1) {
        preDepth -= 1;
      } else if (preDepth === 1) {
        const index = frames.findLastIndex((frame) => frame.name === "pre");
        if (index > 0) while (frames.length > index) finish();
        else preDepth = 0;
      }
      continue;
    }
    if (preDepth > 0) {
      if (!closing && name === "br") { append("\n"); continue; }
      if (!closing && name === "code") {
        const preFrame = frames.findLast((frame) => frame.name === "pre");
        if (preFrame !== undefined && preFrame.lang === undefined) {
          const lang = extractCodeLanguage(attrs);
          if (lang !== undefined) preFrame.lang = lang;
        }
        continue;
      }
      if (closing && ["div", "p", "li", "tr"].includes(name)) { append("\n"); continue; }
      continue;
    }
    if (!closing && name === "br") { append("\n"); continue; }
    if (!closing && name === "li") { append(markdown ? "\n- " : "- "); continue; }
    if (markdown && !closing && name === "img") {
      const source = htmlAttribute(attrs, "src") ?? "";
      if (source.length > 0) append(`![${htmlAttribute(attrs, "alt") ?? ""}](${source})`);
      continue;
    }
    const paired = name === "a" || /^h[1-6]$/u.test(name) || ["strong", "b", "em", "i", "code"].includes(name);
    if (markdown && paired) {
      if (!closing && frames.length < 32) {
        frames.push({ name, parts: [], ...(name === "a" ? { href: htmlAttribute(attrs, "href") } : {}) });
      } else if (closing) {
        const index = frames.findLastIndex((frame) => frame.name === name);
        if (index > 0) while (frames.length > index) finish();
      }
      continue;
    }
    if (closing && ["p", "div", "li", "tr", "section", "article", "header", "footer", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6"].includes(name)) append(markdown ? "\n\n" : "\n");
    else append(" ");
  }
  while (frames.length > 1) finish();
  flushRootText();
  const outParts: string[] = [];
  for (const segment of rootSegments) {
    if (segment.kind === "pre") {
      outParts.push(segment.value);
    } else {
      const normalized = normalizeHtmlLines(decodeHtmlEntities(segment.value));
      if (normalized.length > 0) outParts.push(normalized);
    }
  }
  return outParts.join("\n\n");
}

export function htmlToPlainText(html: string): string { return renderHtml(html, false); }

export function htmlToMarkdown(html: string): string { return renderHtml(html, true); }

interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

function resolveSearchResultUrl(href: string, baseUrl: string): string {
  try {
    const resolved = new URL(href, baseUrl);
    const redirect = resolved.searchParams.get("uddg");
    if (redirect !== null && redirect.length > 0) return redirect;
    return resolved.toString();
  } catch {
    return href;
  }
}

function stripHtmlTagsLinear(fragment: string): string {
  let out = "";
  let pos = 0;
  while (pos < fragment.length) {
    const lt = fragment.indexOf("<", pos);
    if (lt < 0) {
      out += fragment.slice(pos);
      break;
    }
    const gt = fragment.indexOf(">", lt + 1);
    if (gt < 0) {
      out += fragment.slice(pos);
      break;
    }
    out += fragment.slice(pos, lt);
    if (gt > lt + 1) out += " ";
    pos = gt + 1;
  }
  return out;
}

function stripHtmlText(fragment: string): string {
  return normalizeHtmlLines(decodeHtmlEntities(stripHtmlTagsLinear(fragment)));
}

function isNavigationalSearchUrl(candidate: string, baseUrl: string): boolean {
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true;
    const base = new URL(baseUrl);
    if (parsed.origin === base.origin && parsed.pathname === base.pathname) return true;
    return false;
  } catch {
    return true;
  }
}

function findNextRegex(text: string, pattern: RegExp, fromIndex: number): RegExpExecArray | null {
  pattern.lastIndex = fromIndex;
  return pattern.exec(text);
}

function extractFirstTagPair(
  html: string,
  openPattern: RegExp,
  closePattern: RegExp,
  fromIndex = 0,
): { attrs: string; inner: string; end: number } | undefined {
  const open = findNextRegex(html, openPattern, fromIndex);
  if (open === null) return undefined;
  const openEnd = html.indexOf(">", open.index + open[0].length);
  if (openEnd < 0) return undefined;
  const close = findNextRegex(html, closePattern, openEnd + 1);
  if (close === null) return undefined;
  return {
    attrs: html.slice(open.index + open[0].length, openEnd),
    inner: html.slice(openEnd + 1, close.index),
    end: close.index + close[0].length,
  };
}

export function parseJsonSearchResults(body: string, baseUrl: string, limit = 50): WebSearchResult[] {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return [];
  }
  if (payload === null || typeof payload !== "object") return [];
  const root = payload as Record<string, unknown>;
  const candidates =
    Array.isArray(root.results)
      ? root.results
      : Array.isArray(root.items)
        ? root.items
        : root.web !== null && typeof root.web === "object" && Array.isArray((root.web as Record<string, unknown>).results)
          ? ((root.web as Record<string, unknown>).results as unknown[])
          : Array.isArray(payload)
            ? payload
            : [];
  const results: WebSearchResult[] = [];
  const seenUrls = new Set<string>();
  for (const entry of candidates) {
    if (results.length >= limit) break;
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const rawUrl =
      typeof record.url === "string"
        ? record.url
        : typeof record.link === "string"
          ? record.link
          : typeof record.href === "string"
            ? record.href
            : undefined;
    const rawTitle =
      typeof record.title === "string"
        ? record.title
        : typeof record.name === "string"
          ? record.name
          : undefined;
    if (rawUrl === undefined || rawTitle === undefined) continue;
    const url = resolveSearchResultUrl(rawUrl, baseUrl);
    if (seenUrls.has(url)) continue;
    const title = stripHtmlText(rawTitle);
    if (title.length === 0) continue;
    seenUrls.add(url);
    const rawSnippet =
      typeof record.content === "string"
        ? record.content
        : typeof record.snippet === "string"
          ? record.snippet
          : typeof record.description === "string"
            ? record.description
            : "";
    results.push({ title, url, snippet: stripHtmlText(rawSnippet) });
  }
  return results;
}

function parseGenericHtmlSearchResults(html: string, baseUrl: string, limit = 50): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const seenUrls = new Set<string>();
  const addResult = (rawHref: string | undefined, rawTitle: string, rawSnippet: string): void => {
    if (rawHref === undefined || results.length >= limit) return;
    const trimmedHref = rawHref.trim();
    if (
      trimmedHref.length === 0 ||
      trimmedHref.startsWith("#") ||
      /^(?:javascript|mailto|data):/iu.test(trimmedHref)
    ) {
      return;
    }
    const url = resolveSearchResultUrl(trimmedHref, baseUrl);
    if (seenUrls.has(url) || isNavigationalSearchUrl(url, baseUrl)) return;
    const title = stripHtmlText(rawTitle);
    if (title.length === 0) return;
    seenUrls.add(url);
    results.push({ title, url, snippet: stripHtmlText(rawSnippet) });
  };

  // Match directly against the original string so Unicode case-folding (e.g. "İ")
  // can never shift slice offsets, and use forward-only scans for strict O(n) runtime.
  const openArticleRe = /<article(?=[>\s])/giu;
  const closeArticleRe = /<\/article>/giu;
  const openAnchorRe = /<a(?=[>\s])/giu;
  const closeAnchorRe = /<\/a>/giu;
  const openParagraphRe = /<p(?=[>\s])/giu;
  const closeParagraphRe = /<\/p>/giu;
  const openHeadingRe = /<h([23])(?=[>\s])/giu;
  const closeH2Re = /<\/h2>/giu;
  const closeH3Re = /<\/h3>/giu;

  let searchPos = 0;
  while (searchPos < html.length && results.length < limit) {
    const block = extractFirstTagPair(html, openArticleRe, closeArticleRe, searchPos);
    if (block === undefined) break;
    searchPos = block.end;
    const className = attrValue(block.attrs, "class") ?? "";
    if (!/\bresult\b/iu.test(className)) continue;
    const anchor = extractFirstTagPair(block.inner, openAnchorRe, closeAnchorRe);
    if (anchor === undefined) continue;
    const paragraph = extractFirstTagPair(block.inner, openParagraphRe, closeParagraphRe);
    addResult(attrValue(anchor.attrs, "href"), anchor.inner, paragraph?.inner ?? "");
  }
  if (results.length > 0) return results;

  let headingPos = 0;
  while (headingPos < html.length && results.length < limit) {
    const open = findNextRegex(html, openHeadingRe, headingPos);
    if (open === null) break;
    const openEnd = html.indexOf(">", open.index + open[0].length);
    if (openEnd < 0) break;
    const closeRe = open[1] === "2" ? closeH2Re : closeH3Re;
    const close = findNextRegex(html, closeRe, openEnd + 1);
    if (close === null) break;
    const headingInner = html.slice(openEnd + 1, close.index);
    headingPos = close.index + close[0].length;
    const anchor = extractFirstTagPair(headingInner, openAnchorRe, closeAnchorRe);
    if (anchor === undefined) continue;
    const trailing = html.slice(headingPos, headingPos + 800);
    const paragraph = extractFirstTagPair(trailing, openParagraphRe, closeParagraphRe);
    addResult(attrValue(anchor.attrs, "href"), anchor.inner, paragraph?.inner ?? "");
  }
  return results;
}

export function parseWebSearchResults(html: string, baseUrl: string, limit = 50): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const seenUrls = new Set<string>();
  let current: WebSearchResult | undefined;
  const openAnchorRe = /<a(?=[>\s])/giu;
  const closeAnchorRe = /<\/a>/giu;
  let pos = 0;
  while (pos < html.length && results.length <= limit) {
    const anchor = extractFirstTagPair(html, openAnchorRe, closeAnchorRe, pos);
    if (anchor === undefined) break;
    pos = anchor.end;
    const className = attrValue(anchor.attrs, "class") ?? "";
    if (className.includes("result__a")) {
      if (results.length >= limit) break;
      const href = attrValue(anchor.attrs, "href");
      const title = stripHtmlText(anchor.inner);
      if (href === undefined || title.length === 0) continue;
      const url = resolveSearchResultUrl(href, baseUrl);
      if (seenUrls.has(url)) continue;
      seenUrls.add(url);
      current = { title, url, snippet: "" };
      results.push(current);
    } else if (className.includes("result__snippet")) {
      const snippet = stripHtmlText(anchor.inner);
      if (current !== undefined && snippet.length > 0) {
        current.snippet = snippet;
      }
    }
  }
  if (results.length > 0) return results;
  return parseGenericHtmlSearchResults(html, baseUrl, limit);
}
