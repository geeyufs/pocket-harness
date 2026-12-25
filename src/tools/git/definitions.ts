import type { ToolDefinition } from "../../types.js";
import {
  DEFAULT_READ_LINES,
  INSPECT_GIT_ACTIONS,
  MAX_READ_LINES,
} from "../common.js";

export const GIT_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "inspect_git",
      description:
        'Read-only git repository inspection: read a file at a specific revision (action: "show"), view diffs between revisions or the working tree (action: "diff"), or list conflicted files / extract conflict hunks (action: "conflicts"). Never modifies repository state.',
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: [...INSPECT_GIT_ACTIONS],
            description: 'Inspection action: "show", "diff", or "conflicts".',
          },
          path: {
            type: "string",
            description:
              'File or directory path (absolute or relative to the workspace cwd). Required for "show"; optional filter for "diff"; for "conflicts", omit to list all conflicted files or pass a file path to extract its conflict hunks.',
          },
          rev: {
            type: "string",
            description:
              'Git revision (e.g. HEAD, MERGE_HEAD, main, commit SHA). Required for "show"; optional base revision for "diff".',
          },
          rev_b: {
            type: "string",
            description:
              'Optional second revision for "diff" to compare rev against. When omitted, "diff" compares against the working tree (or staged index when staged is true).',
          },
          staged: {
            type: "boolean",
            description:
              'For "diff": compare against staged changes (--cached) instead of the working tree. Cannot be combined with rev_b.',
          },
          stat_only: {
            type: "boolean",
            description: 'For "diff": return a compact --stat summary instead of full patch hunks.',
          },
          offset: {
            type: "integer",
            minimum: 1,
            description: 'For "show": first 1-based line to return. Defaults to 1.',
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: MAX_READ_LINES,
            description: `For "show": maximum lines to return. Defaults to ${DEFAULT_READ_LINES}.`,
          },
        },
        required: ["action"],
        additionalProperties: false,
      },
    },
  },
];
