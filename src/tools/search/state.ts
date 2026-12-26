import type { ToolContext } from "../../types.js";
import type { CappedFileResume, SearchFileVersion, SearchOutputMode } from "./args.js";
import type { BudgetedBlock } from "./format.js";
import type { createSearchSpanMatcher, SearchLineMatcher, SearchResultEntry } from "./matcher.js";

export interface SearchQueryMeta {
  readonly pattern: string;
  readonly caseSensitive: boolean;
  readonly literal: boolean;
  readonly multiline: boolean;
  readonly include: string | undefined;
  readonly outputMode: SearchOutputMode;
  readonly contextLines: number;
  readonly explicitContextLines: boolean;
  readonly maxResults: number;
  readonly maxVisitedFiles: number;
  readonly searchTimeBudgetMs: number;
  readonly deadlineMs: number;
  readonly cursorRootKey: string;
  readonly searchQueryKey: string;
  readonly displayRoot: string;
  readonly multiPath: boolean;
  readonly resolvedPaths: string[];
  readonly singleSearchPath: string;
}

export interface SearchResumeState {
  readonly startRootIndex: number;
  readonly startAfter: string | undefined;
  readonly startAfterLine: number | undefined;
  readonly startFileVersion: SearchFileVersion | undefined;
  mainWalkStarted: boolean;
  hasUnconsumedPrefetch: boolean;
  consumedVisitedFilesInRoot: number;
  consumedUnreadableDirsInRoot: number;
  lastProcessedRootIndex: number | undefined;
  lastProcessedWalkPath: string | undefined;
  lastWalkRelativePath: string | undefined;
  lastWalkRootIndex: number | undefined;
  resumeRootStartIndex: number | undefined;
  readonly cappedFileResumes: CappedFileResume[];
  readonly remainingCappedFromCursor: CappedFileResume[];
  partialBoundaryResume: CappedFileResume | undefined;
  cappedBoundaryResume: CappedFileResume | undefined;
}

export interface SearchProgress {
  selectedCount: number;
  visitedFiles: number;
  searchedFiles: number;
  includedFiles: number;
  totalCountMatches: number;
  totalVisitedFiles: number;
  totalSkippedUnreadableDirs: number;
  skippedMissingRoots: number;
  skippedBinary: number;
  skippedOversized: number;
  skippedNoisy: number;
  skippedUnreadable: number;
  singleRootIsFile: boolean;
  anyRootWasDirectory: boolean;
  startPathIgnored: boolean;
  readonly ignoredRoots: string[];
  readonly searchedRoots: string[];
  resultLimitHit: boolean;
  perFileLimitHit: boolean;
  probeInconclusive: boolean;
  perFileProbeInconclusive: boolean;
  searchTimedOut: boolean;
  anyWalkTimedOut: boolean;
  anyWalkFileLimitHit: boolean;
  timedOut: boolean;
  walkFileLimitHit: boolean;
  walkTruncated: boolean;
}

export interface SearchCollectedResults {
  readonly blocks: BudgetedBlock[];
  readonly blockWalkPaths: string[];
  readonly blockRootIndices: number[];
  readonly searchEntries: SearchResultEntry[];
  readonly matchedFiles: string[];
  readonly countEntries: Array<{ path: string; matches: number }>;
}

export interface SearchRunContext {
  readonly context: ToolContext;
  readonly query: SearchQueryMeta;
  readonly resume: SearchResumeState;
  readonly progress: SearchProgress;
  readonly results: SearchCollectedResults;
  readonly matcher: SearchLineMatcher | undefined;
  readonly spanMatcher: ReturnType<typeof createSearchSpanMatcher> | undefined;
}
