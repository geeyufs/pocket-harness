import * as fs from "node:fs";
import { throwIfAborted } from "../../abort.js";
import type { ToolContext, ToolContent, ToolResult } from "../../types.js";
import {
  decodeTextBuffer,
  integerArg,
  makeConversionAcpNote,
  makeDiffContent,
  MAX_EDIT_FILE_BYTES,
  requiredString,
  stringArg,
  ToolInputError,
} from "../common.js";
import { computeConflictFingerprint, parseConflictHunks } from "../git/exec.js";
import { readRegularFileBuffer } from "../read/common.js";
import { writeTextFileAtomic } from "./atomic.js";
import { preparedEdit, type PreparedEdit } from "./ops.js";

export const CONFLICT_DEFAULT_CHOICES = ["ours", "theirs", "both"] as const;
export type ConflictDefaultChoice = (typeof CONFLICT_DEFAULT_CHOICES)[number];

export const CONFLICT_CHOICES = ["ours", "theirs", "both", "custom"] as const;
export type ConflictChoice = (typeof CONFLICT_CHOICES)[number];

export interface ConflictResolutionSpec {
  index: number;
  choice: ConflictChoice;
  content?: string;
}

export interface ParsedResolveConflictsArgs {
  inputPath: string;
  resolutions: ConflictResolutionSpec[];
  defaultChoice?: ConflictDefaultChoice;
  fingerprint?: string;
}

const MAX_CONFLICT_RESOLUTIONS = 200;
const STRAY_DELIMITER_RE = /^(?:<{7,}|>{7,})(?:\s|$)/u;
const FINGERPRINT_RE = /^[0-9a-f]{24}$/iu;

function findConflictMarkerLine(text: string, activeMarkerLen?: number): number | undefined {
  const parsed = parseConflictHunks(text);
  if (parsed.hunks.length > 0) return parsed.hunks[0]!.startLine;
  if (parsed.unclosedStartLine !== undefined) return parsed.unclosedStartLine;
  if (parsed.malformedLine !== undefined) return parsed.malformedLine;
  const lines = text.replace(/\r\n/gu, "\n").split("\n");
  const activeOpen = activeMarkerLen !== undefined && activeMarkerLen < 7 ? "<".repeat(activeMarkerLen) : undefined;
  const activeClose = activeMarkerLen !== undefined && activeMarkerLen < 7 ? ">".repeat(activeMarkerLen) : undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (STRAY_DELIMITER_RE.test(line)) {
      return i + 1;
    }
    if (
      activeOpen !== undefined &&
      line.startsWith(activeOpen) &&
      (line.length === activeOpen.length || /\s/u.test(line[activeOpen.length]!))
    ) {
      return i + 1;
    }
    if (
      activeClose !== undefined &&
      line.startsWith(activeClose) &&
      (line.length === activeClose.length || /\s/u.test(line[activeClose.length]!))
    ) {
      return i + 1;
    }
  }
  return undefined;
}

