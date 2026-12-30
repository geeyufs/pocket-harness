import type { ToolDefinition } from "../../types.js";
import {
  DEFAULT_READ_LINES,
  MAX_READ_LINES,
  MAX_READ_SLICES,
} from "../common.js";

export const READ_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "read_file",
      description:
        "Read a text file with 1-based line numbers, read a specific declaration by name (symbol), read a batch of targeted text slices (slices, up to 20), open a local image file (PNG, JPEG, GIF, WebP) so it can be inspected visually, or open a local PDF file (up to 20 MB, read whole) when the model supports PDF input. Also supports metadata_only: true (byte size and line count without contents) and outline: true (structural declarations), both of which accept paths to inspect up to 50 files in one call. Paths are absolute or relative to the workspace cwd.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path. Provide exactly one of path, paths, or slices." },
          paths: {
            type: "array",
            minItems: 1,
            maxItems: 50,
            items: { type: "string" },
            description: "Multiple file paths to inspect in one call (up to 50). Only supported with metadata_only: true or outline: true. Cannot be combined with path or slices.",
          },
          slices: {
            type: "array",
            minItems: 1,
            maxItems: MAX_READ_SLICES,
            items: {
              type: "object",
              properties: {
                path: { type: "string", description: "File path." },
                offset: {
                  type: "integer",
                  minimum: 1,
                  description: "First 1-based line to return. Defaults to 1.",
                },
                limit: {
                  type: "integer",
                  minimum: 1,
                  maximum: MAX_READ_LINES,
                  description: `Maximum lines to return. Defaults to ${DEFAULT_READ_LINES}.`,
                },
              },
              required: ["path"],
              additionalProperties: false,
            },
            description: `Read a batch of targeted text file slices (up to ${MAX_READ_SLICES}) in one call within the output budget. Cannot be combined with path, paths, offset, limit, cursor, outline, top_level_only, metadata_only, or symbol.`,
          },
          symbol: {
            type: "string",
            description:
              'Read a specific symbol/declaration by name (e.g. "myFunc" or "MyClass.render") using the outline extractor\'s exact line span. Lists candidates if ambiguous. Only valid with path; cannot be combined with offset, limit, cursor, outline, top_level_only, metadata_only, paths, or slices.',
          },
          offset: {
            type: "integer",
            minimum: 1,
            description: "First 1-based line to return. Defaults to 1.",
          },
          cursor: {
            type: "string",
            description: "Continue a previous read that reached its output or byte scan limit. The original offset and limit are retained unless overridden.",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: MAX_READ_LINES,
            description: `Maximum lines to return. Defaults to ${DEFAULT_READ_LINES}.`,
          },
          outline: {
            type: "boolean",
            description:
              "Set to true to list structural declarations (functions, classes, headings, top-level keys) with line numbers instead of file contents. Supports path or paths; single-file outlines also support offset (starting line), limit (max declarations), cursor (continue truncated outlines), and top_level_only. Cannot be combined with metadata_only, symbol, or slices.",
          },
          top_level_only: {
            type: "boolean",
            description:
              "Only valid with outline: true. Set to true to list only top-level declarations (omitting nested methods/helpers) for a compact overview of large files.",
          },
          metadata_only: {
            type: "boolean",
            description:
              "Set to true to return file size in bytes and text line count without reading file contents, helping decide whether to read the whole file or request a slice. Supports path or paths. Cannot be combined with offset, limit, cursor, outline, top_level_only, symbol, or slices.",
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_dir",
      description:
        "List directory entries (directories end with /), or pass summary: true for a compact folder-rollup project map aggregating file count, text line count, and byte size grouped by subfolder up to depth.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Directory path. Defaults to the workspace cwd.",
          },
          summary: {
            type: "boolean",
            description:
              "Set to true to return a compact folder-level rollup aggregating file count, text line count, and byte size grouped by subfolder up to depth, honoring .gitignore and skipping noisy/generated files by default.",
          },
          depth: {
            type: "integer",
            minimum: 1,
            maximum: 8,
            description:
              "Only valid with summary: true. Maximum subfolder depth to group by (1 = top-level subfolders, 2 = two levels deep, etc.). Defaults to 2.",
          },
          include_noisy: {
            type: "boolean",
            description:
              "Only valid with summary: true. Include noisy/generated files (lock files, minified bundles, source maps) that are skipped by default. Defaults to false.",
          },
          include_ignored: {
            type: "boolean",
            description:
              "Only valid with summary: true. Include files and directories ignored by .gitignore and nested ignore files (still skips .git). Defaults to false.",
          },
        },
        additionalProperties: false,
      },
    },
  },
];
