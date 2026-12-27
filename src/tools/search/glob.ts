import * as fs from "node:fs";
import * as path from "node:path";
import { throwIfAborted } from "../../abort.js";
import { compilePathGlob, extractExactGlobPath, extractGlobDirectoryPrefix, findIgnoredAncestorPath, walkGitIgnoredFiles } from "../../gitignore.js";
import type { ToolContext, ToolResult } from "../../types.js";
import { DEFAULT_SEARCH_TIME_BUDGET_MS, errorMessage, MAX_SEARCH_VISITED_FILES, ToolInputError, workspaceRootForPath } from "../common.js";
import { GLOB_STAT_BATCH_SIZE, type GlobMatchedItem, parseGlobArgs } from "./globArgs.js";
import { renderGlobResults } from "./globRender.js";
import { inspectFileLineStats } from "../read/metadata.js";
import { decodeTraversalCursor, includeExplicitlyTargetsNoisy, isNoisyFileName } from "./args.js";
import { isPathAtOrAbove, narrowWalkStartPath } from "./matcher.js";

export { GLOB_STAT_BATCH_SIZE, parseGlobArgs } from "./globArgs.js";

export async function toolGlob(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
  const {
    pattern,
    inputPaths,
    multiPath,
    entryType,
    modifiedWithin,
    modifiedWithinMs,
    modifiedSince,
    modifiedSinceMs,
    minBytes,
    maxBytes,
    minLines,
    maxLines,
    includeStats,
    sort,
    limit,
    includeNoisy,
    includeIgnored,
    cursor,
  } = parseGlobArgs(args);

  const resolvedRaw = inputPaths.map((p) => context.workspace.resolve(p, "read"));
  const resolvedPaths: string[] = [];
  const seenResolved = new Set<string>();
  for (const resolved of resolvedRaw) {
    const key = process.platform === "win32" || process.platform === "darwin" ? resolved.toLowerCase() : resolved;
    if (seenResolved.has(key)) continue;
    seenResolved.add(key);
    resolvedPaths.push(resolved);
  }
  const singleStartPath = resolvedPaths[0]!;
  const displayRoot =
    resolvedPaths.length === 1
      ? context.workspace.display(singleStartPath)
      : `${resolvedPaths.length} paths`;
  const cursorRootKey = resolvedPaths.join("\0");
  const globQueryKey = JSON.stringify({
    pattern,
    entryType,
    modifiedWithin: modifiedWithin ?? null,
    modifiedSince: modifiedSince ?? null,
    minBytes: minBytes ?? null,
    maxBytes: maxBytes ?? null,
    minLines: minLines ?? null,
    maxLines: maxLines ?? null,
    includeStats,
    sort,
    includeNoisy,
    includeIgnored,
  });
  const decodedCursor =
    cursor !== undefined
      ? decodeTraversalCursor(cursor, "glob", cursorRootKey, globQueryKey, resolvedPaths.length)
      : undefined;
  const startRootIndex = decodedCursor?.rootIndex ?? 0;
  const startAfter = decodedCursor?.after;
  if (startRootIndex >= resolvedPaths.length) {
    throw new ToolInputError(
      'Invalid glob cursor. Copy the complete cursor from the previous result and try again, or restart without a cursor.',
    );
  }

  let minMtimeMs: number | undefined;
  if (modifiedWithinMs !== undefined) {
    minMtimeMs = Date.now() - modifiedWithinMs;
  }
  if (modifiedSinceMs !== undefined) {
    minMtimeMs = minMtimeMs === undefined ? modifiedSinceMs : Math.max(minMtimeMs, modifiedSinceMs);
  }
  const needsSize = minBytes !== undefined || maxBytes !== undefined || sort === "size" || includeStats;
  const needsLines = minLines !== undefined || maxLines !== undefined || sort === "lines" || includeStats;
  const showStats = needsSize || needsLines;
  const needsStat = minMtimeMs !== undefined || sort === "mtime" || needsSize || needsLines;
  const isSortedGlob = sort !== "path";

  const searchTimeBudgetMs = context.searchTimeBudgetMs ?? DEFAULT_SEARCH_TIME_BUDGET_MS;
  const maxVisitedFiles = context.searchMaxVisitedFiles ?? MAX_SEARCH_VISITED_FILES;
  const deadlineMs = performance.now() + searchTimeBudgetMs;
  let regex: ReturnType<typeof compilePathGlob>;
  try {
    regex = compilePathGlob(pattern);
  } catch (error) {
    throw new Error(`Invalid glob pattern: ${errorMessage(error)}`);
  }

  const matchedItems: GlobMatchedItem[] = [];
  let totalSortedMatched = 0;
  let totalAllMatchedFiles = 0;
  let totalAllMatchedBytes = 0;
  let totalAllMatchedLines = 0;
  let totalAllAnyBounded = false;
  let boundedLineIncompleteCount = 0;
  let resultLimitHit = false;
  let skippedNoisy = 0;
  let skippedMissingRoots = 0;
  const ignoredRoots: string[] = [];
  const searchedPaths: string[] = [];
  let totalVisitedFiles = 0;
  let totalSkippedUnreadableDirs = 0;
  let totalSkippedUnreadableEntries = 0;
  let anyTimedOut = false;
  let anyWalkFileLimitHit = false;
  let lastWalkRootIndex: number | undefined;
  let lastWalkRelativePath: string | undefined;
  let lastProcessedRootIndex: number | undefined;
  let lastProcessedWalkPath: string | undefined;
  let hasUnflushedStatBatch = false;
  let resumeRootStartIndex: number | undefined;

  const formatEntryDisplay = (absolutePath: string, kind: "file" | "dir"): string => {
    const displayed = context.workspace.display(absolutePath);
    if (kind === "dir" && !displayed.endsWith("/") && !displayed.endsWith("\\")) {
      return `${displayed}/`;
    }
    return displayed;
  };

  const formatGlobLine = (item: GlobMatchedItem): string => {
    if (!showStats || item.kind !== "file") return item.display;
    const parts: string[] = [];
    if (needsLines) {
      if (item.isBinary || item.lineCountStatus === "unavailable") {
        parts.push("binary");
      } else if (item.lineCountStatus === "bounded") {
        parts.push(`>=${item.minLines ?? 0} lines (bounded)`);
      } else if (item.lines !== null && item.lines !== undefined) {
        parts.push(`${item.lines} ${item.lines === 1 ? "line" : "lines"}`);
      }
    }
    if (item.bytes !== undefined) {
      parts.push(`${item.bytes} bytes`);
    }
    return parts.length > 0 ? `${item.display} (${parts.join(", ")})` : item.display;
  };

  const effectiveLineRank = (item: GlobMatchedItem): number => {
    if (item.kind !== "file" || item.isBinary || item.lineCountStatus === "unavailable") return -1;
    if (item.lineCountStatus === "bounded") return item.minLines ?? 0;
    return item.lines ?? -1;
  };

  const sortMatchedItems = (items: GlobMatchedItem[]): void => {
    if (sort === "mtime") {
      items.sort((a, b) => b.mtimeMs - a.mtimeMs || a.display.localeCompare(b.display));
    } else if (sort === "size") {
      items.sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1) || a.display.localeCompare(b.display));
    } else if (sort === "lines") {
      items.sort(
        (a, b) =>
          effectiveLineRank(b) - effectiveLineRank(a) ||
          (b.bytes ?? -1) - (a.bytes ?? -1) ||
          a.display.localeCompare(b.display),
      );
    }
  };

  const recordMatchedItem = (item: GlobMatchedItem): boolean => {
    if (isSortedGlob) {
      totalSortedMatched += 1;
      if (item.kind === "file") {
        totalAllMatchedFiles += 1;
        totalAllMatchedBytes += item.bytes ?? 0;
        if (!item.isBinary && item.lineCountStatus === "exact" && typeof item.lines === "number") {
          totalAllMatchedLines += item.lines;
        } else if (item.lineCountStatus === "bounded") {
          totalAllMatchedLines += item.minLines ?? 0;
          totalAllAnyBounded = true;
        }
      }
      matchedItems.push(item);
      if (matchedItems.length >= limit * 4) {
        sortMatchedItems(matchedItems);
        matchedItems.length = limit;
      }
      return false;
    }
    if (matchedItems.length >= limit) {
      resultLimitHit = true;
      return true;
    }
    matchedItems.push(item);
    return false;
  };

  for (let rootIndex = startRootIndex; rootIndex < resolvedPaths.length; rootIndex++) {
    if (resultLimitHit || anyTimedOut || anyWalkFileLimitHit) break;
    if (performance.now() >= deadlineMs) {
      anyTimedOut = true;
      if (rootIndex > startRootIndex) resumeRootStartIndex = rootIndex;
      break;
    }
    const startPath = resolvedPaths[rootIndex]!;
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(startPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (inputPaths.length > 1 && (code === "ENOENT" || code === "ENOTDIR")) {
        skippedMissingRoots += 1;
        continue;
      }
      throw error;
    }
    if (!stat.isFile() && !stat.isDirectory()) {
      if (inputPaths.length > 1) {
        skippedMissingRoots += 1;
        continue;
      }
      throw new Error(`${context.workspace.display(startPath)} is neither a file nor a directory.`);
    }
    const remainingBudgetFiles = Math.max(0, maxVisitedFiles - totalVisitedFiles);
    if (remainingBudgetFiles === 0) {
      anyWalkFileLimitHit = true;
      if (rootIndex > startRootIndex) resumeRootStartIndex = rootIndex;
      break;
    }
    const workspaceRoot = workspaceRootForPath(context, startPath, stat.isDirectory());
    const skipNoisy = !includeNoisy && stat.isDirectory() && !includeExplicitlyTargetsNoisy(pattern);
    const walkState: import("../../gitignore.js").GitIgnoreWalkState = {
      truncated: false,
      timedOut: false,
      visitedFiles: 0,
      unreadableDirs: 0,
    };
    const narrowedGlob =
      stat.isDirectory() && entryType === "files"
        ? await narrowWalkStartPath(startPath, pattern)
        : { walkPath: startPath, missing: false, attemptedPath: startPath };
    const globFileFilter = (entry: import("../../gitignore.js").WorkspaceFileEntry) => {
      if (context.workspace.isPrivatePath(entry.absolutePath)) return false;
      const relative = stat.isFile()
        ? path.basename(startPath)
        : path.relative(startPath, entry.absolutePath).split(path.sep).join("/");
      if (!regex.test(relative)) return false;
      if (entry.kind !== "dir" && skipNoisy && isNoisyFileName(entry.absolutePath)) {
        skippedNoisy += 1;
        return false;
      }
      return true;
    };

    const matchedBeforeRoot = matchedItems.length;
    const rootStartAfter = rootIndex === startRootIndex ? startAfter : undefined;
    if (!narrowedGlob.missing && !context.workspace.isPrivatePath(narrowedGlob.walkPath)) {
      const statBatch: Array<{
        entry: import("../../gitignore.js").WorkspaceFileEntry;
        skippedNoisyAtEntry: number;
      }> = [];

      const flushStatBatch = async (): Promise<boolean> => {
        if (statBatch.length === 0) return false;
        throwIfAborted(context.signal);
        const batch = statBatch.splice(0, statBatch.length);
        const results = await Promise.all(
          batch.map(async (item) => {
            try {
              const s = await fs.promises.stat(item.entry.absolutePath);
              const kind = item.entry.kind === "dir" ? "dir" as const : "file" as const;
              if (minMtimeMs !== undefined && s.mtimeMs < minMtimeMs) {
                return { item, kind, mtimeMs: s.mtimeMs, bytes: s.size, filteredOut: true, unreadable: false };
              }
              if (kind === "file") {
                if (minBytes !== undefined && s.size < minBytes) {
                  return { item, kind, mtimeMs: s.mtimeMs, bytes: s.size, filteredOut: true, unreadable: false };
                }
                if (maxBytes !== undefined && s.size > maxBytes) {
                  return { item, kind, mtimeMs: s.mtimeMs, bytes: s.size, filteredOut: true, unreadable: false };
                }
                if (needsLines) {
                  const lineStats = await inspectFileLineStats(item.entry.absolutePath, s.size, context.signal);
                  if (minLines !== undefined || maxLines !== undefined) {
                    if (lineStats.isBinary || lineStats.lineCountStatus === "unavailable") {
                      return { item, kind, mtimeMs: s.mtimeMs, bytes: s.size, filteredOut: true, unreadable: false };
                    }
                    if (lineStats.lineCountStatus === "bounded") {
                      const lowerBound = lineStats.minLines ?? 0;
                      const failsMax = maxLines !== undefined && lowerBound > maxLines;
                      if (failsMax) {
                        return { item, kind, mtimeMs: s.mtimeMs, bytes: s.size, filteredOut: true, unreadable: false };
                      }
                      const undecidableMin = minLines !== undefined && lowerBound < minLines;
                      const undecidableMax = maxLines !== undefined && lowerBound <= maxLines;
                      if (undecidableMin || undecidableMax) {
                        return {
                          item,
                          kind,
                          mtimeMs: s.mtimeMs,
                          bytes: s.size,
                          filteredOut: true,
                          boundedUndecidable: true,
                          unreadable: false,
                        };
                      }
                    } else {
                      const exactCount = lineStats.lines ?? 0;
                      if (minLines !== undefined && exactCount < minLines) {
                        return { item, kind, mtimeMs: s.mtimeMs, bytes: s.size, filteredOut: true, unreadable: false };
                      }
                      if (maxLines !== undefined && exactCount > maxLines) {
                        return { item, kind, mtimeMs: s.mtimeMs, bytes: s.size, filteredOut: true, unreadable: false };
                      }
                    }
                  }
                  return { item, kind, mtimeMs: s.mtimeMs, bytes: s.size, lineStats, filteredOut: false, unreadable: false };
                }
              } else if (minBytes !== undefined || maxBytes !== undefined || minLines !== undefined || maxLines !== undefined) {
                return { item, kind, mtimeMs: s.mtimeMs, bytes: s.size, filteredOut: true, unreadable: false };
              }
              return { item, kind, mtimeMs: s.mtimeMs, bytes: s.size, filteredOut: false, unreadable: false };
            } catch (error) {
              if (context.signal.aborted) throw error;
              return { item, kind: "file" as const, mtimeMs: 0, bytes: 0, filteredOut: false, unreadable: true };
            }
          }),
        );
        throwIfAborted(context.signal);
        for (const res of results) {
          if (res.unreadable) {
            totalSkippedUnreadableEntries += 1;
            lastProcessedRootIndex = rootIndex;
            lastProcessedWalkPath = res.item.entry.relativePath;
            continue;
          }
          if (res.filteredOut) {
            if ("boundedUndecidable" in res && res.boundedUndecidable) {
              boundedLineIncompleteCount += 1;
            }
            lastProcessedRootIndex = rootIndex;
            lastProcessedWalkPath = res.item.entry.relativePath;
            continue;
          }
          if (sort === "lines" && res.lineStats?.lineCountStatus === "bounded") {
            boundedLineIncompleteCount += 1;
          }
          const stop = recordMatchedItem({
            display: formatEntryDisplay(res.item.entry.absolutePath, res.kind),
            kind: res.kind,
            walkPath: res.item.entry.relativePath,
            rootIndex,
            mtimeMs: res.mtimeMs,
            ...(res.kind === "file" ? { bytes: res.bytes } : {}),
            ...(res.lineStats === undefined
              ? {}
              : {
                  lines: res.lineStats.lines,
                  lineCountStatus: res.lineStats.lineCountStatus,
                  ...(res.lineStats.minLines === undefined ? {} : { minLines: res.lineStats.minLines }),
                  ...(res.lineStats.isBinary ? { isBinary: true } : {}),
                }),
            skippedNoisySnapshot: res.item.skippedNoisyAtEntry,
          });
          if (stop) return true;
          lastProcessedRootIndex = rootIndex;
          lastProcessedWalkPath = res.item.entry.relativePath;
        }
        return false;
      };

      for await (const entry of walkGitIgnoredFiles(narrowedGlob.walkPath, {
        root: workspaceRoot,
        maxFiles: remainingBudgetFiles,
        deadlineMs,
        includeIgnored,
        ...(rootStartAfter === undefined ? {} : { startAfter: rootStartAfter }),
        entryTypes: entryType,
        fileFilter: globFileFilter,
        shouldDescend: (relative) => !context.workspace.isPrivatePath(path.resolve(workspaceRoot, relative)),
        signal: context.signal,
        state: walkState,
      })) {
        if (!needsStat) {
          const kind = entry.kind === "dir" ? "dir" : "file";
          const stop = recordMatchedItem({
            display: formatEntryDisplay(entry.absolutePath, kind),
            kind,
            walkPath: entry.relativePath,
            rootIndex,
            mtimeMs: 0,
            skippedNoisySnapshot: skippedNoisy,
          });
          if (stop) break;
          lastProcessedRootIndex = rootIndex;
          lastProcessedWalkPath = entry.relativePath;
        } else {
          statBatch.push({ entry, skippedNoisyAtEntry: skippedNoisy });
          if (statBatch.length >= GLOB_STAT_BATCH_SIZE) {
            if (performance.now() >= deadlineMs) {
              anyTimedOut = true;
              hasUnflushedStatBatch = true;
              break;
            }
            const stop = await flushStatBatch();
            if (stop) break;
          }
        }
      }
      if (needsStat && !resultLimitHit && !anyTimedOut) {
        if (performance.now() >= deadlineMs && statBatch.length > 0) {
          anyTimedOut = true;
          hasUnflushedStatBatch = true;
        } else {
          await flushStatBatch();
        }
      } else if (statBatch.length > 0) {
        hasUnflushedStatBatch = true;
      }
    }

    totalVisitedFiles += walkState.visitedFiles ?? 0;
    totalSkippedUnreadableDirs += walkState.unreadableDirs ?? 0;
    let ignoredForRoot: string | undefined =
      !includeIgnored &&
      walkState.startIgnored === true &&
      walkState.ignoredRootPath !== undefined &&
      isPathAtOrAbove(walkState.ignoredRootPath, narrowedGlob.walkPath)
        ? walkState.ignoredRootPath
        : undefined;
    if (!includeIgnored && ignoredForRoot === undefined && narrowedGlob.missing && stat.isDirectory()) {
      ignoredForRoot = await findIgnoredAncestorPath(narrowedGlob.attemptedPath, workspaceRoot);
    }
    const matchedInRoot = matchedItems.length - matchedBeforeRoot;
    if (!includeIgnored && ignoredForRoot === undefined && stat.isDirectory() && matchedInRoot === 0) {
      if (entryType !== "files") {
        const prefix = extractGlobDirectoryPrefix(pattern);
        if (prefix !== undefined) {
          const prefixTarget = path.join(startPath, ...prefix.split("/"));
          ignoredForRoot = await findIgnoredAncestorPath(prefixTarget, workspaceRoot);
        }
      }
      if (ignoredForRoot === undefined) {
        const exactPath = extractExactGlobPath(pattern);
        if (exactPath !== undefined) {
          const exactTarget = path.join(startPath, ...exactPath.split("/"));
          ignoredForRoot = await findIgnoredAncestorPath(exactTarget, workspaceRoot);
        }
      }
    }
    if (ignoredForRoot !== undefined) {
      ignoredRoots.push(context.workspace.display(ignoredForRoot));
    } else {
      searchedPaths.push(startPath);
    }
    if (!hasUnflushedStatBatch && walkState.lastRelativePath !== undefined) {
      lastWalkRootIndex = rootIndex;
      lastWalkRelativePath = walkState.lastRelativePath;
    }
    if (!resultLimitHit && walkState.timedOut === true) {
      anyTimedOut = true;
      if (rootIndex > startRootIndex && lastProcessedRootIndex !== rootIndex && lastWalkRootIndex !== rootIndex) {
        resumeRootStartIndex = rootIndex;
      }
    } else if (!resultLimitHit && walkState.truncated) {
      anyWalkFileLimitHit = true;
      if (rootIndex > startRootIndex && lastProcessedRootIndex !== rootIndex && lastWalkRootIndex !== rootIndex) {
        resumeRootStartIndex = rootIndex;
      }
    }
  }
  throwIfAborted(context.signal);

  if (isSortedGlob) {
    sortMatchedItems(matchedItems);
    if (totalSortedMatched > limit) {
      resultLimitHit = true;
      matchedItems.length = Math.min(matchedItems.length, limit);
    }
  } else if (resultLimitHit && matchedItems.length > 0) {
    skippedNoisy = matchedItems[matchedItems.length - 1]!.skippedNoisySnapshot;
  }

  const visitedFiles = totalVisitedFiles;
  const skippedUnreadable = totalSkippedUnreadableDirs + totalSkippedUnreadableEntries;
  const timedOut = isSortedGlob ? anyTimedOut : !resultLimitHit && anyTimedOut;
  const walkFileLimitHit =
    isSortedGlob
      ? anyWalkFileLimitHit && !timedOut
      : !resultLimitHit && anyWalkFileLimitHit && !timedOut;
  const walkTruncated = timedOut || walkFileLimitHit;

  return renderGlobResults({
    pattern, entryType, sort, isSortedGlob, limit, showStats, needsLines,
    cursor, cursorRootKey, globQueryKey, displayRoot, multiPath, resolvedPaths, searchedPaths,
    singleStartPath, matchedItems, formatGlobLine, resultLimitHit, timedOut,
    walkFileLimitHit, walkTruncated, visitedFiles, maxVisitedFiles,
    searchTimeBudgetMs, skippedNoisy, skippedUnreadable,
    totalSkippedUnreadableEntries, ignoredRoots, skippedMissingRoots,
    totalSortedMatched, totalAllMatchedFiles, totalAllMatchedBytes,
    totalAllMatchedLines, totalAllAnyBounded, boundedLineIncompleteCount,
    hasUnflushedStatBatch, lastProcessedRootIndex, lastProcessedWalkPath,
    lastWalkRelativePath, lastWalkRootIndex, resumeRootStartIndex,
  });
}