export function parseResolveConflictsArgs(args: Record<string, unknown>): ParsedResolveConflictsArgs {
  const inputPath = requiredString(args, "path");
  if (inputPath.trim().length === 0) {
    throw new ToolInputError('Argument "path" cannot be empty.');
  }

  const rawDefault = stringArg(args, "default_choice", { optional: true });
  let defaultChoice: ConflictDefaultChoice | undefined;
  if (rawDefault !== undefined) {
    const normalized = rawDefault.trim().toLowerCase();
    if (!(CONFLICT_DEFAULT_CHOICES as readonly string[]).includes(normalized)) {
      throw new ToolInputError(
        `Argument "default_choice" must be one of: ${CONFLICT_DEFAULT_CHOICES.join(", ")}.`,
      );
    }
    defaultChoice = normalized as ConflictDefaultChoice;
  }

  const rawResolutions = args.resolutions;
  const resolutions: ConflictResolutionSpec[] = [];
  if (rawResolutions !== undefined) {
    if (
      !Array.isArray(rawResolutions) ||
      rawResolutions.length === 0 ||
      rawResolutions.length > MAX_CONFLICT_RESOLUTIONS
    ) {
      throw new ToolInputError(
        `Argument "resolutions" must be an array of 1 to ${MAX_CONFLICT_RESOLUTIONS} resolution objects.`,
      );
    }
    const seen = new Set<number>();
    for (let i = 0; i < rawResolutions.length; i++) {
      const entry = rawResolutions[i];
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
        throw new ToolInputError(`resolutions[${i}] must be an object.`);
      }
      const record = entry as Record<string, unknown>;
      const index = integerArg(record, "index", { min: 1 })!;
      if (seen.has(index)) {
        throw new ToolInputError(`Duplicate resolution for conflict hunk ${index}.`);
      }
      seen.add(index);
      const rawChoice = requiredString(record, "choice").trim().toLowerCase();
      if (!(CONFLICT_CHOICES as readonly string[]).includes(rawChoice)) {
        throw new ToolInputError(
          `resolutions[${i}].choice must be one of: ${CONFLICT_CHOICES.join(", ")}.`,
        );
      }
      const choice = rawChoice as ConflictChoice;
      const content = stringArg(record, "content", { optional: true });
      if (choice === "custom") {
        if (content === undefined) {
          throw new ToolInputError(`resolutions[${i}].content is required when choice is "custom".`);
        }
        const markerLine = findConflictMarkerLine(content);
        if (markerLine !== undefined) {
          throw new ToolInputError(
            `resolutions[${i}].content contains a conflict marker on line ${markerLine}.`,
          );
        }
      } else if (content !== undefined) {
        throw new ToolInputError(
          `resolutions[${i}].content is only valid when choice is "custom".`,
        );
      }
      resolutions.push({
        index,
        choice,
        ...(content === undefined ? {} : { content }),
      });
    }
  }

  const rawFingerprint = stringArg(args, "fingerprint", { optional: true });
  let fingerprint: string | undefined;
  if (rawFingerprint !== undefined) {
    const trimmed = rawFingerprint.trim().toLowerCase();
    if (!FINGERPRINT_RE.test(trimmed)) {
      throw new ToolInputError('Argument "fingerprint" must be a 24-character hex fingerprint from inspect_git.');
    }
    fingerprint = trimmed;
  }

  if (resolutions.length === 0 && defaultChoice === undefined) {
    throw new ToolInputError('Provide "resolutions", "default_choice", or both.');
  }

  return {
    inputPath,
    resolutions,
    ...(defaultChoice === undefined ? {} : { defaultChoice }),
    ...(fingerprint === undefined ? {} : { fingerprint }),
  };
}

