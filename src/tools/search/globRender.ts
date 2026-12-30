import type { ToolResult } from "../../types.js";
import { boundRawOutputText, MAX_LINE_COUNT_FILE_BYTES, MAX_SEARCH_OUTPUT_CHARS } from "../common.js";
import type { GlobMatchedItem, GlobSortMode } from "./globArgs.js";
import { encodeTraversalCursor, formatTimeBudgetLabel } from "./args.js";
import { type BudgetedBlock, formatBudgetedBlocks } from "./format.js";

export interface GlobRenderInput {
  pattern: string;
  entryType: "files" | "dirs" | "all";
  sort: GlobSortMode;
  isSortedGlob: boolean;
  limit: number;
  showStats: boolean;
  needsLines: boolean;
  cursor: string | undefined;
  cursorRootKey: string;
  globQueryKey: string;
  displayRoot: string;
  multiPath: boolean;
  resolvedPaths: string[];
  searchedPaths: string[];
  singleStartPath: string;
  matchedItems: GlobMatchedItem[];
  formatGlobLine: (item: GlobMatchedItem) => string;
  resultLimitHit: boolean;
  timedOut: boolean;
  walkFileLimitHit: boolean;
  walkTruncated: boolean;
  visitedFiles: number;
  maxVisitedFiles: number;
  searchTimeBudgetMs: number;
  skippedNoisy: number;
  skippedUnreadable: number;
  totalSkippedUnreadableEntries: number;
  ignoredRoots: string[];
  skippedMissingRoots: number;
  totalSortedMatched: number;
  totalAllMatchedFiles: number;
  totalAllMatchedBytes: number;
  totalAllMatchedLines: number;
  totalAllAnyBounded: boolean;
  boundedLineIncompleteCount: number;
  hasUnflushedStatBatch: boolean;
  lastProcessedRootIndex: number | undefined;
  lastProcessedWalkPath: string | undefined;
  lastWalkRelativePath: string | undefined;
  lastWalkRootIndex: number | undefined;
  resumeRootStartIndex: number | undefined;
}

