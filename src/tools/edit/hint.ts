
function buildBigramCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (let index = 0; index + 1 < text.length; index++) {
    const bigram = text.slice(index, index + 2);
    counts.set(bigram, (counts.get(bigram) ?? 0) + 1);
  }
  return counts;
}

function diceSimilarity(left: string, right: string): number {
  if (left === right) return 1;
  if (left.length === 0 || right.length === 0) return 0;
  if (left.length === 1 || right.length === 1) {
    return left.includes(right) || right.includes(left) ? 0.5 : 0;
  }
  const leftBigrams = buildBigramCounts(left);
  let overlap = 0;
  for (let index = 0; index + 1 < right.length; index++) {
    const bigram = right.slice(index, index + 2);
    const remaining = leftBigrams.get(bigram) ?? 0;
    if (remaining > 0) {
      overlap++;
      leftBigrams.set(bigram, remaining - 1);
    }
  }
  return (2 * overlap) / (left.length - 1 + (right.length - 1));
}

function bigramContainment(needleBigrams: Map<string, number>, needleTotal: number, haystack: string): number {
  if (needleTotal === 0 || haystack.length < 2) return 0;
  const remaining = new Map(needleBigrams);
  let overlap = 0;
  for (let index = 0; index + 1 < haystack.length; index++) {
    const bigram = haystack.slice(index, index + 2);
    const count = remaining.get(bigram) ?? 0;
    if (count > 0) {
      overlap++;
      remaining.set(bigram, count - 1);
    }
  }
  return overlap / needleTotal;
}

function positionalMatchRatio(left: string, right: string): number {
  const len = Math.max(left.length, right.length);
  if (len === 0) return 1;
  const minLen = Math.min(left.length, right.length);
  let matches = 0;
  for (let index = 0; index < minLen; index++) {
    if (left[index] === right[index]) matches++;
  }
  return matches / len;
}

function windowSimilarity(needle: string, candidate: string): number {
  return diceSimilarity(needle, candidate) * 0.7 + positionalMatchRatio(needle, candidate) * 0.3;
}

const MAX_HINT_FILE_CHARS = 2_000_000;

const MAX_HINT_NEEDLE_CHARS = 20_000;

const MAX_HINT_TIME_MS = 50;

const MAX_HINT_SINGLE_LINE_CHARS = 16_000;

const MAX_HINT_CANDIDATES = 24;

function findBestSubstringWindow(
  line: string,
  needle: string,
  deadline: number,
): { start: number; score: number } {
  if (needle.length >= line.length) {
    return { start: 0, score: diceSimilarity(needle, line) };
  }
  const windowLen = needle.length;
  const maxStart = line.length - windowLen;
  const step = maxStart > 200 ? Math.max(1, Math.floor(windowLen / 4)) : 1;
  let bestStart = 0;
  let bestRank = -1;
  let iterations = 0;
  for (let start = 0; start <= maxStart; start += step) {
    if ((++iterations & 31) === 0 && performance.now() > deadline) break;
    const rank = windowSimilarity(needle, line.slice(start, start + windowLen));
    if (rank > bestRank) {
      bestRank = rank;
      bestStart = start;
    }
  }
  if (step > 1 && performance.now() <= deadline) {
    const refineFrom = Math.max(0, bestStart - step);
    const refineTo = Math.min(maxStart, bestStart + step);
    for (let start = refineFrom; start <= refineTo; start++) {
      if ((++iterations & 31) === 0 && performance.now() > deadline) break;
      const rank = windowSimilarity(needle, line.slice(start, start + windowLen));
      if (rank > bestRank) {
        bestRank = rank;
        bestStart = start;
      }
    }
  }
  return {
    start: bestStart,
    score: diceSimilarity(needle, line.slice(bestStart, bestStart + windowLen)),
  };
}

function describeLineEndings(text: string): string {
  const hasCrlf = text.includes("\r\n");
  const hasLf = text.replace(/\r\n/gu, "").includes("\n");
  if (hasCrlf && hasLf) return "mixed CRLF/LF";
  if (hasCrlf) return "CRLF";
  if (hasLf) return "LF";
  return "no line breaks";
}

function sliceOriginalNormalizedRange(
  rawText: string,
  normalizedStart: number,
  normalizedLength: number,
): string {
  let rawStart = 0;
  let normIndex = 0;
  while (normIndex < normalizedStart && rawStart < rawText.length) {
    rawStart += rawText[rawStart] === "\r" && rawText[rawStart + 1] === "\n" ? 2 : 1;
    normIndex += 1;
  }
  let rawEnd = rawStart;
  let matched = 0;
  while (matched < normalizedLength && rawEnd < rawText.length) {
    rawEnd += rawText[rawEnd] === "\r" && rawText[rawEnd + 1] === "\n" ? 2 : 1;
    matched += 1;
  }
  return rawText.slice(rawStart, rawEnd);
}

