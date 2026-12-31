import type { ToolDescriptor } from "../types.js";
import type { Workspace } from "../workspace.js";
import { GIT_BACKUP_ID } from "../gitBackups/id.js";
import { booleanArg, DEFAULT_SEARCH_CONTEXT_LINES, DEFAULT_SEARCH_MATCHES, effectiveToolTimeoutMax, integerArg, locationsFor, MAX_FOREGROUND_TIMEOUT_MS, MAX_READ_LINES, MAX_SCRIPT_CONTENT_CHARS, MAX_SUBAGENT_WAIT_TIMEOUT_MS, parseAskUserArgs, quotedPreview, requiredString, stringArg, ToolInputError } from "./common.js";
import { TOOL_DEFINITIONS } from "./definitions.js";
import { parseReadSlicesArg } from "./read/slices.js";
import { parseListDirArgs } from "./read/listDir.js";
import { parseSearchFilesArgs } from "./search/args.js";
import { parseGlobArgs } from "./search/glob.js";
import { describeFileOperation, parseEditSpecs } from "./edit/ops.js";
import { parseResolveConflictsArgs } from "./edit/conflicts.js";
import { describeReplaceInFiles } from "./edit/replaceInFiles.js";
import { parseApplyPatchOptions, parseUnifiedPatch } from "./edit/patch.js";
import { parseScriptLanguageArg } from "./shell/process.js";
import { MAX_BACKGROUND_JOB_TIMEOUT_MS, parseShellOutputArgs } from "./shell/jobs.js";
import { parseInspectGitArgs } from "./git/exec.js";
import { parseGitWriteArgs } from "./git/write.js";
import { parseWebFetchArgs, parseWebSearchArgs, webFetchSiteKey } from "./web/html.js";

