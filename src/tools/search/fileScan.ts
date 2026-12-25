import * as fs from "node:fs";
import { throwIfAborted } from "../../abort.js";
import { detectOutlineCached, findEnclosingSymbol, languageForFile, type OutlineEntry } from "../../outline.js";
import type { ToolContext } from "../../types.js";
import {
  isBinary,
  MAX_SEARCH_FILE_BYTES,
  MAX_SEARCH_MATCHES_PER_FILE,
  SEARCH_FILE_TIMEOUT_MS,
} from "../common.js";
import {
  type CappedFileResume,
  isMinifiedContent,
  isNoisyFileName,
  type SearchFileVersion,
} from "./args.js";
import {
  captureFileMatches,
  normalizeSearchNewlines,
  splitSearchLines,
} from "./format.js";
import {
  locateSearchSpans,
  type PrefetchedSearchFile,
  SEARCH_CHUNK_LINES,
  type SearchSpanOffset,
} from "./matcher.js";
import type { SearchRunContext } from "./state.js";

export async function readCandidateFile(
  context: ToolContext,
  filePath: string,
  walkRelativePath: string,
  rootIndex: number,
  rootIsDirectory: boolean,
  skipNoisyForRoot: boolean,
  visitedFilesAtEntry: number,
  unreadableDirsAtEntry: number,
): Promise<PrefetchedSearchFile> {
  const meta = { walkRelativePath, rootIndex, rootIsDirectory, visitedFilesAtEntry, unreadableDirsAtEntry };
  if (context.signal.aborted) return { kind: "skip", ...meta };
  if (skipNoisyForRoot && isNoisyFileName(filePath)) return { kind: "noisy", ...meta };
  let buffer: Buffer;
  let fileVersion: SearchFileVersion;
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(filePath, "r");
    const fileStat = await handle.stat();
    if (!fileStat.isFile()) return { kind: "skip", ...meta };
    if (fileStat.size > MAX_SEARCH_FILE_BYTES) return { kind: "oversized", ...meta };
    fileVersion = [fileStat.size, fileStat.mtimeMs];
    buffer = await handle.readFile();
  } catch {
    return { kind: "unreadable", ...meta };
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
  if (isBinary(buffer)) return { kind: "binary", ...meta };
  if (skipNoisyForRoot && isMinifiedContent(buffer)) return { kind: "noisy", ...meta };
  return { kind: "ok", filePath, buffer, fileVersion, ...meta };
}

