import { REGEX_PREFIX_KEYWORDS } from "./types.js";

interface CommentStripState {
  inBlockComment: boolean;
  inTemplate: boolean;
  inVerbatimString: boolean;
  verbatimInterpolated: boolean;
  verbatimInterpDepth: number;
  parenIsStatementStack: boolean[];
  lastClosedParenWasStatement: boolean;
  codeParts: string[];
  structParts: string[];
}

export interface StrippedLineOutput {
  /** Code text with comments removed (string contents preserved for signature extraction). */
  code: string;
  /** Code text with comments, string contents, and JS regex literal contents removed (for brace/paren tracking). */
  structural: string;
}

export interface CStripOptions {
  readonly allowTemplate: boolean;
  readonly templateAllowsEscape: boolean;
  readonly allowJsRegex: boolean;
  readonly isRust: boolean;
  readonly isCSharp: boolean;
}

export const JSON_STRIP_OPTIONS: CStripOptions = {
  allowTemplate: false,
  templateAllowsEscape: false,
  allowJsRegex: false,
  isRust: false,
  isCSharp: false,
};

export function createCommentStripState(): CommentStripState {
  return {
    inBlockComment: false,
    inTemplate: false,
    inVerbatimString: false,
    verbatimInterpolated: false,
    verbatimInterpDepth: 0,
    parenIsStatementStack: [],
    lastClosedParenWasStatement: false,
    codeParts: [],
    structParts: [],
  };
}

function flushSegment(parts: string[], line: string, segStart: number, end: number): void {
  if (segStart >= 0 && end > segStart) {
    parts.push(line.slice(segStart, end));
  }
}

function joinAndReset(parts: string[]): string {
  const result = parts.length === 0 ? "" : parts.length === 1 ? parts[0]! : parts.join("");
  parts.length = 0;
  return result;
}

export function startsWithOpenBrace(line: string): boolean {
  for (let i = 0; i < line.length; i++) {
    const ch = line.charCodeAt(i);
    if (ch === 32 || ch === 9 || ch === 13 || ch === 12 || ch === 11 || ch === 160) continue;
    if (ch > 127) return line.trimStart().startsWith("{");
    return ch === 123;
  }
  return false;
}

const STATEMENT_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);

function prevWordBefore(line: string, endExclusive: number): string {
  let j = endExclusive - 1;
  while (j >= 0 && (line[j] === " " || line[j] === "\t")) j -= 1;
  if (j < 0 || !/[A-Za-z0-9_$]/.test(line[j]!)) return "";
  let start = j;
  while (start > 0 && /[A-Za-z0-9_$]/.test(line[start - 1]!)) start -= 1;
  return line.slice(start, j + 1);
}

function canStartJsRegex(
  line: string,
  slashIndex: number,
  lastClosedParenWasStatement: boolean,
): boolean {
  let j = slashIndex - 1;
  while (j >= 0 && (line[j] === " " || line[j] === "\t")) j -= 1;
  if (j < 0) return true;
  const prev = line[j]!;
  if (prev === ")") return lastClosedParenWasStatement;
  if ((prev === "+" && line[j - 1] === "+") || (prev === "-" && line[j - 1] === "-")) {
    return false;
  }
  if ("([{,;:=!&|?+-*%^~<>".includes(prev)) return true;
  if (/[A-Za-z0-9_$]/.test(prev)) {
    return REGEX_PREFIX_KEYWORDS.has(prevWordBefore(line, j + 1));
  }
  return false;
}

