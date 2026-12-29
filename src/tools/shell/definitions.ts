import { MAX_TIMER_DELAY_MS } from "../../config/types.js";
import { SCRIPT_LANGUAGES } from "../../shell.js";
import { SHELL_OUTPUT_PAGE_MAX_LINES, SHELL_OUTPUT_QUERY_MAX_CHARS } from "../../shellOutput.js";
import type { ToolDefinition } from "../../types.js";
import { MAX_FOREGROUND_TIMEOUT_MS, MAX_SUBAGENT_WAIT_TIMEOUT_MS } from "../common.js";

export const RUNTIME_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "shell",
      description:
        "Run a non-interactive command in the workspace cwd. Reserve for actual command execution (builds, tests, installs, git writes, etc.) — do not use for reading files, listing directories, finding/sorting files, searching text, or read-only git lookups when built-in tools (read_file, list_dir, glob, search_files, inspect_git) fit. For git checkout, switch, restore, reset, and clean, prefer a standalone command with literal arguments (and git -C <path> when targeting another directory) so consequence previews can run directly. Streams live stdout/stderr, supports per-call cancellation by ID, and returns status (completed, failed, timed_out, or cancelled), exit code, stdout, and stderr. Long commands should pass timeout_ms.",
      parameters: {
        type: "object",
        properties: {
          command: {
            type: "string",
            description: "Command text for the configured shell.",
          },
          timeout_ms: {
            type: "integer",
            minimum: 0,
            maximum: MAX_TIMER_DELAY_MS,
            description:
              `Timeout in milliseconds. Foreground commands default to the harness shell timeout (min 1000; max ${MAX_FOREGROUND_TIMEOUT_MS}, or the configured shell timeout when higher). Background and yield_ms auto-handoff commands follow background-job timeout rules: no timeout by default when omitted (0 disables timeout; max 86400000).`,
          },
          persistent: {
            type: "boolean",
            description: "For background servers, watchers, or interactive jobs kept open across turns (with background: true or yield_ms). Do not wait for them at turn end.",
          },
          background: {
            type: "boolean",
            description:
              "Start the command as a background job and return immediately. Runs without a timeout unless timeout_ms is specified. Use job_wait, job_output, job_input, job_kill, or job_list.",
          },
          yield_ms: {
            type: "integer",
            minimum: 500,
            maximum: MAX_FOREGROUND_TIMEOUT_MS,
            description:
              "Wait up to this many milliseconds for the command to finish; if it is still running, automatically hand it off to a background job and return its job_id and output so far instead of timing out. Cannot be combined with background: true.",
          },
          preview_id: {
            type: "string",
            description:
              "Single-use confirmation ID from a Git consequence preview. Repeat the exact same command with this ID to proceed.",
          },
        },
        required: ["command"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_snippet",
      description:
        "Run a one-off multi-line code snippet (via content) or an existing script file (via path) in the workspace cwd using a detected runtime. Avoids shell quoting and Windows runtime pitfalls. Do not use as a workaround for simple file reading, directory listing, file finding, or text searching when built-in tools (read_file, list_dir, glob, search_files) fit. For a script you plan to reuse or iterate on, save it to a file and run it via path. Returns exit code, stdout, and stderr.",
      parameters: {
        type: "object",
        properties: {
          language: {
            type: "string",
            enum: [...SCRIPT_LANGUAGES],
            description: "Runtime language: node, powershell, bash, or python.",
          },
          content: {
            type: "string",
            description: "Full one-off code snippet to execute. Provide either content or path, not both.",
          },
          path: {
            type: "string",
            description:
              "Path to an existing script file to execute (absolute or relative to the workspace cwd). Provide either content or path, not both.",
          },
          timeout_ms: {
            type: "integer",
            minimum: 1000,
            maximum: MAX_TIMER_DELAY_MS,
            description:
              `Timeout in milliseconds. Defaults to the harness shell timeout (min 1000; max ${MAX_FOREGROUND_TIMEOUT_MS}, or the configured shell timeout when higher).`,
          },
        },
        required: ["language"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "shell_output",
      description: "Read or search stdout or stderr from a saved shell output ID. Long lines and multiple matches can be paged using the returned start_line and start_column.",
      parameters: {
        type: "object",
        properties: {
          output_id: { type: "string", description: "ID from the shell result." },
          stream: { type: "string", enum: ["stdout", "stderr"], description: "Output stream. Defaults to stdout." },
          start_line: { type: "integer", minimum: 1, description: "Start at this line number. Defaults to 1." },
          start_column: { type: "integer", minimum: 1, description: "Start at this character position within start_line. Defaults to 1." },
          limit: { type: "integer", minimum: 1, maximum: SHELL_OUTPUT_PAGE_MAX_LINES, description: "Maximum returned excerpts. Defaults to 40." },
          query: { type: "string", maxLength: SHELL_OUTPUT_QUERY_MAX_CHARS, description: "Optional case-sensitive literal to match within a line." },
        },
        required: ["output_id"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "job_output",
      description:
        "Read the current status, exit code, and output of a background shell job. Pass since_last_read: true to read only new output since your previous check.",
      parameters: {
        type: "object",
        properties: {
          job_id: { type: "string", description: "Background job id." },
          since_last_read: {
            type: "boolean",
            description: "When true, return only new stdout/stderr produced since the previous job_output, job_wait, or handoff.",
          },
        },
        required: ["job_id"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "job_wait",
      description:
        "Wait for a background shell job to finish (or produce new output / match wait_for_pattern), up to timeout_ms, then return its status and output.",
      parameters: {
        type: "object",
        properties: {
          job_id: { type: "string", description: "Background job id." },
          timeout_ms: {
            type: "integer",
            minimum: 1000,
            maximum: MAX_TIMER_DELAY_MS,
            description:
              `Maximum wait in milliseconds. Defaults to the harness shell timeout (min 1000; max ${MAX_FOREGROUND_TIMEOUT_MS}, or the configured shell timeout when higher).`,
          },
          wait_for_output: {
            type: "boolean",
            description: "Return as soon as the job produces any unread output or finishes.",
          },
          wait_for_pattern: {
            type: "string",
            maxLength: SHELL_OUTPUT_QUERY_MAX_CHARS,
            description: "Return as soon as stdout or stderr contains this literal text (single line) or the job finishes.",
          },
          since_last_read: {
            type: "boolean",
            description: "When true, return only new stdout/stderr produced since the previous read or wait.",
          },
        },
        required: ["job_id"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "job_input",
      description:
        "Send text input and/or EOF to a running background shell job's stdin. Optionally set wait_ms to wait briefly for the response and return the new output.",
      parameters: {
        type: "object",
        properties: {
          job_id: { type: "string", description: "Background job id." },
          input: {
            type: "string",
            description: "Exact text to write to the job's stdin (include a trailing newline to press Enter).",
          },
          eof: {
            type: "boolean",
            description: "Close the job's stdin after writing input (if any).",
          },
          wait_ms: {
            type: "integer",
            minimum: 0,
            maximum: 30_000,
            description: "Optional milliseconds to wait for new output or job exit after sending input (0 to return immediately).",
          },
        },
        required: ["job_id"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "job_kill",
      description: "Terminate a running background shell job and its process tree.",
      parameters: {
        type: "object",
        properties: {
          job_id: { type: "string", description: "Background job id." },
        },
        required: ["job_id"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "job_list",
      description: "List background shell jobs started in this session.",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ask_user",
      description:
        "Ask the user a question through the client's form UI when a decision or missing detail is needed. Provide optional choices (the user can still enter a custom response), or omit choices for free text.",
      parameters: {
        type: "object",
        properties: {
          question: {
            type: "string",
            description: "Question or message to show the user.",
          },
          choices: {
            type: "array",
            items: { type: "string" },
            description:
              "Optional suggested choices (the user can also enter a custom response). Omit for free text only.",
          },
        },
        required: ["question"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "subagent",
      description:
        "Delegate an isolated task to a child subagent session. Use foreground (default) when your next step needs the answer, or pass background: true to continue other work while it runs. Multiple subagents can be invoked in parallel. Child sessions inherit workspace and external tools and cannot nest further.",
      parameters: {
        type: "object",
        properties: {
          description: { type: "string", description: "Required short title for the child session. Name it after the task you are delegating." },
          prompt: { type: "string", description: "Complete self-contained task prompt." },
          background: {
            type: "boolean",
            description:
              "Start the subagent in the background and return its subagent_id immediately. Use subagent_wait to collect the result, subagent_status to check progress, subagent_cancel to stop it, and subagent_send after it finishes.",
          },
        },
        required: ["description", "prompt"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "subagent_status",
      description:
        "Read a subagent's current status, turn count, active step/tool progress (while running), and final answer (when finished). Reading a finished background subagent marks its result as read.",
      parameters: {
        type: "object",
        properties: {
          subagent_id: { type: "string", description: "Subagent session id." },
        },
        required: ["subagent_id"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "subagent_wait",
      description:
        "Wait for a running background subagent to finish, up to timeout_ms, then return its status and final answer (or a timeout notice with current progress if still running).",
      parameters: {
        type: "object",
        properties: {
          subagent_id: { type: "string", description: "Subagent session id." },
          timeout_ms: {
            type: "integer",
            minimum: 1000,
            maximum: MAX_TIMER_DELAY_MS,
            description:
              `Maximum wait in milliseconds. Defaults to the harness shell timeout (min 1000; max ${MAX_SUBAGENT_WAIT_TIMEOUT_MS}, or the configured shell timeout when higher).`,
          },
        },
        required: ["subagent_id"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "subagent_send",
      description:
        "Continue a completed, failed, or cancelled subagent with a follow-up prompt (preserving its conversation history). Fails if the subagent is still running. Blocks until the follow-up finishes unless background: true is passed.",
      parameters: {
        type: "object",
        properties: {
          subagent_id: { type: "string", description: "Existing finished or stopped subagent session id." },
          prompt: { type: "string", description: "Follow-up task prompt for the subagent." },
          background: {
            type: "boolean",
            description:
              "Run the follow-up in the background and return immediately. Defaults to false (waits for the reply).",
          },
        },
        required: ["subagent_id", "prompt"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "subagent_cancel",
      description:
        "Cancel a running background subagent and any background work it started, waiting up to timeout_ms for it to unwind. If it is still unwinding when timeout_ms elapses, returns immediately so you can check subagent_status later.",
      parameters: {
        type: "object",
        properties: {
          subagent_id: { type: "string", description: "Running subagent session id." },
          timeout_ms: {
            type: "integer",
            minimum: 500,
            maximum: 60000,
            description: "Maximum time in milliseconds to wait for unwinding. Defaults to 10000.",
          },
        },
        required: ["subagent_id"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "subagent_list",
      description:
        "List subagents started in this session with their statuses, turn counts, and unread markers for uncollected background results.",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "update_todos",
      description:
        "Replace the current task checklist. Send the complete list of tasks with their statuses on each update.",
      parameters: {
        type: "object",
        properties: {
          todos: {
            type: "array",
            maxItems: 100,
            items: {
              type: "object",
              properties: {
                content: { type: "string", description: "Task description." },
                status: {
                  type: "string",
                  enum: ["pending", "in_progress", "completed"],
                  description: "Current task status.",
                },
                priority: {
                  type: "string",
                  enum: ["high", "medium", "low"],
                  description: "Task priority. Defaults to medium.",
                },
              },
              required: ["content", "status"],
              additionalProperties: false,
            },
          },
        },
        required: ["todos"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "skill",
      description:
        "Load the full instructions of a discovered workspace or personal skill by id. Provide path when disambiguating skills with the same id or reloading a skill already loaded in this session. Load a skill before following its instructions. Only use a manual-only skill when the user explicitly asks for it.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", description: "Skill id from the available skills list." },
          path: { type: "string", description: "Exact path of a discovered or previously loaded skill, when disambiguating or reloading it." },
        },
        required: ["id"],
        additionalProperties: false,
      },
    },
  },
];
