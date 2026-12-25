import { BRACE_LANGUAGES, cleanSignature, CONTROL_KEYWORDS, languageForFile, MAX_OUTLINE_SIGNATURE_CHARS, measureIndent, type OutlineEntry, type OutlineResult } from "./types.js";
import { createCommentStripState, type CStripOptions, JSON_STRIP_OPTIONS, startsWithOpenBrace, stripCCommentsAndStrings, type StrippedLineOutput, stripShellCommentAndStrings } from "./strip.js";

const TS_JS_DECL_RE =
  /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function\*?|class|interface|type|const\s+enum|enum|namespace)\s+([A-Za-z_$][\w$]*)/;

const TS_JS_ARROW_RE =
  /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)(?:\s*:\s*[^=]{1,80})?\s*=\s*(?:async\s+)?(?:\([^)]*\)\s*(?::\s*[^=]{1,60})?\s*=>|[A-Za-z_$][\w$]*\s*=>|function\b)/;

const TS_JS_METHOD_RE =
  /^(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\s+)*(constructor|[A-Za-z_$][\w$]*)\s*(?:<[^>{}()]{1,80}>)?\s*\([^)]*\)\s*(?::\s*[^{;=]{1,80})?\s*\{/;

const PY_DEF_RE = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/;

const PY_CLASS_RE = /^class\s+([A-Za-z_]\w*)\b/;

const GO_FUNC_RE = /^func\s+(?:\([^)]+\)\s*)?([A-Za-z_]\w*)\s*(?:\[[^\]]+\])?\s*\(/;

const GO_TYPE_RE = /^type\s+([A-Za-z_]\w*)\s+(struct|interface)\b/;

const RUST_FN_RE =
  /^(?:pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]+"\s+)?)?fn\s+([A-Za-z_]\w*)/;

const RUST_ITEM_RE = /^(?:pub(?:\([^)]*\))?\s+)?(struct|enum|trait|mod)\s+([A-Za-z_]\w*)/;

const RUST_IMPL_RE = /^(?:unsafe\s+)?impl\b/;

const C_TYPE_RE = /^(?:template\s*<[^>]+>\s*)?(class|struct|enum(?:\s+class)?|namespace|union)\s+([A-Za-z_]\w*)/;