export function stripCCommentsAndStrings(
  line: string,
  state: CommentStripState,
  options: CStripOptions,
  out: StrippedLineOutput,
): void {
  const len = line.length;
  let i = 0;
  let inBlock = state.inBlockComment;
  let inTemplate = state.inTemplate;
  let inVerbatim = state.inVerbatimString;
  let verbatimInterpolated = state.verbatimInterpolated;
  let verbatimInterpDepth = state.verbatimInterpDepth;

  const codeParts = state.codeParts;
  const structParts = state.structParts;
  let codeSegStart = inBlock ? -1 : 0;
  let structSegStart = inBlock || inTemplate || inVerbatim ? -1 : 0;
  let modifiedCode = inBlock;
  let modifiedStruct = inBlock || inTemplate || inVerbatim;

  // O(N) guards for JS regex-literal scanning and statement-condition parens (`if (...) /re/`).
  let noMoreRegex = false;
  let noClosingBracket = false;
  const parenIsStatementStack = state.parenIsStatementStack;
  let lastClosedParenWasStatement = state.lastClosedParenWasStatement;

  while (i < len) {
    const ch = line[i]!;
    const next = line[i + 1];

    if (inBlock) {
      if (ch === "*" && next === "/") {
        inBlock = false;
        i += 2;
        codeSegStart = i;
        structSegStart = i;
      } else {
        i += 1;
      }
      continue;
    }

    if (inTemplate) {
      if (options.templateAllowsEscape && ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "`") {
        inTemplate = false;
        structParts.push("`");
        i += 1;
        structSegStart = i;
        continue;
      }
      i += 1;
      continue;
    }

    if (inVerbatim) {
      if (verbatimInterpolated && verbatimInterpDepth > 0) {
        if (ch === '"' || ch === "'") {
          const quote = ch;
          let s = i + 1;
          while (s < len) {
            if (line[s] === "\\") {
              s += 2;
              continue;
            }
            if (line[s] === quote) {
              s += 1;
              break;
            }
            s += 1;
          }
          i = s;
          continue;
        }
        if (ch === "{") {
          verbatimInterpDepth += 1;
        } else if (ch === "}") {
          verbatimInterpDepth -= 1;
        }
        i += 1;
        continue;
      }
      if (verbatimInterpolated) {
        if (ch === "{" && next === "{") {
          i += 2;
          continue;
        }
        if (ch === "}" && next === "}") {
          i += 2;
          continue;
        }
        if (ch === "{") {
          verbatimInterpDepth = 1;
          i += 1;
          continue;
        }
      }
      if (ch === '"') {
        if (next === '"') {
          i += 2;
          continue;
        }
        inVerbatim = false;
        verbatimInterpolated = false;
        verbatimInterpDepth = 0;
        structParts.push('"');
        i += 1;
        structSegStart = i;
        continue;
      }
      i += 1;
      continue;
    }

    // Track statement-condition parens for JS regex-after-`if (...)` detection.
    if (options.allowJsRegex) {
      if (ch === "(") {
        parenIsStatementStack.push(STATEMENT_PAREN_KEYWORDS.has(prevWordBefore(line, i)));
        lastClosedParenWasStatement = false;
        i += 1;
        continue;
      }
      if (ch === ")") {
        lastClosedParenWasStatement = parenIsStatementStack.pop() ?? false;
        i += 1;
        continue;
      }
    }

    // Outside block comments, multiline templates, and verbatim strings
    if (ch === "/" && next === "/") {
      flushSegment(codeParts, line, codeSegStart, i);
      codeSegStart = -1;
      flushSegment(structParts, line, structSegStart, i);
      structSegStart = -1;
      modifiedCode = true;
      modifiedStruct = true;
      i = len;
      break;
    }
    if (ch === "/" && next === "*") {
      flushSegment(codeParts, line, codeSegStart, i);
      codeSegStart = -1;
      flushSegment(structParts, line, structSegStart, i);
      structSegStart = -1;
      modifiedCode = true;
      modifiedStruct = true;
      inBlock = true;
      i += 2;
      continue;
    }
    if (
      ch === "/" &&
      options.allowJsRegex &&
      !noMoreRegex &&
      canStartJsRegex(line, i, lastClosedParenWasStatement)
    ) {
      let r = i + 1;
      let inClass = false;
      let abortedOnUnclosedBracket = false;
      let closed = false;
      while (r < len) {
        const rc = line[r]!;
        if (rc === "\\") {
          r += 2;
          continue;
        }
        if (rc === "[" && !inClass) {
          if (noClosingBracket) {
            abortedOnUnclosedBracket = true;
            break;
          }
          inClass = true;
          r += 1;
          continue;
        }
        if (rc === "]" && inClass) {
          inClass = false;
          r += 1;
          continue;
        }
        if (rc === "/" && !inClass) {
          closed = true;
          r += 1;
          while (r < len && /[a-zA-Z]/.test(line[r]!)) r += 1;
          break;
        }
        r += 1;
      }
      if (closed) {
        flushSegment(structParts, line, structSegStart, i);
        modifiedStruct = true;
        structParts.push("//");
        i = r;
        structSegStart = i;
        lastClosedParenWasStatement = false;
        continue;
      }
      if (!abortedOnUnclosedBracket) {
        if (inClass) {
          noClosingBracket = true;
        } else {
          noMoreRegex = true;
        }
      }
    }
    if (
      options.isCSharp &&
      ((ch === "@" && next === '"') ||
        (((ch === "@" && next === "$") || (ch === "$" && next === "@")) && line[i + 2] === '"'))
    ) {
      const prefixLen = next === '"' ? 2 : 3;
      flushSegment(structParts, line, structSegStart, i);
      structSegStart = -1;
      modifiedStruct = true;
      structParts.push('@"');
      inVerbatim = true;
      verbatimInterpolated = prefixLen === 3;
      verbatimInterpDepth = 0;
      i += prefixLen;
      continue;
    }
    if (ch === '"') {
      flushSegment(structParts, line, structSegStart, i);
      modifiedStruct = true;
      let s = i + 1;
      while (s < len) {
        if (line[s] === "\\") {
          s += 2;
          continue;
        }
        if (line[s] === '"') {
          s += 1;
          break;
        }
        s += 1;
      }
      structParts.push('""');
      i = s;
      structSegStart = i;
      continue;
    }
    if (ch === "'") {
      const isCharOrString = options.isRust
        ? next === "\\" || (next !== undefined && line[i + 2] === "'")
        : true;
      if (isCharOrString) {
        flushSegment(structParts, line, structSegStart, i);
        modifiedStruct = true;
        let s = i + 1;
        while (s < len) {
          if (line[s] === "\\") {
            s += 2;
            continue;
          }
          if (line[s] === "'") {
            s += 1;
            break;
          }
          s += 1;
        }
        structParts.push("''");
        i = s;
        structSegStart = i;
        continue;
      }
    }
    if (ch === "`" && options.allowTemplate) {
      flushSegment(structParts, line, structSegStart, i);
      structSegStart = -1;
      modifiedStruct = true;
      structParts.push("`");
      inTemplate = true;
      i += 1;
      continue;
    }

    if (ch !== " " && ch !== "\t") {
      lastClosedParenWasStatement = false;
    }
    i += 1;
  }

  if (modifiedCode) {
    flushSegment(codeParts, line, codeSegStart, len);
    out.code = joinAndReset(codeParts);
  } else {
    out.code = line;
  }
  if (modifiedStruct) {
    flushSegment(structParts, line, structSegStart, len);
    out.structural = joinAndReset(structParts);
  } else {
    out.structural = line;
  }

  state.inBlockComment = inBlock;
  state.inTemplate = inTemplate;
  state.inVerbatimString = inVerbatim;
  state.verbatimInterpolated = verbatimInterpolated;
  state.verbatimInterpDepth = verbatimInterpDepth;
  state.lastClosedParenWasStatement = lastClosedParenWasStatement;
}

