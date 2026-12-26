import { booleanArg, integerArg, requiredString, stringArg, ToolInputError } from "../common.js";

export interface WebFetchInput {
  url: string;
  format?: "markdown" | "text" | "html";
  timeoutMs?: number;
  offset?: number;
  maxChars?: number;
  search?: string;
  fullPage?: boolean;
  noCache?: boolean;
}

export interface WebSearchInput {
  query: string;
  limit?: number;
  allowedDomains?: string[];
  blockedDomains?: string[];
}

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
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

function parseDomainListArg(args: Record<string, unknown>, name: string): string[] | undefined {
  const raw = args[name];
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new ToolInputError(`Argument "${name}" must be an array of domain names.`);
  }
  if (raw.length > 20) {
    throw new ToolInputError(`Argument "${name}" accepts at most 20 domains.`);
  }
  const normalized: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new ToolInputError(`Argument "${name}" entries must be non-empty domain strings.`);
    }
    let domain = item.trim().toLowerCase();
    if (domain.startsWith("http://") || domain.startsWith("https://")) {
      try {
        domain = new URL(domain).hostname.toLowerCase();
      } catch {
        throw new ToolInputError(`Argument "${name}" contains an invalid domain "${item}".`);
      }
    }
    domain = domain.replace(/^\*\./u, "").replace(/\.+$/u, "").replace(/\/.*$/u, "");
    if (domain.length === 0 || /\s/u.test(domain)) {
      throw new ToolInputError(`Argument "${name}" contains an invalid domain "${item}".`);
    }
    try {
      domain = new URL(`http://${domain}`).hostname.toLowerCase().replace(/\.+$/u, "");
    } catch {
      throw new ToolInputError(`Argument "${name}" contains an invalid domain "${item}".`);
    }
    if (domain.length === 0) {
      throw new ToolInputError(`Argument "${name}" contains an invalid domain "${item}".`);
    }
    if (!normalized.includes(domain)) normalized.push(domain);
  }
  return normalized.length > 0 ? normalized : undefined;
}

export function parseWebFetchArgs(args: Record<string, unknown>): WebFetchInput {
  const url = validateWebUrl(requiredString(args, "url"));
  const rawFormat = stringArg(args, "format", { optional: true });
  if (rawFormat !== undefined && rawFormat !== "markdown" && rawFormat !== "text" && rawFormat !== "html") {
    throw new ToolInputError('Argument "format" must be markdown, text, or html.');
  }
  const timeoutMs = integerArg(args, "timeout_ms", { optional: true, min: 1000, max: 120_000 });
  const offset = integerArg(args, "offset", { optional: true, min: 0 });
  const maxChars = integerArg(args, "max_chars", { optional: true, min: 500, max: 46_000 });
  const rawSearch = stringArg(args, "search", { optional: true });
  let search: string | undefined;
  if (rawSearch !== undefined) {
    const trimmed = rawSearch.trim();
    if (trimmed.length === 0) throw new ToolInputError('Argument "search" cannot be empty.');
    search = trimmed;
  }
  const fullPage = booleanArg(args, "full_page");
  const noCache = booleanArg(args, "no_cache");
  return {
    url,
    ...(rawFormat === undefined ? {} : { format: rawFormat }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(offset === undefined ? {} : { offset }),
    ...(maxChars === undefined ? {} : { maxChars }),
    ...(search === undefined ? {} : { search }),
    ...(fullPage === undefined ? {} : { fullPage }),
    ...(noCache === undefined ? {} : { noCache }),
  };
}

export function parseWebSearchArgs(args: Record<string, unknown>): WebSearchInput {
  const query = requiredString(args, "query").trim();
  if (query.length === 0) throw new ToolInputError('Argument "query" cannot be empty.');
  const limit = integerArg(args, "limit", { optional: true, min: 1, max: 20 });
  const allowedDomains = parseDomainListArg(args, "allowed_domains");
  const blockedDomains = parseDomainListArg(args, "blocked_domains");
  return {
    query,
    ...(limit === undefined ? {} : { limit }),
    ...(allowedDomains === undefined ? {} : { allowedDomains }),
    ...(blockedDomains === undefined ? {} : { blockedDomains }),
  };
}

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ensp: " ",
  emsp: " ",
  thinsp: " ",
  zwnj: "",
  zwj: "",
  shy: "",
  ndash: "–",
  mdash: "—",
  minus: "−",
  hellip: "…",
  copy: "©",
  reg: "®",
  trade: "™",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
  sbquo: "‚",
  bdquo: "„",
  laquo: "«",
  raquo: "»",
  lsaquo: "‹",
  rsaquo: "›",
  bull: "•",
  middot: "·",
  sdot: "⋅",
  sect: "§",
  para: "¶",
  dagger: "†",
  Dagger: "‡",
  prime: "′",
  Prime: "″",
  larr: "←",
  rarr: "→",
  uarr: "↑",
  darr: "↓",
  harr: "↔",
  lArr: "⇐",
  rArr: "⇒",
  hArr: "⇔",
  times: "×",
  divide: "÷",
  plusmn: "±",
  deg: "°",
  micro: "µ",
  le: "≤",
  ge: "≥",
  ne: "≠",
  asymp: "≈",
  equiv: "≡",
  infin: "∞",
  sum: "∑",
  prod: "∏",
  radic: "√",
  pi: "π",
  alpha: "α",
  beta: "β",
  gamma: "γ",
  delta: "δ",
  lambda: "λ",
  omega: "ω",
  frac12: "½",
  frac14: "¼",
  frac34: "¾",
  sup1: "¹",
  sup2: "²",
  sup3: "³",
  euro: "€",
  pound: "£",
  yen: "¥",
  cent: "¢",
  curren: "¤",
  check: "✓",
  cross: "✗",
  star: "☆",
  spades: "♠",
  clubs: "♣",
  hearts: "♥",
  diams: "♦",
  iexcl: "¡",
  iquest: "¿",
  aacute: "á",
  Aacute: "Á",
  agrave: "à",
  Agrave: "À",
  acirc: "â",
  Acirc: "Â",
  atilde: "ã",
  Atilde: "Ã",
  auml: "ä",
  Auml: "Ä",
  aring: "å",
  Aring: "Å",
  aelig: "æ",
  AElig: "Æ",
  ccedil: "ç",
  Ccedil: "Ç",
  eacute: "é",
  Eacute: "É",
  egrave: "è",
  Egrave: "È",
  ecirc: "ê",
  Ecirc: "Ê",
  euml: "ë",
  Euml: "Ë",
  iacute: "í",
  Iacute: "Í",
  igrave: "ì",
  Igrave: "Ì",
  icirc: "î",
  Icirc: "Î",
  iuml: "ï",
  Iuml: "Ï",
  ntilde: "ñ",
  Ntilde: "Ñ",
  oacute: "ó",
  Oacute: "Ó",
  ograve: "ò",
  Ograve: "Ò",
  ocirc: "ô",
  Ocirc: "Ô",
  otilde: "õ",
  Otilde: "Õ",
  ouml: "ö",
  Ouml: "Ö",
  oslash: "ø",
  Oslash: "Ø",
  uacute: "ú",
  Uacute: "Ú",
  ugrave: "ù",
  Ugrave: "Ù",
  ucirc: "û",
  Ucirc: "Û",
  uuml: "ü",
  Uuml: "Ü",
  yacute: "ý",
  Yacute: "Ý",
  yuml: "ÿ",
  szlig: "ß",
};

