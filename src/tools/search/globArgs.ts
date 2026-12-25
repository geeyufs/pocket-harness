import { booleanArg, integerArg, requiredString, stringArg, ToolInputError } from "../common.js";

export const DEFAULT_GLOB_LIMIT = 200;

export const GLOB_STAT_BATCH_SIZE = 32;

export function parseDurationMs(raw: string): number {
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w)$/iu.exec(raw.trim());
  if (match === null) {
    throw new ToolInputError(
      'Argument "modified_within" must be a duration like "30m", "2h", "7d", or "1w".',
    );
  }
  const amount = Number(match[1]);
  const unit = match[2]!.toLowerCase();
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new ToolInputError('Argument "modified_within" must be greater than 0.');
  }
  const multiplier =
    unit === "ms"
      ? 1
      : unit === "s"
        ? 1_000
        : unit === "m"
          ? 60_000
          : unit === "h"
            ? 3_600_000
            : unit === "d"
              ? 86_400_000
              : 7 * 86_400_000;
  const ms = Math.round(amount * multiplier);
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new ToolInputError('Argument "modified_within" must be a finite positive duration.');
  }
  return ms;
}

export type GlobSortMode = "path" | "mtime" | "size" | "lines";

export interface ParsedGlobArgs {
  pattern: string;
  inputPaths: string[];
  multiPath: boolean;
  entryType: "files" | "dirs" | "all";
  modifiedWithin?: string;
  modifiedWithinMs?: number;
  modifiedSince?: string;
  modifiedSinceMs?: number;
  minBytes?: number;
  maxBytes?: number;
  minLines?: number;
  maxLines?: number;
  includeStats: boolean;
  sort: GlobSortMode;
  limit: number;
  explicitLimit?: number;
  includeNoisy: boolean;
  includeIgnored: boolean;
  cursor?: string;
}