function clipDiffSnippet(text: string, diffOffset: number, maxChars = 72): string {
  if (text.length <= maxChars) return JSON.stringify(text);
  const half = Math.floor(maxChars / 2);
  let start = Math.max(0, diffOffset - half);
  let end = start + maxChars;
  if (end > text.length) {
    end = text.length;
    start = Math.max(0, end - maxChars);
  }
  const prefix = start > 0 ? "..." : "";
  const suffix = end < text.length ? "..." : "";
  return `${prefix}${JSON.stringify(text.slice(start, end))}${suffix}`;
}

function scoreLinePair(expected: string, actual: string | undefined): number {
  if (actual === undefined) return 0;
  if (expected === actual) return 1;
  if (expected.trim() === actual.trim()) return 0.92;
  return diceSimilarity(expected.trim(), actual.trim());
}

function buildSampleIndices(length: number, maxSamples = 20): number[] {
  if (length <= maxSamples) {
    return Array.from({ length }, (_, index) => index);
  }
  const indices: number[] = [];
  const seen = new Set<number>();
  for (let step = 0; step < maxSamples; step++) {
    const idx = Math.round((step * (length - 1)) / (maxSamples - 1));
    if (!seen.has(idx)) {
      seen.add(idx);
      indices.push(idx);
    }
  }
  return indices;
}