const C_FUNC_HEADER_RE =
  /^(?:(?:static|inline|extern|virtual|constexpr|consteval|explicit|friend|unsigned|signed|const|volatile)\s+)*(?:[A-Za-z_][\w:<>*&\s]{0,80}[\s*&:])?([A-Za-z_~]\w*(?:::[A-Za-z_~]\w*)?)\s*\([^;]*\)\s*(?:const\s*)?(?:noexcept\s*)?(?:override\s*)?(?:final\s*)?(?:(\{)|$)/;

const JAVA_CS_TYPE_RE =
  /^(?:(?:public|private|protected|internal|static|final|abstract|sealed|partial|readonly|ref)\s+)*(class|interface|enum|record|struct|namespace)\s+([A-Za-z_]\w*)/;

const JAVA_CS_METHOD_HEADER_RE =
  /^(?:(?:public|private|protected|internal|static|final|abstract|virtual|override|async|synchronized|sealed|extern|unsafe|new|partial)\s+)*(?:[\w<>,?.\[\]]+(?:\s*\[\s*\])?\s+)([A-Za-z_]\w*)\s*(?:<[^>]{1,60}>)?\s*\([^;]*\)\s*(?:throws\s+[A-Za-z_][\w.]*(?:\s*,\s*[A-Za-z_][\w.]*)*\s*)?(?:(\{)|$)/;

const SHELL_FUNC_KW_RE = /^function\s+([A-Za-z_][\w-]*)/;

const SHELL_FUNC_PARENS_RE = /^([A-Za-z_][\w-]*)\s*\(\s*\)\s*\{?/;

const MD_HEADING_RE = /^ {0,3}(#{1,6})\s+(.+?)(?:\s+#+\s*)?$/;

const YAML_KEY_RE = /^([A-Za-z0-9_.-]+(?:\s+[A-Za-z0-9_.-]+)*)\s*:(?:\s|$)/;

const TOML_SECTION_RE = /^(\[\[?[^\]]+\]\]?)\s*(?:#.*)?$/;

function matchTsJs(trimmed: string, indent: number): { kind: string; name: string; signature: string } | undefined {
  const decl = TS_JS_DECL_RE.exec(trimmed);
  if (decl !== null) {
    const rawKind = decl[1]!;
    if (rawKind === "type" && !/[=<]/.test(trimmed)) {
      return undefined;
    }
    const kind = rawKind.startsWith("function") ? "function" : rawKind.includes("enum") ? "enum" : rawKind;
    return { kind, name: decl[2]!, signature: cleanSignature(trimmed) };
  }
  if (indent === 0) {
    const arrow = TS_JS_ARROW_RE.exec(trimmed);
    if (arrow !== null) {
      return { kind: "function", name: arrow[1]!, signature: cleanSignature(trimmed) };
    }
  }
  if (indent > 0) {
    const method = TS_JS_METHOD_RE.exec(trimmed);
    if (method !== null && !CONTROL_KEYWORDS.has(method[1]!)) {
      return { kind: "method", name: method[1]!, signature: cleanSignature(trimmed) };
    }
  }
  return undefined;
}

function matchGo(trimmed: string): { kind: string; name: string; signature: string } | undefined {
  const fnMatch = GO_FUNC_RE.exec(trimmed);
  if (fnMatch !== null) return { kind: "function", name: fnMatch[1]!, signature: cleanSignature(trimmed) };
  const typeMatch = GO_TYPE_RE.exec(trimmed);
  if (typeMatch !== null) return { kind: typeMatch[2]!, name: typeMatch[1]!, signature: cleanSignature(trimmed) };
  return undefined;
}

function extractRustImplName(signature: string): string {
  const forMatch = /\bfor\s+([A-Za-z_][\w:]*)/.exec(signature);
  if (forMatch !== null) return forMatch[1]!;
  const directMatch = /\bimpl(?:\s*<[^>]*>)?\s+([A-Za-z_][\w:]*)/.exec(signature);
  if (directMatch !== null) return directMatch[1]!;
  return signature;
}

function matchRust(trimmed: string): { kind: string; name: string; signature: string } | undefined {
  const fnMatch = RUST_FN_RE.exec(trimmed);
  if (fnMatch !== null) return { kind: "function", name: fnMatch[1]!, signature: cleanSignature(trimmed) };
  const item = RUST_ITEM_RE.exec(trimmed);
  if (item !== null) return { kind: item[1]!, name: item[2]!, signature: cleanSignature(trimmed) };
  if (RUST_IMPL_RE.test(trimmed)) {
    const signature = cleanSignature(trimmed);
    return { kind: "impl", name: extractRustImplName(signature), signature };
  }
  return undefined;
}

function matchC(trimmed: string, nextLineStartsWithBrace: boolean): { kind: string; name: string; signature: string } | undefined {
  const typeMatch = C_TYPE_RE.exec(trimmed);
  if (typeMatch !== null && (!trimmed.endsWith(";") || trimmed.includes("{"))) {
    return { kind: typeMatch[1]!.split(/\s+/)[0]!, name: typeMatch[2]!, signature: cleanSignature(trimmed) };
  }
  const fnMatch = C_FUNC_HEADER_RE.exec(trimmed);
  if (fnMatch !== null && (fnMatch[2] === "{" || nextLineStartsWithBrace)) {
    const fullName = fnMatch[1]!;
    const name = fullName.split("::").pop()!;
    if (!CONTROL_KEYWORDS.has(name)) {
      return { kind: "function", name: fullName, signature: cleanSignature(trimmed) };
    }
  }
  return undefined;
}

function matchJavaCs(trimmed: string, nextLineStartsWithBrace: boolean): { kind: string; name: string; signature: string } | undefined {
  const typeMatch = JAVA_CS_TYPE_RE.exec(trimmed);
  if (typeMatch !== null) return { kind: typeMatch[1]!, name: typeMatch[2]!, signature: cleanSignature(trimmed) };
  const methodMatch = JAVA_CS_METHOD_HEADER_RE.exec(trimmed);
  if (methodMatch !== null && (methodMatch[2] === "{" || nextLineStartsWithBrace)) {
    const name = methodMatch[1]!;
    if (!CONTROL_KEYWORDS.has(name)) {
      return { kind: "method", name, signature: cleanSignature(trimmed) };
    }
  }
  return undefined;
}

function matchShell(trimmed: string): { kind: string; name: string; signature: string } | undefined {
  const kwMatch = SHELL_FUNC_KW_RE.exec(trimmed);
  if (kwMatch !== null) {
    return { kind: "function", name: kwMatch[1]!, signature: cleanSignature(trimmed) };
  }
  const parensMatch = SHELL_FUNC_PARENS_RE.exec(trimmed);
  if (parensMatch !== null) {
    return { kind: "function", name: parensMatch[1]!, signature: cleanSignature(trimmed) };
  }
  return undefined;
}

function detectJsonOutline(lines: readonly string[]): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  let depth = 0;
  const state = createCommentStripState();
  const stripped: StrippedLineOutput = { code: "", structural: "" };
  let activeKey: { entry: OutlineEntry; openDepth: number; openedValue: boolean } | undefined;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    stripCCommentsAndStrings(raw, state, JSON_STRIP_OPTIONS, stripped);
    const code = stripped.code;
    const lineNum = i + 1;
    let cachedIndent: number | undefined;

    let c = 0;
    while (c < code.length) {
      const ch = code[c]!;
      if (ch === '"') {
        const strStart = c;
        c += 1;
        while (c < code.length) {
          if (code[c] === "\\") {
            c += 2;
            continue;
          }
          if (code[c] === '"') {
            c += 1;
            break;
          }
          c += 1;
        }
        if (depth === 1) {
          let look = c;
          while (look < code.length && (code[look] === " " || code[look] === "\t")) look += 1;
          if (code[look] === ":") {
            if (activeKey !== undefined) {
              activeKey.entry.endLine = Math.max(activeKey.entry.line, lineNum - 1);
              activeKey = undefined;
            }
            const rawKey = code.slice(strStart + 1, c - 1);
            const sig =
              rawKey.length > MAX_OUTLINE_SIGNATURE_CHARS - 2
                ? `"${rawKey.slice(0, MAX_OUTLINE_SIGNATURE_CHARS - 5)}..."`
                : `"${rawKey}"`;
            if (cachedIndent === undefined) cachedIndent = measureIndent(raw);
            const entry: OutlineEntry = {
              line: lineNum,
              endLine: lineNum,
              kind: "key",
              name: rawKey,
              signature: sig,
              indent: cachedIndent,
            };
            entries.push(entry);
            activeKey = { entry, openDepth: 1, openedValue: false };
            c = look + 1;
          }
        }
        continue;
      }

      if (ch === "{" || ch === "[") {
        depth += 1;
        if (activeKey !== undefined && depth > activeKey.openDepth) {
          activeKey.openedValue = true;
        }
      } else if (ch === "}" || ch === "]") {
        depth = Math.max(0, depth - 1);
        if (activeKey !== undefined && activeKey.openedValue && depth <= activeKey.openDepth) {
          activeKey.entry.endLine = lineNum;
          activeKey = undefined;
        }
      } else if (ch === "," && depth === 1 && activeKey !== undefined) {
        activeKey.entry.endLine = lineNum;
        activeKey = undefined;
      }
      c += 1;
    }
  }
  if (activeKey !== undefined) {
    activeKey.entry.endLine = lines.length;
  }
  return entries;
}

function detectMarkdownOutline(lines: readonly string[]): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  const openStack: Array<{ entry: OutlineEntry; level: number }> = [];
  let fenceChar = "";
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(raw);
    if (fenceMatch !== null) {
      const token = fenceMatch[1]!;
      const rest = raw.slice(fenceMatch[0].length).trim();
      if (fenceChar === "") {
        fenceChar = token[0]!;
        fenceLen = token.length;
      } else if (token[0] === fenceChar && token.length >= fenceLen && rest.length === 0) {
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar !== "" || trimmed.length === 0) continue;

    // Require 0-3 leading spaces so 4-space / tab indented code blocks are not treated as headings.
    const heading = MD_HEADING_RE.exec(raw);
    if (heading !== null) {
      const level = heading[1]!.length;
      const lineNum = i + 1;
      while (openStack.length > 0 && openStack[openStack.length - 1]!.level >= level) {
        openStack.pop()!.entry.endLine = lineNum - 1;
      }
      const headingText = heading[2]!.trim();
      const entry: OutlineEntry = {
        line: lineNum,
        endLine: lines.length,
        kind: `h${level}`,
        name: headingText,
        signature: cleanSignature(`${heading[1]!} ${headingText}`),
        indent: 0,
      };
      entries.push(entry);
      openStack.push({ entry, level });
    }
  }

  for (const item of openStack) {
    item.entry.endLine = lines.length;
  }
  return entries;
}

interface PythonLineState {
  inTripleQuote: '"""' | "'''" | null;
  parenDepth: number;
  endedWithBackslash: boolean;
}

function advancePythonLineState(line: string, state: PythonLineState): boolean {
  const startedInTriple = state.inTripleQuote !== null;
  let tripleState = state.inTripleQuote;
  let depth = state.parenDepth;
  let inSingle = false;
  let inDouble = false;
  let codeEnd = line.length;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (tripleState !== null) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (line.startsWith(tripleState, i)) {
        tripleState = null;
        i += 2;
      }
      continue;
    }

    if (inSingle) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === "'") inSingle = false;
      continue;
    }

    if (inDouble) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }

    if (ch === "#") {
      codeEnd = i;
      break;
    }
    if (line.startsWith('"""', i)) {
      tripleState = '"""';
      i += 2;
      continue;
    }
    if (line.startsWith("'''", i)) {
      tripleState = "'''";
      i += 2;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
    }
  }

  state.inTripleQuote = tripleState;
  state.parenDepth = depth;
  state.endedWithBackslash =
    tripleState === null && line.slice(0, codeEnd).trimEnd().endsWith("\\");

  return startedInTriple;
}

