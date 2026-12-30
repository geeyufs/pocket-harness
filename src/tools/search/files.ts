import * as fs from "node:fs";
import * as path from "node:path";
import { throwIfAborted } from "../../abort.js";
import { compilePathGlob, extractExactGlobPath, findIgnoredAncestorPath, walkGitIgnoredFiles } from "../../gitignore.js";
import { type SearchRunContext } from "./state.js";
import { readCandidateFile, searchOneFile } from "./fileScan.js";
import { renderSearchResults } from "./render.js";
import type { ToolContext, ToolResult } from "../../types.js";
import { DEFAULT_SEARCH_TIME_BUDGET_MS, errorMessage, MAX_SEARCH_VISITED_FILES, ToolInputError, workspaceRootForPath } from "../common.js";
import { decodeTraversalCursor, includeExplicitlyTargetsNoisy, isMinifiedContent, isNoisyFileName, parseSearchFilesArgs } from "./args.js";
import { type BudgetedBlock } from "./format.js";
import { createSearchLineMatcher, createSearchSpanMatcher, isPathAtOrAbove, narrowWalkStartPath, type PrefetchedSearchFile, SEARCH_READ_CONCURRENCY } from "./matcher.js";

export async function toolSearchFiles(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
  const {
    pattern,
    inputPaths,
    multiPath,
    caseSensitive,
    maxResults,
    contextLines,
    explicitContextLines,
    literal,
    multiline,
    include,
    exclude,
    includeNoisy,
    includeIgnored,
    cursor,
    outputMode,
  } = parseSearchFilesArgs(args);

  let includeMatcher: ReturnType<typeof compilePathGlob> | undefined;
  if (include !== undefined) {
    try {
      includeMatcher = compilePathGlob(include);
    } catch (error) {
      throw new ToolInputError(`Invalid include glob pattern: ${errorMessage(error)}`);
    }
  }
  let excludeMatcher: ReturnType<typeof compilePathGlob> | undefined;
  if (exclude !== undefined) {
    try {
      excludeMatcher = compilePathGlob(exclude);
    } catch (error) {
      throw new ToolInputError(`Invalid exclude glob pattern: ${errorMessage(error)}`);
    }
  }

  const spanMatcher = outputMode === "matches" || outputMode === "counts" || multiline
    ? createSearchSpanMatcher(pattern, literal, caseSensitive, multiline)
    : undefined;
  const matcher = spanMatcher === undefined
    ? createSearchLineMatcher(pattern, literal, caseSensitive, maxResults)
    : undefined;

  const resolvedRaw = inputPaths.map((p) => context.workspace.resolve(p, "read"));
  const resolvedPaths: string[] = [];
  const seenResolved = new Set<string>();
  for (const resolved of resolvedRaw) {
    const key = process.platform === "win32" || process.platform === "darwin" ? resolved.toLowerCase() : resolved;
    if (seenResolved.has(key)) continue;
    seenResolved.add(key);
    resolvedPaths.push(resolved);
  }
  const singleSearchPath = resolvedPaths[0]!;
  const displayRoot =
    resolvedPaths.length === 1
      ? context.workspace.display(singleSearchPath)
      : `${resolvedPaths.length} paths`;
  const cursorRootKey = resolvedPaths.join("\0");
  const searchQueryKey = JSON.stringify({
    pattern,
    caseSensitive,
    literal,
    include: include ?? null,
    ...(exclude === undefined ? {} : { exclude }),
    includeNoisy,
    includeIgnored,
    outputMode,
    ...(multiline ? { multiline } : {}),
  });
  const decodedCursor =
    cursor !== undefined
      ? decodeTraversalCursor(cursor, "search_files", cursorRootKey, searchQueryKey, resolvedPaths.length)
      : undefined;
  const startRootIndex = decodedCursor?.rootIndex ?? 0;
  if (startRootIndex >= resolvedPaths.length) {
    throw new ToolInputError(
      'Invalid search_files cursor. Copy the complete cursor from the previous result and try again, or restart without a cursor.',
    );
  }
  const startAfter = decodedCursor?.after;
  const startAfterLine = decodedCursor?.afterLine;
  const startFileVersion = decodedCursor?.fileVersion;
  const resumeCappedFiles = decodedCursor?.cappedFiles;
  const searchTimeBudgetMs = context.searchTimeBudgetMs ?? DEFAULT_SEARCH_TIME_BUDGET_MS;
  const maxVisitedFiles = context.searchMaxVisitedFiles ?? MAX_SEARCH_VISITED_FILES;
  const deadlineMs = performance.now() + searchTimeBudgetMs;

  const run: SearchRunContext = {
    context,
    matcher,
    spanMatcher,
    query: {
      pattern, caseSensitive, literal, multiline, include, outputMode,
      contextLines, explicitContextLines, maxResults, maxVisitedFiles,
      searchTimeBudgetMs, deadlineMs, cursorRootKey, searchQueryKey,
      displayRoot, multiPath, resolvedPaths, singleSearchPath,
    },
    resume: {
      startRootIndex, startAfter, startAfterLine, startFileVersion,
      mainWalkStarted: false,
      hasUnconsumedPrefetch: false,
      consumedVisitedFilesInRoot: 0,
      consumedUnreadableDirsInRoot: 0,
      lastProcessedRootIndex: undefined,
      lastProcessedWalkPath: undefined,
      lastWalkRelativePath: undefined,
      lastWalkRootIndex: undefined,
      resumeRootStartIndex: undefined,
      cappedFileResumes: [],
      remainingCappedFromCursor: [],
      partialBoundaryResume: undefined,
      cappedBoundaryResume: undefined,
    },
    progress: {
      selectedCount: 0,
      visitedFiles: 0,
      searchedFiles: 0,
      includedFiles: 0,
      totalCountMatches: 0,
      totalVisitedFiles: 0,
      totalSkippedUnreadableDirs: 0,
      skippedMissingRoots: 0,
      skippedBinary: 0,
      skippedOversized: 0,
      skippedNoisy: 0,
      skippedUnreadable: 0,
      singleRootIsFile: false,
      anyRootWasDirectory: false,
      startPathIgnored: false,
      ignoredRoots: [],
      searchedRoots: [],
      resultLimitHit: false,
      perFileLimitHit: false,
      probeInconclusive: false,
      perFileProbeInconclusive: false,
      searchTimedOut: false,
      anyWalkTimedOut: false,
      anyWalkFileLimitHit: false,
      timedOut: false,
      walkFileLimitHit: false,
      walkTruncated: false,
    },
    results: {
      blocks: [] as BudgetedBlock[],
      blockWalkPaths: [],
      blockRootIndices: [],
      searchEntries: [],
      matchedFiles: [],
      countEntries: [],
    },
  };
  const seenAbsoluteFiles = new Set<string>();
  const countedMissingRootIndices = new Set<number>();
  const recordMissingRoot = (rootIndex: number): void => {
    if (countedMissingRootIndices.has(rootIndex)) return;
    countedMissingRootIndices.add(rootIndex);
    run.progress.skippedMissingRoots += 1;
  };

  let replayedCappedCount = 0;
  if (resumeCappedFiles !== undefined && resumeCappedFiles.length > 0) {
    for (let i = 0; i < resumeCappedFiles.length; i++) {
      throwIfAborted(run.context.signal);
      if (run.progress.resultLimitHit || run.progress.probeInconclusive || run.progress.searchTimedOut) {
        run.resume.remainingCappedFromCursor.push(...resumeCappedFiles.slice(i));
        break;
      }
      if (performance.now() >= run.query.deadlineMs) {
        run.progress.searchTimedOut = true;
        run.resume.remainingCappedFromCursor.push(...resumeCappedFiles.slice(i));
        break;
      }
      const entry = resumeCappedFiles[i]!;
      const entryRootIndex = entry.rootIndex ?? 0;
      if (entryRootIndex >= run.query.resolvedPaths.length) continue;
      const entrySearchPath = run.query.resolvedPaths[entryRootIndex]!;
      let entryRootStat: fs.Stats;
      try {
        entryRootStat = await fs.promises.stat(entrySearchPath);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          recordMissingRoot(entryRootIndex);
        } else {
          run.progress.skippedUnreadable += 1;
        }
        continue;
      }
      if (!entryRootStat.isFile() && !entryRootStat.isDirectory()) {
        recordMissingRoot(entryRootIndex);
        continue;
      }
      const entryWorkspaceRoot = workspaceRootForPath(run.context, entrySearchPath, entryRootStat.isDirectory());
      let resolvedFile: string;
      try {
        const candidate = path.resolve(entryWorkspaceRoot, ...entry.path.split("/"));
        resolvedFile = run.context.workspace.resolve(candidate, "read");
      } catch {
        continue;
      }
      const relToSearch = path.relative(entrySearchPath, resolvedFile);
      if (relToSearch === ".." || relToSearch.startsWith(`..${path.sep}`) || path.isAbsolute(relToSearch)) {
        continue;
      }
      if (includeMatcher !== undefined || excludeMatcher !== undefined) {
        const relativeForFilter = entryRootStat.isFile()
          ? path.basename(entrySearchPath)
          : relToSearch.split(path.sep).join("/");
        if (includeMatcher !== undefined && !includeMatcher.test(relativeForFilter)) continue;
        if (excludeMatcher !== undefined && excludeMatcher.test(relativeForFilter)) continue;
      }
      // Verify the file is still visible under current .gitignore rules.
      let visibleUnderIgnore = false;
      for await (const _entry of walkGitIgnoredFiles(resolvedFile, {
        root: entryWorkspaceRoot,
        maxFiles: 1,
        includeIgnored,
        signal: run.context.signal,
      })) {
        visibleUnderIgnore = true;
      }
      if (!visibleUnderIgnore) continue;
      const skipNoisyForEntry = !includeNoisy && entryRootStat.isDirectory() && !includeExplicitlyTargetsNoisy(run.query.include);
      const prefetched = await readCandidateFile(run.context,
        resolvedFile,
        entry.path,
        entryRootIndex,
        entryRootStat.isDirectory(),
        skipNoisyForEntry,
        0,
        0,
      );
      const prevSelected = run.progress.selectedCount;
      replayedCappedCount += 1;
      await searchOneFile(run, prefetched, entry);
      if ((run.progress.resultLimitHit || run.progress.probeInconclusive) && run.progress.selectedCount === prevSelected) {
        run.resume.remainingCappedFromCursor.push(...resumeCappedFiles.slice(i));
        break;
      }
    }
  }

  const shouldRunMainWalk =
    (decodedCursor === undefined || run.resume.startAfter !== undefined || run.resume.startRootIndex > 0) &&
    !run.progress.resultLimitHit &&
    !run.progress.probeInconclusive &&
    !run.progress.searchTimedOut;

  if (shouldRunMainWalk) {
    run.resume.mainWalkStarted = true;
    for (let rootIndex = run.resume.startRootIndex; rootIndex < run.query.resolvedPaths.length; rootIndex++) {
      if (run.progress.resultLimitHit || run.progress.probeInconclusive || run.progress.searchTimedOut || run.progress.anyWalkTimedOut || run.progress.anyWalkFileLimitHit) break;
      if (performance.now() >= run.query.deadlineMs) {
        run.progress.searchTimedOut = true;
        if (rootIndex > run.resume.startRootIndex) run.resume.resumeRootStartIndex = rootIndex;
        break;
      }
      const searchPath = run.query.resolvedPaths[rootIndex]!;
      let stat: fs.Stats;
      try {
        stat = await fs.promises.stat(searchPath);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (inputPaths.length > 1 && (code === "ENOENT" || code === "ENOTDIR")) {
          recordMissingRoot(rootIndex);
          continue;
        }
        throw error;
      }
      if (!stat.isFile() && !stat.isDirectory()) {
        if (inputPaths.length > 1) {
          recordMissingRoot(rootIndex);
          continue;
        }
        throw new Error(`${run.context.workspace.display(searchPath)} is neither a file nor a directory.`);
      }
      if (stat.isDirectory()) run.progress.anyRootWasDirectory = true;
      else if (run.query.resolvedPaths.length === 1) run.progress.singleRootIsFile = true;

      const remainingBudgetFiles = Math.max(0, run.query.maxVisitedFiles - run.progress.totalVisitedFiles);
      if (remainingBudgetFiles === 0) {
        run.progress.anyWalkFileLimitHit = true;
        if (rootIndex > run.resume.startRootIndex) run.resume.resumeRootStartIndex = rootIndex;
        break;
      }

      const workspaceRoot = workspaceRootForPath(run.context, searchPath, stat.isDirectory());
      const skipNoisy = !includeNoisy && stat.isDirectory() && !includeExplicitlyTargetsNoisy(run.query.include);
      const walkState: import("../../gitignore.js").GitIgnoreWalkState = {
        truncated: false,
        timedOut: false,
        visitedFiles: 0,
        unreadableDirs: 0,
      };
      run.resume.consumedVisitedFilesInRoot = 0;
      run.resume.consumedUnreadableDirsInRoot = 0;

      const narrowedSearch = stat.isDirectory()
        ? await narrowWalkStartPath(searchPath, run.query.include)
        : { walkPath: searchPath, missing: false, attemptedPath: searchPath };
      const walkFileFilter = (entry: import("../../gitignore.js").WorkspaceFileEntry) => {
        if (run.context.workspace.isPrivatePath(entry.absolutePath)) return false;
        if (includeMatcher === undefined && excludeMatcher === undefined) return true;
        const relativeForFilter = stat.isFile()
          ? path.basename(searchPath)
          : path.relative(searchPath, entry.absolutePath).split(path.sep).join("/");
        if (includeMatcher !== undefined && !includeMatcher.test(relativeForFilter)) return false;
        if (excludeMatcher !== undefined && excludeMatcher.test(relativeForFilter)) return false;
        return true;
      };
      const rootStartAfter = rootIndex === run.resume.startRootIndex ? run.resume.startAfter : undefined;
      const rootStartAfterLine = rootIndex === run.resume.startRootIndex ? run.resume.startAfterLine : undefined;
      const iterator = narrowedSearch.missing || run.context.workspace.isPrivatePath(narrowedSearch.walkPath)
        ? (async function* (): AsyncGenerator<import("../../gitignore.js").WorkspaceFileEntry> {})()[Symbol.asyncIterator]()
        : walkGitIgnoredFiles(narrowedSearch.walkPath, {
            root: workspaceRoot,
            maxFiles: remainingBudgetFiles,
            deadlineMs: run.query.deadlineMs,
            includeIgnored,
            ...(rootStartAfter === undefined ? {} : { startAfter: rootStartAfter }),
            ...(rootStartAfterLine === undefined ? {} : { startInclusive: true }),
            fileFilter: walkFileFilter,
            shouldDescend: (relative) => !run.context.workspace.isPrivatePath(path.resolve(workspaceRoot, relative)),
            signal: run.context.signal,
            state: walkState,
          })[Symbol.asyncIterator]();
      let iteratorDone = false;
      let deferredWalkError: unknown;
      let hasDeferredWalkError = false;
      const pendingReads: Array<Promise<PrefetchedSearchFile>> = [];
      let rootHasUnconsumedPrefetch = false;
      const searchedBeforeRoot = run.progress.searchedFiles;

      const isCoveredByEarlierRoot = (
        absolutePath: string,
        absKey: string,
        fileIsNoisyForDirRoot: boolean,
      ): boolean => {
        for (let prevIdx = 0; prevIdx < rootIndex; prevIdx++) {
          const prevRoot = run.query.resolvedPaths[prevIdx]!;
          if (!isPathAtOrAbove(prevRoot, absolutePath)) continue;
          const prevIsExactFile =
            prevRoot === absolutePath ||
            ((process.platform === "win32" || process.platform === "darwin") &&
              prevRoot.toLowerCase() === absKey);
          if (
            !prevIsExactFile &&
            fileIsNoisyForDirRoot &&
            !includeNoisy &&
            !includeExplicitlyTargetsNoisy(run.query.include)
          ) {
            continue;
          }
          if (includeMatcher === undefined && excludeMatcher === undefined) {
            return true;
          }
          const prevRel = prevIsExactFile
            ? path.basename(prevRoot)
            : path.relative(prevRoot, absolutePath).split(path.sep).join("/");
          const prevIncluded = includeMatcher === undefined || includeMatcher.test(prevRel);
          const prevExcluded = excludeMatcher !== undefined && excludeMatcher.test(prevRel);
          if (prevIncluded && !prevExcluded) {
            return true;
          }
        }
        return false;
      };

      const fillQueue = async (): Promise<void> => {
        const targetConcurrency = run.progress.selectedCount >= run.query.maxResults ? 4 : SEARCH_READ_CONCURRENCY;
        while (!iteratorDone && pendingReads.length < targetConcurrency) {
          throwIfAborted(run.context.signal);
          if (performance.now() >= run.query.deadlineMs) {
            run.progress.searchTimedOut = true;
            iteratorDone = true;
            break;
          }
          let next: IteratorResult<import("../../gitignore.js").WorkspaceFileEntry>;
          try {
            next = await iterator.next();
          } catch (error) {
            deferredWalkError = error;
            hasDeferredWalkError = true;
            iteratorDone = true;
            break;
          }
          if (next.done) {
            iteratorDone = true;
            break;
          }
          const entry = next.value;
          const absKey =
            process.platform === "win32" || process.platform === "darwin"
              ? entry.absolutePath.toLowerCase()
              : entry.absolutePath;
          if (seenAbsoluteFiles.has(absKey)) continue;
          const mayRelaxNoisyFromDir =
            stat.isFile() && !includeNoisy && !includeExplicitlyTargetsNoisy(run.query.include);
          if (!mayRelaxNoisyFromDir && isCoveredByEarlierRoot(entry.absolutePath, absKey, false)) {
            continue;
          }
          pendingReads.push(
            readCandidateFile(run.context,
              entry.absolutePath,
              entry.relativePath,
              rootIndex,
              stat.isDirectory(),
              skipNoisy,
              walkState.visitedFiles ?? 0,
              walkState.unreadableDirs ?? 0,
            ),
          );
        }
      };

      try {
        while (!run.progress.resultLimitHit && !run.progress.probeInconclusive && !run.progress.searchTimedOut) {
          await fillQueue();
          if (pendingReads.length === 0) {
            if (hasDeferredWalkError) throw deferredWalkError;
            break;
          }
          if (performance.now() >= run.query.deadlineMs) {
            run.progress.searchTimedOut = true;
            break;
          }
          const item = await pendingReads.shift()!;
          if (item.kind === "ok") {
            const absKey =
              process.platform === "win32" || process.platform === "darwin"
                ? item.filePath.toLowerCase()
                : item.filePath;
            if (seenAbsoluteFiles.has(absKey)) continue;
            if (stat.isFile() && !includeNoisy && !includeExplicitlyTargetsNoisy(run.query.include)) {
              const noisyInDir = isNoisyFileName(item.filePath) || isMinifiedContent(item.buffer);
              if (isCoveredByEarlierRoot(item.filePath, absKey, noisyInDir)) continue;
            }
            seenAbsoluteFiles.add(absKey);
          }
          await searchOneFile(run, item);
        }
      } finally {
        rootHasUnconsumedPrefetch = pendingReads.length > 0;
        if (rootHasUnconsumedPrefetch) run.resume.hasUnconsumedPrefetch = true;
        await iterator.return?.(undefined);
        if (pendingReads.length > 0) {
          await Promise.allSettled(pendingReads);
        }
      }

      const stoppedEarlyInRoot = run.progress.resultLimitHit || run.progress.probeInconclusive || run.progress.searchTimedOut;
      run.progress.totalSkippedUnreadableDirs += stoppedEarlyInRoot ? run.resume.consumedUnreadableDirsInRoot : (walkState.unreadableDirs ?? 0);
      run.progress.totalVisitedFiles += stoppedEarlyInRoot ? run.resume.consumedVisitedFilesInRoot : (walkState.visitedFiles ?? 0);
      if (!rootHasUnconsumedPrefetch && walkState.lastRelativePath !== undefined) {
        run.resume.lastWalkRelativePath = walkState.lastRelativePath;
        run.resume.lastWalkRootIndex = rootIndex;
      }
      if (!run.progress.resultLimitHit && !run.progress.probeInconclusive && walkState.timedOut === true) {
        run.progress.anyWalkTimedOut = true;
        if (rootIndex > run.resume.startRootIndex && run.resume.lastProcessedRootIndex !== rootIndex && run.resume.lastWalkRootIndex !== rootIndex) {
          run.resume.resumeRootStartIndex = rootIndex;
        }
      } else if (!stoppedEarlyInRoot && walkState.truncated) {
        run.progress.anyWalkFileLimitHit = true;
        if (rootIndex > run.resume.startRootIndex && run.resume.lastProcessedRootIndex !== rootIndex && run.resume.lastWalkRootIndex !== rootIndex) {
          run.resume.resumeRootStartIndex = rootIndex;
        }
      }

      let ignoredForRoot: string | undefined =
        !includeIgnored &&
        walkState.startIgnored === true &&
        walkState.ignoredRootPath !== undefined &&
        isPathAtOrAbove(walkState.ignoredRootPath, narrowedSearch.walkPath)
          ? walkState.ignoredRootPath
          : undefined;
      if (!includeIgnored && ignoredForRoot === undefined && narrowedSearch.missing && stat.isDirectory()) {
        ignoredForRoot = await findIgnoredAncestorPath(narrowedSearch.attemptedPath, workspaceRoot);
      }
      if (
        !includeIgnored &&
        ignoredForRoot === undefined &&
        run.progress.searchedFiles === searchedBeforeRoot &&
        run.query.include !== undefined &&
        stat.isDirectory()
      ) {
        const exactInclude = extractExactGlobPath(run.query.include);
        if (exactInclude !== undefined) {
          ignoredForRoot = await findIgnoredAncestorPath(
            path.join(searchPath, ...exactInclude.split("/")),
            workspaceRoot,
          );
        }
      }
      if (ignoredForRoot !== undefined) {
        run.progress.ignoredRoots.push(run.context.workspace.display(ignoredForRoot));
      } else {
        run.progress.searchedRoots.push(searchPath);
      }
    }
  }

  const stoppedEarly = run.progress.resultLimitHit || run.progress.probeInconclusive || run.progress.searchTimedOut;
  run.progress.skippedUnreadable += run.progress.totalSkippedUnreadableDirs;
  run.progress.visitedFiles = run.progress.totalVisitedFiles + replayedCappedCount;
  run.progress.timedOut = run.progress.searchTimedOut || (!run.progress.resultLimitHit && !run.progress.probeInconclusive && run.progress.anyWalkTimedOut);
  run.progress.walkFileLimitHit = !stoppedEarly && run.progress.anyWalkFileLimitHit && !run.progress.timedOut;
  run.progress.walkTruncated = run.progress.timedOut || run.progress.walkFileLimitHit;
  run.progress.startPathIgnored = run.progress.ignoredRoots.length > 0;

  return renderSearchResults(run);
}
