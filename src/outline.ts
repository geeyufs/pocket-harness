export { MAX_OUTLINE_SIGNATURE_CHARS, languageForFile, measureIndent } from "./outline/types.js";
export type { OutlineLanguage, OutlineEntry, OutlineResult } from "./outline/types.js";
export { detectOutline } from "./outline/detect.js";
export { clearOutlineCache, getOutlineCacheStats, detectOutlineCached } from "./outline/cache.js";
export type { OutlineCacheKey } from "./outline/cache.js";
export { findEnclosingSymbol, findOutlineSymbols } from "./outline/symbols.js";
export type { MatchedOutlineSymbol, OutlineSymbolLookupResult } from "./outline/symbols.js";
