import * as fs from "node:fs";
import * as path from "node:path";
import { throwIfAborted } from "../../abort.js";
import { walkGitIgnoredFiles, type GitIgnoreWalkState } from "../../gitignore.js";
import type { ToolContext, ToolResult } from "../../types.js";
import { booleanArg, boundRawOutputText, DEFAULT_SEARCH_TIME_BUDGET_MS, integerArg, isBinary, MAX_SEARCH_OUTPUT_CHARS, MAX_SEARCH_VISITED_FILES, NOISY_MINIFIED_MIN_BYTES, stringArg, ToolInputError, workspaceRootForPath } from "../common.js";
import { inspectFileLineStats } from "./metadata.js";
import { formatTimeBudgetLabel, isMinifiedContent, isNoisyFileName } from "../search/args.js";
import { type BudgetedBlock, formatBudgetedBlocks } from "../search/format.js";
import { isPathAtOrAbove } from "../search/matcher.js";
import { GLOB_STAT_BATCH_SIZE } from "../search/glob.js";

const DEFAULT_SUMMARY_DEPTH = 2;

const MAX_SUMMARY_DEPTH = 8;

interface ParsedListDirArgs {
  inputPath: string;
  summary: boolean;
  depth: number;
  includeNoisy: boolean;
  includeIgnored: boolean;
}

export function parseListDirArgs(args: Record<string, unknown>): ParsedListDirArgs {
  const inputPath = stringArg(args, "path", { optional: true }) ?? ".";
  const summary = booleanArg(args, "summary") ?? false;
  const rawDepth = integerArg(args, "depth", { optional: true, min: 1, max: MAX_SUMMARY_DEPTH });
  const rawIncludeNoisy = booleanArg(args, "include_noisy");
  const rawIncludeIgnored = booleanArg(args, "include_ignored");
  if (!summary && (rawDepth !== undefined || rawIncludeNoisy !== undefined || rawIncludeIgnored !== undefined)) {
    throw new ToolInputError(
      'Arguments "depth", "include_noisy", and "include_ignored" can only be used with "summary: true".',
    );
  }
  return {
    inputPath,
    summary,
    depth: rawDepth ?? DEFAULT_SUMMARY_DEPTH,
    includeNoisy: rawIncludeNoisy ?? false,
    includeIgnored: rawIncludeIgnored ?? false,
  };
}

interface FolderSummaryBucket {
  folder: string;
  files: number;
  textFiles: number;
  binaryFiles: number;
  lines: number;
  anyBounded: boolean;
  bytes: number;
}