function detectPythonOutline(lines: readonly string[]): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  const openStack: OutlineEntry[] = [];
  const pyState: PythonLineState = {
    inTripleQuote: null,
    parenDepth: 0,
    endedWithBackslash: false,
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    const startedInContinuation = pyState.parenDepth > 0 || pyState.endedWithBackslash;
    const startedInTriple = advancePythonLineState(raw, pyState);

    if (startedInTriple || startedInContinuation || trimmed.length === 0 || trimmed.startsWith("#")) continue;

    const indent = measureIndent(raw);
    while (openStack.length > 0 && openStack[openStack.length - 1]!.indent >= indent) {
      openStack.pop()!.endLine = i;
    }

    const pyDef = PY_DEF_RE.exec(trimmed);
    const pyClass = pyDef === null ? PY_CLASS_RE.exec(trimmed) : null;
    if (pyDef !== null) {
      const entry: OutlineEntry = {
        line: i + 1,
        endLine: lines.length,
        kind: "function",
        name: pyDef[1]!,
        signature: cleanSignature(trimmed),
        indent,
      };
      entries.push(entry);
      openStack.push(entry);
    } else if (pyClass !== null) {
      const entry: OutlineEntry = {
        line: i + 1,
        endLine: lines.length,
        kind: "class",
        name: pyClass[1]!,
        signature: cleanSignature(trimmed),
        indent,
      };
      entries.push(entry);
      openStack.push(entry);
    }
  }

  for (const entry of openStack) {
    entry.endLine = lines.length;
  }
  return entries;
}

