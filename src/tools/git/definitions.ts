import type { ToolDefinition } from "../../types.js";
import {
  DEFAULT_GIT_LOG_LIMIT,
  DEFAULT_READ_LINES,
  INSPECT_GIT_ACTIONS,
  MAX_GIT_LOG_LIMIT,
  MAX_READ_LINES,
} from "../common.js";

export const GIT_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "restore_git",
      description: "Recover an accidentally lost or damaged .git entry from Pocket Harness backups. Use only for recovery and never for normal Git operations such as undoing commits, switching branches, or resetting files. List backups with action 'list'. To restore, select action 'restore' and optionally supply a backup ID. Every restore requires explicit user confirmation, including in Full Access mode.",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["list", "restore"] },
          backup_id: { type: "string", description: "An ID returned by list. Omit to select the latest backup." },
        },
        required: ["action"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "inspect_git",
      description:
        'Read-only git repository inspection: check branch and working-tree status (action: "status"), view recent commit history (action: "log"), read a file at a specific revision (action: "show"), view diffs between revisions or the working tree (action: "diff"), or list conflicted files / extract conflict hunks (action: "conflicts"). Never modifies repository state.',
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: [...INSPECT_GIT_ACTIONS],
            description: 'Inspection action: "status", "log", "show", "diff", or "conflicts".',
          },
          path: {
            type: "string",
            description:
              'File or directory path (absolute or relative to the workspace cwd). Required for "show"; optional filter for "diff", "status", and "log"; for "conflicts", omit to list all conflicted files or pass a file path to extract its conflict hunks.',
          },
          rev: {
            type: "string",
            description:
              'Git revision (e.g. HEAD, MERGE_HEAD, main, commit SHA, or range like main..HEAD for "log"). Required for "show"; optional base revision for "diff"; optional starting revision or range for "log".',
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
            description: `For "show": maximum lines to return (defaults to ${DEFAULT_READ_LINES}, max ${MAX_READ_LINES}). For "log": maximum commits to return (defaults to ${DEFAULT_GIT_LOG_LIMIT}, max ${MAX_GIT_LOG_LIMIT}).`,
          },
        },
        required: ["action"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "git_write",
      description:
        'Routine Git write operations: stage files or all changes (action: "stage", with optional tracked_only: true to skip untracked files), unstage files or all staged changes (action: "unstage"), create/amend a commit with a full message passed safely without shell quoting (action: "commit", with optional amend and allow_empty), finish/skip/abort an in-progress merge, rebase, cherry-pick, revert, or am (action: "continue", "skip", or "abort"), or resolve and stage a non-text/delete-modify/binary/submodule conflict (action: "resolve_conflict" with path and choice). Permission-gated.',
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["stage", "unstage", "commit", "continue", "abort", "skip", "resolve_conflict"],
            description:
              'Git write action: "stage", "unstage", "commit", "continue", "abort", "skip", or "resolve_conflict".',
          },
          paths: {
            type: "array",
            minItems: 1,
            maxItems: 500,
            items: { type: "string" },
            description: 'For "stage" or "unstage": literal file or folder paths to stage or unstage.',
          },
          all: {
            type: "boolean",
            description:
              'For "stage" or "unstage": stage or unstage all changes in scope. Cannot be combined with paths.',
          },
          tracked_only: {
            type: "boolean",
            description:
              'For "stage": stage only modifications and deletions of already-tracked files (git add -u); skips untracked files with all: true, and requires explicit paths to be tracked. Defaults to false.',
          },
          message: {
            type: "string",
            description: 'For "commit": commit message (supports multi-line text directly).',
          },
          amend: {
            type: "boolean",
            description:
              'For "commit": amend the previous commit instead of creating a new one. Defaults to false.',
          },
          allow_empty: {
            type: "boolean",
            description:
              'For "commit": allow creating a commit with no staged changes (--allow-empty). Defaults to false.',
          },
          choice: {
            type: "string",
            enum: ["ours", "theirs", "delete"],
            description:
              'For "resolve_conflict": pick "ours", "theirs", or "delete" for a conflicted entry (works for delete/modify, binary, submodule, or whole-file resolution) and stage the result.',
          },
          path: {
            type: "string",
            description:
              'Required conflicted file path for "resolve_conflict"; optional repository directory or file path when targeting a nested repository for "commit", "continue", "abort", "skip", or "all: true".',
          },
        },
        required: ["action"],
        additionalProperties: false,
      },
    },
  },
];
