import type { ToolResult } from "../../types.js";
import {
  boundRawOutputText,
  DEFAULT_SEARCH_CONTEXT_BUDGET_CHARS,
  DEFAULT_SEARCH_CONTEXT_LADDER,
  formatSearchRawOutputText,
  MAX_SEARCH_FILE_BYTES,
  MAX_SEARCH_MATCHES_PER_FILE,
  MAX_SEARCH_OUTPUT_CHARS,
} from "../common.js";
import {
  buildSearchOverflowSummary,
  type CappedFileResume,
  encodeTraversalCursor,
  formatTimeBudgetLabel,
  type SearchFileVersion,
  suggestRelativeInclude,
} from "./args.js";
import {
  type BudgetedBlock,
  buildContextBlocksFromMatches,
  formatBudgetedBlocks,
} from "./format.js";
import type { SearchSpan } from "./matcher.js";
import type { SearchRunContext } from "./state.js";

export function renderSearchResults(run: SearchRunContext): ToolResult {
  const { query, resume, progress, results } = run;
  const {
    pattern, literal, multiline, include, outputMode, contextLines,
    explicitContextLines, maxResults, maxVisitedFiles, searchTimeBudgetMs,
    cursorRootKey, searchQueryKey, displayRoot, multiPath, resolvedPaths,
    singleSearchPath,
  } = query;
  const {
    startAfter, startAfterLine, startFileVersion, startRootIndex,
    mainWalkStarted, hasUnconsumedPrefetch, lastProcessedRootIndex,
    lastProcessedWalkPath, lastWalkRelativePath, lastWalkRootIndex,
    resumeRootStartIndex, cappedFileResumes, remainingCappedFromCursor,
    partialBoundaryResume, cappedBoundaryResume,
  } = resume;
  let { resultLimitHit } = progress;
  const {
    startPathIgnored, ignoredRoots, skippedMissingRoots, skippedBinary,
    skippedOversized, skippedNoisy, skippedUnreadable, visitedFiles,
    searchedFiles, includedFiles, totalCountMatches, singleRootIsFile,
    anyRootWasDirectory, perFileLimitHit, probeInconclusive,
    perFileProbeInconclusive, timedOut, walkFileLimitHit, walkTruncated,
  } = progress;
  const {
    blocks, blockWalkPaths, blockRootIndices, searchEntries, matchedFiles,
    countEntries,
  } = results;

  const buildSearchIncompleteInfo = (
    outputBudgetTruncated: boolean,
    continuationCursor?: string,
  ): {
    truncated: boolean;
    complete: boolean;
    incompleteReasons: string[];
    notes: string[];
  } => {
    const truncated = resultLimitHit || perFileLimitHit || walkTruncated || outputBudgetTruncated;
    const anyProbeInconclusive = probeInconclusive || perFileProbeInconclusive;
    const incompleteReasons: string[] = [];
    const notes: string[] = [];
    if (startPathIgnored) {
      incompleteReasons.push("ignored_path");
    }
    if (resultLimitHit) {
      incompleteReasons.push("result_limit");
      notes.push(
        outputMode === "counts"
          ? `showing top ${maxResults} matching files`
          : outputMode === "files"
            ? `stopped at ${maxResults} matching files`
            : `stopped at ${maxResults} matches`,
      );
    }
    if (perFileLimitHit) {
      incompleteReasons.push("per_file_limit");
      notes.push(`capped at ${MAX_SEARCH_MATCHES_PER_FILE} matches per file`);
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
    if (anyProbeInconclusive) {
      incompleteReasons.push("probe_inconclusive");
      notes.push("completeness unknown (probing for additional matches timed out)");
    }
    if (skippedOversized > 0) {
      incompleteReasons.push("oversized_files");
      notes.push(
        `skipped ${skippedOversized} oversized file${skippedOversized === 1 ? "" : "s"} (>${MAX_SEARCH_FILE_BYTES} bytes)`,
      );
    }
    if (skippedUnreadable > 0) {
      incompleteReasons.push("unreadable_entries");
      notes.push(`skipped ${skippedUnreadable} unreadable ${skippedUnreadable === 1 ? "entry" : "entries"}`);
    }
    if (skippedMissingRoots > 0) {
      incompleteReasons.push("missing_paths");
      notes.push(`skipped ${skippedMissingRoots} missing ${skippedMissingRoots === 1 ? "path" : "paths"}`);
    }
    if (ignoredRoots.length > 0 && (matchedFiles.length > 0 || countEntries.length > 0 || ignoredRoots.length < resolvedPaths.length)) {
      notes.push(
        `skipped ${ignoredRoots.length} git-ignored ${ignoredRoots.length === 1 ? "path" : "paths"} (${ignoredRoots.join(", ")})`,
      );
    }
    if (skippedNoisy > 0) {
      notes.push(
        `skipped ${skippedNoisy} noisy/generated ${skippedNoisy === 1 ? "file" : "files"} (pass include_noisy: true to include)`,
      );
    }
    if (continuationCursor !== undefined) {
      notes.push(`pass cursor: ${JSON.stringify(continuationCursor)} to continue`);
    }
    if (truncated || anyProbeInconclusive) {
      const lowerContextHint =
        outputMode === "content" && explicitContextLines && contextLines > 0 && outputBudgetTruncated
          ? ", or lower context_lines"
          : "";
      notes.push(`narrow path, include, exclude, or pattern${lowerContextHint} for complete results`);
    }
    const complete = incompleteReasons.length === 0;
    return { truncated, complete, incompleteReasons, notes };
  };

  const skipped = {
    unreadable: skippedUnreadable,
    oversized: skippedOversized,
    binary: skippedBinary,
    noisy: skippedNoisy,
    ...(skippedMissingRoots > 0 ? { missingPaths: skippedMissingRoots } : {}),
    ...(ignoredRoots.length > 0 ? { ignoredPaths: ignoredRoots.length } : {}),
  };

  const dedupeCapped = (items: readonly CappedFileResume[]): CappedFileResume[] => {
    const seen = new Set<string>();
    const out: CappedFileResume[] = [];
    for (const item of items) {
      const key = `${item.rootIndex ?? 0}\0${item.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
      if (out.length >= 50) break;
    }
    return out;
  };

  const defaultPendingCapped = dedupeCapped([
    ...(cappedBoundaryResume === undefined ? [] : [cappedBoundaryResume]),
    ...cappedFileResumes,
    ...remainingCappedFromCursor,
  ]);
  let defaultAfter: string | undefined;
  let defaultAfterLine: number | undefined;
  let defaultFileVersion: SearchFileVersion | undefined;
  let defaultRootIndex: number | undefined;
  if (partialBoundaryResume !== undefined) {
    defaultAfter = partialBoundaryResume.path;
    defaultAfterLine = partialBoundaryResume.afterLine;
    defaultFileVersion = partialBoundaryResume.fileVersion;
    defaultRootIndex = partialBoundaryResume.rootIndex;
  } else if (!mainWalkStarted && (startAfter !== undefined || startRootIndex > 0)) {
    defaultAfter = startAfter;
    defaultAfterLine = startAfterLine;
    defaultFileVersion = startFileVersion;
    defaultRootIndex = startRootIndex > 0 ? startRootIndex : undefined;
  } else if (resumeRootStartIndex !== undefined && (lastProcessedRootIndex === undefined || resumeRootStartIndex > lastProcessedRootIndex)) {
    defaultRootIndex = resumeRootStartIndex;
  } else if ((anyRootWasDirectory || resolvedPaths.length > 1) && (walkTruncated || resultLimitHit || probeInconclusive)) {
    if (resultLimitHit || probeInconclusive || hasUnconsumedPrefetch) {
      defaultAfter = lastProcessedWalkPath ?? startAfter;
      defaultRootIndex = lastProcessedRootIndex ?? (startRootIndex > 0 ? startRootIndex : undefined);
    } else {
      defaultAfter = lastWalkRelativePath ?? lastProcessedWalkPath ?? startAfter;
      defaultRootIndex = lastWalkRootIndex ?? lastProcessedRootIndex ?? (startRootIndex > 0 ? startRootIndex : undefined);
    }
    if (defaultAfter === startAfter && lastProcessedWalkPath === undefined) {
      defaultAfterLine = startAfterLine;
      defaultFileVersion = startFileVersion;
    }
  }
  const defaultContinuationCursor =
    defaultAfter !== undefined || defaultPendingCapped.length > 0 || (defaultRootIndex !== undefined && defaultRootIndex > 0)
      ? encodeTraversalCursor(
          "search_files",
          cursorRootKey,
          searchQueryKey,
          defaultAfter,
          defaultAfterLine,
          defaultPendingCapped.length > 0 ? defaultPendingCapped : undefined,
          defaultRootIndex,
          defaultFileVersion,
        )
      : undefined;

  const hasMatches =
    outputMode === "counts"
      ? countEntries.length > 0
      : outputMode === "files"
        ? blocks.length > 0
        : searchEntries.length > 0;
  if (!hasMatches) {
    const zeroMatchCursor = outputMode === "counts" ? undefined : defaultContinuationCursor;
    const info = buildSearchIncompleteInfo(false, zeroMatchCursor);
    const boundedPattern = pattern.length > 200 ? `${pattern.slice(0, 197)}...` : pattern;
    const boundedDisplayRoot = displayRoot.length > 400 ? `${displayRoot.slice(0, 397)}...` : displayRoot;
    const patternLabel = literal ? JSON.stringify(boundedPattern) : `/${boundedPattern}/`;
    const suffixLabel = info.complete ? "note" : "incomplete";
    const suffix = info.notes.length > 0 ? ` (${suffixLabel}: ${info.notes.join("; ")})` : "";
    let rawPrefix: string;
    if (startPathIgnored && ignoredRoots.length === resolvedPaths.length) {
      const singleIgnored = ignoredRoots[0]!;
      const ignoredTargetLabel =
        resolvedPaths.length === 1
          ? (singleIgnored === displayRoot
              ? "path is"
              : `path ${JSON.stringify(singleIgnored)} is`)
          : `paths (${ignoredRoots.join(", ")}) are`;
      const verb = resolvedPaths.length === 1 ? "was" : "were";
      rawPrefix = `No matches for ${patternLabel} in ${boundedDisplayRoot}: ${ignoredTargetLabel} git-ignored and ${verb} not searched.`;
    } else if (include !== undefined && includedFiles === 0) {
      const boundedInclude = include.length > 200 ? `${include.slice(0, 197)}...` : include;
      const traversalIncomplete = walkTruncated || skippedUnreadable > 0 || skippedMissingRoots > 0;
      const zeroFilesPhrase = traversalIncomplete ? "matched 0 checked files" : "matched 0 files";
      let hint = "";
      if (singleRootIsFile) {
        if (/[\\/]/.test(include)) {
          hint = " Note: for an explicit file, include matches its basename.";
        }
      } else if (resolvedPaths.length === 1) {
        const suggested = suggestRelativeInclude(include, singleSearchPath, displayRoot);
        if (suggested !== undefined) {
          const boundedSuggested = suggested.length > 200 ? `${suggested.slice(0, 197)}...` : suggested;
          hint = ` Note: include is relative to path; try ${JSON.stringify(boundedSuggested)}.`;
        } else if (displayRoot !== "." && !traversalIncomplete) {
          hint = ` Note: include is relative to ${boundedDisplayRoot}.`;
        }
      }
      rawPrefix = `No matches for ${patternLabel} in ${boundedDisplayRoot}: include ${JSON.stringify(boundedInclude)} ${zeroFilesPhrase}.${hint}`;
    } else {
      const searchedLabel = `${searchedFiles} ${searchedFiles === 1 ? "file" : "files"}`;
      rawPrefix = `No matches for ${patternLabel} in ${boundedDisplayRoot} (searched ${searchedLabel}).`;
    }
    const maxPrefixChars = Math.max(0, MAX_SEARCH_OUTPUT_CHARS - suffix.length);
    const prefix =
      rawPrefix.length <= maxPrefixChars
        ? rawPrefix
        : maxPrefixChars > 3
          ? `${rawPrefix.slice(0, maxPrefixChars - 3)}...`
          : rawPrefix.slice(0, maxPrefixChars);
    const output = `${prefix}${suffix}`;
    return {
      output,
      isError: false,
      ...(run.progress.searchedRoots.length > 0
        ? { instructionTargets: [...new Set(run.progress.searchedRoots)] }
        : {}),
      rawOutput: {
        ...(multiPath ? { paths: resolvedPaths } : { path: singleSearchPath }),
        matches: 0,
        ...(outputMode === "files" ? { files: [] } : {}),
        ...(outputMode === "matches" ? { matchDetails: [] } : {}),
        ...(outputMode === "counts" ? { files: [], counts: [], totalMatches: 0, matchedFiles: 0 } : {}),
        ...(multiline ? { multiline } : {}),
        outputMode,
        truncated: info.truncated,
        complete: info.complete,
        incompleteReasons: info.incompleteReasons,
        ...(zeroMatchCursor === undefined ? {} : { cursor: zeroMatchCursor }),
        visitedFiles,
        includedFiles,
        searchedFiles,
        skipped,
        output: boundRawOutputText(output),
      },
    };
  }

  if (outputMode === "counts") {
    countEntries.sort((a, b) => b.matches - a.matches || a.path.localeCompare(b.path));
    if (countEntries.length > maxResults) {
      resultLimitHit = true;
    }
    const shownCounts = countEntries.slice(0, maxResults);
    const countBlocks: BudgetedBlock[] = shownCounts.map((entry) => ({
      lines: [`${entry.path}: ${entry.matches} ${entry.matches === 1 ? "match" : "matches"}`],
      matchCount: 1,
    }));
    const buildCountFooter = (outputBudgetTruncated: boolean, emittedCount: number): string | undefined => {
      const info = buildSearchIncompleteInfo(outputBudgetTruncated);
      const totalLine = `Total: ${totalCountMatches} ${totalCountMatches === 1 ? "match" : "matches"} across ${countEntries.length} ${countEntries.length === 1 ? "file" : "files"}${countEntries.length > emittedCount ? ` (showing top ${emittedCount})` : ""}`;
      const filteredNotes = info.notes.filter((note) => !(countEntries.length > emittedCount && note.startsWith("showing top ")));
      const noteLine = filteredNotes.length > 0 ? `... (${filteredNotes.join("; ")})` : undefined;
      return noteLine !== undefined ? `${totalLine}\n${noteLine}` : totalLine;
    };
    let countBudgeted = formatBudgetedBlocks(
      countBlocks,
      "\n",
      MAX_SEARCH_OUTPUT_CHARS,
      (outputBudgetTruncated) => buildCountFooter(outputBudgetTruncated, shownCounts.length),
    );
    if (countBudgeted.outputBudgetTruncated && countBudgeted.emittedBlocks < shownCounts.length) {
      let maxAllowed = countBudgeted.emittedBlocks;
      for (let pass = 0; pass < 4; pass++) {
        const prev = countBudgeted.emittedBlocks;
        maxAllowed = Math.min(maxAllowed, prev);
        countBudgeted = formatBudgetedBlocks(
          countBlocks,
          "\n",
          MAX_SEARCH_OUTPUT_CHARS,
          (outputBudgetTruncated) => buildCountFooter(outputBudgetTruncated, maxAllowed),
          maxAllowed,
        );
        if (countBudgeted.emittedBlocks === prev) break;
      }
    }
    const finalCountInfo = buildSearchIncompleteInfo(countBudgeted.outputBudgetTruncated);
    const emittedCounts = shownCounts.slice(0, countBudgeted.emittedBlocks);
    const countInstructionTargets = [
      ...new Set([...run.progress.searchedRoots, ...emittedCounts.map((entry) => entry.path)]),
    ];
    return {
      output: countBudgeted.text,
      isError: false,
      ...(countInstructionTargets.length > 0 ? { instructionTargets: countInstructionTargets } : {}),
      rawOutput: {
        ...(multiPath ? { paths: resolvedPaths } : { path: singleSearchPath }),
        matches: totalCountMatches,
        totalMatches: totalCountMatches,
        matchedFiles: countEntries.length,
        files: emittedCounts.map((entry) => entry.path),
        counts: emittedCounts,
        ...(multiline ? { multiline } : {}),
        outputMode,
        truncated: finalCountInfo.truncated,
        complete: finalCountInfo.complete,
        incompleteReasons: finalCountInfo.incompleteReasons,
        visitedFiles,
        includedFiles,
        searchedFiles,
        skipped,
        output: boundRawOutputText(countBudgeted.text),
      },
    };
  }

  const summaryEntries =
    outputMode !== "files"
      ? searchEntries.map((entry) => ({
          relative: entry.relative,
          matchCount: "spans" in entry ? entry.spans.length : entry.selectedIndices.length,
          hasMore: entry.omittedInFile > 0 || entry.omittedInFileInconclusive,
        }))
      : matchedFiles.map((relative) => ({
          relative,
          matchCount: 1,
          hasMore: false,
        }));

  const buildFooter = (
    outputBudgetTruncated: boolean,
    appliedContextLines: number,
    continuationCursor?: string,
  ): string | undefined => {
    const info = buildSearchIncompleteInfo(outputBudgetTruncated, continuationCursor);
    const footerNotes = [...info.notes];
    if (outputMode === "content" && appliedContextLines < contextLines) {
      footerNotes.push(
        appliedContextLines === 0
          ? "context omitted to fit; re-run with context_lines and a narrower path for context"
          : `context reduced to ${appliedContextLines} ${appliedContextLines === 1 ? "line" : "lines"} to fit; re-run with context_lines and a narrower path for more context`,
      );
    }
    const overflowSummary =
      outputBudgetTruncated || resultLimitHit
        ? buildSearchOverflowSummary(summaryEntries, outputMode)
        : undefined;
    const footerLine = footerNotes.length > 0 ? `... (${footerNotes.join("; ")})` : undefined;
    if (overflowSummary !== undefined && footerLine !== undefined) {
      return `${overflowSummary}\n${footerLine}`;
    }
    return overflowSummary ?? footerLine;
  };

  const renderContentForContext = (
    ctx: number,
  ): { blocks: BudgetedBlock[]; blockWalkPaths: string[]; blockRootIndices: number[]; blockEntryIndices: number[] } => {
    const renderedBlocks: BudgetedBlock[] = [];
    const renderedWalkPaths: string[] = [];
    const renderedRootIndices: number[] = [];
    const renderedEntryIndices: number[] = [];
    for (let entryIndex = 0; entryIndex < searchEntries.length; entryIndex++) {
      const entry = searchEntries[entryIndex]!;
      if (!("selectedIndices" in entry)) continue;
      const fileBlocks = buildContextBlocksFromMatches(entry, ctx, entryIndex === 0);
      renderedBlocks.push(...fileBlocks);
      for (let i = 0; i < fileBlocks.length; i++) {
        renderedWalkPaths.push(entry.walkRelativePath);
        renderedRootIndices.push(entry.rootIndex);
        renderedEntryIndices.push(entryIndex);
      }
    }
    return {
      blocks: renderedBlocks,
      blockWalkPaths: renderedWalkPaths,
      blockRootIndices: renderedRootIndices,
      blockEntryIndices: renderedEntryIndices,
    };
  };

  let effectiveContextLines = contextLines;
  let finalBlocks: BudgetedBlock[];
  let finalBlockWalkPaths: string[];
  let finalBlockRootIndices: number[];
  let finalBlockEntryIndices: number[];
  const spanBlocks: Array<{ span: SearchSpan; nextOffset: number; entryIndex: number }> = [];
  let budgeted: ReturnType<typeof formatBudgetedBlocks>;

  if (outputMode === "content" && !explicitContextLines) {
    let chosen:
      | {
          ctx: number;
          blocks: BudgetedBlock[];
          blockWalkPaths: string[];
          blockRootIndices: number[];
          blockEntryIndices: number[];
          budgeted: ReturnType<typeof formatBudgetedBlocks>;
        }
      | undefined;
    for (const candidateCtx of DEFAULT_SEARCH_CONTEXT_LADDER) {
      const rendered = renderContentForContext(candidateCtx);
      const sep = candidateCtx > 0 ? "\n--\n" : "\n";
      const charLimit = candidateCtx > 0 ? DEFAULT_SEARCH_CONTEXT_BUDGET_CHARS : MAX_SEARCH_OUTPUT_CHARS;
      const attempt = formatBudgetedBlocks(rendered.blocks, sep, charLimit, (outputBudgetTruncated) =>
        buildFooter(outputBudgetTruncated, candidateCtx, defaultContinuationCursor),
      );
      if (!attempt.outputBudgetTruncated || candidateCtx === 0) {
        chosen = {
          ctx: candidateCtx,
          blocks: rendered.blocks,
          blockWalkPaths: rendered.blockWalkPaths,
          blockRootIndices: rendered.blockRootIndices,
          blockEntryIndices: rendered.blockEntryIndices,
          budgeted: attempt,
        };
        break;
      }
    }
    effectiveContextLines = chosen!.ctx;
    finalBlocks = chosen!.blocks;
    finalBlockWalkPaths = chosen!.blockWalkPaths;
    finalBlockRootIndices = chosen!.blockRootIndices;
    finalBlockEntryIndices = chosen!.blockEntryIndices;
    budgeted = chosen!.budgeted;
  } else if (outputMode === "content") {
    const rendered = renderContentForContext(contextLines);
    const sep = contextLines > 0 ? "\n--\n" : "\n";
    finalBlocks = rendered.blocks;
    finalBlockWalkPaths = rendered.blockWalkPaths;
    finalBlockRootIndices = rendered.blockRootIndices;
    finalBlockEntryIndices = rendered.blockEntryIndices;
    budgeted = formatBudgetedBlocks(rendered.blocks, sep, MAX_SEARCH_OUTPUT_CHARS, (outputBudgetTruncated) =>
      buildFooter(outputBudgetTruncated, contextLines, defaultContinuationCursor),
    );
  } else {
    if (outputMode === "matches") {
      for (const [entryIndex, entry] of searchEntries.entries()) {
        if (!("spans" in entry)) continue;
        for (const [index, span] of entry.spans.entries()) {
          const location = `${span.path}:${span.line}:${span.column}-${span.endLine}:${span.endColumn}`;
          const preview = JSON.stringify(span.text);
          blocks.push({
            lines: [`${location}: ${preview}${span.textTruncated ? " ... [match clipped; use read_file]" : ""}`],
            matchCount: 1,
          });
          blockWalkPaths.push(entry.walkRelativePath);
          blockRootIndices.push(entry.rootIndex);
          spanBlocks.push({ span, nextOffset: entry.nextOffsets[index]!, entryIndex });
        }
      }
    }
    finalBlocks = blocks;
    finalBlockWalkPaths = blockWalkPaths;
    finalBlockRootIndices = blockRootIndices;
    finalBlockEntryIndices = spanBlocks.map((block) => block.entryIndex);
    budgeted = formatBudgetedBlocks(blocks, "\n", MAX_SEARCH_OUTPUT_CHARS, (outputBudgetTruncated) =>
      buildFooter(outputBudgetTruncated, 0, defaultContinuationCursor),
    );
  }

  // If output_budget truncated the emitted blocks, align the continuation cursor
  // to the actual last emitted block/match with a monotonic block cap so footer
  // length changes can never oscillate or drop files/matches between pages.
  let finalCursor = defaultContinuationCursor;
  if (budgeted.outputBudgetTruncated) {
    const sep = outputMode === "content" && effectiveContextLines > 0 ? "\n--\n" : "\n";
    const computeCursorForBudgeted = (
      current: ReturnType<typeof formatBudgetedBlocks>,
    ): string | undefined => {
      if (!current.outputBudgetTruncated) return defaultContinuationCursor;
      if (current.emittedBlocks <= 0 || current.emittedMatches <= 0) return undefined;
      const lastIdx = current.emittedBlocks - 1;
      const lastWalkPath = finalBlockWalkPaths[lastIdx];
      if (lastWalkPath === undefined) return undefined;
      const lastBlockRootIndex = finalBlockRootIndices[lastIdx] ?? 0;
      const lastEntryIdx = finalBlockEntryIndices[lastIdx];
      const lastEntry = lastEntryIdx === undefined ? undefined : searchEntries[lastEntryIdx];

      const carriedCapped: CappedFileResume[] = [];
      if (lastEntryIdx !== undefined) {
        for (let ei = 0; ei < lastEntryIdx; ei++) {
          const e = searchEntries[ei]!;
          if (e.cappedAfterLine !== undefined) {
            carriedCapped.push({
              path: e.walkRelativePath,
              afterLine: e.cappedAfterLine,
              fileVersion: e.fileVersion,
              ...(e.rootIndex > 0 ? { rootIndex: e.rootIndex } : {}),
            });
          }
        }
      }

      const nextWalkPath = finalBlockWalkPaths[current.emittedBlocks];
      const nextBlockRootIndex = finalBlockRootIndices[current.emittedBlocks];
      let boundaryAfterLine: number | undefined;
      if (current.clippedLastMatchLineIndex !== undefined) {
        boundaryAfterLine = current.clippedLastMatchLineIndex + 1;
      } else if (nextWalkPath === lastWalkPath && nextBlockRootIndex === lastBlockRootIndex) {
        const lastMatchLine = finalBlocks[lastIdx]?.lastMatchLineIndex;
        if (lastMatchLine !== undefined) boundaryAfterLine = lastMatchLine + 1;
        else boundaryAfterLine = spanBlocks[lastIdx]?.nextOffset;
      } else if (lastEntry?.cappedAfterLine !== undefined) {
        boundaryAfterLine = lastEntry.cappedAfterLine;
      } else if (
        partialBoundaryResume !== undefined &&
        partialBoundaryResume.path === lastWalkPath &&
        (partialBoundaryResume.rootIndex ?? 0) === lastBlockRootIndex
      ) {
        boundaryAfterLine = partialBoundaryResume.afterLine;
      }

      if (lastEntry?.initialResume !== undefined) {
        const nextCapped: CappedFileResume[] = [...carriedCapped];
        if (boundaryAfterLine !== undefined) {
          nextCapped.push({
            path: lastWalkPath,
            afterLine: boundaryAfterLine,
            fileVersion: lastEntry.fileVersion,
            ...(lastBlockRootIndex > 0 ? { rootIndex: lastBlockRootIndex } : {}),
          });
        }
        if (lastEntryIdx !== undefined) {
          for (let ei = lastEntryIdx + 1; ei < searchEntries.length; ei++) {
            const e = searchEntries[ei]!;
            if (e.initialResume !== undefined) {
              nextCapped.push(e.initialResume);
            }
          }
        }
        nextCapped.push(...remainingCappedFromCursor);
        const deduped = dedupeCapped(nextCapped);
        return encodeTraversalCursor(
          "search_files",
          cursorRootKey,
          searchQueryKey,
          startAfter,
          startAfterLine,
          deduped.length > 0 ? deduped : undefined,
          startRootIndex > 0 ? startRootIndex : undefined,
          startFileVersion,
        );
      }

      if (boundaryAfterLine !== undefined) {
        const deduped = dedupeCapped([...carriedCapped, ...remainingCappedFromCursor]);
        return encodeTraversalCursor(
          "search_files",
          cursorRootKey,
          searchQueryKey,
          lastWalkPath,
          boundaryAfterLine,
          deduped.length > 0 ? deduped : undefined,
          lastBlockRootIndex > 0 ? lastBlockRootIndex : undefined,
          lastEntry?.fileVersion,
        );
      }
      if (!anyRootWasDirectory && resolvedPaths.length === 1) return undefined;
      const deduped = dedupeCapped([...carriedCapped, ...remainingCappedFromCursor]);
      return encodeTraversalCursor(
        "search_files",
        cursorRootKey,
        searchQueryKey,
        lastWalkPath,
        undefined,
        deduped.length > 0 ? deduped : undefined,
        lastBlockRootIndex > 0 ? lastBlockRootIndex : undefined,
      );
    };
    let maxAllowedBlocks = budgeted.emittedBlocks;
    for (let pass = 0; pass < 6; pass++) {
      const refinedCursor = computeCursorForBudgeted(budgeted);
      if (refinedCursor === finalCursor) break;
      finalCursor = refinedCursor;
      const prevEmitted = budgeted.emittedBlocks;
      const prevClippedLine = budgeted.clippedLastMatchLineIndex;
      maxAllowedBlocks = Math.min(maxAllowedBlocks, prevEmitted);
      budgeted = formatBudgetedBlocks(
        finalBlocks,
        sep,
        MAX_SEARCH_OUTPUT_CHARS,
        (outputBudgetTruncated) => buildFooter(outputBudgetTruncated, effectiveContextLines, finalCursor),
        maxAllowedBlocks,
      );
      if (
        budgeted.emittedBlocks === prevEmitted &&
        budgeted.clippedLastMatchLineIndex === prevClippedLine
      ) {
        break;
      }
    }
  }

  const finalInfo = buildSearchIncompleteInfo(budgeted.outputBudgetTruncated, finalCursor);
  const overflowSummary =
    budgeted.outputBudgetTruncated || resultLimitHit
      ? buildSearchOverflowSummary(summaryEntries, outputMode)
      : undefined;
  const rawSearchOutput =
    outputMode === "content"
      ? formatSearchRawOutputText(searchEntries.filter((entry) => "selectedIndices" in entry), finalInfo.notes)
      : boundRawOutputText(budgeted.text);
  const emittedMatchedTargets =
    outputMode === "files"
      ? matchedFiles.slice(0, budgeted.emittedBlocks)
      : outputMode === "matches"
        ? spanBlocks.slice(0, budgeted.emittedBlocks).map((block) => block.span.path)
        : finalBlockEntryIndices
            .slice(0, budgeted.emittedBlocks)
            .map((entryIdx) => searchEntries[entryIdx]?.relative)
            .filter((entry): entry is string => entry !== undefined);
  const searchInstructionTargets = [...new Set([...run.progress.searchedRoots, ...emittedMatchedTargets])];
  return {
    output: budgeted.text,
    isError: false,
    ...(searchInstructionTargets.length > 0 ? { instructionTargets: searchInstructionTargets } : {}),
    rawOutput: {
      ...(multiPath ? { paths: resolvedPaths } : { path: singleSearchPath }),
      matches: budgeted.emittedMatches,
      ...(outputMode === "files" ? { files: matchedFiles.slice(0, budgeted.emittedBlocks) } : {}),
      ...(outputMode === "content" ? { contextLines: effectiveContextLines } : {}),
      ...(outputMode === "matches" ? { matchDetails: spanBlocks.slice(0, budgeted.emittedBlocks).map((block) => block.span) } : {}),
      ...(multiline ? { multiline } : {}),
      outputMode,
      truncated: finalInfo.truncated,
      complete: finalInfo.complete,
      incompleteReasons: finalInfo.incompleteReasons,
      ...(finalCursor === undefined ? {} : { cursor: finalCursor }),
      ...(overflowSummary === undefined ? {} : { overflowSummary }),
      visitedFiles,
      includedFiles,
      searchedFiles,
      skipped,
      output: rawSearchOutput,
    },
  };
}

