import type { OutlineEntry } from "../../outline.js";
import { MAX_SEARCH_LINE_CHARS } from "../common.js";

export function normalizeSearchNewlines(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

export function splitSearchLines(text: string): string[] {
  const normalized = normalizeSearchNewlines(text);
  if (normalized.length === 0) return [];
  return normalized.endsWith("\n") ? normalized.slice(0, -1).split("\n") : normalized.split("\n");
}

function formatSearchLine(line: string): string {
  const withoutTrailing = line.trimEnd();
  if (withoutTrailing.length <= MAX_SEARCH_LINE_CHARS) return withoutTrailing;
  return `${withoutTrailing.slice(0, MAX_SEARCH_LINE_CHARS)}... [line clipped; use read_file for full line]`;
}

export interface BudgetedBlock {
  lines: string[];
  matchCount: number;
  matchFlags?: boolean[];
  matchLineIndices?: Array<number | undefined>;
  lastMatchLineIndex?: number;
  separatorBefore?: string;
}

export interface SearchFileMatches {
  relative: string;
  lineCount: number;
  selectedIndices: number[];
  lineMap: Map<number, string>;
  enclosingByIndex?: Map<number, OutlineEntry>;
  omittedInFile: number;
  omittedInFileInconclusive: boolean;
}

export function captureFileMatches(
  relative: string,
  lines: readonly string[],
  selectedIndices: readonly number[],
  maxContextLines: number,
  omittedInFile: number,
  omittedInFileInconclusive: boolean,
  enclosingByIndex?: Map<number, OutlineEntry>,
): SearchFileMatches {
  const lineMap = new Map<number, string>();
  for (const index of selectedIndices) {
    const start = Math.max(0, index - maxContextLines);
    const end = Math.min(lines.length - 1, index + maxContextLines);
    for (let i = start; i <= end; i++) {
      if (!lineMap.has(i)) {
        lineMap.set(i, formatSearchLine(lines[i]!));
      }
    }
  }
  return {
    relative,
    lineCount: lines.length,
    selectedIndices: [...selectedIndices],
    lineMap,
    ...(enclosingByIndex !== undefined && enclosingByIndex.size > 0 ? { enclosingByIndex } : {}),
    omittedInFile,
    omittedInFileInconclusive,
  };
}

export function buildContextBlocksFromMatches(
  entry: SearchFileMatches,
  contextLines: number,
  isFirstFile = true,
): BudgetedBlock[] {
  const { relative, lineCount, selectedIndices, lineMap, enclosingByIndex, omittedInFile, omittedInFileInconclusive } = entry;
  if (selectedIndices.length === 0) return [];
  let blocks: BudgetedBlock[];
  if (contextLines === 0) {
    blocks = selectedIndices.map((index, pos) =>
      pos === 0
        ? {
            lines: [relative, `${index + 1}: ${lineMap.get(index) ?? ""}`],
            matchCount: 1,
            matchFlags: [false, true],
            matchLineIndices: [undefined, index],
            lastMatchLineIndex: index,
            ...(isFirstFile ? {} : { separatorBefore: "\n\n" }),
          }
        : {
            lines: [`${index + 1}: ${lineMap.get(index) ?? ""}`],
            matchCount: 1,
            matchFlags: [true],
            matchLineIndices: [index],
            lastMatchLineIndex: index,
            separatorBefore: "\n",
          },
    );
  } else {
    const selectedSet = new Set(selectedIndices);
    const ranges: Array<{ start: number; end: number; firstMatch: number; lastMatch: number }> = [];
    for (const index of selectedIndices) {
      const start = Math.max(0, index - contextLines);
      const end = Math.min(lineCount - 1, index + contextLines);
      const previous = ranges[ranges.length - 1];
      if (previous !== undefined && start <= previous.end + 1) {
        previous.end = Math.max(previous.end, end);
        previous.lastMatch = index;
      } else {
        ranges.push({ start, end, firstMatch: index, lastMatch: index });
      }
    }
    blocks = ranges.map((range, rangeIndex) => {
      const blockLines: string[] = [];
      const matchFlags: boolean[] = [];
      const matchLineIndices: Array<number | undefined> = [];
      let matchCount = 0;
      if (rangeIndex === 0) {
        blockLines.push(relative);
        matchFlags.push(false);
        matchLineIndices.push(undefined);
      }
      const enclosing = enclosingByIndex?.get(range.firstMatch);
      if (enclosing !== undefined && (enclosing.line < range.start + 1 || enclosing.line > range.end + 1)) {
        blockLines.push(`# in ${enclosing.signature} (L${enclosing.line})`);
        matchFlags.push(false);
        matchLineIndices.push(undefined);
      }
      for (let i = range.start; i <= range.end; i++) {
        const isMatch = selectedSet.has(i);
        const formatted = lineMap.get(i) ?? "";
        blockLines.push(isMatch ? `${i + 1}: ${formatted}` : `${i + 1}- ${formatted}`);
        matchFlags.push(isMatch);
        matchLineIndices.push(isMatch ? i : undefined);
        if (isMatch) matchCount += 1;
      }
      return {
        lines: blockLines,
        matchCount,
        matchFlags,
        matchLineIndices,
        lastMatchLineIndex: range.lastMatch,
        ...(rangeIndex === 0
          ? (isFirstFile ? {} : { separatorBefore: "\n\n" })
          : { separatorBefore: "\n--\n" }),
      };
    });
  }
  if (omittedInFile > 0) {
    const countLabel = omittedInFileInconclusive
      ? `${omittedInFile}+ more matches`
      : `${omittedInFile} more ${omittedInFile === 1 ? "match" : "matches"}`;
    const last = blocks[blocks.length - 1]!;
    last.lines.push(`... ${countLabel} in ${relative}; narrow with path, include, or pattern`);
    if (last.matchFlags !== undefined) {
      last.matchFlags.push(false);
    }
    if (last.matchLineIndices !== undefined) {
      last.matchLineIndices.push(undefined);
    }
  }
  return blocks;
}

export function formatBudgetedBlocks(
  blocks: readonly BudgetedBlock[],
  separator: string,
  maxChars: number,
  buildFooter: (outputBudgetTruncated: boolean) => string | undefined,
  maxBlocks?: number,
): {
  text: string;
  outputBudgetTruncated: boolean;
  emittedBlocks: number;
  emittedMatches: number;
  clippedLastMatchLineIndex?: number;
} {
  const effectiveLimit = maxBlocks === undefined ? blocks.length : Math.min(blocks.length, Math.max(0, maxBlocks));
  const blockTexts = blocks.map((block) => block.lines.join("\n"));
  const sepFor = (index: number): string => (index === 0 ? "" : (blocks[index]!.separatorBefore ?? separator));
  const joinBlocks = (count: number): string => {
    let out = "";
    for (let i = 0; i < count; i++) {
      if (i > 0) out += sepFor(i);
      out += blockTexts[i]!;
    }
    return out;
  };
  const totalMatches = blocks.reduce((sum, block) => sum + block.matchCount, 0);
  const fullBodyLength = blockTexts.reduce(
    (sum, text, index) => sum + text.length + sepFor(index).length,
    0,
  );
  const footerWithoutBudgetCut = buildFooter(false);
  const fullLength = fullBodyLength + (footerWithoutBudgetCut === undefined ? 0 : 1 + footerWithoutBudgetCut.length);
  if (effectiveLimit === blocks.length && fullLength <= maxChars) {
    const body = joinBlocks(blocks.length);
    return {
      text: footerWithoutBudgetCut === undefined ? body : `${body}\n${footerWithoutBudgetCut}`,
      outputBudgetTruncated: false,
      emittedBlocks: blocks.length,
      emittedMatches: totalMatches,
    };
  }

  const footerWithBudgetCut = buildFooter(true);
  const footerOverhead = footerWithBudgetCut === undefined ? 0 : 1 + footerWithBudgetCut.length;
  const bodyBudget = Math.max(0, maxChars - footerOverhead);
  let emittedCount = 0;
  let used = 0;
  let emittedMatches = 0;
  let clippedLastMatchLineIndex: number | undefined;

  for (let index = 0; index < effectiveLimit; index++) {
    const text = blockTexts[index]!;
    const sepLen = emittedCount > 0 ? sepFor(index).length : 0;
    if (used + sepLen + text.length > bodyBudget) break;
    emittedCount += 1;
    used += sepLen + text.length;
    emittedMatches += blocks[index]!.matchCount;
  }

  let body: string;
  if (emittedCount === 0 && effectiveLimit > 0 && bodyBudget > 0) {
    const first = blocks[0]!;
    const fittedLines: string[] = [];
    let lineUsed = 0;
    for (let i = 0; i < first.lines.length; i++) {
      const line = first.lines[i]!;
      const sepLen = fittedLines.length > 0 ? 1 : 0;
      if (lineUsed + sepLen + line.length > bodyBudget) break;
      fittedLines.push(line);
      lineUsed += sepLen + line.length;
      if (first.matchFlags === undefined || first.matchFlags[i]) {
        emittedMatches += 1;
        const lineIdx = first.matchLineIndices?.[i];
        if (lineIdx !== undefined) clippedLastMatchLineIndex = lineIdx;
      }
    }
    if (emittedMatches === 0 && first.lines.length > 0) {
      const firstMatchIdx =
        first.matchFlags === undefined ? 0 : first.matchFlags.findIndex((flag) => flag);
      const targetIdx = firstMatchIdx >= 0 ? firstMatchIdx : 0;
      const targetLine = first.lines[targetIdx]!;
      const marker = "... [clipped]";
      const sepLen = fittedLines.length > 0 ? 1 : 0;
      const remaining = bodyBudget - lineUsed - sepLen;
      if (remaining > 0) {
        const sliceLen = Math.max(0, remaining - marker.length);
        fittedLines.push(
          sliceLen > 0 ? `${targetLine.slice(0, sliceLen)}${marker}` : targetLine.slice(0, remaining),
        );
      } else {
        fittedLines.length = 0;
        const sliceLen = Math.max(0, bodyBudget - marker.length);
        fittedLines.push(
          sliceLen > 0 ? `${targetLine.slice(0, sliceLen)}${marker}` : targetLine.slice(0, bodyBudget),
        );
      }
      if (first.matchFlags === undefined || first.matchFlags[targetIdx]) {
        emittedMatches += 1;
        const lineIdx = first.matchLineIndices?.[targetIdx];
        if (lineIdx !== undefined) clippedLastMatchLineIndex = lineIdx;
      }
    }
    body = fittedLines.join("\n");
    emittedCount = 1;
  } else {
    body = joinBlocks(emittedCount);
  }

  const text =
    footerWithBudgetCut === undefined
      ? body
      : body.length === 0
        ? footerWithBudgetCut
        : `${body}\n${footerWithBudgetCut}`;
  return {
    text,
    outputBudgetTruncated: true,
    emittedBlocks: emittedCount,
    emittedMatches,
    ...(clippedLastMatchLineIndex === undefined ? {} : { clippedLastMatchLineIndex }),
  };
}