export function parseGlobArgs(args: Record<string, unknown>): ParsedGlobArgs {
  const pattern = requiredString(args, "pattern").trim();
  if (pattern.length === 0) throw new ToolInputError('Argument "pattern" cannot be empty.');
  const rawPath = stringArg(args, "path", { optional: true });
  const rawPaths = args.paths;
  if (rawPath !== undefined && rawPaths !== undefined) {
    throw new ToolInputError('Provide either "path" or "paths", not both.');
  }
  let inputPaths: string[];
  let multiPath = false;
  if (rawPaths !== undefined) {
    if (!Array.isArray(rawPaths) || rawPaths.length === 0 || rawPaths.length > 20) {
      throw new ToolInputError('Argument "paths" must be an array of 1 to 20 non-empty path strings.');
    }
    inputPaths = [];
    for (const item of rawPaths) {
      if (typeof item !== "string" || item.trim().length === 0) {
        throw new ToolInputError('Argument "paths" must be an array of 1 to 20 non-empty path strings.');
      }
      inputPaths.push(item);
    }
    multiPath = true;
  } else {
    inputPaths = [rawPath ?? "."];
  }

  const rawType = stringArg(args, "type", { optional: true }) ?? "files";
  if (rawType !== "files" && rawType !== "dirs" && rawType !== "all") {
    throw new ToolInputError('Argument "type" must be "files", "dirs", or "all".');
  }

  const rawModifiedWithin = stringArg(args, "modified_within", { optional: true });
  let modifiedWithin: string | undefined;
  let modifiedWithinMs: number | undefined;
  if (rawModifiedWithin !== undefined) {
    const trimmed = rawModifiedWithin.trim();
    if (trimmed.length === 0) throw new ToolInputError('Argument "modified_within" cannot be empty.');
    modifiedWithin = trimmed;
    modifiedWithinMs = parseDurationMs(trimmed);
  }

  const rawModifiedSince = stringArg(args, "modified_since", { optional: true });
  let modifiedSince: string | undefined;
  let modifiedSinceMs: number | undefined;
  if (rawModifiedSince !== undefined) {
    const trimmed = rawModifiedSince.trim();
    if (trimmed.length === 0) throw new ToolInputError('Argument "modified_since" cannot be empty.');
    const parsed = Date.parse(trimmed);
    if (!Number.isFinite(parsed)) {
      throw new ToolInputError(
        'Argument "modified_since" must be a valid ISO-8601 date or timestamp (e.g. "2026-12-20").',
      );
    }
    modifiedSince = trimmed;
    modifiedSinceMs = parsed;
  }

  const minBytes = integerArg(args, "min_bytes", { optional: true, min: 0 });
  const maxBytes = integerArg(args, "max_bytes", { optional: true, min: 0 });
  if (minBytes !== undefined && maxBytes !== undefined && minBytes > maxBytes) {
    throw new ToolInputError('Argument "min_bytes" cannot be greater than "max_bytes".');
  }
  const minLines = integerArg(args, "min_lines", { optional: true, min: 0 });
  const maxLines = integerArg(args, "max_lines", { optional: true, min: 0 });
  if (minLines !== undefined && maxLines !== undefined && minLines > maxLines) {
    throw new ToolInputError('Argument "min_lines" cannot be greater than "max_lines".');
  }
  const includeStats = booleanArg(args, "include_stats") ?? false;

  const rawSort = stringArg(args, "sort", { optional: true }) ?? "path";
  if (rawSort !== "path" && rawSort !== "mtime" && rawSort !== "size" && rawSort !== "lines") {
    throw new ToolInputError('Argument "sort" must be "path", "mtime", "size", or "lines".');
  }
  if (rawType === "dirs" && (minBytes !== undefined || maxBytes !== undefined || minLines !== undefined || maxLines !== undefined || rawSort === "size" || rawSort === "lines")) {
    throw new ToolInputError('Size and line filters or sorting cannot be combined with type: "dirs".');
  }

  const explicitLimit = integerArg(args, "limit", { optional: true, min: 1, max: 1000 });
  const limit = explicitLimit ?? DEFAULT_GLOB_LIMIT;
  const includeNoisy = booleanArg(args, "include_noisy") ?? false;
  const includeIgnored = booleanArg(args, "include_ignored") ?? false;
  const rawCursor = stringArg(args, "cursor", { optional: true });
  let cursor: string | undefined;
  if (rawCursor !== undefined) {
    const trimmed = rawCursor.trim();
    if (trimmed.length === 0) throw new ToolInputError('Argument "cursor" cannot be empty.');
    cursor = trimmed;
  }
  if (cursor !== undefined && rawSort !== "path") {
    throw new ToolInputError(`Argument "cursor" cannot be combined with sort: "${rawSort}".`);
  }

  return {
    pattern,
    inputPaths,
    multiPath,
    entryType: rawType,
    ...(modifiedWithin === undefined ? {} : { modifiedWithin, modifiedWithinMs }),
    ...(modifiedSince === undefined ? {} : { modifiedSince, modifiedSinceMs }),
    ...(minBytes === undefined ? {} : { minBytes }),
    ...(maxBytes === undefined ? {} : { maxBytes }),
    ...(minLines === undefined ? {} : { minLines }),
    ...(maxLines === undefined ? {} : { maxLines }),
    includeStats,
    sort: rawSort,
    limit,
    ...(explicitLimit === undefined ? {} : { explicitLimit }),
    includeNoisy,
    includeIgnored,
    ...(cursor === undefined ? {} : { cursor }),
  };
}

export interface GlobMatchedItem {
  display: string;
  kind: "file" | "dir";
  walkPath: string;
  rootIndex: number;
  mtimeMs: number;
  bytes?: number;
  lines?: number | null;
  lineCountStatus?: "exact" | "bounded" | "unavailable";
  minLines?: number;
  isBinary?: boolean;
  skippedNoisySnapshot: number;
}

