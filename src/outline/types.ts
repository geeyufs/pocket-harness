import * as path from "node:path";

export const MAX_OUTLINE_SIGNATURE_CHARS = 160;

export const MAX_OUTLINE_CACHE_FILES = 256;

export const MAX_OUTLINE_CACHE_TOTAL_ENTRIES = 50_000;

export type OutlineLanguage =
  | "ts"
  | "js"
  | "python"
  | "go"
  | "rust"
  | "c"
  | "java"
  | "csharp"
  | "shell"
  | "markdown"
  | "json"
  | "yaml"
  | "toml";

export interface OutlineEntry {
  /** 1-based line number */
  line: number;
  /** 1-based inclusive end line of this symbol's scope (equals line for single-line / bodyless declarations) */
  endLine: number;
  kind: string;
  /** Declaration/heading identifier name when available */
  name?: string;
  /** Cleaned declaration/heading signature */
  signature: string;
  /** Leading indentation in columns (tabs = 2 spaces) */
  indent: number;
}

export interface OutlineResult {
  supported: boolean;
  language: OutlineLanguage | null;
  entries: OutlineEntry[];
}

const EXTENSION_TO_LANGUAGE: Record<string, OutlineLanguage> = {
  ".ts": "ts",
  ".tsx": "ts",
  ".mts": "ts",
  ".cts": "ts",
  ".js": "js",
  ".jsx": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".py": "python",
  ".pyi": "python",
  ".go": "go",
  ".rs": "rust",
  ".c": "c",
  ".h": "c",
  ".cc": "c",
  ".cpp": "c",
  ".cxx": "c",
  ".hh": "c",
  ".hpp": "c",
  ".hxx": "c",
  ".java": "java",
  ".cs": "csharp",
  ".sh": "shell",
  ".bash": "shell",
  ".zsh": "shell",
  ".md": "markdown",
  ".mdx": "markdown",
  ".markdown": "markdown",
  ".json": "json",
  ".jsonc": "json",
  ".yml": "yaml",
  ".yaml": "yaml",
  ".toml": "toml",
};

export const CONTROL_KEYWORDS = new Set([
  "if",
  "else",
  "for",
  "while",
  "do",
  "switch",
  "case",
  "catch",
  "finally",
  "try",
  "return",
  "throw",
  "new",
  "delete",
  "typeof",
  "void",
  "await",
  "yield",
  "with",
  "super",
  "this",
  "sizeof",
]);

export const BRACE_LANGUAGES = new Set<OutlineLanguage>([
  "ts",
  "js",
  "go",
  "rust",
  "c",
  "java",
  "csharp",
  "shell",
]);

export const REGEX_PREFIX_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "typeof",
  "void",
  "delete",
  "in",
  "of",
  "instanceof",
  "new",
  "yield",
  "await",
  "else",
  "do",
]);

export function languageForFile(fileName: string): OutlineLanguage | null {
  const ext = path.extname(fileName).toLowerCase();
  return EXTENSION_TO_LANGUAGE[ext] ?? null;
}

export function measureIndent(line: string): number {
  let indent = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === " ") {
      indent += 1;
    } else if (ch === "\t") {
      indent += 2;
    } else {
      break;
    }
  }
  return indent;
}

export function cleanSignature(raw: string): string {
  let text = raw.trim();
  if (text.endsWith("{")) {
    text = text.slice(0, -1).trimEnd();
  }
  if (text.length <= MAX_OUTLINE_SIGNATURE_CHARS) return text;
  return `${text.slice(0, MAX_OUTLINE_SIGNATURE_CHARS - 3)}...`;
}