async function toolListDirSummary(
  dirPath: string,
  display: string,
  depth: number,
  includeNoisy: boolean,
  includeIgnored: boolean,
  context: ToolContext,
): Promise<ToolResult> {
  const workspaceRoot = workspaceRootForPath(context, dirPath, true);
  const searchTimeBudgetMs = context.searchTimeBudgetMs ?? DEFAULT_SEARCH_TIME_BUDGET_MS;
  const maxVisitedFiles = context.searchMaxVisitedFiles ?? MAX_SEARCH_VISITED_FILES;
  const deadlineMs = performance.now() + searchTimeBudgetMs;
  const skipNoisy = !includeNoisy;
  const walkState: GitIgnoreWalkState = {
    truncated: false,
    timedOut: false,
    visitedFiles: 0,
    unreadableDirs: 0,
  };

  const buckets = new Map<string, FolderSummaryBucket>();
  let skippedNoisy = 0;
  let skippedUnreadableEntries = 0;
  let timedOut = false;

  const bucketKeyFor = (absolutePath: string): string => {
    const rel = path.relative(dirPath, absolutePath).split(path.sep).join("/");
    const segments = rel.split("/");
    if (segments.length <= 1) return ".";
    const dirSegments = segments.slice(0, -1);
    return `${dirSegments.slice(0, depth).join("/")}/`;
  };

  const statBatch: Array<import("../../gitignore.js").WorkspaceFileEntry> = [];
  const flushBatch = async (): Promise<void> => {
    if (statBatch.length === 0) return;
    throwIfAborted(context.signal);
    const batch = statBatch.splice(0, statBatch.length);
    const results = await Promise.all(
      batch.map(async (entry) => {
        try {
          const s = await fs.promises.stat(entry.absolutePath);
          if (!s.isFile()) return { entry, skip: true as const };
          if (skipNoisy && s.size >= NOISY_MINIFIED_MIN_BYTES) {
            const sampleLen = Math.min(s.size, 8_192);
            const sample = Buffer.allocUnsafe(sampleLen);
            const handle = await fs.promises.open(entry.absolutePath, "r");
            let bytesRead = 0;
            try {
              const res = await handle.read(sample, 0, sampleLen, 0);
              bytesRead = res.bytesRead;
            } finally {
              await handle.close();
            }
            const prefix = sample.subarray(0, bytesRead);
            if (!isBinary(prefix) && isMinifiedContent(prefix)) {
              return { entry, skip: false as const, noisy: true as const };
            }
          }
          const lineStats = await inspectFileLineStats(entry.absolutePath, s.size, context.signal);
          return { entry, skip: false as const, noisy: false as const, unreadable: false as const, bytes: s.size, lineStats };
        } catch (error) {
          if (context.signal.aborted) throw error;
          return { entry, skip: false as const, noisy: false as const, unreadable: true as const };
        }
      }),
    );
    throwIfAborted(context.signal);
    for (const res of results) {
      if (res.skip) continue;
      if (res.noisy) {
        skippedNoisy += 1;
        continue;
      }
      if (res.unreadable) {
        skippedUnreadableEntries += 1;
        continue;
      }
      const folder = bucketKeyFor(res.entry.absolutePath);
      let bucket = buckets.get(folder);
      if (bucket === undefined) {
        bucket = { folder, files: 0, textFiles: 0, binaryFiles: 0, lines: 0, anyBounded: false, bytes: 0 };
        buckets.set(folder, bucket);
      }
      bucket.files += 1;
      bucket.bytes += res.bytes;
      if (res.lineStats.isBinary || res.lineStats.lineCountStatus === "unavailable") {
        bucket.binaryFiles += 1;
      } else {
        bucket.textFiles += 1;
        if (res.lineStats.lineCountStatus === "exact" && typeof res.lineStats.lines === "number") {
          bucket.lines += res.lineStats.lines;
        } else if (res.lineStats.lineCountStatus === "bounded") {
          bucket.lines += res.lineStats.minLines ?? 0;
          bucket.anyBounded = true;
        }
      }
    }
  };

  const fileFilter = (entry: import("../../gitignore.js").WorkspaceFileEntry): boolean => {
    if (context.workspace.isPrivatePath(entry.absolutePath)) return false;
    if (skipNoisy && isNoisyFileName(entry.absolutePath)) {
      skippedNoisy += 1;
      return false;
    }
    return true;
  };

  for await (const entry of walkGitIgnoredFiles(dirPath, {
    root: workspaceRoot,
    maxFiles: maxVisitedFiles,
    deadlineMs,
    includeIgnored,
    entryTypes: "files",
    fileFilter,
    shouldDescend: (relative) => !context.workspace.isPrivatePath(path.resolve(workspaceRoot, relative)),
    signal: context.signal,
    state: walkState,
  })) {
    statBatch.push(entry);
    if (statBatch.length >= GLOB_STAT_BATCH_SIZE) {
      if (performance.now() >= deadlineMs) {
        timedOut = true;
        break;
      }
      await flushBatch();
    }
  }
  if (!timedOut) {
    if (performance.now() >= deadlineMs && statBatch.length > 0) {
      timedOut = true;
    } else {
      await flushBatch();
    }
  }
  throwIfAborted(context.signal);

  const visitedFiles = walkState.visitedFiles ?? 0;
  const skippedUnreadableDirs = walkState.unreadableDirs ?? 0;
  const skippedUnreadable = skippedUnreadableDirs + skippedUnreadableEntries;
  const anyTimedOut = timedOut || walkState.timedOut === true;
  const walkFileLimitHit = !anyTimedOut && walkState.truncated;
  const ignoredRoot =
    !includeIgnored &&
    walkState.startIgnored === true &&
    walkState.ignoredRootPath !== undefined &&
    isPathAtOrAbove(walkState.ignoredRootPath, dirPath)
      ? context.workspace.display(walkState.ignoredRootPath)
      : undefined;

  const sortedBuckets = [...buckets.values()].sort((a, b) => {
    if (a.folder === ".") return -1;
    if (b.folder === ".") return 1;
    return a.folder.localeCompare(b.folder);
  });

  let totalFiles = 0;
  let totalTextFiles = 0;
  let totalBinaryFiles = 0;
  let totalLines = 0;
  let totalBytes = 0;
  let anyBounded = false;
  for (const b of sortedBuckets) {
    totalFiles += b.files;
    totalTextFiles += b.textFiles;
    totalBinaryFiles += b.binaryFiles;
    totalLines += b.lines;
    totalBytes += b.bytes;
    if (b.anyBounded) anyBounded = true;
  }

  const buildInfo = (outputBudgetTruncated: boolean): {
    truncated: boolean;
    complete: boolean;
    incompleteReasons: string[];
    notes: string[];
  } => {
    const truncated = anyTimedOut || walkFileLimitHit || outputBudgetTruncated;
    const incompleteReasons: string[] = [];
    const notes: string[] = [];
    if (ignoredRoot !== undefined) {
      incompleteReasons.push("ignored_path");
      notes.push(`path ${JSON.stringify(ignoredRoot)} is git-ignored (pass include_ignored: true to include)`);
    }
    if (outputBudgetTruncated) {
      incompleteReasons.push("output_budget");
      notes.push("output limit reached; narrow path or lower depth");
    }
    if (anyTimedOut) {
      incompleteReasons.push("time_budget");
      notes.push(`stopped after ${formatTimeBudgetLabel(searchTimeBudgetMs)} search time budget before traversal completed`);
    }
    if (walkFileLimitHit) {
      incompleteReasons.push("visited_file_limit");
      notes.push(`stopped after visiting ${maxVisitedFiles} candidate files before traversal completed`);
    }
    if (skippedUnreadable > 0) {
      incompleteReasons.push("unreadable_entries");
      notes.push(`skipped ${skippedUnreadable} unreadable ${skippedUnreadable === 1 ? "entry" : "entries"}`);
    }
    if (skippedNoisy > 0) {
      notes.push(
        `skipped ${skippedNoisy} noisy/generated ${skippedNoisy === 1 ? "file" : "files"} (pass include_noisy: true to include)`,
      );
    }
    return { truncated, complete: incompleteReasons.length === 0, incompleteReasons, notes };
  };

  const formatBucketLine = (b: FolderSummaryBucket): string => {
    const fileLabel = `${b.files} ${b.files === 1 ? "file" : "files"}${b.binaryFiles > 0 ? ` (${b.binaryFiles} binary)` : ""}`;
    const linePart =
      b.textFiles > 0
        ? `, ${b.lines}${b.anyBounded ? "+" : ""} ${b.lines === 1 && !b.anyBounded ? "line" : "lines"}`
        : "";
    return `${b.folder}: ${fileLabel}${linePart}, ${b.bytes} bytes`;
  };

  const header = `${display}/ (summary, depth ${depth}):`;
  const totalLine =
    `Total: ${totalFiles} ${totalFiles === 1 ? "file" : "files"}${totalBinaryFiles > 0 ? ` (${totalBinaryFiles} binary)` : ""}, ` +
    `${totalLines}${anyBounded ? "+" : ""} ${totalLines === 1 && !anyBounded ? "line" : "lines"}, ${totalBytes} bytes`;

  if (sortedBuckets.length === 0) {
    const info = buildInfo(false);
    const noteSuffix = info.notes.length > 0 ? `\n... (${info.notes.join("; ")})` : "";
    const output = `${header}\n(no matching files)\n${totalLine}${noteSuffix}`;
    return {
      output,
      isError: false,
      rawOutput: {
        path: dirPath,
        summary: true,
        depth,
        folders: [],
        totals: { files: 0, textFiles: 0, binaryFiles: 0, lines: 0, bytes: 0 },
        truncated: info.truncated,
        complete: info.complete,
        incompleteReasons: info.incompleteReasons,
        visitedFiles,
        skipped: { unreadable: skippedUnreadable, noisy: skippedNoisy },
        output: boundRawOutputText(output),
      },
    };
  }

  const blocks: BudgetedBlock[] = sortedBuckets.map((b, idx) => ({
    lines: idx === 0 ? [header, formatBucketLine(b)] : [formatBucketLine(b)],
    matchCount: 1,
  }));
  const buildFooter = (outputBudgetTruncated: boolean): string | undefined => {
    const info = buildInfo(outputBudgetTruncated);
    const noteLine = info.notes.length > 0 ? `... (${info.notes.join("; ")})` : undefined;
    return noteLine !== undefined ? `${totalLine}\n${noteLine}` : totalLine;
  };
  const budgeted = formatBudgetedBlocks(blocks, "\n", MAX_SEARCH_OUTPUT_CHARS, buildFooter);
  const finalInfo = buildInfo(budgeted.outputBudgetTruncated);
  const emittedFolders = sortedBuckets.slice(0, budgeted.emittedBlocks).map((b) => ({
    folder: b.folder,
    files: b.files,
    textFiles: b.textFiles,
    binaryFiles: b.binaryFiles,
    lines: b.lines,
    bytes: b.bytes,
    ...(b.anyBounded ? { anyBounded: true } : {}),
  }));

  return {
    output: budgeted.text,
    isError: false,
    rawOutput: {
      path: dirPath,
      summary: true,
      depth,
      folders: emittedFolders,
      totalFolders: sortedBuckets.length,
      totals: {
        files: totalFiles,
        textFiles: totalTextFiles,
        binaryFiles: totalBinaryFiles,
        lines: totalLines,
        bytes: totalBytes,
        ...(anyBounded ? { anyBounded: true } : {}),
      },
      truncated: finalInfo.truncated,
      complete: finalInfo.complete,
      incompleteReasons: finalInfo.incompleteReasons,
      visitedFiles,
      skipped: { unreadable: skippedUnreadable, noisy: skippedNoisy },
      output: boundRawOutputText(budgeted.text),
    },
  };
}