export function formatEditNotFoundHint(fileText: string, oldString: string): string | undefined {
  if (
    fileText.length === 0 ||
    oldString.length === 0 ||
    fileText.length > MAX_HINT_FILE_CHARS ||
    oldString.length > MAX_HINT_NEEDLE_CHARS
  ) {
    return undefined;
  }

  const deadline = performance.now() + MAX_HINT_TIME_MS;

  const normalizedFile = fileText.replace(/\r\n/gu, "\n");
  const normalizedOld = oldString.replace(/\r\n/gu, "\n");
  const normalizedPos = normalizedFile.indexOf(normalizedOld);
  if (normalizedPos >= 0) {
    const lineNumber = normalizedFile.slice(0, normalizedPos).split("\n").length;
    const matchedRegion = sliceOriginalNormalizedRange(fileText, normalizedPos, normalizedOld.length);
    const regionEndings = describeLineEndings(matchedRegion);
    const oldEndings = describeLineEndings(oldString);
    if (regionEndings === oldEndings) {
      return `Nearest match at line ${lineNumber}: line endings differ within the matched region (both contain ${regionEndings}, but on different lines).`;
    }
    return `Nearest match at line ${lineNumber}: line endings differ (file region uses ${regionEndings}, old_string uses ${oldEndings}).`;
  }

  const fileLines = normalizedFile.split("\n");
  const needleLines = normalizedOld.split("\n");
  if (fileLines.length > 25_000) return undefined;

  if (needleLines.length === 1) {
    const needle = needleLines[0]!;
    if (needle.trim().length < 3) return undefined;
    const needleBigrams = buildBigramCounts(needle);
    const needleTotal = Math.max(0, needle.length - 1);
    const topCandidates: Array<{ index: number; preScore: number }> = [];
    for (let index = 0; index < fileLines.length; index++) {
      if ((index & 63) === 0 && performance.now() > deadline) break;
      const candidate = fileLines[index]!;
      if (candidate.length === 0 || candidate.length > MAX_HINT_SINGLE_LINE_CHARS) continue;
      const preScore =
        candidate.length > needle.length
          ? bigramContainment(needleBigrams, needleTotal, candidate)
          : diceSimilarity(needle, candidate);
      if (preScore < 0.45) continue;
      if (topCandidates.length < MAX_HINT_CANDIDATES) {
        topCandidates.push({ index, preScore });
        topCandidates.sort((a, b) => b.preScore - a.preScore);
      } else if (preScore > topCandidates[topCandidates.length - 1]!.preScore) {
        topCandidates[topCandidates.length - 1] = { index, preScore };
        topCandidates.sort((a, b) => b.preScore - a.preScore);
      }
    }

    let bestLineIndex = -1;
    let bestStart = 0;
    let bestScore = 0;
    for (const { index } of topCandidates) {
      if (performance.now() > deadline && bestLineIndex >= 0) break;
      const candidate = fileLines[index]!;
      if (candidate.length > needle.length) {
        const window = findBestSubstringWindow(candidate, needle, deadline);
        if (window.score > bestScore) {
          bestScore = window.score;
          bestLineIndex = index;
          bestStart = window.start;
        }
      } else {
        const score = diceSimilarity(needle, candidate);
        if (score > bestScore) {
          bestScore = score;
          bestLineIndex = index;
          bestStart = 0;
        }
      }
    }
    if (bestLineIndex < 0 || bestScore < 0.5) return undefined;
    const matchedLine = fileLines[bestLineIndex]!;
    const slice =
      matchedLine.length > needle.length
        ? matchedLine.slice(bestStart, bestStart + needle.length)
        : matchedLine;
    let diffOffset = 0;
    const minLen = Math.min(needle.length, slice.length);
    while (diffOffset < minLen && needle[diffOffset] === slice[diffOffset]) {
      diffOffset++;
    }
    const col = bestStart + diffOffset + 1;
    return `Nearest match at line ${bestLineIndex + 1}, col ${col}: expected ${clipDiffSnippet(needle, diffOffset)}, found ${clipDiffSnippet(slice, diffOffset)}.`;
  }

  const hasTrailingEmptyLine = needleLines[needleLines.length - 1] === "";
  const effectiveNeedleCount = hasTrailingEmptyLine ? needleLines.length - 1 : needleLines.length;
  if (effectiveNeedleCount === 0 || fileLines.length < effectiveNeedleCount) return undefined;

  // Pick up to 3 distinct non-empty anchor lines (first, longest, last) so changing one line does not discard a match.
  const anchorOffsets: number[] = [];
  const addAnchor = (offset: number) => {
    if (offset >= 0 && offset < effectiveNeedleCount && !anchorOffsets.includes(offset)) {
      if (needleLines[offset]!.trim().length >= 2) anchorOffsets.push(offset);
    }
  };
  for (let i = 0; i < effectiveNeedleCount; i++) {
    if (needleLines[i]!.trim().length >= 2) {
      addAnchor(i);
      break;
    }
  }
  let longestOffset = -1;
  let longestLen = 1;
  for (let i = 0; i < effectiveNeedleCount; i++) {
    const trimmedLen = needleLines[i]!.trim().length;
    if (trimmedLen > longestLen) {
      longestLen = trimmedLen;
      longestOffset = i;
    }
  }
  addAnchor(longestOffset);
  for (let i = effectiveNeedleCount - 1; i >= 0; i--) {
    if (needleLines[i]!.trim().length >= 2) {
      addAnchor(i);
      break;
    }
  }
  if (anchorOffsets.length === 0) return undefined;

  const anchors = anchorOffsets.map((offset) => ({
    offset,
    trimmed: needleLines[offset]!.trim(),
  }));
  const sampleIndices = buildSampleIndices(needleLines.length, 20);
  const maxWindowStart = fileLines.length - effectiveNeedleCount;
  const topWindows: Array<{ start: number; sampleScore: number }> = [];

  for (let start = 0; start <= maxWindowStart; start++) {
    if ((start & 63) === 0 && performance.now() > deadline) break;
    let anchorMatched = false;
    for (const anchor of anchors) {
      const actual = fileLines[start + anchor.offset];
      if (actual !== undefined && diceSimilarity(anchor.trimmed, actual.trim()) >= 0.4) {
        anchorMatched = true;
        break;
      }
    }
    if (!anchorMatched) continue;
    let total = 0;
    for (const offset of sampleIndices) {
      total += scoreLinePair(needleLines[offset]!, fileLines[start + offset]);
    }
    const sampleScore = total / sampleIndices.length;
    if (sampleScore < 0.45) continue;
    if (topWindows.length < MAX_HINT_CANDIDATES) {
      topWindows.push({ start, sampleScore });
      topWindows.sort((a, b) => b.sampleScore - a.sampleScore);
    } else if (sampleScore > topWindows[topWindows.length - 1]!.sampleScore) {
      topWindows[topWindows.length - 1] = { start, sampleScore };
      topWindows.sort((a, b) => b.sampleScore - a.sampleScore);
    }
  }

  let bestWindowStart = -1;
  let bestScore = 0;
  for (const candidate of topWindows) {
    if (performance.now() > deadline && bestWindowStart >= 0) break;
    let fullScore: number;
    if (sampleIndices.length === needleLines.length) {
      fullScore = candidate.sampleScore;
    } else {
      let total = 0;
      for (let offset = 0; offset < needleLines.length; offset++) {
        total += scoreLinePair(needleLines[offset]!, fileLines[candidate.start + offset]);
      }
      fullScore = total / needleLines.length;
    }
    if (fullScore > bestScore) {
      bestScore = fullScore;
      bestWindowStart = candidate.start;
    }
  }
  if (bestWindowStart < 0 || bestScore < 0.5) return undefined;

  for (let offset = 0; offset < needleLines.length; offset++) {
    const expected = needleLines[offset]!;
    const actual = fileLines[bestWindowStart + offset];
    if (actual === undefined) {
      if (hasTrailingEmptyLine && offset === needleLines.length - 1) {
        return `Nearest match at line ${bestWindowStart + 1}: old_string has an extra trailing newline not present at end of file.`;
      }
      return `Nearest match at line ${bestWindowStart + offset + 1}: file ends before expected ${clipDiffSnippet(expected, 0)}.`;
    }
    if (expected !== actual) {
      let diffOffset = 0;
      const minLen = Math.min(expected.length, actual.length);
      while (diffOffset < minLen && expected[diffOffset] === actual[diffOffset]) {
        diffOffset++;
      }
      return `Nearest match at line ${bestWindowStart + offset + 1}, col ${diffOffset + 1}: expected ${clipDiffSnippet(expected, diffOffset)}, found ${clipDiffSnippet(actual, diffOffset)}.`;
    }
  }
  return undefined;
}