export function detectOutline(fileName: string, lines: readonly string[]): OutlineResult {
  const language = languageForFile(fileName);
  if (language === null) {
    return { supported: false, language: null, entries: [] };
  }

  if (language === "markdown") {
    return { supported: true, language, entries: detectMarkdownOutline(lines) };
  }
  if (language === "json") {
    return { supported: true, language, entries: detectJsonOutline(lines) };
  }
  if (language === "python") {
    return { supported: true, language, entries: detectPythonOutline(lines) };
  }

  const entries: OutlineEntry[] = [];
  const commentState = createCommentStripState();
  const stripped: StrippedLineOutput = { code: "", structural: "" };
  const usesCComments =
    language === "ts" ||
    language === "js" ||
    language === "go" ||
    language === "rust" ||
    language === "c" ||
    language === "java" ||
    language === "csharp";
  const isBraceLang = BRACE_LANGUAGES.has(language);
  const stripOptions: CStripOptions = {
    allowTemplate: language === "ts" || language === "js" || language === "go",
    templateAllowsEscape: language === "ts" || language === "js",
    allowJsRegex: language === "ts" || language === "js",
    isRust: language === "rust",
    isCSharp: language === "csharp",
  };

  let braceDepth = 0;
  let parenDepth = 0;
  let prevNonWsChar = "";
  const openBraceStack: Array<{ entry: OutlineEntry; openDepth: number }> = [];
  const pendingBraceStack: Array<{ entry: OutlineEntry; openDepth: number; parenDepthAtDecl: number }> = [];
  const openIndentStack: OutlineEntry[] = [];
  let activeTomlSection: OutlineEntry | undefined;
  const heredocQueue: Array<{ delimiter: string; stripTabs: boolean }> = [];
  let heredocHead = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    if (language === "shell" && heredocHead < heredocQueue.length) {
      const currentHeredoc = heredocQueue[heredocHead]!;
      const candidate = currentHeredoc.stripTabs ? raw.replace(/^\t+/, "").trimEnd() : raw.trimEnd();
      if (candidate === currentHeredoc.delimiter) {
        heredocHead += 1;
        if (heredocHead >= heredocQueue.length) {
          heredocQueue.length = 0;
          heredocHead = 0;
        }
      }
      continue;
    }

    const startedInMultilineString = commentState.inTemplate || commentState.inVerbatimString;
    let code = raw;
    let structural = raw;

    if (usesCComments) {
      stripCCommentsAndStrings(raw, commentState, stripOptions, stripped);
      code = stripped.code;
      structural = stripped.structural;
    } else if (language === "shell") {
      stripShellCommentAndStrings(
        raw,
        commentState.codeParts,
        commentState.structParts,
        heredocQueue,
        stripped,
      );
      code = stripped.code;
      structural = stripped.structural;
    }

    const trimmed = code.trim();
    const lineNum = i + 1;

    const depthBefore = braceDepth;
    const parenBefore = parenDepth;
    let openedBodyBraceOnLine = false;
    let closedToBeforeOnLine = false;
    let sawSemicolonOutsideParens = false;

    if (isBraceLang) {
      for (let c = 0; c < structural.length; c++) {
        const ch = structural[c]!;
        if (ch === "(") {
          parenDepth += 1;
        } else if (ch === ")") {
          parenDepth = Math.max(0, parenDepth - 1);
        } else if (ch === "{") {
          braceDepth += 1;
          const isTypeLiteralBrace =
            (language === "ts" || language === "js") &&
            (prevNonWsChar === ":" || prevNonWsChar === "&" || prevNonWsChar === "|" || prevNonWsChar === "<");
          if (parenDepth <= parenBefore && !isTypeLiteralBrace) {
            openedBodyBraceOnLine = true;
          }
          const topPending = pendingBraceStack[pendingBraceStack.length - 1];
          if (
            topPending !== undefined &&
            !isTypeLiteralBrace &&
            parenDepth <= topPending.parenDepthAtDecl &&
            braceDepth > topPending.openDepth
          ) {
            openBraceStack.push({ entry: topPending.entry, openDepth: topPending.openDepth });
            pendingBraceStack.pop();
          }
        } else if (ch === "}") {
          braceDepth = Math.max(0, braceDepth - 1);
          if (braceDepth <= depthBefore) closedToBeforeOnLine = true;
          while (openBraceStack.length > 0 && braceDepth <= openBraceStack[openBraceStack.length - 1]!.openDepth) {
            openBraceStack.pop()!.entry.endLine = lineNum;
          }
        } else if (ch === ";" && parenDepth <= parenBefore && !openedBodyBraceOnLine) {
          sawSemicolonOutsideParens = true;
          const topPending = pendingBraceStack[pendingBraceStack.length - 1];
          if (
            topPending !== undefined &&
            braceDepth <= topPending.openDepth &&
            parenDepth <= topPending.parenDepthAtDecl
          ) {
            topPending.entry.endLine = lineNum;
            pendingBraceStack.pop();
          }
        }
        if (ch !== " " && ch !== "\t") {
          prevNonWsChar = ch;
        }
      }
    }

    if (startedInMultilineString || trimmed.length === 0) continue;
    if ((language === "shell" || language === "yaml" || language === "toml") && trimmed.startsWith("#")) {
      continue;
    }

    const indent = measureIndent(raw);

    if (language === "yaml") {
      while (openIndentStack.length > 0 && openIndentStack[openIndentStack.length - 1]!.indent >= indent) {
        openIndentStack.pop()!.endLine = i;
      }
    }

    let matched: { kind: string; name?: string; signature: string } | undefined;
    let nextLineStartsWithBrace: boolean | undefined;

    if (language === "ts" || language === "js") {
      matched = matchTsJs(trimmed, indent);
    } else if (language === "go") {
      matched = matchGo(trimmed);
    } else if (language === "rust") {
      matched = matchRust(trimmed);
    } else if (language === "c") {
      nextLineStartsWithBrace = i + 1 < lines.length && startsWithOpenBrace(lines[i + 1]!);
      matched = matchC(trimmed, nextLineStartsWithBrace);
    } else if (language === "java" || language === "csharp") {
      nextLineStartsWithBrace = i + 1 < lines.length && startsWithOpenBrace(lines[i + 1]!);
      matched = matchJavaCs(trimmed, nextLineStartsWithBrace);
    } else if (language === "shell") {
      matched = matchShell(trimmed);
    } else if (language === "yaml") {
      if (indent === 0 && trimmed !== "---" && trimmed !== "...") {
        const yamlKey = YAML_KEY_RE.exec(trimmed);
        if (yamlKey !== null) {
          matched = { kind: "key", name: yamlKey[1]!, signature: cleanSignature(yamlKey[1]!) };
        }
      }
    } else if (language === "toml") {
      const tomlSection = TOML_SECTION_RE.exec(trimmed);
      if (tomlSection !== null) {
        matched = { kind: "section", name: tomlSection[1]!, signature: cleanSignature(tomlSection[1]!) };
      }
    }

    if (matched !== undefined) {
      const entry: OutlineEntry = {
        line: lineNum,
        endLine: lineNum,
        kind: matched.kind,
        ...(matched.name === undefined ? {} : { name: matched.name }),
        signature: matched.signature,
        indent,
      };
      entries.push(entry);

      if (isBraceLang) {
        const isStillOpen = openedBodyBraceOnLine && braceDepth > depthBefore;
        const isClosedInline =
          (openedBodyBraceOnLine && closedToBeforeOnLine && braceDepth <= depthBefore) ||
          sawSemicolonOutsideParens ||
          trimmed.endsWith(";");
        if (isStillOpen) {
          entry.endLine = lines.length;
          openBraceStack.push({ entry, openDepth: depthBefore });
        } else if (isClosedInline) {
          entry.endLine = lineNum;
        } else if (
          (nextLineStartsWithBrace ?? (i + 1 < lines.length && startsWithOpenBrace(lines[i + 1]!))) ||
          parenDepth > parenBefore ||
          trimmed.endsWith("(") ||
          trimmed.endsWith(",")
        ) {
          // Multiline signature (including destructured params inside parens) or Allman-style opening brace.
          entry.endLine = lines.length;
          pendingBraceStack.push({ entry, openDepth: depthBefore, parenDepthAtDecl: parenBefore });
        } else {
          entry.endLine = lineNum;
        }
      } else if (language === "yaml") {
        entry.endLine = lines.length;
        openIndentStack.push(entry);
      } else if (language === "toml") {
        if (activeTomlSection !== undefined) {
          activeTomlSection.endLine = lineNum - 1;
        }
        entry.endLine = lines.length;
        activeTomlSection = entry;
      }
    }
  }

  for (const item of openBraceStack) {
    item.entry.endLine = lines.length;
  }
  for (const item of pendingBraceStack) {
    item.entry.endLine = item.entry.line;
  }
  for (const entry of openIndentStack) {
    entry.endLine = lines.length;
  }
  if (activeTomlSection !== undefined) {
    activeTomlSection.endLine = lines.length;
  }

  return { supported: true, language, entries };
}