export async function searchOneFile(
  run: SearchRunContext,
  item: PrefetchedSearchFile,
  cappedResume?: CappedFileResume,
): Promise<void> {
  const fromCappedResume = cappedResume !== undefined;
  if (run.progress.resultLimitHit || run.progress.probeInconclusive || run.progress.searchTimedOut) return;
  throwIfAborted(run.context.signal);
  const markWalkProcessed = (): void => {
    if (!fromCappedResume) {
      run.resume.lastProcessedWalkPath = item.walkRelativePath;
      run.resume.lastProcessedRootIndex = item.rootIndex;
    }
  };
  if (!fromCappedResume) {
    run.resume.consumedVisitedFilesInRoot = item.visitedFilesAtEntry;
    run.resume.consumedUnreadableDirsInRoot = item.unreadableDirsAtEntry;
  }
  if (item.kind === "skip") {
    markWalkProcessed();
    return;
  }
  run.progress.includedFiles += 1;
  if (item.kind === "oversized") {
    run.progress.skippedOversized += 1;
    markWalkProcessed();
    return;
  }
  if (item.kind === "unreadable") {
    run.progress.skippedUnreadable += 1;
    markWalkProcessed();
    return;
  }
  if (item.kind === "binary") {
    run.progress.skippedBinary += 1;
    markWalkProcessed();
    return;
  }
  if (item.kind === "noisy") {
    run.progress.skippedNoisy += 1;
    markWalkProcessed();
    return;
  }
  const { filePath, buffer, fileVersion } = item;
  const isDirRoot = item.rootIsDirectory;
  run.progress.searchedFiles += 1;
  const relative = run.context.workspace.display(filePath);
  const atWalkBoundary = item.rootIndex === run.resume.startRootIndex && item.walkRelativePath === run.resume.startAfter;
  const resumePosition = cappedResume?.afterLine ?? (atWalkBoundary ? run.resume.startAfterLine : undefined);
  const resumeVersion = cappedResume !== undefined
    ? cappedResume.fileVersion
    : atWalkBoundary ? run.resume.startFileVersion : undefined;
  const fileChanged = resumeVersion !== undefined &&
    (resumeVersion[0] !== fileVersion[0] || resumeVersion[1] !== fileVersion[1]);
  const fileStart = fileChanged ? 0 : (resumePosition ?? 0);

  if (run.spanMatcher !== undefined) {
    const text = normalizeSearchNewlines(buffer.toString("utf8"));
    const scanText = run.query.literal && !run.query.caseSensitive ? text.toLowerCase() : text;
    let remainingMs = SEARCH_FILE_TIMEOUT_MS;
    const runScan = (offset: number, limit: number, probing: boolean): SearchSpanOffset[] | undefined => {
      throwIfAborted(run.context.signal);
      const started = performance.now();
      try {
        if (remainingMs > 0 && run.spanMatcher !== undefined) {
          return run.spanMatcher(scanText, offset, limit, Math.max(1, Math.ceil(remainingMs)));
        }
      } catch (error) {
        if ((error as { code?: unknown } | undefined)?.code !== "ERR_SCRIPT_EXECUTION_TIMEOUT") throw error;
      } finally {
        remainingMs -= performance.now() - started;
      }
      if (probing) return undefined;
      throw new Error(
        `Search pattern /${run.query.pattern}/ timed out while scanning ${relative}. Simplify the regular expression and try again.`,
      );
    };

    if (run.query.outputMode === "counts") {
      let fileMatchCount = 0;
      let scanOffset = fileStart;
      while (true) {
        const batch = runScan(scanOffset, 10_000, false)!;
        fileMatchCount += batch.length;
        if (batch.length < 10_000) break;
        const nextOffset = batch[batch.length - 1]!.next;
        if (nextOffset <= scanOffset) break;
        scanOffset = nextOffset;
      }
      markWalkProcessed();
      if (fileMatchCount === 0) return;
      run.progress.totalCountMatches += fileMatchCount;
      run.results.countEntries.push({ path: relative, matches: fileMatchCount });
      return;
    }

    if (run.progress.selectedCount >= run.query.maxResults) {
      const probe = runScan(fileStart, 1, true);
      run.progress.probeInconclusive = probe === undefined;
      run.progress.resultLimitHit = probe !== undefined && probe.length > 0;
      if (!run.progress.probeInconclusive && !run.progress.resultLimitHit) markWalkProcessed();
      return;
    }

    const perFileCap = isDirRoot ? MAX_SEARCH_MATCHES_PER_FILE : run.query.maxResults;
    const limit = run.query.outputMode === "files" ? 1 : Math.min(run.query.maxResults - run.progress.selectedCount, perFileCap);
    const hits = runScan(fileStart, limit, false)!;
    markWalkProcessed();
    if (hits.length === 0) return;
    run.results.matchedFiles.push(relative);
    run.progress.selectedCount += hits.length;
    if (run.query.outputMode === "files") {
      run.results.blocks.push({ lines: [relative], matchCount: 1 });
      run.results.blockWalkPaths.push(item.walkRelativePath);
      run.results.blockRootIndices.push(item.rootIndex);
      return;
    }

    let omittedInFile = 0;
    let omittedInFileInconclusive = false;
    let cappedAfterLine: number | undefined;
    if (hits.length === limit) {
      const next = hits[hits.length - 1]!.next;
      const probe = runScan(next, 1, true);
      omittedInFile = probe?.length ?? 0;
      omittedInFileInconclusive = probe === undefined;
      if (omittedInFile > 0 || omittedInFileInconclusive) {
        // In matches mode the cursor's legacy afterLine field holds an offset in the scanned text.
        const resume: CappedFileResume = {
          path: item.walkRelativePath,
          afterLine: next,
          fileVersion,
          ...(item.rootIndex > 0 ? { rootIndex: item.rootIndex } : {}),
        };
        if (run.progress.selectedCount >= run.query.maxResults) {
          run.progress.resultLimitHit = omittedInFile > 0;
          run.progress.probeInconclusive = omittedInFileInconclusive;
          if (fromCappedResume) run.resume.cappedBoundaryResume = resume;
          else run.resume.partialBoundaryResume = resume;
        } else {
          run.progress.perFileLimitHit ||= omittedInFile > 0;
          run.progress.perFileProbeInconclusive ||= omittedInFileInconclusive;
          cappedAfterLine = next;
          run.resume.cappedFileResumes.push(resume);
        }
      }
    }
    run.results.searchEntries.push({
      relative,
      spans: locateSearchSpans(text, scanText, relative, hits),
      nextOffsets: hits.map((hit) => hit.next),
      omittedInFile,
      omittedInFileInconclusive,
      walkRelativePath: item.walkRelativePath,
      rootIndex: item.rootIndex,
      fileVersion,
      ...(cappedResume === undefined ? {} : { initialResume: cappedResume }),
      ...(cappedAfterLine === undefined ? {} : { cappedAfterLine }),
    });
    return;
  }

  const { literalSingleLine, literalNeedleBuffer } = run.matcher!;
  if (literalNeedleBuffer !== undefined && buffer.indexOf(literalNeedleBuffer) < 0) {
    markWalkProcessed();
    return;
  }
  const text = buffer.toString("utf8");
  if (text.length === 0) {
    markWalkProcessed();
    return;
  }
  let remainingBudgetMs = SEARCH_FILE_TIMEOUT_MS;
  const precheck = run.matcher!.wholeFileMayMatch(text, run.query.deadlineMs - performance.now(), run.context.signal);
  if (!precheck.matched) {
    markWalkProcessed();
    return;
  }
  const lowerText = precheck.lowerText;

  if (literalSingleLine) {
    if (run.progress.selectedCount >= run.query.maxResults) {
      run.progress.resultLimitHit = true;
      return;
    }
    if (run.query.outputMode === "files") {
      run.results.matchedFiles.push(relative);
      run.results.blocks.push({ lines: [relative], matchCount: 1 });
      run.results.blockWalkPaths.push(item.walkRelativePath);
      run.results.blockRootIndices.push(item.rootIndex);
      run.progress.selectedCount += 1;
      markWalkProcessed();
      return;
    }
  }

  const lines = splitSearchLines(text);
  if (lines.length === 0) return;
  const lowerLines =
    lowerText !== undefined && lowerText.length === text.length
      ? splitSearchLines(lowerText)
      : undefined;
  let probeTimedOut = false;

  const runChunk = async (
    start: number,
    limitHits: number,
    isProbing: boolean,
    outHits: number[],
  ): Promise<void> => {
    const outcome = await run.matcher!.matchChunk(
      lines,
      lowerLines,
      start,
      limitHits,
      isProbing,
      remainingBudgetMs,
      relative,
      outHits,
      run.context.signal,
    );
    remainingBudgetMs = outcome.remainingBudgetMs;
    if (outcome.probeTimedOut) probeTimedOut = true;
  };

  const probeFrom = async (startLine: number): Promise<void> => {
    const probeHits: number[] = [];
    for (let start = startLine; start < lines.length; start += SEARCH_CHUNK_LINES) {
      await runChunk(start, 1, true, probeHits);
      if (probeTimedOut) {
        run.progress.probeInconclusive = true;
        return;
      }
      if (probeHits.length > 0) {
        run.progress.resultLimitHit = true;
        return;
      }
    }
  };

  if (run.progress.selectedCount >= run.query.maxResults) {
    await probeFrom(0);
    return;
  }

  if (run.query.outputMode === "files") {
    const fileHits: number[] = [];
    for (let start = 0; start < lines.length; start += SEARCH_CHUNK_LINES) {
      await runChunk(start, 1, false, fileHits);
      if (fileHits.length > 0) {
        run.results.matchedFiles.push(relative);
        run.results.blocks.push({ lines: [relative], matchCount: 1 });
        run.results.blockWalkPaths.push(item.walkRelativePath);
        run.results.blockRootIndices.push(item.rootIndex);
        run.progress.selectedCount += 1;
        markWalkProcessed();
        return;
      }
    }
    markWalkProcessed();
    return;
  }

  const fileStartLine = fileStart;
  if (fileStartLine >= lines.length) {
    markWalkProcessed();
    return;
  }

  const perFileCap = isDirRoot ? MAX_SEARCH_MATCHES_PER_FILE : run.query.maxResults;
  const targetFileHits = Math.min(run.query.maxResults - run.progress.selectedCount, perFileCap);
  const fileSelectedIndices: number[] = [];
  let resumeLine = lines.length;
  for (let start = fileStartLine; start < lines.length && fileSelectedIndices.length < targetFileHits; start += SEARCH_CHUNK_LINES) {
    const need = targetFileHits - fileSelectedIndices.length;
    const before = fileSelectedIndices.length;
    await runChunk(start, need, false, fileSelectedIndices);
    if (fileSelectedIndices.length >= targetFileHits) {
      const lastHit = fileSelectedIndices.length > before ? fileSelectedIndices[fileSelectedIndices.length - 1]! : -1;
      resumeLine = lastHit >= 0 ? lastHit + 1 : start + SEARCH_CHUNK_LINES;
      break;
    }
  }

  let omittedInFile = 0;
  let omittedInFileInconclusive = false;
  const hitGlobalLimit = run.progress.selectedCount + fileSelectedIndices.length >= run.query.maxResults;
  if (!hitGlobalLimit && isDirRoot && fileSelectedIndices.length >= perFileCap && resumeLine < lines.length) {
    const extraHits: number[] = [];
    let countResumeLine = lines.length;
    for (let start = resumeLine; start < lines.length; start += SEARCH_CHUNK_LINES) {
      await runChunk(start, 1, true, extraHits);
      if (probeTimedOut) {
        omittedInFileInconclusive = true;
        break;
      }
      if (extraHits.length > 0) {
        countResumeLine = extraHits[0]! + 1;
        break;
      }
    }
    if (!omittedInFileInconclusive && extraHits.length > 0 && countResumeLine < lines.length) {
      for (let start = countResumeLine; start < lines.length; start += SEARCH_CHUNK_LINES) {
        await runChunk(start, lines.length, true, extraHits);
        if (probeTimedOut) {
          omittedInFileInconclusive = true;
          break;
        }
      }
    }
    omittedInFile = extraHits.length;
    if (omittedInFile > 0) run.progress.perFileLimitHit = true;
    if (omittedInFileInconclusive) run.progress.perFileProbeInconclusive = true;
  }

  const cappedAfterLine =
    (omittedInFile > 0 || omittedInFileInconclusive) && resumeLine < lines.length
      ? resumeLine
      : undefined;
  if (cappedAfterLine !== undefined) {
    run.resume.cappedFileResumes.push({
      path: item.walkRelativePath,
      afterLine: cappedAfterLine,
      fileVersion,
      ...(item.rootIndex > 0 ? { rootIndex: item.rootIndex } : {}),
    });
  }

  if (fileSelectedIndices.length > 0) {
    run.results.matchedFiles.push(relative);
    run.progress.selectedCount += fileSelectedIndices.length;
    let enclosingByIndex: Map<number, OutlineEntry> | undefined;
    if (run.query.contextLines > 0 && languageForFile(filePath) !== null) {
      const fileOutline = detectOutlineCached(filePath, lines, {
        filePath,
        size: text.length,
        mtimeMs: fileVersion[1],
        content: text,
        encoding: "utf8",
      });
      if (fileOutline.entries.length > 0) {
        enclosingByIndex = new Map<number, OutlineEntry>();
        for (const idx of fileSelectedIndices) {
          const symbol = findEnclosingSymbol(fileOutline, idx, lines);
          if (symbol !== undefined) enclosingByIndex.set(idx, symbol);
        }
      }
    }
    run.results.searchEntries.push({
      ...captureFileMatches(
        relative,
        lines,
        fileSelectedIndices,
        run.query.contextLines,
        omittedInFile,
        omittedInFileInconclusive,
        enclosingByIndex,
      ),
      walkRelativePath: item.walkRelativePath,
      rootIndex: item.rootIndex,
      fileVersion,
      ...(cappedResume === undefined ? {} : { initialResume: cappedResume }),
      ...(cappedAfterLine === undefined ? {} : { cappedAfterLine }),
    });
    markWalkProcessed();
  } else if (!run.progress.resultLimitHit) {
    markWalkProcessed();
  }

  if (hitGlobalLimit && resumeLine < lines.length) {
    await probeFrom(resumeLine);
    if (run.progress.resultLimitHit || run.progress.probeInconclusive) {
      const boundary: CappedFileResume = {
        path: item.walkRelativePath,
        afterLine: resumeLine,
        fileVersion,
        ...(item.rootIndex > 0 ? { rootIndex: item.rootIndex } : {}),
      };
      if (fromCappedResume) {
        run.resume.cappedBoundaryResume = boundary;
      } else {
        run.resume.partialBoundaryResume = boundary;
      }
    }
  }
}