export function describeToolCall(
  name: string,
  args: Record<string, unknown>,
  workspace: Workspace,
  options?: { shellTimeoutMs?: number },
): ToolDescriptor {
  switch (name) {
    case "read_file": {
      const rawPath = stringArg(args, "path", { optional: true });
      const rawPaths = args.paths;
      const rawSlices = args.slices;
      const providedTargets = [rawPath !== undefined, rawPaths !== undefined, rawSlices !== undefined].filter(Boolean).length;
      if (providedTargets !== 1) {
        throw new ToolInputError('Provide exactly one of "path", "paths", or "slices".');
      }
      const outline = booleanArg(args, "outline") === true;
      const topLevelOnly = booleanArg(args, "top_level_only") === true;
      const metadataOnly = booleanArg(args, "metadata_only") === true;
      const rawSymbol = stringArg(args, "symbol", { optional: true });
      let symbol: string | undefined;
      if (rawSymbol !== undefined) {
        const trimmed = rawSymbol.trim();
        if (trimmed.length === 0) {
          throw new ToolInputError('Argument "symbol" cannot be empty.');
        }
        symbol = trimmed;
      }
      if (topLevelOnly && !outline) {
        throw new ToolInputError('Argument "top_level_only" can only be used with "outline: true".');
      }
      const offset = integerArg(args, "offset", { optional: true, min: 1 });
      const limit = integerArg(args, "limit", { optional: true, min: 1, max: MAX_READ_LINES });
      if (rawSlices !== undefined) {
        if (
          outline ||
          topLevelOnly ||
          metadataOnly ||
          symbol !== undefined ||
          offset !== undefined ||
          limit !== undefined ||
          args.cursor !== undefined
        ) {
          throw new ToolInputError(
            'Argument "slices" cannot be combined with "offset", "limit", "cursor", "outline", "top_level_only", "metadata_only", or "symbol".',
          );
        }
        const slices = parseReadSlicesArg(rawSlices);
        const resolvedSlices = slices.map((slice) => ({
          path: workspace.resolveReadableFile(slice.path),
          ...(slice.offset === undefined ? {} : { offset: slice.offset }),
          ...(slice.limit === undefined ? {} : { limit: slice.limit }),
        }));
        const uniquePaths = [...new Set(resolvedSlices.map((slice) => slice.path))];
        return {
          name,
          title: `Read ${resolvedSlices.length} ${resolvedSlices.length === 1 ? "slice" : "slices"}`,
          kind: "read",
          rawInput: { slices: resolvedSlices },
          locations: uniquePaths.flatMap((p) => locationsFor(p)),
          requiresPermission: false,
        };
      }
      if (rawPaths !== undefined) {
        if (!Array.isArray(rawPaths) || rawPaths.length === 0 || rawPaths.length > 50) {
          throw new ToolInputError('Argument "paths" must be an array of 1 to 50 non-empty path strings.');
        }
        const inputPaths: string[] = [];
        for (const item of rawPaths) {
          if (typeof item !== "string" || item.trim().length === 0) {
            throw new ToolInputError('Argument "paths" must be an array of 1 to 50 non-empty path strings.');
          }
          inputPaths.push(item);
        }
        if (metadataOnly === outline) {
          throw new ToolInputError('Argument "paths" requires either "metadata_only: true" or "outline: true" (not both).');
        }
        if (symbol !== undefined || offset !== undefined || limit !== undefined || args.cursor !== undefined) {
          throw new ToolInputError('Argument "paths" cannot be combined with "offset", "limit", "cursor", or "symbol".');
        }
        const resolvedPaths = inputPaths.map((p) => workspace.resolveReadableFile(p));
        return {
          name,
          title: metadataOnly ? `Inspect ${resolvedPaths.length} files` : `Outline ${resolvedPaths.length} files`,
          kind: "read",
          rawInput: metadataOnly
            ? { paths: resolvedPaths, metadata_only: true }
            : { paths: resolvedPaths, outline: true, ...(topLevelOnly ? { top_level_only: true } : {}) },
          locations: resolvedPaths.flatMap((p) => locationsFor(p)),
          requiresPermission: false,
        };
      }
      const inputPath = rawPath!;
      if (inputPath.trim().length === 0) {
        throw new ToolInputError('Argument "path" cannot be empty.');
      }
      if (
        symbol !== undefined &&
        (outline || topLevelOnly || metadataOnly || offset !== undefined || limit !== undefined || args.cursor !== undefined)
      ) {
        throw new ToolInputError(
          'Argument "symbol" cannot be combined with "offset", "limit", "cursor", "outline", "top_level_only", or "metadata_only".',
        );
      }
      const filePath = workspace.resolveReadableFile(inputPath);
      const display = workspace.display(filePath);
      return {
        name,
        title:
          symbol !== undefined
            ? `Read symbol "${quotedPreview(symbol, 48)}" in ${display}`
            : metadataOnly
              ? `Inspect ${display}`
              : outline
                ? `Outline ${display}`
                : `Read ${display}`,
        kind: "read",
        rawInput:
          symbol !== undefined
            ? { path: filePath, symbol }
            : metadataOnly
              ? { path: filePath, metadata_only: true }
              : outline
                ? {
                    path: filePath,
                    outline: true,
                    ...(topLevelOnly ? { top_level_only: true } : {}),
                    ...(offset === undefined ? {} : { offset }),
                    ...(limit === undefined ? {} : { limit }),
                  }
                : {
                    path: filePath,
                    ...(offset === undefined ? {} : { offset }),
                    ...(limit === undefined ? {} : { limit }),
                  },
        locations: locationsFor(filePath),
        requiresPermission: false,
      };
    }
    case "list_dir": {
      const parsed = parseListDirArgs(args);
      const dirPath = workspace.resolve(parsed.inputPath, "read");
      const display = workspace.display(dirPath);
      return {
        name,
        title: parsed.summary ? `Summarize ${display}` : `List ${display}`,
        kind: "search",
        rawInput: parsed.summary
          ? {
              path: dirPath,
              summary: true,
              depth: parsed.depth,
              ...(parsed.includeNoisy ? { include_noisy: true } : {}),
              ...(parsed.includeIgnored ? { include_ignored: true } : {}),
            }
          : { path: dirPath },
        locations: locationsFor(dirPath),
        requiresPermission: false,
      };
    }
    case "restore_git": {
      const action = requiredString(args, "action");
      const id = stringArg(args, "backup_id", { optional: true });
      if (action !== "list" && action !== "restore") throw new ToolInputError('Argument "action" must be "list" or "restore".');
      if (id !== undefined && (action === "list" || !GIT_BACKUP_ID.test(id))) {
        throw new ToolInputError('Provide a valid "backup_id" from the list when restoring.');
      }
      return {
        name,
        title: action === "list" ? "List Git backups" : "Restore Git backup",
        kind: action === "list" ? "read" : "edit",
        rawInput: { action, ...(id === undefined ? {} : { backup_id: id }) },
        requiresPermission: false,
      };
    }
    case "inspect_git": {
      const parsed = parseInspectGitArgs(args, workspace);
      const display = parsed.resolvedPath === undefined ? undefined : workspace.display(parsed.resolvedPath);
      let title: string;
      if (parsed.action === "show") {
        title = `Git show ${display} @ ${parsed.rev}`;
      } else if (parsed.action === "diff") {
        const range =
          parsed.staged
            ? parsed.rev !== undefined
              ? `${parsed.rev} (staged)`
              : "staged"
            : parsed.revB !== undefined
              ? `${parsed.rev ?? "HEAD"}..${parsed.revB}`
              : parsed.rev ?? "working tree";
        title = `Git diff ${range}${display === undefined ? "" : ` (${display})`}`;
      } else if (parsed.action === "status") {
        title = display === undefined ? "Git status" : `Git status (${display})`;
      } else if (parsed.action === "log") {
        title = `Git log${parsed.rev === undefined ? "" : ` ${parsed.rev}`}${display === undefined ? "" : ` (${display})`}`;
      } else {
        title = display === undefined ? "Git list conflicts" : `Git conflicts in ${display}`;
      }
      return {
        name,
        title,
        kind: "read",
        rawInput: {
          action: parsed.action,
          ...(parsed.resolvedPath === undefined ? {} : { path: parsed.resolvedPath }),
          ...(parsed.rev === undefined ? {} : { rev: parsed.rev }),
          ...(parsed.revB === undefined ? {} : { rev_b: parsed.revB }),
          ...(parsed.staged ? { staged: true } : {}),
          ...(parsed.statOnly ? { stat_only: true } : {}),
          ...(parsed.action === "log" ? { limit: parsed.limit } : {}),
        },
        ...(parsed.resolvedPath === undefined ? {} : { locations: locationsFor(parsed.resolvedPath) }),
        requiresPermission: false,
      };
    }
    case "git_write": {
      const parsed = parseGitWriteArgs(args, workspace);
      let title: string;
      let locations: { path: string }[] | undefined;
      if (parsed.action === "commit") {
        const firstLine = parsed.message!.split(/\r?\n/u)[0] ?? parsed.message!;
        title = `${parsed.amend ? "Git amend commit" : "Git commit"}${parsed.allowEmpty ? " (empty allowed)" : ""}: "${quotedPreview(firstLine, 72)}"`;
        if (parsed.resolvedPath !== undefined) {
          locations = locationsFor(parsed.resolvedPath);
        }
      } else if (parsed.action === "continue" || parsed.action === "abort" || parsed.action === "skip") {
        const suffix =
          parsed.resolvedPath === undefined ? "" : ` (${workspace.display(parsed.resolvedPath)})`;
        title = `Git ${parsed.action} in-progress operation${suffix}`;
        if (parsed.resolvedPath !== undefined) {
          locations = locationsFor(parsed.resolvedPath);
        }
      } else if (parsed.action === "resolve_conflict") {
        const display = workspace.display(parsed.resolvedPath!);
        title = `Git resolve conflict (${parsed.choice}) on ${display}`;
        locations = locationsFor(parsed.resolvedPath!);
      } else {
        const verb =
          parsed.action === "stage"
            ? parsed.trackedOnly
              ? "Git stage tracked"
              : "Git stage"
            : "Git unstage";
        if (parsed.all) {
          const target = parsed.resolvedPath === undefined ? "all changes" : `all changes in ${workspace.display(parsed.resolvedPath)}`;
          title = `${verb} ${target}`;
          if (parsed.resolvedPath !== undefined) {
            locations = locationsFor(parsed.resolvedPath);
          }
        } else {
          const displays = parsed.paths!.map((p) => workspace.display(p));
          const previewList =
            displays.length <= 3
              ? displays.join(", ")
              : `${displays.slice(0, 3).join(", ")} (+${displays.length - 3} more)`;
          title = `${verb} ${displays.length} path(s): ${previewList}`;
          locations = parsed.paths!.flatMap((p) => locationsFor(p));
        }
      }
      return {
        name,
        title,
        kind: "execute",
        rawInput: {
          action: parsed.action,
          ...(parsed.paths === undefined ? {} : { paths: parsed.paths }),
          ...(parsed.all ? { all: true } : {}),
          ...(parsed.trackedOnly ? { tracked_only: true } : {}),
          ...(parsed.message === undefined ? {} : { message: parsed.message }),
          ...(parsed.amend ? { amend: true } : {}),
          ...(parsed.allowEmpty ? { allow_empty: true } : {}),
          ...(parsed.choice === undefined ? {} : { choice: parsed.choice }),
          ...(parsed.resolvedPath === undefined ? {} : { path: parsed.resolvedPath }),
        },
        ...(locations === undefined ? {} : { locations }),
        requiresPermission: true,
      };
    }
    case "search_files": {
      const parsed = parseSearchFilesArgs(args);
      const resolvedPaths = parsed.inputPaths.map((p) => workspace.resolve(p, "read"));
      const displayTarget =
        resolvedPaths.length === 1
          ? workspace.display(resolvedPaths[0]!)
          : `${resolvedPaths.length} paths`;
      return {
        name,
        title: `Search "${quotedPreview(parsed.pattern, 48)}" in ${displayTarget}`,
        kind: "search",
        rawInput: {
          pattern: parsed.pattern,
          ...(parsed.multiPath ? { paths: resolvedPaths } : { path: resolvedPaths[0]! }),
          ...(parsed.caseSensitive ? { case_sensitive: true } : {}),
          ...(parsed.maxResults !== DEFAULT_SEARCH_MATCHES ? { max_results: parsed.maxResults } : {}),
          ...(parsed.contextLines !== (parsed.outputMode === "content" ? DEFAULT_SEARCH_CONTEXT_LINES : 0)
            ? { context_lines: parsed.contextLines }
            : {}),
          ...(parsed.literal ? { literal: true } : {}),
          ...(parsed.multiline ? { multiline: true } : {}),
          ...(parsed.include === undefined ? {} : { include: parsed.include }),
          ...(parsed.exclude === undefined ? {} : { exclude: parsed.exclude }),
          ...(parsed.includeNoisy ? { include_noisy: true } : {}),
          ...(parsed.includeIgnored ? { include_ignored: true } : {}),
          ...(parsed.cursor === undefined ? {} : { cursor: parsed.cursor }),
          ...(parsed.outputMode !== "content" ? { output_mode: parsed.outputMode } : {}),
        },
        locations: resolvedPaths.flatMap((p) => locationsFor(p)),
        requiresPermission: false,
      };
    }
    case "web_fetch": {
      const input = parseWebFetchArgs(args);
      const site = webFetchSiteKey(input.url);
      return {
        name,
        title: `Fetch ${input.url} (approves ${site} for this conversation)`,
        kind: "fetch",
        rawInput: {
          url: input.url,
          ...(input.format === undefined ? {} : { format: input.format }),
          ...(input.timeoutMs === undefined ? {} : { timeout_ms: input.timeoutMs }),
          ...(input.offset === undefined ? {} : { offset: input.offset }),
          ...(input.maxChars === undefined ? {} : { max_chars: input.maxChars }),
          ...(input.search === undefined ? {} : { search: input.search }),
          ...(input.fullPage === undefined ? {} : { full_page: input.fullPage }),
          ...(input.noCache === undefined ? {} : { no_cache: input.noCache }),
        },
        requiresPermission: true,
      };
    }
    case "web_search": {
      const input = parseWebSearchArgs(args);
      return {
        name,
        title: `Search web "${quotedPreview(input.query, 48)}"`,
        kind: "search",
        rawInput: {
          query: input.query,
          ...(input.limit === undefined ? {} : { limit: input.limit }),
          ...(input.allowedDomains === undefined ? {} : { allowed_domains: input.allowedDomains }),
          ...(input.blockedDomains === undefined ? {} : { blocked_domains: input.blockedDomains }),
        },
        requiresPermission: false,
      };
    }
    case "glob": {
      const parsed = parseGlobArgs(args);
      const resolvedPaths = parsed.inputPaths.map((p) => workspace.resolve(p, "read"));
      const displayTarget =
        resolvedPaths.length === 1
          ? workspace.display(resolvedPaths[0]!)
          : `${resolvedPaths.length} paths`;
      return {
        name,
        title: `Glob ${quotedPreview(parsed.pattern, 60)} in ${displayTarget}`,
        kind: "search",
        rawInput: {
          pattern: parsed.pattern,
          ...(parsed.multiPath ? { paths: resolvedPaths } : { path: resolvedPaths[0]! }),
          ...(parsed.entryType !== "files" ? { type: parsed.entryType } : {}),
          ...(parsed.modifiedWithin === undefined ? {} : { modified_within: parsed.modifiedWithin }),
          ...(parsed.modifiedSince === undefined ? {} : { modified_since: parsed.modifiedSince }),
          ...(parsed.minBytes === undefined ? {} : { min_bytes: parsed.minBytes }),
          ...(parsed.maxBytes === undefined ? {} : { max_bytes: parsed.maxBytes }),
          ...(parsed.minLines === undefined ? {} : { min_lines: parsed.minLines }),
          ...(parsed.maxLines === undefined ? {} : { max_lines: parsed.maxLines }),
          ...(parsed.includeStats ? { include_stats: true } : {}),
          ...(parsed.sort !== "path" ? { sort: parsed.sort } : {}),
          ...(parsed.explicitLimit === undefined ? {} : { limit: parsed.explicitLimit }),
          ...(parsed.includeNoisy ? { include_noisy: true } : {}),
          ...(parsed.includeIgnored ? { include_ignored: true } : {}),
          ...(parsed.cursor === undefined ? {} : { cursor: parsed.cursor }),
        },
        locations: resolvedPaths.flatMap((p) => locationsFor(p)),
        requiresPermission: false,
      };
    }
    case "write_file": {
      const inputPath = requiredString(args, "path");
      requiredString(args, "content");
      const filePath = workspace.resolve(inputPath, "write");
      const display = workspace.display(filePath);
      return {
        name,
        title: `Write ${display}`,
        kind: "edit",
        rawInput: { path: filePath },
        locations: locationsFor(filePath),
        requiresPermission: true,
      };
    }
    case "delete_file":
    case "move_file":
    case "copy_file":
      return describeFileOperation(name, args, workspace);
    case "edit_file": {
      const inputPath = requiredString(args, "path");
      const oldString = requiredString(args, "old_string");
      requiredString(args, "new_string");
      if (oldString.length === 0) {
        throw new ToolInputError("Argument \"old_string\" cannot be empty.");
      }
      const filePath = workspace.resolve(inputPath, "write");
      const display = workspace.display(filePath);
      return {
        name,
        title: `Edit ${display}`,
        kind: "edit",
        rawInput: { path: filePath },
        locations: locationsFor(filePath),
        requiresPermission: true,
      };
    }
    case "edit_batch": {
      const edits = parseEditSpecs(args.edits).map((edit) => ({
        ...edit,
        absolutePath: workspace.resolve(edit.path, "write"),
      }));
      const locations = edits.map((edit) => ({ path: edit.absolutePath }));
      const uniqueFiles = new Set(edits.map((edit) => edit.absolutePath));
      return {
        name,
        title: `Batch edit ${uniqueFiles.size} file(s) (${edits.length} edit(s))`,
        kind: "edit",
        rawInput: {
          edits: edits.map((edit) => ({
            path: edit.absolutePath,
            old_string: edit.oldString,
            new_string: edit.newString,
            ...(edit.replaceAll ? { replace_all: true } : {}),
          })),
        },
        locations,
        requiresPermission: true,
      };
    }
    case "apply_patch": {
      const { dryRun, rev } = parseApplyPatchOptions(args);
      const hasPatch = args.patch !== undefined;
      const hasEdits = args.edits !== undefined;
      if (hasPatch === hasEdits) {
        throw new ToolInputError('Provide either "patch" or "edits", not both.');
      }
      const resolveMode = dryRun ? "read" : "write";
      const resolveTarget = (target: string): string =>
        dryRun && rev !== undefined
          ? workspace.resolveLexical(target, "read")
          : workspace.resolve(target, resolveMode);
      const revSuffix = rev === undefined ? "" : ` @ ${rev}`;
      if (hasEdits) {
        const edits = parseEditSpecs(args.edits).map((edit) => ({
          ...edit,
          absolutePath: resolveTarget(edit.path),
        }));
        const uniqueCount = new Set(edits.map((edit) => edit.absolutePath)).size;
        return {
          name,
          title: dryRun
            ? `Dry-run edits on ${uniqueCount} file(s)${revSuffix}`
            : `Apply edits to ${uniqueCount} file(s)`,
          kind: dryRun ? "read" : "edit",
          rawInput: {
            edits: edits.map((edit) => ({
              path: edit.absolutePath,
              old_string: edit.oldString,
              new_string: edit.newString,
              ...(edit.replaceAll ? { replace_all: true } : {}),
            })),
            ...(dryRun ? { dry_run: true } : {}),
            ...(rev === undefined ? {} : { rev }),
          },
          locations: edits.map((edit) => ({ path: edit.absolutePath })),
          requiresPermission: !dryRun,
        };
      }
      if (typeof args.patch !== "string" || args.patch.trim().length === 0) {
        throw new ToolInputError('Argument "patch" must be a non-empty unified diff string.');
      }
      const files = parseUnifiedPatch(args.patch);
      const paths = files.map((file) => {
        const relative = file.newPath ?? file.oldPath;
        if (relative === null) throw new ToolInputError("Patch target path is missing.");
        return resolveTarget(relative);
      });
      return {
        name,
        title: dryRun
          ? `Dry-run patch on ${paths.length} file(s)${revSuffix}`
          : `Apply patch to ${paths.length} file(s)`,
        kind: dryRun ? "read" : "edit",
        rawInput: {
          patch: args.patch.slice(0, 10_000),
          ...(dryRun ? { dry_run: true } : {}),
          ...(rev === undefined ? {} : { rev }),
        },
        locations: paths.map((filePath) => ({ path: filePath })),
        requiresPermission: !dryRun,
      };
    }
    case "resolve_conflicts": {
      const parsed = parseResolveConflictsArgs(args);
      const filePath = workspace.resolve(parsed.inputPath, "write");
      const display = workspace.display(filePath);
      return {
        name,
        title: `Resolve conflicts in ${display}`,
        kind: "edit",
        rawInput: {
          path: filePath,
          ...(parsed.resolutions.length > 0 ? { resolutions: parsed.resolutions } : {}),
          ...(parsed.defaultChoice === undefined ? {} : { default_choice: parsed.defaultChoice }),
          ...(parsed.fingerprint === undefined ? {} : { fingerprint: parsed.fingerprint }),
        },
        locations: locationsFor(filePath),
        requiresPermission: true,
      };
    }
    case "replace_in_files":
      return describeReplaceInFiles(args, workspace);
    case "shell": {
      const command = requiredString(args, "command");
      if (command.trim().length === 0) {
        throw new ToolInputError("Argument \"command\" cannot be empty.");
      }
      const background = booleanArg(args, "background");
      const persistent = booleanArg(args, "persistent");
      const yieldMs = integerArg(args, "yield_ms", {
        optional: true,
        min: 500,
        max: MAX_FOREGROUND_TIMEOUT_MS,
      });
      if (background === true && yieldMs !== undefined) {
        throw new ToolInputError("yield_ms cannot be combined with background: true.");
      }
      if (persistent && !background && yieldMs === undefined) {
        throw new ToolInputError("persistent requires background: true or yield_ms.");
      }
      const previewId = stringArg(args, "preview_id", { optional: true });
      if (previewId !== undefined && previewId.trim().length === 0) {
        throw new ToolInputError("Argument \"preview_id\" cannot be empty.");
      }
      const timeoutMs =
        background === true || yieldMs !== undefined
          ? integerArg(args, "timeout_ms", {
              optional: true,
              min: 0,
              max: MAX_BACKGROUND_JOB_TIMEOUT_MS,
            })
          : integerArg(args, "timeout_ms", {
              optional: true,
              min: 1000,
              max: effectiveToolTimeoutMax(MAX_FOREGROUND_TIMEOUT_MS, options?.shellTimeoutMs),
            });
      return {
        name,
        title: `${background === true ? "Run background" : "Run"} ${quotedPreview(command)}`,
        kind: "execute",
        rawInput: {
          command,
          ...(timeoutMs === undefined ? {} : { timeout_ms: timeoutMs }),
          ...(persistent === undefined ? {} : { persistent }),
          ...(background === undefined ? {} : { background }),
          ...(yieldMs === undefined ? {} : { yield_ms: yieldMs }),
          ...(previewId === undefined ? {} : { preview_id: previewId }),
        },
        requiresPermission: true,
      };
    }
    case "run_snippet": {
      const language = parseScriptLanguageArg(args);
      const content = stringArg(args, "content", { optional: true });
      const inputPath = stringArg(args, "path", { optional: true });
      if ((content === undefined) === (inputPath === undefined)) {
        throw new ToolInputError('Provide either "content" or "path", not both.');
      }
      const timeoutMs = integerArg(args, "timeout_ms", {
        optional: true,
        min: 1000,
        max: effectiveToolTimeoutMax(MAX_FOREGROUND_TIMEOUT_MS, options?.shellTimeoutMs),
      });
      if (inputPath !== undefined) {
        if (inputPath.trim().length === 0) {
          throw new ToolInputError('Argument "path" cannot be empty.');
        }
        const filePath = workspace.resolve(inputPath, "read");
        const display = workspace.display(filePath);
        return {
          name,
          title: `Run ${language} file ${display}`,
          kind: "execute",
          rawInput: {
            language,
            path: filePath,
            ...(timeoutMs === undefined ? {} : { timeout_ms: timeoutMs }),
          },
          locations: locationsFor(filePath),
          requiresPermission: true,
        };
      }
      const snippet = content!;
      if (snippet.trim().length === 0) {
        throw new ToolInputError('Argument "content" cannot be empty.');
      }
      if (snippet.length > MAX_SCRIPT_CONTENT_CHARS) {
        throw new ToolInputError(
          `Argument "content" exceeds maximum length of ${MAX_SCRIPT_CONTENT_CHARS} characters.`,
        );
      }
      const lineCount = snippet.split(/\r?\n/u).length;
      return {
        name,
        title: `Run ${language} snippet (${lineCount} ${lineCount === 1 ? "line" : "lines"}): ${quotedPreview(snippet)}`,
        kind: "execute",
        rawInput: {
          language,
          command: snippet,
          content: snippet,
          ...(timeoutMs === undefined ? {} : { timeout_ms: timeoutMs }),
        },
        requiresPermission: true,
      };
    }
    case "shell_output": {
      const { id, stream, query } = parseShellOutputArgs(args);
      return {
        name,
        title: `${query === undefined ? "Read" : "Search"} saved shell ${stream}`,
        kind: query === undefined ? "read" : "search",
        rawInput: { ...args, output_id: id, stream },
        requiresPermission: false,
      };
    }
    case "job_output": {
      const jobId = requiredString(args, "job_id");
      if (jobId.trim().length === 0) throw new ToolInputError("Argument \"job_id\" cannot be empty.");
      const sinceLastRead = booleanArg(args, "since_last_read");
      return {
        name,
        title: `Read job ${jobId} output`,
        kind: "read",
        rawInput: {
          job_id: jobId,
          ...(sinceLastRead === undefined ? {} : { since_last_read: sinceLastRead }),
        },
        requiresPermission: false,
      };
    }
    case "job_wait": {
      const jobId = requiredString(args, "job_id");
      if (jobId.trim().length === 0) throw new ToolInputError("Argument \"job_id\" cannot be empty.");
      const timeoutMs = integerArg(args, "timeout_ms", {
        optional: true,
        min: 1000,
        max: effectiveToolTimeoutMax(MAX_FOREGROUND_TIMEOUT_MS, options?.shellTimeoutMs),
      });
      const waitForOutput = booleanArg(args, "wait_for_output");
      const waitForPattern = stringArg(args, "wait_for_pattern", { optional: true });
      const sinceLastRead = booleanArg(args, "since_last_read");
      return {
        name,
        title: `Wait for job ${jobId}`,
        kind: "execute",
        rawInput: {
          job_id: jobId,
          ...(timeoutMs === undefined ? {} : { timeout_ms: timeoutMs }),
          ...(waitForOutput === undefined ? {} : { wait_for_output: waitForOutput }),
          ...(waitForPattern === undefined ? {} : { wait_for_pattern: waitForPattern }),
          ...(sinceLastRead === undefined ? {} : { since_last_read: sinceLastRead }),
        },
        requiresPermission: false,
      };
    }
    case "job_input": {
      const jobId = requiredString(args, "job_id");
      if (jobId.trim().length === 0) throw new ToolInputError("Argument \"job_id\" cannot be empty.");
      const input = stringArg(args, "input", { optional: true });
      const eof = booleanArg(args, "eof");
      if (input === undefined && eof !== true) {
        throw new ToolInputError('Provide "input" or set "eof": true.');
      }
      const waitMs = integerArg(args, "wait_ms", { optional: true, min: 0, max: 30_000 });
      return {
        name,
        title: input !== undefined
          ? `Send input to job ${jobId}: ${quotedPreview(input)}`
          : `Close stdin (EOF) for job ${jobId}`,
        kind: "execute",
        rawInput: {
          job_id: jobId,
          ...(input === undefined ? {} : { input }),
          ...(eof === undefined ? {} : { eof }),
          ...(waitMs === undefined ? {} : { wait_ms: waitMs }),
        },
        requiresPermission: true,
      };
    }
    case "job_kill": {
      const jobId = requiredString(args, "job_id");
      if (jobId.trim().length === 0) throw new ToolInputError("Argument \"job_id\" cannot be empty.");
      return {
        name,
        title: `Kill job ${jobId}`,
        kind: "execute",
        rawInput: { job_id: jobId },
        requiresPermission: false,
      };
    }
    case "job_list":
      return {
        name,
        title: "List background jobs",
        kind: "read",
        rawInput: {},
        requiresPermission: false,
      };
    case "ask_user": {
      const input = parseAskUserArgs(args);
      return {
        name,
        title: `Ask user: ${quotedPreview(input.question, 80)}`,
        kind: "other",
        rawInput: {
          question: input.question,
          ...(input.choices === undefined ? {} : { choices: input.choices }),
        },
        requiresPermission: false,
      };
    }
    case "subagent": {
      const description = requiredString(args, "description").trim();
      const prompt = requiredString(args, "prompt").trim();
      if (description.length === 0) throw new ToolInputError('Argument "description" cannot be empty.');
      if (prompt.length === 0) throw new ToolInputError('Argument "prompt" cannot be empty.');
      return {
        name,
        title: `Subagent: ${quotedPreview(description, 80)}`,
        kind: "other",
        rawInput: {
          description,
          prompt,
        },
        requiresPermission: false,
      };
    }
    case "subagent_status": {
      const subagentId = requiredString(args, "subagent_id").trim();
      if (subagentId.length === 0) throw new ToolInputError('Argument "subagent_id" cannot be empty.');
      return {
        name,
        title: `Check subagent ${subagentId}`,
        kind: "read",
        rawInput: { subagent_id: subagentId },
        requiresPermission: false,
      };
    }
    case "subagent_wait": {
      const subagentId = requiredString(args, "subagent_id").trim();
      if (subagentId.trim().length === 0) throw new ToolInputError('Argument "subagent_id" cannot be empty.');
      const timeoutMs = integerArg(args, "timeout_ms", {
        optional: true,
        min: 0,
        max: effectiveToolTimeoutMax(MAX_SUBAGENT_WAIT_TIMEOUT_MS, options?.shellTimeoutMs),
      });
      if (timeoutMs !== undefined && timeoutMs > 0 && timeoutMs < 1000) {
        throw new ToolInputError('Argument "timeout_ms" must be 0 (unlimited) or at least 1000.');
      }
      return {
        name,
        title: `Wait for subagent ${subagentId}`,
        kind: "other",
        rawInput: {
          subagent_id: subagentId,
          ...(timeoutMs === undefined ? {} : { timeout_ms: timeoutMs }),
        },
        requiresPermission: false,
      };
    }
    case "subagent_send": {
      const subagentId = requiredString(args, "subagent_id").trim();
      const prompt = requiredString(args, "prompt").trim();
      if (subagentId.length === 0) throw new ToolInputError('Argument "subagent_id" cannot be empty.');
      if (prompt.length === 0) throw new ToolInputError('Argument "prompt" cannot be empty.');
      return {
        name,
        title: `Send message to subagent ${subagentId}`,
        kind: "other",
        rawInput: {
          subagent_id: subagentId,
          prompt,
        },
        requiresPermission: false,
      };
    }
    case "subagent_cancel": {
      const subagentId = requiredString(args, "subagent_id").trim();
      if (subagentId.length === 0) throw new ToolInputError('Argument "subagent_id" cannot be empty.');
      const timeoutMs = integerArg(args, "timeout_ms", { optional: true, min: 500, max: 60_000 });
      return {
        name,
        title: `Cancel subagent ${subagentId}`,
        kind: "other",
        rawInput: {
          subagent_id: subagentId,
          ...(timeoutMs === undefined ? {} : { timeout_ms: timeoutMs }),
        },
        requiresPermission: false,
      };
    }
    case "subagent_list":
      return {
        name,
        title: "List subagents",
        kind: "read",
        rawInput: {},
        requiresPermission: false,
      };
    case "message_parent": {
      const message = requiredString(args, "message").trim();
      if (message.length === 0) throw new ToolInputError('Argument "message" cannot be empty.');
      const waitForReply = booleanArg(args, "wait_for_reply");
      const timeoutMs = integerArg(args, "timeout_ms", {
        optional: true,
        min: 1000,
        max: effectiveToolTimeoutMax(MAX_SUBAGENT_WAIT_TIMEOUT_MS, options?.shellTimeoutMs),
      });
      return {
        name,
        title: waitForReply === true ? "Ask main agent and wait for reply" : "Message main agent",
        kind: "other",
        rawInput: {
          message,
          ...(waitForReply === undefined ? {} : { wait_for_reply: waitForReply }),
          ...(timeoutMs === undefined ? {} : { timeout_ms: timeoutMs }),
        },
        requiresPermission: false,
      };
    }
    case "update_todos": {
      const rawTodos = args.todos;
      if (!Array.isArray(rawTodos) || rawTodos.length > 100) {
        throw new ToolInputError('Argument "todos" must be an array of at most 100 items.');
      }
      const todos = rawTodos.map((entry, index) => {
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
          throw new ToolInputError(`todos[${index}] must be an object.`);
        }
        const record = entry as Record<string, unknown>;
        const content = requiredString(record, "content").trim();
        if (content.length === 0) {
          throw new ToolInputError(`todos[${index}].content cannot be empty.`);
        }
        const status = requiredString(record, "status");
        if (status !== "pending" && status !== "in_progress" && status !== "completed") {
          throw new ToolInputError(
            `todos[${index}].status must be pending, in_progress, or completed.`,
          );
        }
        const priority = stringArg(record, "priority", { optional: true }) ?? "medium";
        if (priority !== "high" && priority !== "medium" && priority !== "low") {
          throw new ToolInputError(`todos[${index}].priority must be high, medium, or low.`);
        }
        return { content, status, priority };
      });
      return {
        name,
        title: `Update todo list (${todos.length})`,
        kind: "other",
        rawInput: { todos },
        requiresPermission: false,
      };
    }
    case "skill": {
      const id = requiredString(args, "id").trim();
      if (id.length === 0) throw new ToolInputError('Argument "id" cannot be empty.');
      const skillPath = stringArg(args, "path", { optional: true });
      if (skillPath !== undefined && skillPath.trim().length === 0) throw new ToolInputError('Argument "path" cannot be empty.');
      return {
        name,
        title: `Load skill ${id}`,
        kind: "read",
        rawInput: { id, ...(skillPath === undefined ? {} : { path: skillPath }) },
        requiresPermission: false,
      };
    }
    default:
      throw new ToolInputError(`Unknown tool "${name}". Available tools: ${TOOL_DEFINITIONS.map((tool) => tool.function.name).join(", ")}.`);
  }
}