export function stripShellCommentAndStrings(
  line: string,
  codeParts: string[],
  structParts: string[],
  heredocQueue: Array<{ delimiter: string; stripTabs: boolean }>,
  out: StrippedLineOutput,
): void {
  const len = line.length;
  let codeSegStart = 0;
  let structSegStart = 0;
  let modifiedCode = false;
  let modifiedStruct = false;

  let i = 0;
  while (i < len) {
    const ch = line[i]!;
    if (ch === "'" || ch === '"') {
      const quote = ch;
      flushSegment(structParts, line, structSegStart, i);
      modifiedStruct = true;
      let s = i + 1;
      while (s < len) {
        if (quote === '"' && line[s] === "\\") {
          s += 2;
          continue;
        }
        if (line[s] === quote) {
          s += 1;
          break;
        }
        s += 1;
      }
      structParts.push(quote === "'" ? "''" : '""');
      i = s;
      structSegStart = i;
      continue;
    }
    // In shell, '#' only starts a comment at start-of-line or after whitespace/separator (not in ${#name} or foo#bar).
    if (ch === "#" && (i === 0 || /[\s;&|(]/.test(line[i - 1]!))) {
      flushSegment(codeParts, line, codeSegStart, i);
      codeSegStart = -1;
      flushSegment(structParts, line, structSegStart, i);
      structSegStart = -1;
      modifiedCode = true;
      modifiedStruct = true;
      break;
    }
    // Detect unquoted heredoc redirections (`<<EOF`, `<<'EOF'`, `<<"EOF"`, `<<-EOF`), excluding `<<<`.
    if (
      ch === "<" &&
      line[i + 1] === "<" &&
      line[i + 2] !== "<" &&
      line[i - 1] !== "<"
    ) {
      let p = i + 2;
      let stripTabs = false;
      if (line[p] === "-") {
        stripTabs = true;
        p += 1;
      }
      while (p < len && (line[p] === " " || line[p] === "\t")) p += 1;
      let delim = "";
      if (p < len && (line[p] === "'" || line[p] === '"')) {
        const q = line[p]!;
        const start = p + 1;
        p = start;
        while (p < len && line[p] !== q) p += 1;
        if (p < len && p > start) {
          delim = line.slice(start, p);
          p += 1;
        }
      } else if (p < len) {
        if (line[p] === "\\") p += 1;
        const start = p;
        while (p < len && !/[\s;&|<>'"()]/.test(line[p]!)) p += 1;
        if (p > start) {
          delim = line.slice(start, p);
        }
      }
      if (delim.length > 0) {
        heredocQueue.push({ delimiter: delim, stripTabs });
        i = p;
        continue;
      }
    }
    i += 1;
  }

  if (modifiedCode) {
    flushSegment(codeParts, line, codeSegStart, len);
    out.code = joinAndReset(codeParts);
  } else {
    out.code = line;
  }
  if (modifiedStruct) {
    flushSegment(structParts, line, structSegStart, len);
    out.structural = joinAndReset(structParts);
  } else {
    out.structural = line;
  }
}
