import type { ToolDefinition } from "../../types.js";

export const EDIT_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "diff_turn",
      description: "Show built-in file changes from one of the last 10 recorded turns in this session. Defaults to the latest checkpoint. Use path and offset to page through one file.",
      parameters: {
        type: "object",
        properties: {
          turn_id: { type: "string" },
          path: { type: "string" },
          offset: { type: "integer", minimum: 0, description: "Character offset into both snapshots, in UTF-16 code units. Requires path. Use the next_offset from the previous result." },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "restore_turn",
      description: "After explicit user confirmation, revert changes from one of the last 10 recorded turns in this session. Defaults to the latest checkpoint. Pass path to restore one file (even from an incomplete turn, when that file's snapshot is intact). Refuses stale files or whole-turn restore of incomplete checkpoints, and preserves the Git index.",
      parameters: {
        type: "object",
        properties: { turn_id: { type: "string" }, path: { type: "string" } },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description:
        "Create or overwrite a complete text file. Parent directories are created.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path." },
          content: { type: "string", description: "Complete UTF-8 file contents." },
        },
        required: ["path", "content"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_file",
      description: "Delete a regular file or recursively delete a folder by literal path, or delete up to 100 files or folders matching a workspace-relative glob. Glob matching honors gitignore by default. Deleting a folder includes all of its contents. Matching globs, paths named .git or inside .git, and folders containing .git or a workspace root return a preview. Review it and repeat the exact call with its preview_id to confirm. In Full Access, model confirmation is sufficient.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Literal file or folder path. Supply either path or pattern." },
          pattern: { type: "string", description: "Glob relative to the working directory, such as scratch/**/*.tmp. End with / to match only folders. Supply either path or pattern." },
          include_ignored: { type: "boolean", description: "Allow the glob to match Git-ignored files and folders. Requires pattern. Defaults to false." },
          preview_id: { type: "string", description: "Confirmation ID returned by the delete preview. Repeat the same arguments with this ID to proceed." },
        },
        additionalProperties: false,
      },
    },
  },
  ...(["move_file", "copy_file"] as const).map((name): ToolDefinition => ({
    type: "function",
    function: {
      name,
      description: `${name === "move_file" ? "Move or rename" : "Copy"} a regular file to an exact destination path. Parent directories are created as needed.`,
      parameters: {
        type: "object",
        properties: {
          source: { type: "string", description: "Literal source file path." },
          destination: { type: "string", description: "Literal destination file path, including the filename." },
          overwrite: { type: "boolean", description: "Allow replacing an existing regular destination file. Defaults to false." },
        },
        required: ["source", "destination"],
        additionalProperties: false,
      },
    },
  })),
  {
    type: "function",
    function: {
      name: "edit_file",
      description:
        "Replace exact text in an existing file. old_string must match uniquely unless replace_all is true.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path." },
          old_string: {
            type: "string",
            description: "Exact text to replace, including whitespace.",
          },
          new_string: {
            type: "string",
            description: "Replacement text. Use an empty string to delete.",
          },
          replace_all: {
            type: "boolean",
            description: "Replace every exact occurrence. Defaults to false.",
          },
        },
        required: ["path", "old_string", "new_string"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_batch",
      description:
        "Apply multiple exact text replacements across one or more files as one permission-gated operation. All edits are validated before anything is written.",
      parameters: {
        type: "object",
        properties: {
          edits: {
            type: "array",
            minItems: 1,
            maxItems: 100,
            items: {
              type: "object",
              properties: {
                path: { type: "string", description: "File path." },
                old_string: {
                  type: "string",
                  description: "Exact text to replace, including whitespace.",
                },
                new_string: {
                  type: "string",
                  description: "Replacement text. Use an empty string to delete.",
                },
                replace_all: {
                  type: "boolean",
                  description: "Replace every exact occurrence. Defaults to false.",
                },
              },
              required: ["path", "old_string", "new_string"],
              additionalProperties: false,
            },
          },
        },
        required: ["edits"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "apply_patch",
      description:
        "Apply a unified diff patch to one or more files in one permission-gated operation, or validate it without writing using dry_run: true (optionally against a git revision via rev). Provide either patch text or an edits array. All changes are validated before writing.",
      parameters: {
        type: "object",
        properties: {
          patch: {
            type: "string",
            description: "Unified diff text with ---/+++ file headers and @@ hunks.",
          },
          edits: {
            type: "array",
            minItems: 1,
            maxItems: 100,
            items: {
              type: "object",
              properties: {
                path: { type: "string" },
                old_string: { type: "string" },
                new_string: { type: "string" },
                replace_all: { type: "boolean" },
              },
              required: ["path", "old_string", "new_string"],
              additionalProperties: false,
            },
          },
          dry_run: {
            type: "boolean",
            description:
              "Validate whether the patch or edits apply cleanly without writing any files or requiring edit approval. Defaults to false.",
          },
          rev: {
            type: "string",
            description:
              "Optional git revision (e.g. HEAD, main, commit SHA) to validate against instead of the working tree. Requires dry_run: true.",
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "resolve_conflicts",
      description:
        'Resolve Git merge conflict hunks in a text file by hunk index (matching inspect_git action "conflicts"). Supports standard 2-way and diff3 conflict markers. Every hunk must be resolved via resolutions and/or default_choice, and the resulting file is validated to contain no remaining conflict markers before writing atomically. Note: writes the resolved file to disk without staging it—run git_write (action: "stage") afterward to mark it resolved in Git (for binary, delete/modify, or submodule conflicts, use git_write action "resolve_conflict").',
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Path to the conflicted file.",
          },
          resolutions: {
            type: "array",
            minItems: 1,
            maxItems: 200,
            description: "Per-hunk conflict resolutions.",
            items: {
              type: "object",
              properties: {
                index: {
                  type: "integer",
                  minimum: 1,
                  description: "1-based conflict hunk index.",
                },
                choice: {
                  type: "string",
                  enum: ["ours", "theirs", "both", "custom"],
                  description: 'Resolution strategy: "ours", "theirs", "both", or "custom".',
                },
                content: {
                  type: "string",
                  description: 'Replacement text when choice is "custom" (use "" to delete the hunk).',
                },
              },
              required: ["index", "choice"],
              additionalProperties: false,
            },
          },
          default_choice: {
            type: "string",
            enum: ["ours", "theirs", "both"],
            description:
              "Optional default strategy applied to any conflict hunk not listed in resolutions.",
          },
          fingerprint: {
            type: "string",
            description:
              'Optional file fingerprint returned by inspect_git (action: "conflicts"). When supplied, refuses to write if the file changed since inspection.',
          },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
];