export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-f]+|[a-z][a-z0-9]*);/giu, (match, entity: string) => {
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
    return NAMED_HTML_ENTITIES[entity] ?? NAMED_HTML_ENTITIES[entity.toLowerCase()] ?? match;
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
    .map((line) => {
      const leadIndent = /^( {2,})(?=[-*>0-9])/u.exec(line)?.[1] ?? "";
      const body = line.slice(leadIndent.length).replace(/[ \t\f\v]+/gu, " ").trim();
      return body.length > 0 ? `${leadIndent}${body}` : "";
    })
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
    if (start === index) {
      index++;
      continue;
    }
    const name = attrs.slice(start, index).toLowerCase();
    while (index < attrs.length && /\s/u.test(attrs[index]!)) index++;
    if (attrs[index] !== "=") {
      if (name === wanted) return "";
      continue;
    }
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

function isHiddenByAttributes(attrs: string): boolean {
  if (attrs.trim().length === 0) return false;
  if (htmlAttribute(attrs, "hidden") !== undefined) return true;
  const ariaHidden = htmlAttribute(attrs, "aria-hidden");
  if (ariaHidden !== undefined && ariaHidden.trim().toLowerCase() === "true") return true;
  const style = htmlAttribute(attrs, "style");
  if (style !== undefined && /(?:display\s*:\s*none|visibility\s*:\s*hidden)/iu.test(style)) {
    return true;
  }
  return false;
}

function formatMarkdownCodeFence(code: string, lang?: string): string {
  let longestRun = 0;
  for (const match of code.matchAll(/`+/gu)) {
    if (match[0].length > longestRun) longestRun = match[0].length;
  }
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `${fence}${lang ?? ""}\n${code}\n${fence}`;
}

function formatInlineCode(code: string): string {
  const cleaned = code.replace(/\r?\n/gu, " ");
  let longestRun = 0;
  for (const match of cleaned.matchAll(/`+/gu)) {
    if (match[0].length > longestRun) longestRun = match[0].length;
  }
  if (longestRun === 0) return `\`${cleaned}\``;
  const ticks = "`".repeat(longestRun + 1);
  const pad = cleaned.startsWith("`") || cleaned.endsWith("`") ? " " : "";
  return `${ticks}${pad}${cleaned}${pad}${ticks}`;
}

function extractCodeLanguage(attrs: string): string | undefined {
  const className = htmlAttribute(attrs, "class");
  if (className === undefined) return undefined;
  const match = /(?:^|\s)(?:language-|lang-)([a-z0-9_+#.-]+)/iu.exec(className);
  return match?.[1];
}

function resolveLinkUrl(rawHref: string | undefined, baseUrl: string | undefined): string | undefined {
  if (rawHref === undefined) return undefined;
  const trimmed = rawHref.trim();
  if (trimmed.length === 0) return undefined;
  if (/^(?:javascript|vbscript):/iu.test(trimmed)) return undefined;
  if (trimmed.startsWith("#")) return trimmed;
  if (baseUrl === undefined) return trimmed;
  try {
    return new URL(trimmed, baseUrl).toString();
  } catch {
    return trimmed;
  }
}

const RAW_TEXT_TAGS = new Set(["script", "style", "noscript"]);
const RCDATA_TAGS = new Set(["title", "textarea"]);
const RAW_OR_RCDATA_TAGS = new Set([...RAW_TEXT_TAGS, ...RCDATA_TAGS]);
const HEAD_ALLOWED_TAGS = new Set([
  "head",
  "title",
  "base",
  "basefont",
  "bgsound",
  "link",
  "meta",
  "noframes",
  "script",
  "style",
  "template",
  "noscript",
]);

function findMatchingTagEnd(html: string, tagName: string, fromIndex: number): number {
  const target = tagName.toLowerCase();
  if (RAW_OR_RCDATA_TAGS.has(target)) {
    const closeRe = new RegExp(`<\\/\\s*${target}\\s*>`, "giu");
    closeRe.lastIndex = fromIndex;
    const found = closeRe.exec(html);
    return found === null ? html.length : closeRe.lastIndex;
  }
  let pos = fromIndex;
  let depth = 1;
  while (pos < html.length && depth > 0) {
    const open = html.indexOf("<", pos);
    // HTML allows omitting both </head> and <body>: any non-whitespace prose inside <head> implicitly starts the body.
    if (target === "head") {
      const textEnd = open < 0 ? html.length : open;
      const nonWsOffset = html.slice(pos, textEnd).search(/\S/u);
      if (nonWsOffset >= 0) {
        return pos + nonWsOffset;
      }
    }
    if (open < 0) return html.length;
    if (html.startsWith("<!--", open)) {
      const commentEnd = html.indexOf("-->", open + 4);
      if (commentEnd < 0) return html.length;
      pos = commentEnd + 3;
      continue;
    }
    const tagEnd = findTagClose(html, open + 1);
    if (tagEnd < 0) return html.length;
    const tag = html.slice(open + 1, tagEnd);
    const afterTag = tagEnd + 1;

    let tagIndex = 0;
    while (tagIndex < tag.length && /\s/u.test(tag[tagIndex]!)) tagIndex++;
    const isClosing = tag[tagIndex] === "/";
    if (isClosing) {
      tagIndex++;
      while (tagIndex < tag.length && /\s/u.test(tag[tagIndex]!)) tagIndex++;
    }
    if (tagIndex >= tag.length || !/[a-z]/iu.test(tag[tagIndex]!)) {
      pos = afterTag;
      continue;
    }
    const nameStart = tagIndex++;
    while (tagIndex < tag.length && /[a-z0-9-]/iu.test(tag[tagIndex]!)) tagIndex++;
    const name = tag.slice(nameStart, tagIndex).toLowerCase();
    const attrs = tag.slice(tagIndex);
    const selfClosing = !isClosing && (VOID_TAGS.has(name) || attrs.trimEnd().endsWith("/"));

    // HTML allows omitting </head>: any non-head opening tag (such as <body> or <main>) implicitly closes <head>.
    if (target === "head" && !isClosing && !HEAD_ALLOWED_TAGS.has(name)) {
      return open;
    }

    pos = afterTag;

    if (!isClosing && !selfClosing && RAW_OR_RCDATA_TAGS.has(name)) {
      const closeRe = new RegExp(`<\\/\\s*${name}\\s*>`, "giu");
      closeRe.lastIndex = pos;
      const found = closeRe.exec(html);
      if (found === null) return html.length;
      pos = closeRe.lastIndex;
      continue;
    }

    if (target !== "template" && !isClosing && !selfClosing && name === "template") {
      pos = findMatchingTagEnd(html, "template", pos);
      continue;
    }

    if (name === target) {
      if (isClosing) {
        depth -= 1;
        if (depth === 0) return pos;
      } else if (!selfClosing) {
        depth += 1;
      }
    }
  }
  return html.length;
}

function findTagClose(html: string, fromIndex: number): number {
  let quote = "";
  for (let i = fromIndex; i < html.length; i++) {
    const ch = html[i]!;
    if (quote.length > 0) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

export function stripHtmlCommentsAndInertBlocks(html: string): string {
  const parts: string[] = [];
  let pos = 0;
  while (pos < html.length) {
    const open = html.indexOf("<", pos);
    if (open < 0) {
      parts.push(html.slice(pos));
      break;
    }
    if (open > pos) {
      parts.push(html.slice(pos, open));
    }
    if (html.startsWith("<!--", open)) {
      const commentEnd = html.indexOf("-->", open + 4);
      if (commentEnd < 0) break;
      pos = commentEnd + 3;
      parts.push(" ");
      continue;
    }
    const tagClose = findTagClose(html, open + 1);
    if (tagClose < 0) {
      parts.push(html.slice(open));
      break;
    }
    const tag = html.slice(open + 1, tagClose);
    const afterTag = tagClose + 1;
    let i = 0;
    while (i < tag.length && /\s/u.test(tag[i]!)) i++;
    const isClosing = tag[i] === "/";
    if (!isClosing && i < tag.length && /[a-z]/iu.test(tag[i]!)) {
      const nameStart = i++;
      while (i < tag.length && /[a-z0-9-]/iu.test(tag[i]!)) i++;
      const name = tag.slice(nameStart, i).toLowerCase();
      const attrs = tag.slice(i);
      const selfClosing = VOID_TAGS.has(name) || attrs.trimEnd().endsWith("/");
      if (
        !selfClosing &&
        (RAW_TEXT_TAGS.has(name) || name === "template" || name === "textarea" || isHiddenByAttributes(attrs))
      ) {
        pos = findMatchingTagEnd(html, name, afterTag);
        parts.push(" ");
        continue;
      }
    }
    parts.push(html.slice(open, afterTag));
    pos = afterTag;
  }
  return parts.join("");
}

export function extractHtmlTitle(html: string): string | undefined {
  let pos = 0;
  while (pos < html.length) {
    const open = html.indexOf("<", pos);
    if (open < 0) break;
    if (html.startsWith("<!--", open)) {
      const commentEnd = html.indexOf("-->", open + 4);
      if (commentEnd < 0) break;
      pos = commentEnd + 3;
      continue;
    }
    const tagClose = findTagClose(html, open + 1);
    if (tagClose < 0) break;
    const tag = html.slice(open + 1, tagClose);
    pos = tagClose + 1;
    let i = 0;
    while (i < tag.length && /\s/u.test(tag[i]!)) i++;
    if (tag[i] === "/" || i >= tag.length || !/[a-z]/iu.test(tag[i]!)) continue;
    const nameStart = i++;
    while (i < tag.length && /[a-z0-9-]/iu.test(tag[i]!)) i++;
    const name = tag.slice(nameStart, i).toLowerCase();
    const attrs = tag.slice(i);
    const selfClosing = VOID_TAGS.has(name) || attrs.trimEnd().endsWith("/");
    if (selfClosing) continue;
    if (RAW_TEXT_TAGS.has(name) || name === "template" || name === "textarea" || name === "svg") {
      pos = findMatchingTagEnd(html, name, pos);
      continue;
    }
    if (name === "title") {
      const closeRe = /<\/\s*title\s*>/iu;
      const close = closeRe.exec(html.slice(pos));
      if (close === null) return undefined;
      // <title> is RCDATA: preserve literal markup-like text (e.g. "<base>") while decoding entities.
      const title = decodeHtmlEntities(html.slice(pos, pos + close.index)).replace(/\s+/gu, " ").trim();
      return title.length > 0 ? title : undefined;
    }
  }
  return undefined;
}

export function extractHtmlBaseHref(html: string, fallbackUrl?: string): string | undefined {
  let pos = 0;
  while (pos < html.length) {
    const open = html.indexOf("<", pos);
    if (open < 0) break;
    if (html.startsWith("<!--", open)) {
      const commentEnd = html.indexOf("-->", open + 4);
      if (commentEnd < 0) break;
      pos = commentEnd + 3;
      continue;
    }
    const tagClose = findTagClose(html, open + 1);
    if (tagClose < 0) break;
    const tag = html.slice(open + 1, tagClose);
    pos = tagClose + 1;
    let i = 0;
    while (i < tag.length && /\s/u.test(tag[i]!)) i++;
    if (tag[i] === "/" || i >= tag.length || !/[a-z]/iu.test(tag[i]!)) continue;
    const nameStart = i++;
    while (i < tag.length && /[a-z0-9-]/iu.test(tag[i]!)) i++;
    const name = tag.slice(nameStart, i).toLowerCase();
    const attrs = tag.slice(i);
    const selfClosing = VOID_TAGS.has(name) || attrs.trimEnd().endsWith("/");
    if (!selfClosing && (RAW_OR_RCDATA_TAGS.has(name) || name === "template" || name === "svg")) {
      pos = findMatchingTagEnd(html, name, pos);
      continue;
    }
    if (name === "base") {
      const href = htmlAttribute(attrs, "href")?.trim();
      if (!href) continue;
      if (fallbackUrl === undefined) return href;
      try {
        return new URL(href, fallbackUrl).toString();
      } catch {
        return fallbackUrl;
      }
    }
  }
  return fallbackUrl;
}

export function detectJsRequiredPage(html: string, renderedText: string): string | undefined {
  const trimmed = renderedText.trim();
  const explicitJsPrompt =
    /(?:enable javascript|javascript (?:is )?required|turn on javascript|please enable cookies|requires javascript|javascript must be enabled)/iu.test(
      trimmed,
    );
  if (explicitJsPrompt && trimmed.length < 600) {
    return "Note: This page appears to require JavaScript in a full browser to display its content.";
  }
  if (trimmed.length < 180) {
    const scriptMatches = html.match(/<script\b/giu)?.length ?? 0;
    const hasSpaRoot = /<div\b[^>]*(?:id\s*=\s*["'](?:root|app|__next|__nuxt|svelte)["']|data-reactroot)/iu.test(
      html,
    );
    if (scriptMatches >= 2 && (hasSpaRoot || trimmed.length < 40)) {
      return "Note: Very little readable text was found in the raw HTML; this page likely loads its content dynamically with JavaScript.";
    }
  }
  return undefined;
}

const ALWAYS_SKIP_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "svg",
  "template",
  "head",
  "title",
  "iframe",
  "object",
  "embed",
  "canvas",
  "audio",
  "video",
]);

const BOILERPLATE_SKIP_TAGS = new Set([
  "nav",
  "aside",
  "footer",
  "form",
  "dialog",
  "menu",
]);

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

function parseSpanAttr(attrs: string, name: string, maxSpan: number, allowZero = false): number {
  const raw = htmlAttribute(attrs, name)?.trim();
  if (raw === undefined || !/^\d+$/u.test(raw)) return 1;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value)) return 1;
  if (value === 0) return allowZero ? 0 : 1;
  if (value < 1) return 1;
  return Math.min(maxSpan, value);
}

function renderHtmlTable(
  tableInnerHtml: string,
  markdown: boolean,
  baseUrl: string | undefined,
  fullPage: boolean,
): string {
  // Parse rows and cells honoring HTML optional closing tags (</td>, </th>, </tr>)
  // and colspan/rowspan (including rowspan="0" through end of row group).
  interface ParsedCell {
    text: string;
    isHeader: boolean;
    colspan: number;
    rowspan: number;
  }
  interface ParsedRow {
    groupId: number;
    cells: ParsedCell[];
  }
  const rawRows: ParsedRow[] = [];
  let rowGroupId = 0;
  let currentRow: ParsedRow | undefined;
  let currentCell: { tag: string; isHeader: boolean; colspan: number; rowspan: number; start: number } | undefined;

  const closeCell = (endIndex: number): void => {
    if (currentCell === undefined) return;
    const inner = tableInnerHtml.slice(currentCell.start, endIndex);
    const rendered = renderHtmlFragment(inner, { markdown, baseUrl, fullPage, inTableCell: true });
    if (currentRow === undefined) {
      currentRow = { groupId: rowGroupId, cells: [] };
      rawRows.push(currentRow);
    }
    currentRow.cells.push({
      text: rendered.replace(/\s*\n+\s*/gu, " ").trim(),
      isHeader: currentCell.isHeader,
      colspan: currentCell.colspan,
      rowspan: currentCell.rowspan,
    });
    currentCell = undefined;
  };

  let pos = 0;
  let nestedTableDepth = 0;
  while (pos < tableInnerHtml.length) {
    const open = tableInnerHtml.indexOf("<", pos);
    if (open < 0) break;
    if (tableInnerHtml.startsWith("<!--", open)) {
      const end = tableInnerHtml.indexOf("-->", open + 4);
      if (end < 0) break;
      pos = end + 3;
      continue;
    }
    const close = findTagClose(tableInnerHtml, open + 1);
    if (close < 0) break;
    const tag = tableInnerHtml.slice(open + 1, close);
    const nextPos = close + 1;

    let i = 0;
    while (i < tag.length && /\s/u.test(tag[i]!)) i++;
    const isClosing = tag[i] === "/";
    if (isClosing) {
      i++;
      while (i < tag.length && /\s/u.test(tag[i]!)) i++;
    }
    if (i >= tag.length || !/[a-z]/iu.test(tag[i]!)) {
      pos = nextPos;
      continue;
    }
    const nameStart = i++;
    while (i < tag.length && /[a-z0-9-]/iu.test(tag[i]!)) i++;
    const name = tag.slice(nameStart, i).toLowerCase();
    const attrs = tag.slice(i);
    const selfClosing = !isClosing && (VOID_TAGS.has(name) || attrs.trimEnd().endsWith("/"));

    if (!isClosing && !selfClosing && (RAW_OR_RCDATA_TAGS.has(name) || name === "template")) {
      pos = findMatchingTagEnd(tableInnerHtml, name, nextPos);
      continue;
    }
    if (name === "table") {
      if (!isClosing && !selfClosing) nestedTableDepth += 1;
      else if (isClosing && nestedTableDepth > 0) nestedTableDepth -= 1;
      pos = nextPos;
      continue;
    }
    if (nestedTableDepth > 0) {
      pos = nextPos;
      continue;
    }

    if (!isClosing && (name === "thead" || name === "tbody" || name === "tfoot")) {
      closeCell(open);
      currentRow = undefined;
      rowGroupId += 1;
      pos = nextPos;
      continue;
    }
    if (isClosing && (name === "thead" || name === "tbody" || name === "tfoot")) {
      closeCell(open);
      currentRow = undefined;
      rowGroupId += 1;
      pos = nextPos;
      continue;
    }
    if (!isClosing && name === "tr") {
      closeCell(open);
      currentRow = { groupId: rowGroupId, cells: [] };
      rawRows.push(currentRow);
      pos = nextPos;
      continue;
    }
    if (isClosing && name === "tr") {
      closeCell(open);
      currentRow = undefined;
      pos = nextPos;
      continue;
    }
    if (!isClosing && (name === "td" || name === "th")) {
      closeCell(open);
      if (currentRow === undefined) {
        currentRow = { groupId: rowGroupId, cells: [] };
        rawRows.push(currentRow);
      }
      currentCell = {
        tag: name,
        isHeader: name === "th",
        colspan: parseSpanAttr(attrs, "colspan", 1000, false),
        rowspan: parseSpanAttr(attrs, "rowspan", 65534, true),
        start: nextPos,
      };
      pos = nextPos;
      continue;
    }
    if (isClosing && (name === "td" || name === "th")) {
      closeCell(open);
      pos = nextPos;
      continue;
    }
    pos = nextPos;
  }
  closeCell(tableInnerHtml.length);

  // Keep empty <tr> rows during span layout so positive rowspans consume empty row slots per the HTML table model.
  const groupEndRow = new Map<number, number>();
  for (let r = 0; r < rawRows.length; r++) {
    groupEndRow.set(rawRows[r]!.groupId, r);
  }

  // Expand colspan/rowspan using active vertical span intervals so large spans and rowspan="0"
  // stay exact through the end of each row group without quadratic padding work.
  const grid: Array<{ cells: string[]; width: number; isHeader: boolean }> = [];
  let activeSpans: Array<{ startCol: number; endCol: number; endRow: number }> = [];
  const advancePastSpans = (startCol: number): number => {
    let c = startCol;
    let moved = true;
    while (moved) {
      moved = false;
      for (const span of activeSpans) {
        if (span.startCol <= c && c < span.endCol) {
          c = span.endCol;
          moved = true;
        }
      }
    }
    return c;
  };

  for (let r = 0; r < rawRows.length; r++) {
    activeSpans = activeSpans.filter((span) => span.endRow >= r);
    const row = rawRows[r]!;
    const rowCells = row.cells;
    if (rowCells.length === 0) continue;
    const outRow: string[] = [];
    let col = 0;
    let rowWidth = 0;
    let hasNonEmptyCell = false;
    let headerCount = 0;
    const maxRowInGroup = groupEndRow.get(row.groupId) ?? r;
    for (const cell of rowCells) {
      col = advancePastSpans(col);
      if (cell.isHeader) headerCount += 1;
      const effectiveRowspan =
        cell.rowspan === 0
          ? maxRowInGroup - r + 1
          : Math.min(cell.rowspan, maxRowInGroup - r + 1);
      if (effectiveRowspan > 1) {
        activeSpans.push({
          startCol: col,
          endCol: col + cell.colspan,
          endRow: r + effectiveRowspan - 1,
        });
      }
      if (cell.text.length > 0) {
        while (outRow.length < col) outRow.push("");
        outRow[col] = cell.text;
        hasNonEmptyCell = true;
      }
      col += cell.colspan;
      if (col > rowWidth) rowWidth = col;
    }
    for (const span of activeSpans) {
      if (span.endCol > rowWidth) rowWidth = span.endCol;
    }
    if (hasNonEmptyCell) {
      grid.push({
        cells: outRow,
        width: Math.max(rowWidth, outRow.length),
        isHeader: headerCount === rowCells.length && headerCount > 0,
      });
    }
  }

  if (grid.length === 0) return "";
  // Compute maxCols and longestCell iteratively to avoid call-stack overflow on large tables.
  let maxCols = 0;
  let longestCell = 0;
  for (const row of grid) {
    if (row.width > maxCols) maxCols = row.width;
    for (const cell of row.cells) {
      if (cell.length > longestCell) longestCell = cell.length;
    }
  }
  if (maxCols <= 1 || !markdown || maxCols > 20) {
    return grid
      .map((row) => {
        let end = row.cells.length;
        while (end > 0 && row.cells[end - 1]!.length === 0) end -= 1;
        return row.cells.slice(0, end).join(" | ");
      })
      .join("\n");
  }
  if (longestCell > 500) {
    return grid.map((r) => r.cells.filter((c) => c.length > 0).join(" — ")).join("\n\n");
  }

  const escapeCell = (cell: string): string => cell.replace(/\|/gu, "\\|");
  const padRow = (cells: string[]): string[] => {
    const out = cells.slice(0, maxCols).map(escapeCell);
    while (out.length < maxCols) out.push("");
    return out;
  };
  const formatRow = (cells: string[]): string => `| ${padRow(cells).join(" | ")} |`;
  const separator = `| ${new Array<string>(maxCols).fill("---").join(" | ")} |`;

  const lines: string[] = [formatRow(grid[0]!.cells), separator];
  for (let i = 1; i < grid.length; i++) {
    lines.push(formatRow(grid[i]!.cells));
  }
  return lines.join("\n");
}

function extractMainContentHtml(html: string): string | undefined {
  // Scan live markup linearly while skipping comments, hidden elements, and non-rendered blocks
  // so hidden <main> or <main> inside scripts/comments never overrides visible content.
  let roleMainCandidate: string | undefined;
  let articleCandidate: string | undefined;
  let articleCount = 0;

  let pos = 0;
  while (pos < html.length) {
    const open = html.indexOf("<", pos);
    if (open < 0) break;
    if (html.startsWith("<!--", open)) {
      const commentEnd = html.indexOf("-->", open + 4);
      if (commentEnd < 0) break;
      pos = commentEnd + 3;
      continue;
    }
    const tagClose = findTagClose(html, open + 1);
    if (tagClose < 0) break;
    const tag = html.slice(open + 1, tagClose);
    pos = tagClose + 1;

    let tagIndex = 0;
    while (tagIndex < tag.length && /\s/u.test(tag[tagIndex]!)) tagIndex++;
    if (tag[tagIndex] === "/") continue;
    if (tagIndex >= tag.length || !/[a-z]/iu.test(tag[tagIndex]!)) continue;
    const nameStart = tagIndex++;
    while (tagIndex < tag.length && /[a-z0-9-]/iu.test(tag[tagIndex]!)) tagIndex++;
    const name = tag.slice(nameStart, tagIndex).toLowerCase();
    const attrs = tag.slice(tagIndex);
    const selfClosing = VOID_TAGS.has(name) || attrs.trimEnd().endsWith("/");
    if (selfClosing) continue;

    if (ALWAYS_SKIP_TAGS.has(name) || RCDATA_TAGS.has(name) || isHiddenByAttributes(attrs)) {
      pos = findMatchingTagEnd(html, name, pos);
      continue;
    }

    if (name === "main") {
      const end = findMatchingTagEnd(html, "main", pos);
      const closeStart = html.lastIndexOf("<", end - 1);
      return html.slice(pos, closeStart > pos ? closeStart : end);
    }

    if (roleMainCandidate === undefined) {
      const role = htmlAttribute(attrs, "role");
      if (role !== undefined && role.trim().toLowerCase() === "main") {
        const end = findMatchingTagEnd(html, name, pos);
        const closeStart = html.lastIndexOf("<", end - 1);
        roleMainCandidate = html.slice(pos, closeStart > pos ? closeStart : end);
        pos = end;
        continue;
      }
    }

    if (name === "article") {
      articleCount += 1;
      const end = findMatchingTagEnd(html, "article", pos);
      if (articleCount === 1) {
        const closeStart = html.lastIndexOf("<", end - 1);
        articleCandidate = html.slice(pos, closeStart > pos ? closeStart : end);
      } else {
        articleCandidate = undefined;
      }
      pos = end;
      continue;
    }
  }

  return roleMainCandidate ?? (articleCount === 1 ? articleCandidate : undefined);
}

interface RenderHtmlOptions {
  markdown: boolean;
  baseUrl?: string;
  fullPage?: boolean;
  inTableCell?: boolean;
  insideMainContent?: boolean;
}

const PRE_INTERACTIVE_SKIP_TAGS = new Set([
  "button",
  "input",
  "select",
  "textarea",
  "label",
  "form",
  "nav",
  "dialog",
  "menu",
]);

const PRE_CHROME_CLASS_RE =
  /(?:^|\s)(?:copy|copy-button|copy-btn|clipboard|toolbar|code-header|code-toolbar|code-label|code-language|language-label|language-name|gutter|line-numbers|line-numbers-rows|hljs-ln-numbers|sr-only|visually-hidden|screen-reader)(?:\s|$)/iu;

function isPreChromeElement(attrs: string): boolean {
  const className = htmlAttribute(attrs, "class");
  if (className !== undefined && PRE_CHROME_CLASS_RE.test(className)) return true;
  const role = htmlAttribute(attrs, "role")?.trim().toLowerCase();
  if (role === "toolbar" || role === "button" || role === "status") return true;
  return false;
}

function renderHtmlFragment(html: string, options: RenderHtmlOptions): string {
  const { markdown, baseUrl, fullPage = false, inTableCell = false, insideMainContent = false } = options;
  type Segment = { kind: "text" | "pre" | "table"; value: string };
  type Frame = {
    name: string;
    parts: string[];
    href?: string;
    lang?: string;
    codeDepth?: number;
  };
  type ListFrame = { ordered: boolean; index: number; indentWidth: number };

  const rootSegments: Segment[] = [];
  const frames: Frame[] = [{ name: "root", parts: [] }];
  const listStack: ListFrame[] = [];
  let preDepth = 0;
  let mainOrArticleDepth = insideMainContent ? 1 : 0;
  let unclosedHeaderSeen = false;

  const flushRootText = (): void => {
    const root = frames[0]!;
    if (root.parts.length === 0) return;
    rootSegments.push({ kind: "text", value: root.parts.join("") });
    root.parts.length = 0;
  };
  const append = (value: string): void => {
    frames[frames.length - 1]!.parts.push(value);
  };
  const finish = (): void => {
    const frame = frames.pop()!;
    const inner = frame.parts.join("");
    if (frame.name === "pre") {
      preDepth = Math.max(0, preDepth - 1);
      const cleanedPre = inner
        .replace(/\r\n?/gu, "\n")
        .replace(/^\n/u, "")
        .replace(/\n$/u, "");
      if (cleanedPre.trim().length === 0) return;
      const block = markdown ? formatMarkdownCodeFence(cleanedPre, frame.lang) : cleanedPre;
      if (frames.length === 1 && !inTableCell) {
        flushRootText();
        rootSegments.push({ kind: "pre", value: block });
      } else {
        append(`\n\n${block}\n\n`);
      }
      return;
    }
    if (frame.name === "blockquote") {
      const normalized = normalizeHtmlLines(inner);
      if (normalized.length === 0) return;
      const quoted = markdown
        ? normalized
            .split("\n")
            .map((line) => (line.length > 0 ? `> ${line}` : ">"))
            .join("\n")
        : normalized;
      append(`\n\n${quoted}\n\n`);
      return;
    }
    const cleaned = inner.replace(/\s+/gu, " ").trim();
    let rendered = inner;
    if (frame.name === "a") {
      if (frame.href) {
        rendered = `[${cleaned || frame.href}](${frame.href})`;
      } else {
        rendered = cleaned;
      }
    } else if (/^h[1-6]$/u.test(frame.name)) {
      rendered = cleaned.length > 0 ? `\n\n${"#".repeat(Number(frame.name[1]))} ${cleaned}\n\n` : "";
    } else if (frame.name === "strong" || frame.name === "b") {
      rendered = cleaned.length > 0 ? `**${cleaned}**` : "";
    } else if (frame.name === "em" || frame.name === "i") {
      rendered = cleaned.length > 0 ? `*${cleaned}*` : "";
    } else if (frame.name === "del" || frame.name === "s") {
      rendered = cleaned.length > 0 ? `~~${cleaned}~~` : "";
    } else if (frame.name === "code") {
      const trimmedCode = inner.trim();
      rendered = trimmedCode.length > 0 ? formatInlineCode(trimmedCode) : "";
    }
    append(rendered);
  };

  let pos = 0;
  while (pos < html.length) {
    const open = html.indexOf("<", pos);
    if (open < 0) {
      append(decodeHtmlEntities(html.slice(pos)));
      break;
    }
    if (open > pos) {
      append(decodeHtmlEntities(html.slice(pos, open)));
    }
    if (html.startsWith("<!--", open)) {
      const end = html.indexOf("-->", open + 4);
      if (end < 0) break;
      pos = end + 3;
      continue;
    }
    const end = findTagClose(html, open + 1);
    if (end < 0) {
      append(decodeHtmlEntities(html.slice(open)));
      break;
    }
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
    const selfClosing = !closing && (VOID_TAGS.has(name) || attrs.trimEnd().endsWith("/"));

    if (!closing && ALWAYS_SKIP_TAGS.has(name)) {
      if (!selfClosing) {
        pos = findMatchingTagEnd(html, name, pos);
      }
      continue;
    }

    if (!closing && !selfClosing && name === "textarea") {
      const textareaEnd = findMatchingTagEnd(html, "textarea", pos);
      if (fullPage && preDepth === 0) {
        const closeStart = html.lastIndexOf("<", textareaEnd - 1);
        const rawText = html.slice(pos, closeStart > pos ? closeStart : textareaEnd);
        const decoded = decodeHtmlEntities(rawText).trim();
        if (decoded.length > 0) append(`\n\n${decoded}\n\n`);
      }
      pos = textareaEnd;
      continue;
    }

    if (preDepth === 0 && !fullPage && !closing && !selfClosing) {
      if (BOILERPLATE_SKIP_TAGS.has(name) || isHiddenByAttributes(attrs)) {
        pos = findMatchingTagEnd(html, name, pos);
        continue;
      }
      if (name === "header" && mainOrArticleDepth === 0 && !unclosedHeaderSeen) {
        const headerEnd = findMatchingTagEnd(html, "header", pos);
        if (headerEnd >= html.length && !/<\/\s*header\s*>/iu.test(html.slice(Math.max(pos, html.length - 16)))) {
          unclosedHeaderSeen = true;
        } else {
          const headerBody = html.slice(pos, headerEnd);
          if (!/<h1(?=[>\s])/iu.test(headerBody)) {
            pos = headerEnd;
            continue;
          }
        }
      }
    }

    if (name === "main" || name === "article") {
      if (!closing && !selfClosing) mainOrArticleDepth += 1;
      else if (closing) mainOrArticleDepth = Math.max(insideMainContent ? 1 : 0, mainOrArticleDepth - 1);
    }

    if (!closing && name === "pre") {
      if (preDepth === 0) {
        while (frames.length > 1) {
          const top = frames[frames.length - 1]!;
          if (top.parts.join("").trim().length === 0) {
            frames.pop();
          } else {
            finish();
          }
        }
        const lang = extractCodeLanguage(attrs);
        frames.push({
          name: "pre",
          parts: [],
          codeDepth: 0,
          ...(lang === undefined ? {} : { lang }),
        });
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
      const preFrame = frames.findLast((frame) => frame.name === "pre");
      if (
        !closing &&
        !selfClosing &&
        (PRE_INTERACTIVE_SKIP_TAGS.has(name) ||
          isHiddenByAttributes(attrs) ||
          (name !== "code" && (preFrame?.codeDepth ?? 0) === 0 && isPreChromeElement(attrs)))
      ) {
        pos = findMatchingTagEnd(html, name, pos);
        continue;
      }
      if (!closing && name === "br") {
        append("\n");
        continue;
      }
      if (name === "code") {
        if (!closing && !selfClosing) {
          if (preFrame !== undefined) {
            if (preFrame.lang === undefined) {
              const lang = extractCodeLanguage(attrs);
              if (lang !== undefined) preFrame.lang = lang;
            }
            preFrame.codeDepth = (preFrame.codeDepth ?? 0) + 1;
          }
        } else if (closing && preFrame !== undefined) {
          preFrame.codeDepth = Math.max(0, (preFrame.codeDepth ?? 0) - 1);
        }
        continue;
      }
      if (closing && ["div", "p", "li", "tr"].includes(name)) {
        append("\n");
        continue;
      }
      continue;
    }

    if (!closing && !selfClosing && name === "table" && !inTableCell) {
      const tableEnd = findMatchingTagEnd(html, "table", pos);
      const closeStart = html.lastIndexOf("<", tableEnd - 1);
      const tableInner = html.slice(pos, closeStart > pos ? closeStart : tableEnd);
      pos = tableEnd;
      const renderedTable = renderHtmlTable(tableInner, markdown, baseUrl, fullPage);
      if (renderedTable.length > 0) {
        if (frames.length === 1) {
          flushRootText();
          rootSegments.push({ kind: "table", value: renderedTable });
        } else {
          append(`\n\n${renderedTable}\n\n`);
        }
      }
      continue;
    }

    if (!closing && name === "br") {
      append("\n");
      continue;
    }
    if (!closing && name === "hr") {
      append(markdown ? "\n\n---\n\n" : "\n---\n");
      continue;
    }
    if (name === "ul" || name === "ol") {
      if (!closing && !selfClosing) {
        const startRaw = name === "ol" ? htmlAttribute(attrs, "start") : undefined;
        const start = startRaw !== undefined && /^\d+$/u.test(startRaw.trim()) ? Number(startRaw.trim()) : 1;
        listStack.push({ ordered: name === "ol", index: start, indentWidth: name === "ol" ? String(start).length + 2 : 2 });
        if (listStack.length === 1) append("\n");
      } else if (closing) {
        if (listStack.length > 0) listStack.pop();
        if (listStack.length === 0) append("\n\n");
      }
      continue;
    }
    if (!closing && name === "li") {
      let totalIndent = 0;
      for (let i = 0; i < listStack.length - 1; i++) {
        totalIndent += listStack[i]!.indentWidth;
      }
      const indent = " ".repeat(totalIndent);
      const top = listStack[listStack.length - 1];
      if (top !== undefined && top.ordered) {
        const marker = `${top.index}. `;
        top.indentWidth = marker.length;
        top.index += 1;
        append(`\n${indent}${marker}`);
      } else {
        if (top !== undefined) top.indentWidth = 2;
        append(`\n${indent}- `);
      }
      continue;
    }
    if (markdown && !closing && name === "img") {
      const rawSrc = htmlAttribute(attrs, "src") ?? "";
      const alt = (htmlAttribute(attrs, "alt") ?? "").trim();
      if (rawSrc.trim().toLowerCase().startsWith("data:")) {
        if (alt.length > 0) append(alt);
      } else {
        const resolvedSrc = resolveLinkUrl(rawSrc, baseUrl);
        if (resolvedSrc !== undefined) append(`![${alt}](${resolvedSrc})`);
      }
      continue;
    }

    const paired =
      name === "a" ||
      name === "blockquote" ||
      /^h[1-6]$/u.test(name) ||
      ["strong", "b", "em", "i", "code", "del", "s"].includes(name);
    if (markdown && paired) {
      if (!closing && !selfClosing && frames.length < 32) {
        const href = name === "a" ? resolveLinkUrl(htmlAttribute(attrs, "href"), baseUrl) : undefined;
        frames.push({ name, parts: [], ...(href === undefined ? {} : { href }) });
      } else if (closing) {
        const index = frames.findLastIndex((frame) => frame.name === name);
        if (index > 0) while (frames.length > index) finish();
      }
      continue;
    }
    if (
      closing &&
      [
        "p",
        "div",
        "tr",
        "dt",
        "dd",
        "section",
        "article",
        "header",
        "footer",
        "blockquote",
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
      ].includes(name)
    ) {
      append(markdown ? "\n\n" : "\n");
    } else if (closing && name === "li") {
      // Next <li> or closing </ul>/<ol> adds the newline; avoid double blank lines between items.
    } else if (!closing && (name === "td" || name === "th")) {
      append(" ");
    } else {
      append(" ");
    }
  }
  while (frames.length > 1) finish();
  flushRootText();

  const outParts: string[] = [];
  for (const segment of rootSegments) {
    if (segment.kind === "pre" || segment.kind === "table") {
      outParts.push(segment.value);
    } else {
      const normalized = normalizeHtmlLines(segment.value);
      if (normalized.length > 0) outParts.push(normalized);
    }
  }
  return outParts.join("\n\n");
}

function renderHtmlWithMainFocus(
  html: string,
  markdown: boolean,
  options?: { baseUrl?: string; fullPage?: boolean },
): string {
  const fullPage = options?.fullPage === true;
  const effectiveBase = extractHtmlBaseHref(html, options?.baseUrl);
  if (!fullPage) {
    const mainHtml = extractMainContentHtml(html);
    if (mainHtml !== undefined) {
      const mainRendered = renderHtmlFragment(mainHtml, {
        markdown,
        baseUrl: effectiveBase,
        fullPage: false,
        insideMainContent: true,
      });
      if (mainRendered.length >= 120) {
        return mainRendered;
      }
      const fullCleaned = renderHtmlFragment(html, { markdown, baseUrl: effectiveBase, fullPage: false });
      if (mainRendered.length > 0 && mainRendered.length >= fullCleaned.length * 0.35) {
        return mainRendered;
      }
      return fullCleaned;
    }
  }
  return renderHtmlFragment(html, { markdown, baseUrl: effectiveBase, fullPage });
}

export function htmlToPlainText(
  html: string,
  options?: { baseUrl?: string; fullPage?: boolean },
): string {
  return renderHtmlWithMainFocus(html, false, options);
}

export function htmlToMarkdown(
  html: string,
  options?: { baseUrl?: string; fullPage?: boolean },
): string {
  return renderHtmlWithMainFocus(html, true, options);
}

export function resolveSearchResultUrl(href: string, baseUrl: string): string | undefined {
  const trimmed = href.trim();
  if (trimmed.length === 0 || trimmed.startsWith("#")) return undefined;
  try {
    const resolved = new URL(trimmed, baseUrl);
    const host = resolved.hostname.toLowerCase();
    if (host === "duckduckgo.com" || host.endsWith(".duckduckgo.com")) {
      const redirect = resolved.searchParams.get("uddg");
      if (redirect !== null && redirect.trim().length > 0) {
        const unwrapped = new URL(redirect.trim());
        if (unwrapped.protocol === "http:" || unwrapped.protocol === "https:") {
          return unwrapped.toString();
        }
        return undefined;
      }
    }
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return undefined;
    return resolved.toString();
  } catch {
    return undefined;
  }
}

export function isDuckDuckGoAdUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (
      (host === "duckduckgo.com" || host.endsWith(".duckduckgo.com")) &&
      (parsed.pathname === "/y.js" || parsed.pathname.startsWith("/y.js"))
    ) {
      return true;
    }
    if (parsed.searchParams.has("ad_domain") || parsed.searchParams.has("ad_provider")) {
      return true;
    }
    return false;
  } catch {
    return false;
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

export function stripHtmlText(fragment: string): string {
  return normalizeHtmlLines(decodeHtmlEntities(stripHtmlTagsLinear(fragment)));
}

function isNavigationalSearchUrl(candidate: string, baseUrl: string): boolean {
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true;
    const base = new URL(baseUrl);
    if (parsed.origin === base.origin && parsed.pathname === base.pathname) return true;
    if (isDuckDuckGoAdUrl(candidate)) return true;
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
): { attrs: string; inner: string; start: number; end: number } | undefined {
  const open = findNextRegex(html, openPattern, fromIndex);
  if (open === null) return undefined;
  const openEnd = html.indexOf(">", open.index + open[0].length);
  if (openEnd < 0) return undefined;
  const close = findNextRegex(html, closePattern, openEnd + 1);
  if (close === null) return undefined;
  return {
    attrs: html.slice(open.index + open[0].length, openEnd),
    inner: html.slice(openEnd + 1, close.index),
    start: open.index,
    end: close.index + close[0].length,
  };
}

export function detectSearchBotBlock(
  status: number,
  body: string,
  parsedResultCount: number,
): string | undefined {
  if (status === 202) {
    return "Search engine returned HTTP 202 (bot challenge or rate limit).";
  }
  if (status === 429) {
    return "Search engine rate-limited this request (HTTP 429).";
  }
  if (status === 403) {
    return "Search engine blocked this request (HTTP 403).";
  }
  if (parsedResultCount > 0) return undefined;
  const sample = body.slice(0, 16_000);
  if (
    /anomaly-modal|unfortunately,\s*bots use duckduckgo|please complete the following challenge|select all squares|duckduckgo\.com\/anomaly/iu.test(
      sample,
    )
  ) {
    return "DuckDuckGo presented a bot verification challenge and blocked automated results.";
  }
  if (
    /cf-challenge|challenge-platform|verify you are human|just a moment\.\.\.|g-recaptcha|h-captcha|turnstile/iu.test(
      sample,
    )
  ) {
    return "Search engine presented an anti-bot verification challenge.";
  }
  return undefined;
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
      : Array.isArray(root.organic)
        ? root.organic
        : Array.isArray(root.organic_results)
          ? root.organic_results
          : Array.isArray(root.data)
            ? root.data.filter((item) => {
                if (item === null || typeof item !== "object" || Array.isArray(item)) return false;
                const t = (item as Record<string, unknown>).t;
                return t === undefined || t === 0;
              })
            : Array.isArray(root.items)
              ? root.items
              : root.web !== null &&
                  typeof root.web === "object" &&
                  Array.isArray((root.web as Record<string, unknown>).results)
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
    if (url === undefined || seenUrls.has(url) || isDuckDuckGoAdUrl(url)) continue;
    const title = stripHtmlText(rawTitle);
    if (title.length === 0) continue;
    seenUrls.add(url);
    let rawSnippet = "";
    if (typeof record.content === "string" && record.content.trim().length > 0) {
      rawSnippet = record.content;
    } else if (typeof record.snippet === "string" && record.snippet.trim().length > 0) {
      rawSnippet = record.snippet;
    } else if (typeof record.description === "string" && record.description.trim().length > 0) {
      rawSnippet = record.description;
    } else if (Array.isArray(record.highlights) && record.highlights.length > 0) {
      rawSnippet = record.highlights
        .filter((h): h is string => typeof h === "string" && h.trim().length > 0)
        .slice(0, 3)
        .join(" … ");
    } else if (typeof record.summary === "string" && record.summary.trim().length > 0) {
      rawSnippet = record.summary;
    } else if (typeof record.text === "string" && record.text.trim().length > 0) {
      rawSnippet = record.text.slice(0, 400);
    }
    results.push({ title, url, snippet: stripHtmlText(rawSnippet) });
  }
  return results;
}

function parseDuckDuckGoHtmlResults(html: string, baseUrl: string, limit: number): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const seenUrls = new Set<string>();
  let current: WebSearchResult | undefined;
  // Scan <a ...> and <div/span ... class="result__snippet"> in linear order.
  const openTagRe = /<(a|div|span)(?=[>\s])/giu;
  const closeARe = /<\/a>/giu;
  const closeDivRe = /<\/div>/giu;
  const closeSpanRe = /<\/span>/giu;
  let pos = 0;
  while (pos < html.length && results.length <= limit) {
    const open = findNextRegex(html, openTagRe, pos);
    if (open === null) break;
    const openEnd = html.indexOf(">", open.index + open[0].length);
    if (openEnd < 0) break;
    const tag = open[1]!.toLowerCase();
    const attrs = html.slice(open.index + open[0].length, openEnd);
    const className = attrValue(attrs, "class") ?? "";

    if (tag === "div" && /\bresult--ad\b/iu.test(className)) {
      // Skip entire sponsored result container.
      pos = findMatchingTagEnd(html, "div", openEnd + 1);
      current = undefined;
      continue;
    }

    if (tag === "a" && className.includes("result__a")) {
      const close = findNextRegex(html, closeARe, openEnd + 1);
      if (close === null) break;
      const inner = html.slice(openEnd + 1, close.index);
      pos = close.index + close[0].length;
      if (results.length >= limit) break;
      const href = attrValue(attrs, "href");
      const title = stripHtmlText(inner);
      if (href === undefined || title.length === 0) continue;
      const url = resolveSearchResultUrl(href, baseUrl);
      if (url === undefined || seenUrls.has(url) || isDuckDuckGoAdUrl(url)) {
        current = undefined;
        continue;
      }
      seenUrls.add(url);
      current = { title, url, snippet: "" };
      results.push(current);
      continue;
    }

    if (className.includes("result__snippet")) {
      const closeRe = tag === "a" ? closeARe : tag === "div" ? closeDivRe : closeSpanRe;
      const close = findNextRegex(html, closeRe, openEnd + 1);
      if (close === null) break;
      const inner = html.slice(openEnd + 1, close.index);
      pos = close.index + close[0].length;
      const snippet = stripHtmlText(inner);
      if (current !== undefined && snippet.length > 0 && current.snippet.length === 0) {
        current.snippet = snippet;
      }
      continue;
    }

    pos = openEnd + 1;
  }
  return results;
}

export function parseDuckDuckGoLiteResults(html: string, baseUrl: string, limit: number): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const seenUrls = new Set<string>();
  let current: WebSearchResult | undefined;
  const openTagRe = /<(a|td|tr)(?=[>\s])/giu;
  const closeARe = /<\/a>/giu;
  const closeTdRe = /<\/td>/giu;
  let pos = 0;
  let inAdRow = false;

  while (pos < html.length && results.length <= limit) {
    const open = findNextRegex(html, openTagRe, pos);
    if (open === null) break;
    const openEnd = html.indexOf(">", open.index + open[0].length);
    if (openEnd < 0) break;
    const tag = open[1]!.toLowerCase();
    const attrs = html.slice(open.index + open[0].length, openEnd);
    const className = attrValue(attrs, "class") ?? "";

    if (tag === "tr") {
      inAdRow = /\bresult-sponsored\b|\bad\b/iu.test(className);
      pos = openEnd + 1;
      continue;
    }

    if (tag === "a" && /\bresult-link\b/iu.test(className)) {
      const close = findNextRegex(html, closeARe, openEnd + 1);
      if (close === null) break;
      const inner = html.slice(openEnd + 1, close.index);
      pos = close.index + close[0].length;
      if (results.length >= limit) break;
      if (inAdRow) {
        current = undefined;
        continue;
      }
      const href = attrValue(attrs, "href");
      const title = stripHtmlText(inner);
      if (href === undefined || title.length === 0) continue;
      const url = resolveSearchResultUrl(href, baseUrl);
      if (url === undefined || seenUrls.has(url) || isDuckDuckGoAdUrl(url) || isNavigationalSearchUrl(url, baseUrl)) {
        current = undefined;
        continue;
      }
      seenUrls.add(url);
      current = { title, url, snippet: "" };
      results.push(current);
      continue;
    }

    if (tag === "td" && /\bresult-snippet\b/iu.test(className)) {
      const close = findNextRegex(html, closeTdRe, openEnd + 1);
      if (close === null) break;
      const inner = html.slice(openEnd + 1, close.index);
      pos = close.index + close[0].length;
      const snippet = stripHtmlText(inner);
      if (current !== undefined && snippet.length > 0 && current.snippet.length === 0) {
        current.snippet = snippet;
      }
      continue;
    }

    pos = openEnd + 1;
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
    if (url === undefined || seenUrls.has(url) || isNavigationalSearchUrl(url, baseUrl)) return;
    const title = stripHtmlText(rawTitle);
    if (title.length === 0) return;
    seenUrls.add(url);
    results.push({ title, url, snippet: stripHtmlText(rawSnippet) });
  };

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
  const ddgHtml = parseDuckDuckGoHtmlResults(html, baseUrl, limit);
  if (ddgHtml.length > 0) return ddgHtml;
  const ddgLite = parseDuckDuckGoLiteResults(html, baseUrl, limit);
  if (ddgLite.length > 0) return ddgLite;
  return parseGenericHtmlSearchResults(html, baseUrl, limit);
}