export async function toolResolveConflicts(
  args: Record<string, unknown>,
  context: ToolContext,
): Promise<PreparedEdit> {
  const parsed = parseResolveConflictsArgs(args);
  const filePath = context.workspace.resolve(parsed.inputPath, "write");
  const display = context.workspace.display(filePath);
  throwIfAborted(context.signal);

  const fileStat = await fs.promises.stat(filePath);
  if (fileStat.isDirectory()) throw new Error(`${display} is a directory.`);
  if (!fileStat.isFile()) throw new Error(`${display} is not a regular file.`);
  if (fileStat.size > MAX_EDIT_FILE_BYTES) {
    throw new Error(
      `${display} is too large to edit (${fileStat.size} bytes, limit ${MAX_EDIT_FILE_BYTES}).`,
    );
  }

  const { buffer } = await readRegularFileBuffer(filePath, display, MAX_EDIT_FILE_BYTES);
  if (parsed.fingerprint !== undefined) {
    const currentFingerprint = computeConflictFingerprint(buffer);
    if (currentFingerprint !== parsed.fingerprint) {
      throw new Error(
        `Conflict fingerprint mismatch for ${display}: the file changed since it was inspected. Re-run inspect_git (action: "conflicts") and retry.`,
      );
    }
  }
  const { text: oldText, convertedFrom } = decodeTextBuffer(buffer, display);
  const { hunks, unclosedStartLine, malformedLine, malformedReason } = parseConflictHunks(oldText);
  if (malformedLine !== undefined) {
    throw new Error(
      `Malformed conflict marker in ${display}: ${malformedReason ?? `invalid marker at line ${malformedLine}`}.`,
    );
  }
  if (unclosedStartLine !== undefined) {
    throw new Error(
      `Malformed conflict marker in ${display}: unclosed conflict starting at line ${unclosedStartLine}.`,
    );
  }
  if (hunks.length === 0) {
    throw new ToolInputError(`No conflict markers found in ${display}.`);
  }

  const byIndex = new Map<number, ConflictResolutionSpec>();
  for (const spec of parsed.resolutions) {
    if (spec.index > hunks.length) {
      throw new ToolInputError(
        `Conflict hunk ${spec.index} does not exist in ${display} (found ${hunks.length} hunk(s)).`,
      );
    }
    byIndex.set(spec.index, spec);
  }

  const missing: number[] = [];
  for (const hunk of hunks) {
    if (!byIndex.has(hunk.index) && parsed.defaultChoice === undefined) {
      missing.push(hunk.index);
    }
  }
  if (missing.length > 0) {
    throw new ToolInputError(
      `Missing resolution for conflict hunk(s) ${missing.join(", ")} in ${display} (found ${hunks.length} hunk(s)). Supply them in "resolutions" or pass "default_choice".`,
    );
  }

  // Build output from untouched original spans + resolved hunks so mixed CRLF/LF
  // outside conflict hunks is preserved verbatim and huge hunks never spread arguments.
  const parts: string[] = [];
  let cursor = 0;
  const summary: Array<{ index: number; choice: ConflictChoice }> = [];

  for (const hunk of hunks) {
    if (hunk.startOffset > cursor) {
      parts.push(oldText.slice(cursor, hunk.startOffset));
    }
    const spec = byIndex.get(hunk.index);
    const choice: ConflictChoice = spec?.choice ?? parsed.defaultChoice!;
    let replacementLines: string[];
    if (choice === "ours") {
      replacementLines = hunk.oursLines;
    } else if (choice === "theirs") {
      replacementLines = hunk.theirsLines;
    } else if (choice === "both") {
      replacementLines = hunk.oursLines.concat(hunk.theirsLines);
    } else {
      const content = spec!.content!;
      const customMarkerLine = findConflictMarkerLine(content, hunk.markerLen);
      if (customMarkerLine !== undefined) {
        throw new ToolInputError(
          `Resolution for conflict hunk ${hunk.index} contains a conflict marker on line ${customMarkerLine}.`,
        );
      }
      replacementLines = content.length === 0 ? [] : content.replace(/\r?\n$/u, "").split(/\r?\n/u);
    }
    if (replacementLines.length > 0) {
      parts.push(replacementLines.join(hunk.eol));
      if (hunk.hasTrailingEol) {
        parts.push(hunk.eol);
      }
    }
    summary.push({ index: hunk.index, choice });
    cursor = hunk.endOffset;
  }
  if (cursor < oldText.length) {
    parts.push(oldText.slice(cursor));
  }

  const newText = parts.join("");
  const remainingMarkerLine = findConflictMarkerLine(newText);
  if (remainingMarkerLine !== undefined) {
    throw new Error(
      `Resolved output for ${display} still contains a conflict marker at line ${remainingMarkerLine}; nothing was written.`,
    );
  }

  const diffContent = makeDiffContent(filePath, oldText, newText);
  const acpContent: ToolContent[] = [
    ...diffContent,
    ...(convertedFrom === undefined ? [] : [makeConversionAcpNote(display, convertedFrom)]),
  ];
  const conversionNote = convertedFrom === undefined ? "" : ` (converted from ${convertedFrom} to UTF-8)`;
  const choiceList = summary.map((entry) => `#${entry.index}=${entry.choice}`).join(", ");
  const result: ToolResult = {
    output: `Resolved ${hunks.length} conflict hunk(s) in ${display} (${choiceList})${conversionNote}.`,
    isError: false,
    rawOutput: {
      path: filePath,
      resolved: hunks.length,
      resolutions: summary,
      ...(convertedFrom === undefined ? {} : { convertedFrom }),
    },
    ...(acpContent.length === 0 ? {} : { acpContent }),
  };
  return preparedEdit(
    context,
    [filePath],
    () => writeTextFileAtomic(filePath, newText, true, context.signal, buffer),
    result,
  );
}
