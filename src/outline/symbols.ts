import { BRACE_LANGUAGES, measureIndent, type OutlineEntry, type OutlineLanguage, type OutlineResult } from "./types.js";

export function findEnclosingSymbol(
  outline: OutlineResult,
  zeroBasedLine: number,
  lines: readonly string[],
): OutlineEntry | undefined {
  if (!outline.supported || outline.entries.length === 0 || outline.language === null) {
    return undefined;
  }
  const oneBasedLine = zeroBasedLine + 1;

  // Binary search for the last entry strictly before oneBasedLine.
  let lo = 0;
  let hi = outline.entries.length - 1;
  let lastBefore = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (outline.entries[mid]!.line < oneBasedLine) {
      lastBefore = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (lastBefore < 0) return undefined;

  const isBraceLang = BRACE_LANGUAGES.has(outline.language);
  const isSectionLang = outline.language === "markdown" || outline.language === "toml";

  if (!isSectionLang) {
    const targetLine = lines[zeroBasedLine] ?? "";
    if (targetLine.trim().length === 0) return undefined;
    const matchIndent = measureIndent(targetLine);
    if (matchIndent === 0 && !isBraceLang) return undefined;
  }

  for (let idx = lastBefore; idx >= 0; idx--) {
    const candidate = outline.entries[idx]!;
    if (candidate.endLine <= candidate.line) continue;
    const within = isBraceLang
      ? oneBasedLine < candidate.endLine
      : oneBasedLine <= candidate.endLine;
    if (!within) continue;
    return candidate;
  }

  return undefined;
}

export interface MatchedOutlineSymbol {
  entry: OutlineEntry;
  name: string;
  qualifiedName: string;
}

export interface OutlineSymbolLookupResult {
  matches: MatchedOutlineSymbol[];
  suggestions: MatchedOutlineSymbol[];
}

function normalizeSymbolKey(value: string, language: OutlineLanguage | null): string {
  let out = value.trim();
  if (language === "toml") {
    out = out.replace(/^\[+|\]+$/g, "").trim();
  } else if (language === "json") {
    if (out.length >= 2 && out.startsWith('"') && out.endsWith('"')) {
      out = out.slice(1, -1);
    }
  } else if (language === "markdown") {
    out = out.replace(/^#{1,6}\s+/, "").trim();
  }
  return out.replace(/::/g, ".");
}

function buildQualifiedOutlineSymbols(outline: OutlineResult): MatchedOutlineSymbol[] {
  const result: MatchedOutlineSymbol[] = [];
  const stack: Array<{ entry: OutlineEntry; name: string }> = [];
  const isBraceLang = outline.language !== null && BRACE_LANGUAGES.has(outline.language);
  for (const entry of outline.entries) {
    const baseName = entry.name ?? entry.signature;
    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      const enclosed =
        top.entry.endLine > top.entry.line &&
        entry.line > top.entry.line &&
        (isBraceLang ? entry.line < top.entry.endLine : entry.line <= top.entry.endLine);
      if (enclosed) break;
      stack.pop();
    }
    const qualifiedName =
      stack.length > 0 ? `${stack.map((item) => item.name).join(".")}.${baseName}` : baseName;
    result.push({ entry, name: baseName, qualifiedName });
    if (entry.endLine > entry.line) {
      stack.push({ entry, name: baseName });
    }
  }
  return result;
}

export function findOutlineSymbols(
  outline: OutlineResult,
  rawQuery: string,
): OutlineSymbolLookupResult {
  if (!outline.supported || outline.entries.length === 0) {
    return { matches: [], suggestions: [] };
  }
  const trimmed = rawQuery.trim();
  if (trimmed.length === 0) {
    return { matches: [], suggestions: [] };
  }
  const normalizedQuery = normalizeSymbolKey(trimmed, outline.language);
  const queryLower = normalizedQuery.toLowerCase();
  const isQualifiedQuery = normalizedQuery.includes(".");
  const symbols = buildQualifiedOutlineSymbols(outline);

  const matchKeysFor = (item: MatchedOutlineSymbol): string[] => {
    const keys = new Set<string>();
    const normName = normalizeSymbolKey(item.name, outline.language);
    const normQualified = normalizeSymbolKey(item.qualifiedName, outline.language);
    keys.add(normQualified);
    if (!isQualifiedQuery) {
      keys.add(normName);
      if (normName.includes(".")) {
        keys.add(normName.split(".").pop()!);
      }
    } else if (normName.includes(".")) {
      keys.add(normName);
    }
    if (outline.language === "markdown") {
      keys.add(item.entry.signature.trim());
    }
    return [...keys];
  };

  const exactMatches = symbols.filter((item) => {
    const keys = matchKeysFor(item);
    return keys.includes(normalizedQuery) || keys.includes(trimmed);
  });
  if (exactMatches.length > 0) {
    return { matches: exactMatches, suggestions: [] };
  }

  const trimmedLower = trimmed.toLowerCase();
  const ciMatches = symbols.filter((item) => {
    const keys = matchKeysFor(item);
    return keys.some((k) => {
      const kl = k.toLowerCase();
      return kl === queryLower || kl === trimmedLower;
    });
  });
  if (ciMatches.length > 0) {
    return { matches: ciMatches, suggestions: [] };
  }

  const suggestions = symbols
    .filter(
      (item) =>
        item.name.toLowerCase().includes(queryLower) ||
        item.qualifiedName.toLowerCase().includes(queryLower) ||
        item.entry.signature.toLowerCase().includes(queryLower),
    )
    .slice(0, 10);
  return { matches: [], suggestions };
}
