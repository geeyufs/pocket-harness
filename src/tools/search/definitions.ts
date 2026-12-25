import type { ToolDefinition } from "../../types.js";
import {
  DEFAULT_SEARCH_CONTEXT_LINES,
  DEFAULT_SEARCH_MATCHES,
  MAX_SEARCH_CONTEXT_LINES,
  MAX_SEARCH_MATCHES,
} from "../common.js";

export const SEARCH_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "search_files",
      description:
        "Search text files with a regular expression or literal text. Returns matching lines with context, exact match locations, matching file paths, or per-file match counts. Supports include and exclude glob filters and searching multiple roots via paths. Honors .gitignore and nested ignore files, skips binary or large files, caps matches per file when searching directories, and reports when results are incomplete.",
      parameters: {
        type: "object",
        properties: {
          pattern: {
            type: "string",
            description: "Non-empty JavaScript regular expression or literal text. Searches each line unless multiline is enabled.",
          },
          path: {
            type: "string",
            description: "File or directory to search. Defaults to the workspace cwd. Cannot be combined with paths.",
          },
          paths: {
            type: "array",
            minItems: 1,
            maxItems: 20,
            items: { type: "string" },
            description: "Multiple files or directories to search in order under one shared budget. Missing paths are skipped and noted when multiple paths are given. Cannot be combined with path.",
          },
          case_sensitive: {
            type: "boolean",
            description: "Match case. Defaults to false.",
          },
          max_results: {
            type: "integer",
            minimum: 1,
            maximum: MAX_SEARCH_MATCHES,
            description: `Maximum matching lines, individual matches, or matching files, according to output_mode. Defaults to ${DEFAULT_SEARCH_MATCHES}.`,
          },
          context_lines: {
            type: "integer",
            minimum: 0,
            maximum: MAX_SEARCH_CONTEXT_LINES,
            description: `Surrounding context lines before and after each match in content mode (0-${MAX_SEARCH_CONTEXT_LINES}). Defaults to ${DEFAULT_SEARCH_CONTEXT_LINES} (automatically reduced to fit output budget when omitted). Set to 0 for compact matching lines. Must be omitted or 0 in other modes.`,
          },
          literal: {
            type: "boolean",
            description: "Treat pattern as literal text instead of a regular expression. Defaults to false.",
          },
          multiline: {
            type: "boolean",
            description: "Search across line breaks. Normalizes CRLF and CR to LF, enables line anchors (^ and $), and defaults to matches mode. Use [\\s\\S] to match across lines with a wildcard. Supports matches, files, and counts modes.",
          },
          include: {
            type: "string",
            description: "Optional file glob filter relative to each search root (e.g. **/*.{ts,tsx}); for an explicit file, matches its basename.",
          },
          exclude: {
            type: "string",
            description: "Optional file glob filter to exclude relative to each search root (e.g. **/*.test.ts or dist/**); for an explicit file, matches its basename.",
          },
          include_noisy: {
            type: "boolean",
            description: "Include noisy/generated files (lock files, minified bundles, source maps, and single-line minified files) that are skipped by default. Defaults to false.",
          },
          include_ignored: {
            type: "boolean",
            description: "Include files and directories ignored by .gitignore and nested ignore files (still skips .git). Independent of include_noisy. Defaults to false.",
          },
          cursor: {
            type: "string",
            description: "Continue a previous search_files call that stopped early due to time, file, result, or output limits.",
          },
          output_mode: {
            type: "string",
            enum: ["content", "matches", "files", "counts"],
            description: 'Output format: "content" (matching lines with context), "matches" (matched text with 1-based UTF-16 line and column, exclusive end), "files" (one path per matching file), or "counts" (per-file match counts sorted highest first with total; cannot be combined with cursor). Defaults to "content", or "matches" with multiline.',
          },
        },
        required: ["pattern"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "glob",
      description:
        'Find files or directories by path pattern such as **/*.ts, src/**/*.tsx, **/sessions, or **/*.{json,yaml}. Supports filtering by entry type ("files", "dirs", or "all"), modification time (modified_within or modified_since), byte size (min_bytes/max_bytes), text line count (min_lines/max_lines), per-file stats with totals (include_stats: true), sorting by path, newest modified first ("mtime"), largest size first ("size"), or most lines first ("lines"), and searching multiple roots via paths. Honors .gitignore and nested ignore files, skips noisy/generated files by default, and reports when results are incomplete.',
      parameters: {
        type: "object",
        properties: {
          pattern: {
            type: "string",
            description: "Glob pattern matched against paths relative to each search root.",
          },
          path: {
            type: "string",
            description: "Directory or file to start from. Defaults to the workspace cwd. Cannot be combined with paths.",
          },
          paths: {
            type: "array",
            minItems: 1,
            maxItems: 20,
            items: { type: "string" },
            description: "Multiple directories or files to search in order under one shared budget. Missing paths are skipped and noted when multiple paths are given. Cannot be combined with path.",
          },
          type: {
            type: "string",
            enum: ["files", "dirs", "all"],
            description: 'Entry type to return: "files" (default), "dirs" (directories, suffixed with /), or "all".',
          },
          modified_within: {
            type: "string",
            description: 'Only include entries modified within this duration (e.g. "30m", "2h", "7d", "1w").',
          },
          modified_since: {
            type: "string",
            description: 'Only include entries modified at or after this ISO-8601 date or timestamp (e.g. "2026-12-20" or "2026-12-20T12:00:00Z").',
          },
          min_bytes: {
            type: "integer",
            minimum: 0,
            description: "Only include files with byte size >= min_bytes.",
          },
          max_bytes: {
            type: "integer",
            minimum: 0,
            description: "Only include files with byte size <= max_bytes.",
          },
          min_lines: {
            type: "integer",
            minimum: 0,
            description: "Only include text files with line count >= min_lines (skips binary files).",
          },
          max_lines: {
            type: "integer",
            minimum: 0,
            description: "Only include text files with line count <= max_lines (skips binary files).",
          },
          include_stats: {
            type: "boolean",
            description: "Include byte size and text line count next to each file plus a summary total. Automatically enabled when sorting or filtering by size or lines.",
          },
          sort: {
            type: "string",
            enum: ["path", "mtime", "size", "lines"],
            description: 'Sort order: "path" (default, sorted depth-first order; supports cursor), "mtime" (newest modified first), "size" (largest byte size first), or "lines" (most text lines first). Non-path sorts cannot be combined with cursor.',
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 1000,
            description: "Maximum matching entries to return. Defaults to 200.",
          },
          include_noisy: {
            type: "boolean",
            description: "Include noisy/generated files (lock files, minified bundles, and source maps) that are skipped by default in directory lookups. Defaults to false.",
          },
          include_ignored: {
            type: "boolean",
            description: "Include files and directories ignored by .gitignore and nested ignore files (still skips .git). Independent of include_noisy. Defaults to false.",
          },
          cursor: {
            type: "string",
            description: 'Continue a previous glob call that stopped early due to time, file, result, or output limits. Only supported with sort: "path".',
          },
        },
        required: ["pattern"],
        additionalProperties: false,
      },
    },
  },
];
