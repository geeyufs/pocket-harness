import * as fs from "node:fs";
import * as path from "node:path";
import { buildChildEnv } from "../../config.js";
import type { ToolContext, ToolResult } from "../../types.js";
import { boundRawOutputText, formatT3FileExcerptText, isBinary, MAX_GIT_DIFF_BYTES, MAX_GIT_INSPECT_BYTES, MAX_MODEL_OUTPUT_CHARS, truncateMiddle } from "../common.js";
import { readExistingTextFile } from "../edit/atomic.js";
import { detectGitInProgressOperations, disableGitFilterOverrides, extractConflictHunks, gitConfigEnv, nearestExistingDir, parseInspectGitArgs, resolveGitRepoInfo, runGitCommand, sliceBufferLines, toGitRepoRelativePath, workspaceScopePathsForRepo } from "./exec.js";

export async function toolInspectGit(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
  const parsed = parseInspectGitArgs(args, context.workspace);
  const timeoutMs = Math.min(context.config.shellTimeoutMs, 60_000);
  const repoLookupCwd =
    parsed.resolvedPath !== undefined ? nearestExistingDir(parsed.resolvedPath) : context.workspace.cwd;
  const { repoRoot, gitDir } = await resolveGitRepoInfo(repoLookupCwd, context.signal, timeoutMs);

  if (parsed.action === "show") {
    const targetPath = parsed.resolvedPath!;
    const display = context.workspace.display(targetPath);
    const repoRel = toGitRepoRelativePath(repoRoot, targetPath);
    if (repoRel === ".") {
      throw new Error(`Argument "path" must refer to a file, not the repository root.`);
    }
    const spec = `${parsed.rev}:${repoRel}`;
    const objType = await runGitCommand(["cat-file", "-t", spec], repoRoot, context.signal, {
      timeoutMs,
      maxStdoutBytes: 1024,
    });
    if (objType.exitCode !== 0) {
      throw new Error(objType.stderr || `Could not read ${display} at revision ${parsed.rev}.`);
    }
    const typeName = objType.stdout.toString("utf8").trim();
    if (typeName === "tree") {
      throw new Error(`${display} at ${parsed.rev} is a directory, not a file.`);
    }
    if (typeName !== "blob") {
      throw new Error(`${display} at ${parsed.rev} is a git ${typeName}, not a file.`);
    }
    const shown = await runGitCommand(
      ["cat-file", "-p", spec],
      repoRoot,
      context.signal,
      { timeoutMs, maxStdoutBytes: MAX_GIT_INSPECT_BYTES + 1 },
    );
    if (shown.exitCode !== 0) {
      throw new Error(shown.stderr || `Could not read ${display} at revision ${parsed.rev}.`);
    }
    if (shown.stdoutTruncated || shown.stdout.byteLength > MAX_GIT_INSPECT_BYTES) {
      throw new Error(
        `${display} at ${parsed.rev} is too large to read (exceeds ${MAX_GIT_INSPECT_BYTES} bytes).`,
      );
    }
    if (isBinary(shown.stdout)) {
      throw new Error(`${display} at ${parsed.rev} looks like a binary file.`);
    }
    const { totalLines, slice } = sliceBufferLines(shown.stdout, parsed.offset, parsed.limit);
    if (totalLines === 0) {
      const output = `${display} @ ${parsed.rev} (empty file)`;
      return {
        output,
        isError: false,
        rawOutput: {
          action: "show",
          path: targetPath,
          rev: parsed.rev,
          totalLines: 0,
          type: "text",
          text: output,
        },
      };
    }
    if (parsed.offset > totalLines) {
      const output = `${display} @ ${parsed.rev} has only ${totalLines} line(s); offset ${parsed.offset} is past end of file.`;
      return {
        output,
        isError: false,
        rawOutput: { action: "show", path: targetPath, rev: parsed.rev, totalLines, type: "text", text: output },
      };
    }
    const endLine = parsed.offset + slice.length - 1;
    const width = String(endLine).length;
    const numbered = slice.map(
      (line, index) => `${String(parsed.offset + index).padStart(width, " ")} | ${line}`,
    );
    const moreNote =
      endLine < totalLines ? ` (${totalLines - endLine} more line(s) follow; pass offset: ${endLine + 1})` : "";
    const body = `${display} @ ${parsed.rev} (lines ${parsed.offset}-${endLine} of ${totalLines})${moreNote}:\n${numbered.join("\n")}`;
    const gitShowingNote = `${display} @ ${parsed.rev}, lines ${parsed.offset}-${endLine} of ${totalLines}`;
    return {
      output: truncateMiddle(body, MAX_MODEL_OUTPUT_CHARS),
      isError: false,
      rawOutput: {
        action: "show",
        path: targetPath,
        rev: parsed.rev,
        startLine: parsed.offset,
        endLine,
        totalLines,
        type: "text",
        text: formatT3FileExcerptText(targetPath, parsed.offset, slice, gitShowingNote),
      },
    };
  }

  if (parsed.action === "diff") {
    const filterOverrides = await disableGitFilterOverrides(repoRoot, context.signal, timeoutMs);
    const gitArgs = [
      "-c",
      "core.quotepath=false",
      "-c",
      "diff.submodule=short",
      "--literal-pathspecs",
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--submodule=short",
      "--ignore-submodules=dirty",
    ];
    if (parsed.statOnly) gitArgs.push("--stat");
    if (parsed.staged) {
      gitArgs.push("--cached");
      if (parsed.rev !== undefined) gitArgs.push(parsed.rev);
    } else if (parsed.revB !== undefined) {
      gitArgs.push(parsed.rev ?? "HEAD", parsed.revB);
    } else if (parsed.rev !== undefined) {
      gitArgs.push(parsed.rev);
    }
    if (parsed.resolvedPath !== undefined) {
      const repoRel = toGitRepoRelativePath(repoRoot, parsed.resolvedPath);
      if (repoRel !== ".") {
        gitArgs.push("--", repoRel);
      } else {
        gitArgs.push("--");
      }
    } else {
      const scopePaths = workspaceScopePathsForRepo(context.workspace, repoRoot);
      if (scopePaths !== undefined && scopePaths.length > 0) {
        gitArgs.push("--", ...scopePaths);
      } else {
        gitArgs.push("--");
      }
    }
    const diffed = await runGitCommand(gitArgs, repoRoot, context.signal, {
      timeoutMs,
      maxStdoutBytes: MAX_GIT_DIFF_BYTES,
      extraEnv: gitConfigEnv(filterOverrides, buildChildEnv(process.env)),
    });
    if (diffed.exitCode !== 0) {
      throw new Error(diffed.stderr || "git diff failed.");
    }
    const diffRange = parsed.staged
      ? parsed.rev !== undefined
        ? `${parsed.rev} (staged)`
        : "staged"
      : parsed.revB !== undefined
        ? `${parsed.rev ?? "HEAD"}..${parsed.revB}`
        : (parsed.rev ?? "working tree");
    const diffTarget =
      parsed.resolvedPath === undefined ? "" : ` (${context.workspace.display(parsed.resolvedPath)})`;
    const diffHeader = `Git diff ${diffRange}${diffTarget}`;
    const text = diffed.stdout.toString("utf8").trimEnd();
    if (text.length === 0) {
      const output = "No differences.";
      return {
        output,
        isError: false,
        rawOutput: {
          action: "diff",
          empty: true,
          ...(parsed.rev === undefined ? {} : { rev: parsed.rev }),
          ...(parsed.revB === undefined ? {} : { rev_b: parsed.revB }),
          ...(parsed.staged ? { staged: true } : {}),
          ...(parsed.statOnly ? { stat_only: true } : {}),
          type: "text",
          text: parsed.resolvedPath === undefined ? output : `${diffHeader}: ${output}`,
        },
      };
    }
    const truncated = diffed.stdoutTruncated || text.length > MAX_MODEL_OUTPUT_CHARS;
    const suffix = diffed.stdoutTruncated
      ? "\n...(diff output truncated at byte limit; narrow with path or stat_only: true)"
      : "";
    const diffOutput = truncateMiddle(`${text}${suffix}`, MAX_MODEL_OUTPUT_CHARS);
    const diffRawText =
      parsed.resolvedPath === undefined ? diffOutput : `${diffHeader}\n${diffOutput}`;
    return {
      output: diffOutput,
      isError: false,
      rawOutput: {
        action: "diff",
        truncated,
        bytes: diffed.stdout.byteLength,
        ...(parsed.rev === undefined ? {} : { rev: parsed.rev }),
        ...(parsed.revB === undefined ? {} : { rev_b: parsed.revB }),
        ...(parsed.staged ? { staged: true } : {}),
        ...(parsed.statOnly ? { stat_only: true } : {}),
        type: "text",
        text: boundRawOutputText(diffRawText),
      },
    };
  }

  if (parsed.action === "status") {
    const filterOverrides = await disableGitFilterOverrides(repoRoot, context.signal, timeoutMs);
    const gitArgs = [
      "-c",
      "core.quotepath=false",
      "-c",
      "color.ui=never",
      "-c",
      "color.status=never",
      "-c",
      "status.submoduleSummary=false",
      "--literal-pathspecs",
      "status",
      "--short",
      "--branch",
      "--untracked-files=normal",
    ];
    let scopedTargetLabel: string | undefined;
    if (parsed.resolvedPath !== undefined) {
      const repoRel = toGitRepoRelativePath(repoRoot, parsed.resolvedPath);
      if (repoRel !== ".") {
        gitArgs.push("--", repoRel);
        scopedTargetLabel = context.workspace.display(parsed.resolvedPath);
      } else {
        gitArgs.push("--");
      }
    } else {
      const scopePaths = workspaceScopePathsForRepo(context.workspace, repoRoot);
      if (scopePaths !== undefined && scopePaths.length > 0) {
        gitArgs.push("--", ...scopePaths);
        scopedTargetLabel = "workspace scope";
      } else {
        gitArgs.push("--");
      }
    }
    const statusRes = await runGitCommand(gitArgs, repoRoot, context.signal, {
      timeoutMs,
      maxStdoutBytes: MAX_GIT_DIFF_BYTES,
      extraEnv: gitConfigEnv(filterOverrides, buildChildEnv(process.env)),
    });
    if (statusRes.exitCode !== 0) {
      throw new Error(statusRes.stderr || "git status failed.");
    }
    const inProgress = detectGitInProgressOperations(gitDir);
    const rawLines = statusRes.stdout
      .toString("utf8")
      .split(/\r?\n/u)
      .filter((line) => line.length > 0);
    const branchLine = rawLines[0]?.startsWith("## ") ? rawLines[0] : undefined;
    const entryLines = branchLine === undefined ? rawLines : rawLines.slice(1);
    const clean = entryLines.length === 0 && !statusRes.stdoutTruncated;
    const hasTrackedChanges = entryLines.some(
      (line) => !line.startsWith("?? ") && !line.startsWith("!! "),
    );
    const showFiltersDisabledNote = filterOverrides.length > 0 && hasTrackedChanges;
    const outputLines: string[] = [];
    if (branchLine !== undefined) outputLines.push(branchLine);
    if (inProgress.length > 0) outputLines.push(`In progress: ${inProgress.join(", ")}`);
    if (clean) {
      outputLines.push(
        scopedTargetLabel === undefined
          ? "Working tree clean."
          : `No changes in ${scopedTargetLabel}.`,
      );
    } else {
      outputLines.push(...entryLines);
    }
    if (showFiltersDisabledNote) {
      outputLines.push(
        "Note: configured Git filters were disabled for read-only safety, so filtered files may appear modified.",
      );
    }
    if (statusRes.stdoutTruncated) {
      outputLines.push("...(status output truncated at byte limit; narrow with path)");
    }
    const fullText = outputLines.join("\n");
    const truncated = statusRes.stdoutTruncated || fullText.length > MAX_MODEL_OUTPUT_CHARS;
    const statusOutput = truncateMiddle(fullText, MAX_MODEL_OUTPUT_CHARS);
    return {
      output: statusOutput,
      isError: false,
      rawOutput: {
        action: "status",
        ...(branchLine === undefined ? {} : { branch: branchLine.slice(3) }),
        clean,
        ...(scopedTargetLabel === undefined ? {} : { scoped: true }),
        ...(showFiltersDisabledNote ? { filtersDisabled: true } : {}),
        inProgress,
        ...(parsed.resolvedPath === undefined ? {} : { path: parsed.resolvedPath }),
        ...(truncated ? { truncated: true } : {}),
        type: "text",
        text: boundRawOutputText(statusOutput),
      },
    };
  }

  if (parsed.action === "log") {
    const gitArgs = [
      "-c",
      "core.quotepath=false",
      "--literal-pathspecs",
      "log",
      "--no-color",
      `--max-count=${parsed.limit}`,
      "--date=short",
      "--format=%h %ad %an%d %s",
    ];
    if (parsed.rev !== undefined) {
      gitArgs.push(parsed.rev);
    }
    if (parsed.resolvedPath !== undefined) {
      const repoRel = toGitRepoRelativePath(repoRoot, parsed.resolvedPath);
      if (repoRel !== ".") {
        gitArgs.push("--", repoRel);
      } else {
        gitArgs.push("--");
      }
    } else {
      const scopePaths = workspaceScopePathsForRepo(context.workspace, repoRoot);
      if (scopePaths !== undefined && scopePaths.length > 0) {
        gitArgs.push("--", ...scopePaths);
      } else {
        gitArgs.push("--");
      }
    }
    const logged = await runGitCommand(gitArgs, repoRoot, context.signal, {
      timeoutMs,
      maxStdoutBytes: MAX_GIT_DIFF_BYTES,
    });
    if (logged.exitCode !== 0) {
      if (parsed.rev === undefined && /does not have any commits yet/i.test(logged.stderr)) {
        const output = "No commits yet.";
        return {
          output,
          isError: false,
          rawOutput: {
            action: "log",
            count: 0,
            empty: true,
            limit: parsed.limit,
            ...(parsed.resolvedPath === undefined ? {} : { path: parsed.resolvedPath }),
            type: "text",
            text: output,
          },
        };
      }
      throw new Error(logged.stderr || "git log failed.");
    }
    const text = logged.stdout.toString("utf8").trimEnd();
    if (text.length === 0) {
      const output = "No commits found.";
      return {
        output,
        isError: false,
        rawOutput: {
          action: "log",
          count: 0,
          empty: true,
          limit: parsed.limit,
          ...(parsed.rev === undefined ? {} : { rev: parsed.rev }),
          ...(parsed.resolvedPath === undefined ? {} : { path: parsed.resolvedPath }),
          type: "text",
          text: output,
        },
      };
    }
    const lines = text.split(/\r?\n/u);
    const suffix = logged.stdoutTruncated
      ? "\n...(log output truncated at byte limit; lower limit or narrow with path)"
      : "";
    const fullText = `${text}${suffix}`;
    const truncated = logged.stdoutTruncated || fullText.length > MAX_MODEL_OUTPUT_CHARS;
    const logOutput = truncateMiddle(fullText, MAX_MODEL_OUTPUT_CHARS);
    return {
      output: logOutput,
      isError: false,
      rawOutput: {
        action: "log",
        count: lines.length,
        limit: parsed.limit,
        ...(parsed.rev === undefined ? {} : { rev: parsed.rev }),
        ...(parsed.resolvedPath === undefined ? {} : { path: parsed.resolvedPath }),
        ...(truncated ? { truncated: true } : {}),
        type: "text",
        text: boundRawOutputText(logOutput),
      },
    };
  }

  // action === "conflicts"
  const inProgress = detectGitInProgressOperations(gitDir);
  let conflictsListDir: string | undefined;
  if (parsed.resolvedPath !== undefined) {
    const targetPath = parsed.resolvedPath;
    const isDir = await fs.promises
      .stat(targetPath)
      .then((stat) => stat.isDirectory())
      .catch(() => false);
    if (isDir) {
      conflictsListDir = targetPath;
    } else {
      const display = context.workspace.display(targetPath);
      const { text } = await readExistingTextFile(targetPath, display);
      const hunks = extractConflictHunks(text);
      if (hunks.length === 0) {
        const output = `No conflict markers found in ${display}.`;
        return {
          output,
          isError: false,
          rawOutput: { action: "conflicts", path: targetPath, count: 0, inProgress, type: "text", text: output },
        };
      }
      const sections = hunks.map((hunk) => {
        const width = String(hunk.endLine).length;
        const numbered = hunk.lines.map(
          (line, idx) => `${String(hunk.startLine + idx).padStart(width, " ")} | ${line}`,
        );
        return `Conflict ${hunk.index} (lines ${hunk.startLine}-${hunk.endLine}):\n${numbered.join("\n")}`;
      });
      const header = `${display}: ${hunks.length} conflict hunk(s)${inProgress.length > 0 ? ` (${inProgress.join(", ")} in progress)` : ""}`;
      const conflictOutput = truncateMiddle(`${header}\n\n${sections.join("\n\n")}`, MAX_MODEL_OUTPUT_CHARS);
      return {
        output: conflictOutput,
        isError: false,
        rawOutput: {
          action: "conflicts",
          path: targetPath,
          count: hunks.length,
          inProgress,
          hunks: hunks.map((h) => ({ index: h.index, startLine: h.startLine, endLine: h.endLine })),
          type: "text",
          text: boundRawOutputText(conflictOutput),
        },
      };
    }
  }

  const unmergedArgs = [
    "-c",
    "core.quotepath=false",
    "--literal-pathspecs",
    "ls-files",
    "-u",
    "-z",
  ];
  if (conflictsListDir !== undefined) {
    const dirRel = toGitRepoRelativePath(repoRoot, conflictsListDir);
    if (dirRel !== ".") {
      unmergedArgs.push("--", dirRel);
    }
  } else {
    const scopePaths = workspaceScopePathsForRepo(context.workspace, repoRoot);
    if (scopePaths !== undefined && scopePaths.length > 0) {
      unmergedArgs.push("--", ...scopePaths);
    }
  }
  const unmerged = await runGitCommand(
    unmergedArgs,
    repoRoot,
    context.signal,
    { timeoutMs, maxStdoutBytes: MAX_GIT_DIFF_BYTES },
  );
  if (unmerged.exitCode !== 0) {
    throw new Error(unmerged.stderr || "Could not list merge conflicts.");
  }
  const rawEntries = unmerged.stdout.toString("utf8").split("\0");
  if (unmerged.stdoutTruncated && rawEntries.length > 0) {
    // Drop a potentially cut-off trailing entry when truncated at the byte limit.
    rawEntries.pop();
  }
  const seenFiles = new Set<string>();
  for (const entry of rawEntries) {
    const tabIndex = entry.indexOf("\t");
    if (tabIndex < 0) continue;
    const repoRelFile = entry.slice(tabIndex + 1);
    if (repoRelFile.length === 0) continue;
    const fullPath = path.join(repoRoot, ...repoRelFile.split("/"));
    seenFiles.add(context.workspace.display(fullPath).split(path.sep).join("/"));
  }
  const files = [...seenFiles].sort((a, b) => a.localeCompare(b));
  const stateLine =
    inProgress.length > 0 ? `In progress: ${inProgress.join(", ")}` : "In progress: none";
  if (files.length === 0 && !unmerged.stdoutTruncated) {
    const output = `No conflicted files.\n${stateLine}`;
    return {
      output,
      isError: false,
      rawOutput: { action: "conflicts", count: 0, files: [], inProgress, type: "text", text: output },
    };
  }
  const truncNote = unmerged.stdoutTruncated
    ? "\n...(conflict list truncated at byte limit; pass path to inspect individual files)"
    : "";
  const body = `Conflicted files (${files.length}${unmerged.stdoutTruncated ? "+" : ""}):\n${stateLine}\n${files.map((file) => `- ${file}`).join("\n")}${truncNote}`;
  const truncated = unmerged.stdoutTruncated || body.length > MAX_MODEL_OUTPUT_CHARS;
  const conflictListOutput = truncateMiddle(body, MAX_MODEL_OUTPUT_CHARS);
  return {
    output: conflictListOutput,
    isError: false,
    rawOutput: {
      action: "conflicts",
      count: files.length,
      files,
      inProgress,
      ...(truncated ? { truncated: true } : {}),
      type: "text",
      text: boundRawOutputText(conflictListOutput),
    },
  };
}