export async function toolListDir(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
  const parsed = parseListDirArgs(args);
  const dirPath = context.workspace.resolve(parsed.inputPath, "read");
  const display = context.workspace.display(dirPath);
  throwIfAborted(context.signal);
  const stat = await fs.promises.stat(dirPath);
  if (!stat.isDirectory()) throw new Error(`${display} is not a directory.`);
  if (parsed.summary) {
    return await toolListDirSummary(
      dirPath,
      display,
      parsed.depth,
      parsed.includeNoisy,
      parsed.includeIgnored,
      context,
    );
  }
  const entries = (await fs.promises.readdir(dirPath, { withFileTypes: true }))
    .filter((entry) => !context.workspace.isPrivatePath(path.join(dirPath, entry.name)));
  entries.sort((left, right) => {
    if (left.isDirectory() !== right.isDirectory()) return left.isDirectory() ? -1 : 1;
    return left.name.localeCompare(right.name);
  });
  const shown: string[] = [];
  let truncated = false;
  for (const entry of entries) {
    if (shown.length >= 300) {
      truncated = true;
      break;
    }
    const suffix = entry.isDirectory() ? "/" : entry.isSymbolicLink() ? "@" : "";
    shown.push(`${entry.name}${suffix}`);
  }
  const body = shown.length === 0 ? "(empty directory)" : shown.join("\n");
  const footer = truncated ? `\n... (${entries.length - shown.length} more entries)` : "";
  return {
    output: `${display}/\n${body}${footer}`,
    isError: false,
    rawOutput: {
      path: dirPath,
      entries: shown.length,
      total: entries.length,
      output: boundRawOutputText(`${body}${footer}`),
    },
  };
}