export function renderGlobResults(input: GlobRenderInput): ToolResult {
  let { skippedNoisy } = input;
  const {
    pattern, entryType, sort, isSortedGlob, limit, showStats, needsLines,
    cursor, cursorRootKey, globQueryKey, displayRoot, multiPath, resolvedPaths, searchedPaths,
    singleStartPath, matchedItems, formatGlobLine, resultLimitHit, timedOut,
    walkFileLimitHit, walkTruncated, visitedFiles, maxVisitedFiles,
    searchTimeBudgetMs, skippedUnreadable,
    totalSkippedUnreadableEntries, ignoredRoots, skippedMissingRoots,
    totalSortedMatched, totalAllMatchedFiles, totalAllMatchedBytes,
    totalAllMatchedLines, totalAllAnyBounded, boundedLineIncompleteCount,
    hasUnflushedStatBatch, lastProcessedRootIndex, lastProcessedWalkPath,
    lastWalkRelativePath, lastWalkRootIndex, resumeRootStartIndex,
  } = input;

  const buildGlobIncompleteInfo = (
    outputBudgetTruncated: boolean,
    continuationCursor?: string,
  ): {
    truncated: boolean;
    complete: boolean;
    incompleteReasons: string[];
    notes: string[];
  } => {
    const truncated = resultLimitHit || walkTruncated || outputBudgetTruncated;
    const incompleteReasons: string[] = [];
    const notes: string[] = [];
    if (resultLimitHit) {
      incompleteReasons.push("result_limit");
      notes.push(`stopped at ${limit} matches`);
    }
    if (outputBudgetTruncated) {
      incompleteReasons.push("output_budget");
      notes.push("output limit reached");
    }
    if (timedOut) {
      incompleteReasons.push("time_budget");
      notes.push(`stopped after ${formatTimeBudgetLabel(searchTimeBudgetMs)} search time budget before traversal completed`);
    }
    if (walkFileLimitHit) {
      incompleteReasons.push("visited_file_limit");
      notes.push(`stopped after visiting ${maxVisitedFiles} candidate files before traversal completed`);
    }
    if (skippedUnreadable > 0) {
      incompleteReasons.push("unreadable_entries");
      const unreadableNoun =
        totalSkippedUnreadableEntries > 0
          ? (skippedUnreadable === 1 ? "entry" : "entries")
          : (skippedUnreadable === 1 ? "directory" : "directories");
      notes.push(`skipped ${skippedUnreadable} unreadable ${unreadableNoun}`);
    }
    if (boundedLineIncompleteCount > 0) {
      incompleteReasons.push("bounded_line_count");
      notes.push(
        `${boundedLineIncompleteCount} ${boundedLineIncompleteCount === 1 ? "file" : "files"} exceeded the ${Math.round(MAX_LINE_COUNT_FILE_BYTES / (1024 * 1024))} MB line-count scan limit so line filtering or sorting may be incomplete`,
      );
    }
    if (skippedMissingRoots > 0) {
      incompleteReasons.push("missing_paths");
      notes.push(`skipped ${skippedMissingRoots} missing ${skippedMissingRoots === 1 ? "path" : "paths"}`);
    }
    if (ignoredRoots.length > 0) {
      incompleteReasons.push("ignored_path");
      if (matchedItems.length > 0 || ignoredRoots.length < resolvedPaths.length) {
        notes.push(
          `skipped ${ignoredRoots.length} git-ignored ${ignoredRoots.length === 1 ? "path" : "paths"} (${ignoredRoots.join(", ")})`,
        );
      }
    }
    if (skippedNoisy > 0) {
      notes.push(
        `skipped ${skippedNoisy} noisy/generated ${skippedNoisy === 1 ? "file" : "files"} (pass include_noisy: true to include)`,
      );
    }
    if (continuationCursor !== undefined) {
      notes.push(`pass cursor: ${JSON.stringify(continuationCursor)} to continue`);
    }
    if (truncated) {
      notes.push("narrow path or pattern for complete results");
    }
    const complete = incompleteReasons.length === 0;
    return { truncated, complete, incompleteReasons, notes };
  };

  const skippedSummary = {
    unreadable: skippedUnreadable,
    noisy: skippedNoisy,
    ...(skippedMissingRoots > 0 ? { missingPaths: skippedMissingRoots } : {}),
    ...(ignoredRoots.length > 0 ? { ignoredPaths: ignoredRoots.length } : {}),
  };

  if (matchedItems.length === 0) {
    let zeroMatchCursor: string | undefined;
    if (sort === "path" && walkTruncated) {
      if (
        resumeRootStartIndex !== undefined &&
        (lastProcessedRootIndex === undefined || resumeRootStartIndex > lastProcessedRootIndex)
      ) {
        zeroMatchCursor = encodeTraversalCursor(
          "glob",
          cursorRootKey,
          globQueryKey,
          undefined,
          undefined,
          undefined,
          resumeRootStartIndex,
        );
      } else if (hasUnflushedStatBatch && lastProcessedWalkPath !== undefined) {
        zeroMatchCursor = encodeTraversalCursor(
          "glob",
          cursorRootKey,
          globQueryKey,
          lastProcessedWalkPath,
          undefined,
          undefined,
          lastProcessedRootIndex,
        );
      } else if (!hasUnflushedStatBatch && lastWalkRelativePath !== undefined) {
        zeroMatchCursor = encodeTraversalCursor(
          "glob",
          cursorRootKey,
          globQueryKey,
          lastWalkRelativePath,
          undefined,
          undefined,
          lastWalkRootIndex,
        );
      } else if (cursor !== undefined) {
        zeroMatchCursor = cursor;
      }
    }
    const info = buildGlobIncompleteInfo(false, zeroMatchCursor);
    const suffixLabel = info.complete ? "note" : "incomplete";
    const suffix = info.notes.length > 0 ? ` (${suffixLabel}: ${info.notes.join("; ")})` : "";
    const noun = entryType === "dirs" ? "directories" : entryType === "all" ? "entries" : "files";
    let output: string;
    if (ignoredRoots.length > 0 && ignoredRoots.length === resolvedPaths.length) {
      const singleIgnored = ignoredRoots[0]!;
      const ignoredLabel =
        resolvedPaths.length === 1
          ? (singleIgnored === displayRoot
              ? "path is"
              : `path ${JSON.stringify(singleIgnored)} is`)
          : `paths (${ignoredRoots.join(", ")}) are`;
      const verb = resolvedPaths.length === 1 ? "was" : "were";
      output = `No ${noun} matching ${pattern} in ${displayRoot}: ${ignoredLabel} git-ignored and ${verb} not searched.${suffix}`;
    } else {
      output = `No ${noun} matching ${pattern} in ${displayRoot}.${suffix}`;
    }
    return {
      output,
      isError: false,
      ...(searchedPaths.length > 0 ? { instructionTargets: [...new Set(searchedPaths)] } : {}),
      rawOutput: {
        pattern,
        ...(multiPath ? { paths: resolvedPaths } : { path: singleStartPath }),
        type: entryType,
        sort,
        files: [],
        truncated: info.truncated,
        complete: info.complete,
        incompleteReasons: info.incompleteReasons,
        ...(zeroMatchCursor === undefined ? {} : { cursor: zeroMatchCursor }),
        visitedFiles,
        skipped: skippedSummary,
        output: boundRawOutputText(output),
      },
    };
  }

  let finalCursor: string | undefined;
  if (sort === "path" && (walkTruncated || resultLimitHit)) {
    const lastMatched = matchedItems[matchedItems.length - 1]!;
    if (resultLimitHit) {
      finalCursor = encodeTraversalCursor(
        "glob",
        cursorRootKey,
        globQueryKey,
        lastMatched.walkPath,
        undefined,
        undefined,
        lastMatched.rootIndex,
      );
    } else if (hasUnflushedStatBatch) {
      finalCursor = encodeTraversalCursor(
        "glob",
        cursorRootKey,
        globQueryKey,
        lastProcessedWalkPath ?? lastMatched.walkPath,
        undefined,
        undefined,
        lastProcessedRootIndex ?? lastMatched.rootIndex,
      );
    } else if (resumeRootStartIndex !== undefined) {
      finalCursor = encodeTraversalCursor(
        "glob",
        cursorRootKey,
        globQueryKey,
        undefined,
        undefined,
        undefined,
        resumeRootStartIndex,
      );
    } else {
      finalCursor = encodeTraversalCursor(
        "glob",
        cursorRootKey,
        globQueryKey,
        lastWalkRelativePath ?? lastMatched.walkPath,
        undefined,
        undefined,
        lastWalkRootIndex ?? lastMatched.rootIndex,
      );
    }
  }

  const globBlocks: BudgetedBlock[] = matchedItems.map((item) => ({ lines: [formatGlobLine(item)], matchCount: 1 }));
  const computeStatsFooter = (emittedCount: number): {
    summaryLine?: string;
    totals?: { files: number; bytes: number; lines?: number; anyBounded?: boolean; totalMatchedFiles?: number; totalMatchedBytes?: number; totalMatchedLines?: number };
  } => {
    if (!showStats) return {};
    const shown = matchedItems.slice(0, emittedCount);
    let files = 0;
    let bytes = 0;
    let lines = 0;
    let anyBounded = false;
    for (const item of shown) {
      if (item.kind !== "file") continue;
      files += 1;
      bytes += item.bytes ?? 0;
      if (needsLines) {
        if (!item.isBinary && item.lineCountStatus === "exact" && typeof item.lines === "number") {
          lines += item.lines;
        } else if (item.lineCountStatus === "bounded") {
          lines += item.minLines ?? 0;
          anyBounded = true;
        }
      }
    }
    if (files === 0) return {};
    const useAllTotals = isSortedGlob && totalSortedMatched > shown.length;
    const displayFiles = useAllTotals ? totalAllMatchedFiles : files;
    const displayBytes = useAllTotals ? totalAllMatchedBytes : bytes;
    const displayLines = useAllTotals ? totalAllMatchedLines : lines;
    const displayBounded = useAllTotals ? totalAllAnyBounded : anyBounded;
    const parts = [
      `${displayFiles} ${displayFiles === 1 ? "file" : "files"}`,
      ...(needsLines ? [`${displayLines}${displayBounded ? "+" : ""} ${displayLines === 1 && !displayBounded ? "line" : "lines"}`] : []),
      `${displayBytes} bytes`,
    ];
    const scope = useAllTotals ? ` (showing top ${shown.length} of ${totalSortedMatched} matched)` : "";
    return {
      summaryLine: `Total: ${parts.join(", ")}${scope}`,
      totals: {
        files,
        bytes,
        ...(needsLines ? { lines, ...(anyBounded ? { anyBounded: true } : {}) } : {}),
        ...(useAllTotals
          ? {
              totalMatchedFiles: totalAllMatchedFiles,
              totalMatchedBytes: totalAllMatchedBytes,
              ...(needsLines ? { totalMatchedLines: totalAllMatchedLines } : {}),
            }
          : {}),
      },
    };
  };
  const buildGlobFooter = (
    outputBudgetTruncated: boolean,
    continuationCursor: string | undefined,
    emittedCount: number,
  ): string | undefined => {
    const info = buildGlobIncompleteInfo(outputBudgetTruncated, continuationCursor);
    const stats = computeStatsFooter(emittedCount);
    const noteLine = info.notes.length > 0 ? `... (${info.notes.join("; ")})` : undefined;
    if (stats.summaryLine !== undefined && noteLine !== undefined) return `${stats.summaryLine}\n${noteLine}`;
    return stats.summaryLine ?? noteLine;
  };
  let budgeted = formatBudgetedBlocks(
    globBlocks,
    "\n",
    MAX_SEARCH_OUTPUT_CHARS,
    (outputBudgetTruncated) => buildGlobFooter(outputBudgetTruncated, finalCursor, matchedItems.length),
  );
  if (budgeted.outputBudgetTruncated) {
    if (sort === "path") {
      let maxAllowedBlocks = budgeted.emittedBlocks;
      for (let pass = 0; pass < 6; pass++) {
        if (budgeted.emittedBlocks > 0) {
          skippedNoisy = matchedItems[budgeted.emittedBlocks - 1]!.skippedNoisySnapshot;
        }
        const lastEmittedItem =
          budgeted.emittedBlocks > 0 ? matchedItems[budgeted.emittedBlocks - 1] : undefined;
        const refinedCursor =
          lastEmittedItem !== undefined
            ? encodeTraversalCursor(
                "glob",
                cursorRootKey,
                globQueryKey,
                lastEmittedItem.walkPath,
                undefined,
                undefined,
                lastEmittedItem.rootIndex,
              )
            : undefined;
        if (refinedCursor === finalCursor) break;
        finalCursor = refinedCursor;
        const prevEmitted = budgeted.emittedBlocks;
        maxAllowedBlocks = Math.min(maxAllowedBlocks, prevEmitted);
        budgeted = formatBudgetedBlocks(
          globBlocks,
          "\n",
          MAX_SEARCH_OUTPUT_CHARS,
          (outputBudgetTruncated) => buildGlobFooter(outputBudgetTruncated, finalCursor, maxAllowedBlocks),
          maxAllowedBlocks,
        );
        if (budgeted.emittedBlocks === prevEmitted) break;
      }
      if (budgeted.emittedBlocks > 0) {
        skippedNoisy = matchedItems[budgeted.emittedBlocks - 1]!.skippedNoisySnapshot;
      }
    } else if (showStats && budgeted.emittedBlocks < matchedItems.length) {
      let maxAllowed = budgeted.emittedBlocks;
      for (let pass = 0; pass < 4; pass++) {
        const prev = budgeted.emittedBlocks;
        maxAllowed = Math.min(maxAllowed, prev);
        budgeted = formatBudgetedBlocks(
          globBlocks,
          "\n",
          MAX_SEARCH_OUTPUT_CHARS,
          (outputBudgetTruncated) => buildGlobFooter(outputBudgetTruncated, undefined, maxAllowed),
          maxAllowed,
        );
        if (budgeted.emittedBlocks === prev) break;
      }
    }
  }
  const finalInfo = buildGlobIncompleteInfo(budgeted.outputBudgetTruncated, finalCursor);
  const emittedItems = matchedItems.slice(0, budgeted.emittedBlocks);
  const finalStats = computeStatsFooter(emittedItems.length);
  const instructionTargets = [...new Set([...searchedPaths, ...emittedItems.map((item) => item.display)])];
  return {
    output: budgeted.text,
    isError: false,
    ...(instructionTargets.length > 0 ? { instructionTargets } : {}),
    rawOutput: {
      pattern,
      ...(multiPath ? { paths: resolvedPaths } : { path: singleStartPath }),
      type: entryType,
      sort,
      files: emittedItems.map((item) => item.display),
      ...(showStats
        ? {
            entries: emittedItems.map((item) => ({
              path: item.display,
              kind: item.kind,
              ...(item.bytes === undefined ? {} : { bytes: item.bytes }),
              ...(item.lines === undefined ? {} : { lines: item.lines }),
              ...(item.lineCountStatus === undefined ? {} : { lineCountStatus: item.lineCountStatus }),
              ...(item.minLines === undefined ? {} : { minLines: item.minLines }),
              ...(item.isBinary ? { isBinary: true } : {}),
            })),
            ...(finalStats.totals === undefined ? {} : { totals: finalStats.totals }),
          }
        : {}),
      truncated: finalInfo.truncated,
      complete: finalInfo.complete,
      incompleteReasons: finalInfo.incompleteReasons,
      ...(finalCursor === undefined ? {} : { cursor: finalCursor }),
      visitedFiles,
      skipped: {
        unreadable: skippedUnreadable,
        noisy: skippedNoisy,
        ...(skippedMissingRoots > 0 ? { missingPaths: skippedMissingRoots } : {}),
        ...(ignoredRoots.length > 0 ? { ignoredPaths: ignoredRoots.length } : {}),
      },
      output: boundRawOutputText(budgeted.text),
    },
  };
}
