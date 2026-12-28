import * as NodeCrypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { abortError, throwIfAborted } from "../../abort.js";
import { buildChildEnv } from "../../config.js";
import { detectShell } from "../../shell.js";
import type { Workspace } from "../../workspace.js";
import { MAX_MODEL_OUTPUT_CHARS, truncateMiddle } from "../common.js";
import {
  detectGitInProgressOperations,
  disableGitFilterOverrides,
  gitConfigEnv,
  runGitCommand,
  workspaceScopePathsForRepo,
} from "./exec.js";

export type MarkedGitSubcommand = "checkout" | "switch" | "restore" | "reset" | "clean";

const MARKED_GIT_SUBCOMMANDS = new Set<MarkedGitSubcommand>([
  "checkout",
  "switch",
  "restore",
  "reset",
  "clean",
]);

const GIT_GLOBAL_VALUE_OPTIONS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--exec-path",
  "--list-cmds",
  "--attr-source",
]);

const GIT_GLOBAL_FLAG_OPTIONS = new Set([
  "-p",
  "--paginate",
  "-P",
  "--no-pager",
  "--no-replace-objects",
  "--bare",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
  "--no-optional-locks",
  "--no-advice",
  "--no-lazy-fetch",
]);

const GIT_GLOBAL_INFO_OPTIONS = new Set([
  "-v",
  "--version",
  "-h",
  "--help",
  "--html-path",
  "--man-path",
  "--info-path",
]);

const SAFE_READONLY_GIT_CONFIG_KEYS = new Set([
  "core.excludesfile",
  "clean.requireforce",
  "core.ignorecase",
  "core.precomposeunicode",
  "core.autocrlf",
  "core.eol",
  "core.safecrlf",
  "core.quotepath",
  "merge.conflictstyle",
  "submodule.recurse",
]);

const MAX_PROBE_TIMEOUT_MS = 10_000;
const MAX_PROBE_STDOUT_BYTES = 256 * 1024;
const MAX_PREVIEW_ITEMS = 30;
const MAX_PENDING_PREVIEWS_PER_SESSION = 50;
const PREVIEW_TTL_MS = 10 * 60 * 1000;

const GIT_PROBE_LOCALE_ENV: NodeJS.ProcessEnv = {
  LC_ALL: "C",
  LANG: "C",
  LANGUAGE: "C",
};

function runPreviewGit(
  gitArgs: readonly string[],
  cwd: string,
  signal: AbortSignal,
  options: { timeoutMs?: number; maxStdoutBytes?: number; extraEnv?: NodeJS.ProcessEnv } = {},
) {
  return runGitCommand(gitArgs, cwd, signal, {
    ...options,
    extraEnv: {
      ...options.extraEnv,
      ...GIT_PROBE_LOCALE_ENV,
    },
  });
}

function isGitTargetingEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    upper === "GIT_DIR" ||
    upper === "GIT_WORK_TREE" ||
    upper === "GIT_INDEX_FILE" ||
    upper === "GIT_COMMON_DIR" ||
    upper === "GIT_OBJECT_DIRECTORY" ||
    upper === "GIT_ALTERNATE_OBJECT_DIRECTORIES" ||
    upper === "GIT_CONFIG" ||
    upper === "GIT_CONFIG_PARAMETERS" ||
    upper === "GIT_CONFIG_COUNT" ||
    upper === "GIT_CONFIG_GLOBAL" ||
    upper === "GIT_CONFIG_SYSTEM" ||
    upper === "GIT_CONFIG_NOSYSTEM" ||
    upper.startsWith("GIT_CONFIG_KEY_") ||
    upper.startsWith("GIT_CONFIG_VALUE_") ||
    upper === "GIT_NAMESPACE" ||
    upper === "GIT_PREFIX" ||
    upper === "GIT_SUPER_PREFIX" ||
    upper === "GIT_GRAFT_FILE" ||
    upper === "GIT_REPLACE_REF_BASE" ||
    upper === "GIT_NO_REPLACE_OBJECTS" ||
    upper === "GIT_LITERAL_PATHSPECS" ||
    upper === "GIT_GLOB_PATHSPECS" ||
    upper === "GIT_NOGLOB_PATHSPECS" ||
    upper === "GIT_ICASE_PATHSPECS"
  );
}

export function unquoteGitPath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) {
    return raw;
  }
  const inner = raw.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch !== "\\" || i + 1 >= inner.length) {
      const cp = inner.codePointAt(i)!;
      const encoded = Buffer.from(String.fromCodePoint(cp), "utf8");
      for (const b of encoded) bytes.push(b);
      if (cp > 0xffff) i += 1;
      continue;
    }
    const next = inner[i + 1]!;
    if (next >= "0" && next <= "7" && i + 3 < inner.length && /^[0-7]{3}$/u.test(inner.slice(i + 1, i + 4))) {
      bytes.push(Number.parseInt(inner.slice(i + 1, i + 4), 8) & 0xff);
      i += 3;
      continue;
    }
    const escapes: Record<string, number> = {
      a: 0x07,
      b: 0x08,
      f: 0x0c,
      n: 0x0a,
      r: 0x0d,
      t: 0x09,
      v: 0x0b,
      "\\": 0x5c,
      '"': 0x22,
    };
    if (escapes[next] !== undefined) {
      bytes.push(escapes[next]!);
      i += 1;
      continue;
    }
    const nextCp = inner.codePointAt(i + 1)!;
    const encoded = Buffer.from(String.fromCodePoint(nextCp), "utf8");
    for (const b of encoded) bytes.push(b);
    i += nextCp > 0xffff ? 2 : 1;
  }
  return Buffer.from(bytes).toString("utf8");
}

async function resolvePreviewGitRepoInfo(
  cwd: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<
  | { kind: "repo"; repoRoot: string; gitDir: string }
  | { kind: "not-repo" }
  | { kind: "error"; error: string }
> {
  if (!fs.existsSync(cwd)) {
    return { kind: "not-repo" };
  }
  try {
    const top = await runPreviewGit(
      ["rev-parse", "--show-toplevel", "--git-dir"],
      cwd,
      signal,
      { timeoutMs },
    );
    if (top.exitCode !== 0) {
      if (top.exitCode === 128 && /not a git repository/iu.test(top.stderr)) {
        return { kind: "not-repo" };
      }
      return { kind: "error", error: top.stderr || `git rev-parse exited with code ${top.exitCode}.` };
    }
    const parts = top.stdout
      .toString("utf8")
      .split(/\r?\n/u)
      .filter((line) => line.length > 0);
    if (parts.length < 2) {
      return { kind: "error", error: "Could not determine git repository root." };
    }
    const repoRoot = path.resolve(parts[0]!);
    const gitDir = path.isAbsolute(parts[1]!) ? parts[1]! : path.resolve(cwd, parts[1]!);
    return { kind: "repo", repoRoot, gitDir };
  } catch (error) {
    throwIfAborted(signal);
    return { kind: "error", error: error instanceof Error ? error.message : String(error) };
  }
}

export interface DirectGitCommand {
  kind: "direct";
  subcommand: MarkedGitSubcommand;
  args: string[];
  targetDirs: string[];
  hasDynamicTargetDir: boolean;
  configOverrides: Array<{ key: string; value: string; raw: string; dynamic: boolean }>;
  hasConfigEnv: boolean;
  hasGitEnvOverride: boolean;
  hasOpaqueWrapper: boolean;
  explicitGitDir?: string;
  explicitWorkTree?: string;
  hasDynamicExpansion: boolean;
}

export interface ComplexGitCommand {
  kind: "complex";
  subcommands: MarkedGitSubcommand[];
  reasons: string[];
  hintTargetDirs: string[];
  hasDynamicTargetDir: boolean;
}

export type ClassifiedShellGitCommand =
  | { kind: "none" }
  | DirectGitCommand
  | ComplexGitCommand;

export type PreviewShellKind = "powershell" | "posix";

type ShellSeparator = "&&" | "||" | "|" | ";" | "&" | "\n";

type TokenPart =
  | { kind: "literal"; text: string }
  | { kind: "var"; name: string; quote: '"' | null; raw: string }
  | { kind: "dynamic"; raw: string };

interface ShellToken {
  value: string;
  raw: string;
  quoted: boolean;
  dynamic: boolean;
  hasUnquotedGlob: boolean;
  parts: TokenPart[];
  operator?: string;
}

interface ShellSegment {
  tokens: ShellToken[];
  separatorBefore?: ShellSeparator;
  hasRedirection: boolean;
  hasSubshellOrGroup: boolean;
  hasDynamic: boolean;
  nestedScripts: string[];
}

const POWERSHELL_SPECIAL_VARS = new Set([
  "null",
  "true",
  "false",
  "pwd",
  "home",
  "args",
  "input",
  "this",
  "foreach",
  "switch",
  "matches",
  "pid",
  "error",
  "lastexitcode",
  "psversiontable",
  "pscmdlet",
  "psscriptroot",
  "pscommandpath",
  "ofs",
  "host",
  "executioncontext",
  "myinvocation",
  "stacktrace",
  "event",
  "eventargs",
  "sender",
  "profile",
  "shellid",
  "consolefilename",
  "psitem",
  "psboundparameters",
  "pshome",
  "psstyle",
]);

const POSIX_SENSITIVE_VARS = new Set([
  "_",
  "PATH",
  "IFS",
  "HOME",
  "PWD",
  "OLDPWD",
  "CDPATH",
  "SHELL",
  "ENV",
  "BASH_ENV",
]);

const READONLY_GIT_SUBCOMMANDS = new Set([
  "rev-parse",
  "ls-files",
  "describe",
  "merge-base",
  "for-each-ref",
]);

const READONLY_GIT_BRANCH_FLAGS = new Set([
  "-a",
  "--all",
  "-r",
  "--remotes",
  "-v",
  "-vv",
  "--verbose",
  "-l",
  "--list",
  "--show-current",
  "--no-color",
  "--no-abbrev",
  "--merged",
  "--no-merged",
  "--contains",
  "--no-contains",
]);

const READONLY_SHELL_COMMANDS = new Set([
  "pwd",
  "get-location",
  "echo",
  "write-output",
  "write-host",
  "true",
]);

function pushLiteralPart(parts: TokenPart[], text: string): void {
  if (text.length === 0) return;
  const last = parts.at(-1);
  if (last?.kind === "literal") {
    last.text += text;
  } else {
    parts.push({ kind: "literal", text });
  }
}

function isIdentStart(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z_]/u.test(ch);
}

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_]/u.test(ch);
}

function isEnvAssignmentToken(token: ShellToken): boolean {
  return !token.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(token.value);
}

function isGitExecutableName(word: string): boolean {
  const normalized = word.replace(/\\/gu, "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
  return base === "git" || base === "git.exe";
}

function isRedirectionOperator(token: ShellToken): boolean {
  if (token.quoted) return false;
  return /^(?:\d*>>?|\d*<<<|\d*<<-?|\d*<&|\d*>&|\d*<|&>>?|<>)(?:\d+|-)?$/u.test(token.value);
}

function redirectionTakesSeparateTarget(op: string): boolean {
  return /^(?:\d*>>?|\d*<<<|\d*<<-?|\d*<|&>>?|<>)$/u.test(op);
}

function tokenizeShell(
  command: string,
  shellKind: PreviewShellKind,
): {
  segments: ShellSegment[];
  hasOperators: boolean;
  hasSubshellOrGroup: boolean;
  hasTrailingBackground: boolean;
} {
  const segments: ShellSegment[] = [];
  let pendingSeparator: ShellSeparator | undefined;
  let current: ShellSegment = {
    tokens: [],
    hasRedirection: false,
    hasSubshellOrGroup: false,
    hasDynamic: false,
    nestedScripts: [],
  };
  let hasOperators = false;
  let globalSubshellOrGroup = false;
  let hasTrailingBackground = false;

  const pushSegment = (nextSeparator?: ShellSeparator) => {
    if (current.tokens.length > 0 || current.nestedScripts.length > 0) {
      if (pendingSeparator !== undefined) {
        current.separatorBefore = pendingSeparator;
      }
      segments.push(current);
      current = {
        tokens: [],
        hasRedirection: false,
        hasSubshellOrGroup: false,
        hasDynamic: false,
        nestedScripts: [],
      };
      pendingSeparator = nextSeparator;
    } else if (nextSeparator !== undefined) {
      // Preserve a stronger operator (e.g. `&&` followed by newline continuation).
      if (nextSeparator !== "\n" || pendingSeparator === undefined) {
        pendingSeparator = nextSeparator;
      }
    }
  };

  let i = 0;
  const len = command.length;
  while (i < len) {
    const ch = command[i]!;
    if (ch === " " || ch === "\t") {
      i += 1;
      continue;
    }
    if (ch === "#") {
      while (i < len && command[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      if (current.tokens.length > 0 || current.nestedScripts.length > 0) {
        hasOperators = true;
        pushSegment("\n");
      }
      i += 1;
      continue;
    }
    if (ch === ";") {
      hasOperators = true;
      pushSegment(";");
      i += 1;
      continue;
    }
    if (ch === "|" && command[i + 1] === "|") {
      hasOperators = true;
      pushSegment("||");
      i += 2;
      continue;
    }
    if (ch === "&" && command[i + 1] === "&") {
      hasOperators = true;
      pushSegment("&&");
      i += 2;
      continue;
    }
    if (ch === "|") {
      hasOperators = true;
      pushSegment("|");
      i += 1;
      continue;
    }
    if (ch === "&") {
      if (current.tokens.length === 0 && i + 1 < len && command[i + 1] !== ">" && command[i + 1] !== "&") {
        current.tokens.push({
          value: "&",
          raw: "&",
          quoted: false,
          dynamic: false,
          hasUnquotedGlob: false,
          parts: [{ kind: "literal", text: "&" }],
        });
        i += 1;
        continue;
      }
      if (command[i + 1] === ">") {
        const op = command[i + 2] === ">" ? "&>>" : "&>";
        current.tokens.push({
          value: op,
          raw: op,
          quoted: false,
          dynamic: false,
          hasUnquotedGlob: false,
          parts: [{ kind: "literal", text: op }],
          operator: op,
        });
        current.hasRedirection = true;
        i += op.length;
        continue;
      }
      hasOperators = true;
      pushSegment("&");
      i += 1;
      continue;
    }
    if (ch === "(" || ch === ")" || ch === "{" || ch === "}") {
      current.hasSubshellOrGroup = true;
      globalSubshellOrGroup = true;
      hasOperators = true;
      pushSegment();
      i += 1;
      continue;
    }
    if (ch === ">" || ch === "<") {
      let end = i + 1;
      if (ch === ">" && command[end] === ">") end += 1;
      else if (ch === "<" && command[end] === "<") {
        end += 1;
        if (command[end] === "<" || command[end] === "-") end += 1;
      } else if (ch === "<" && command[end] === ">") end += 1;
      else if ((ch === ">" || ch === "<") && command[end] === "&") {
        end += 1;
        while (end < len && /[0-9-]/u.test(command[end]!)) end += 1;
      }
      const op = command.slice(i, end);
      current.tokens.push({
        value: op,
        raw: op,
        quoted: false,
        dynamic: false,
        hasUnquotedGlob: false,
        parts: [{ kind: "literal", text: op }],
        operator: op,
      });
      current.hasRedirection = true;
      i = end;
      continue;
    }

    const start = i;
    let value = "";
    let quoted = false;
    let dynamic = false;
    let hasUnquotedGlob = false;
    const parts: TokenPart[] = [];

    const readDollarExpansion = (quote: '"' | null): void => {
      const dollarStart = i;
      const next = command[i + 1];
      if (next === "(") {
        dynamic = true;
        current.hasDynamic = true;
        current.hasSubshellOrGroup = true;
        globalSubshellOrGroup = true;
        let depth = 1;
        const subStart = i + 2;
        i += 2;
        let innerQuote: "'" | '"' | null = null;
        while (i < len && depth > 0) {
          const ic = command[i]!;
          if (innerQuote !== null) {
            if (ic === "\\" && innerQuote === '"' && shellKind === "posix" && i + 1 < len) {
              i += 2;
              continue;
            }
            if (ic === "`" && innerQuote === '"' && shellKind === "powershell" && i + 1 < len) {
              i += 2;
              continue;
            }
            if (ic === innerQuote) innerQuote = null;
          } else if (ic === "'" || ic === '"') {
            innerQuote = ic;
          } else if (ic === "(") {
            depth += 1;
          } else if (ic === ")") {
            depth -= 1;
            if (depth === 0) break;
          }
          i += 1;
        }
        const sub = command.slice(subStart, i);
        if (sub.trim().length > 0) current.nestedScripts.push(sub);
        if (i < len && command[i] === ")") i += 1;
        const rawExpr = command.slice(dollarStart, i);
        value += rawExpr;
        parts.push({ kind: "dynamic", raw: rawExpr });
        return;
      }
      if (next === "{") {
        let end = i + 2;
        while (end < len && command[end] !== "}") {
          end += 1;
        }
        const closed = end < len && command[end] === "}";
        const inner = command.slice(i + 2, end);
        i = closed ? end + 1 : end;
        const rawExpr = command.slice(dollarStart, i);
        value += rawExpr;
        dynamic = true;
        current.hasDynamic = true;
        const hasPsMemberAccess =
          shellKind === "powershell" &&
          quote === null &&
          i < len &&
          (command[i] === "." || command[i] === "[");
        if (closed && /^[A-Za-z_][A-Za-z0-9_]*$/u.test(inner) && !hasPsMemberAccess) {
          parts.push({ kind: "var", name: inner, quote, raw: rawExpr });
        } else {
          parts.push({ kind: "dynamic", raw: rawExpr });
        }
        return;
      }
      if (isIdentStart(next)) {
        let end = i + 2;
        while (end < len && isIdentChar(command[end])) end += 1;
        const name = command.slice(i + 1, end);
        const after = command[end];
        const isPsScopedOrMember =
          shellKind === "powershell" &&
          (after === ":" ||
            (after !== undefined && /[\p{L}\p{N}]/u.test(after)) ||
            (quote === null && (after === "." || after === "[")));
        i = end;
        const rawExpr = command.slice(dollarStart, i);
        value += rawExpr;
        dynamic = true;
        current.hasDynamic = true;
        if (isPsScopedOrMember) {
          parts.push({ kind: "dynamic", raw: rawExpr });
        } else {
          parts.push({ kind: "var", name, quote, raw: rawExpr });
        }
        return;
      }
      if (shellKind === "posix" && quote === null && (next === "'" || next === '"')) {
        // POSIX/Bash ANSI-C ($'...') or locale ($"...") quoting stays uncertain.
        const delim = next;
        let end = i + 2;
        while (end < len) {
          if (command[end] === "\\" && end + 1 < len) {
            end += 2;
            continue;
          }
          if (command[end] === delim) {
            end += 1;
            break;
          }
          end += 1;
        }
        const rawExpr = command.slice(dollarStart, end);
        i = end;
        quoted = true;
        dynamic = true;
        current.hasDynamic = true;
        value += rawExpr;
        parts.push({ kind: "dynamic", raw: rawExpr });
        return;
      }
      if (next !== undefined && /[0-9?*@#!-]/u.test(next)) {
        dynamic = true;
        current.hasDynamic = true;
        const rawExpr = command.slice(dollarStart, i + 2);
        value += rawExpr;
        parts.push({ kind: "dynamic", raw: rawExpr });
        i += 2;
        return;
      }
      value += "$";
      pushLiteralPart(parts, "$");
      i += 1;
    };

    while (i < len) {
      const c = command[i]!;
      if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === ";" || c === "|" || c === "&") {
        break;
      }
      if (c === "(" || c === ")" || c === "{" || c === "}") {
        break;
      }
      if ((c === ">" || c === "<") && !/^\d+$/u.test(value)) {
        break;
      }
      if ((c === ">" || c === "<") && /^\d+$/u.test(value)) {
        let end = i + 1;
        if (c === ">" && command[end] === ">") end += 1;
        else if (c === "<" && command[end] === "<") {
          end += 1;
          if (command[end] === "<" || command[end] === "-") end += 1;
        } else if (c === "<" && command[end] === ">") end += 1;
        else if (command[end] === "&") {
          end += 1;
          while (end < len && /[0-9-]/u.test(command[end]!)) end += 1;
        }
        const redir = command.slice(i, end);
        value += redir;
        pushLiteralPart(parts, redir);
        current.hasRedirection = true;
        i = end;
        break;
      }
      if (c === "'") {
        quoted = true;
        i += 1;
        let singleText = "";
        while (i < len) {
          if (command[i] === "'") {
            if (shellKind === "powershell" && command[i + 1] === "'") {
              singleText += "'";
              i += 2;
              continue;
            }
            i += 1;
            break;
          }
          singleText += command[i]!;
          i += 1;
        }
        value += singleText;
        pushLiteralPart(parts, singleText);
        continue;
      }
      if (c === '"') {
        quoted = true;
        i += 1;
        while (i < len) {
          const dc = command[i]!;
          if (dc === '"') {
            if (shellKind === "powershell" && command[i + 1] === '"') {
              // PowerShell doubled double-quote escape inside a string stays uncertain.
              dynamic = true;
              current.hasDynamic = true;
              value += '""';
              parts.push({ kind: "dynamic", raw: '""' });
              i += 2;
              continue;
            }
            i += 1;
            break;
          }
          if (shellKind === "powershell" && dc === "`" && i + 1 < len) {
            const escaped = command[i + 1]!;
            if (
              escaped === "$" ||
              escaped === '"' ||
              escaped === "`" ||
              escaped === "n" ||
              escaped === "r" ||
              escaped === "t"
            ) {
              const mapped =
                escaped === "n"
                  ? "\n"
                  : escaped === "r"
                    ? "\r"
                    : escaped === "t"
                      ? "\t"
                      : escaped;
              value += mapped;
              pushLiteralPart(parts, mapped);
              i += 2;
              continue;
            }
            // Unsupported PowerShell escape sequences (such as `u{...}, `0, `a, `b, `e, `f, `v)
            // stay uncertain rather than being resolved inaccurately.
            dynamic = true;
            current.hasDynamic = true;
            const rawEsc = command.slice(i, i + 2);
            value += rawEsc;
            parts.push({ kind: "dynamic", raw: rawEsc });
            i += 2;
            continue;
          }
          if (
            shellKind === "posix" &&
            dc === "\\" &&
            i + 1 < len &&
            (command[i + 1] === '"' ||
              command[i + 1] === "\\" ||
              command[i + 1] === "$" ||
              command[i + 1] === "`")
          ) {
            value += command[i + 1]!;
            pushLiteralPart(parts, command[i + 1]!);
            i += 2;
            continue;
          }
          if (shellKind === "posix" && dc === "`") {
            const close = command.indexOf("`", i + 1);
            if (close > i + 1) {
              dynamic = true;
              current.hasDynamic = true;
              current.hasSubshellOrGroup = true;
              globalSubshellOrGroup = true;
              const inner = command.slice(i + 1, close);
              if (inner.trim().length > 0) current.nestedScripts.push(inner);
              const rawSub = `\`${inner}\``;
              value += rawSub;
              parts.push({ kind: "dynamic", raw: rawSub });
              i = close + 1;
              continue;
            }
          }
          if (dc === "$") {
            readDollarExpansion('"');
            continue;
          }
          value += dc;
          pushLiteralPart(parts, dc);
          i += 1;
        }
        continue;
      }
      if (c === "`") {
        if (shellKind === "posix") {
          const close = command.indexOf("`", i + 1);
          if (close > i + 1) {
            dynamic = true;
            current.hasDynamic = true;
            current.hasSubshellOrGroup = true;
            globalSubshellOrGroup = true;
            const inner = command.slice(i + 1, close);
            if (inner.trim().length > 0) current.nestedScripts.push(inner);
            const rawSub = `\`${inner}\``;
            value += rawSub;
            parts.push({ kind: "dynamic", raw: rawSub });
            i = close + 1;
            continue;
          }
        }
        if (i + 1 < len) {
          value += command[i + 1]!;
          pushLiteralPart(parts, command[i + 1]!);
          i += 2;
          continue;
        }
        value += c;
        pushLiteralPart(parts, c);
        i += 1;
        continue;
      }
      if (c === "\\" && shellKind === "posix") {
        const next = command[i + 1];
        if (next !== undefined && next !== "\n" && next !== "\r") {
          value += next;
          pushLiteralPart(parts, next);
          i += 2;
          continue;
        }
        dynamic = true;
        current.hasDynamic = true;
        value += c;
        parts.push({ kind: "dynamic", raw: c });
        i += 1;
        continue;
      }
      if (shellKind === "powershell" && i === start && c === "@" && isIdentStart(command[i + 1])) {
        let end = i + 2;
        while (end < len && isIdentChar(command[end])) end += 1;
        const rawSplat = command.slice(i, end);
        dynamic = true;
        current.hasDynamic = true;
        value += rawSplat;
        parts.push({ kind: "dynamic", raw: rawSplat });
        i = end;
        continue;
      }
      if (c === "$") {
        readDollarExpansion(null);
        continue;
      }
      if (c === "*" || c === "?" || c === "[") {
        hasUnquotedGlob = true;
      }
      value += c;
      pushLiteralPart(parts, c);
      i += 1;
    }

    const raw = command.slice(start, i);
    const token: ShellToken = { value, raw, quoted, dynamic, hasUnquotedGlob, parts };
    if (isRedirectionOperator(token)) {
      current.hasRedirection = true;
      token.operator = value;
    }
    current.tokens.push(token);
  }

  if (current.tokens.length === 0 && current.nestedScripts.length === 0 && pendingSeparator === "&") {
    hasTrailingBackground = true;
  }
  pushSegment();
  return {
    segments,
    hasOperators,
    hasSubshellOrGroup: globalSubshellOrGroup,
    hasTrailingBackground,
  };
}

function stripRedirectionTokens(tokens: readonly ShellToken[]): ShellToken[] {
  const out: ShellToken[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.operator !== undefined) {
      if (redirectionTakesSeparateTarget(token.operator) && i + 1 < tokens.length) {
        i += 1;
      }
      continue;
    }
    out.push(token);
  }
  return out;
}

function parseConfigOverrideEntry(
  raw: string,
  dynamic: boolean,
): { key: string; value: string; raw: string; dynamic: boolean } {
  const eq = raw.indexOf("=");
  if (eq < 0) {
    return { key: raw.trim(), value: "true", raw, dynamic };
  }
  return {
    key: raw.slice(0, eq).trim(),
    value: raw.slice(eq + 1),
    raw,
    dynamic,
  };
}

function isSubcommandAlwaysReadOnly(
  subcommand: MarkedGitSubcommand,
  args: readonly string[],
  hasDynamicExpansion: boolean,
): boolean {
  if (hasDynamicExpansion) return false;
  if (subcommand === "clean") {
    let dryRun = false;
    let interactive = false;
    let help = false;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === "--") break;
      if (arg === "-h" || arg === "--help") {
        help = true;
        continue;
      }
      if (arg === "-e" || arg === "--exclude") {
        i += 1;
        continue;
      }
      if (arg.startsWith("--exclude=")) continue;
      if (arg === "--dry-run") {
        dryRun = true;
        continue;
      }
      if (arg === "--no-dry-run") {
        dryRun = false;
        continue;
      }
      if (arg === "--interactive") {
        interactive = true;
        continue;
      }
      if (arg === "--no-interactive") {
        interactive = false;
        continue;
      }
      if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1) {
        for (let j = 1; j < arg.length; j++) {
          const flag = arg[j]!;
          if (flag === "h") help = true;
          else if (flag === "n") dryRun = true;
          else if (flag === "i") interactive = true;
          else if (flag === "e") {
            if (j === arg.length - 1) i += 1;
            break;
          }
        }
      }
    }
    return help || (dryRun && !interactive);
  }

  const valueTakingFlags: Record<Exclude<MarkedGitSubcommand, "clean">, Set<string>> = {
    reset: new Set(["--pathspec-from-file"]),
    restore: new Set(["-s", "--source", "--conflict", "--pathspec-from-file"]),
    switch: new Set(["-c", "--create", "-C", "--force-create", "--orphan", "--conflict"]),
    checkout: new Set(["-b", "-B", "--orphan", "--conflict", "--pathspec-from-file"]),
  };
  const takesValue = valueTakingFlags[subcommand];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (arg === "-h" || arg === "--help") return true;
    if (takesValue.has(arg)) {
      i += 1;
      continue;
    }
  }
  return false;
}

function parseGitSegment(
  segment: ShellSegment,
  allowReadOnlyBypass = true,
): {
  kind: "git";
  subcommand: MarkedGitSubcommand;
  args: string[];
  targetDirs: string[];
  hasDynamicTargetDir: boolean;
  configOverrides: Array<{ key: string; value: string; raw: string; dynamic: boolean }>;
  hasConfigEnv: boolean;
  hasGitEnvOverride: boolean;
  hasOpaqueWrapper: boolean;
  explicitGitDir?: string;
  explicitWorkTree?: string;
  hasDynamicExpansion: boolean;
} | { kind: "cd"; dir: string; dynamic: boolean } | { kind: "other" } {
  const tokens = stripRedirectionTokens(segment.tokens);
  let idx = 0;
  let hasGitEnvOverride = false;
  let hasOpaqueWrapper = false;
  let hasDynamicTargetDir = false;
  const targetDirs: string[] = [];

  const shellKeywords = new Set(["then", "do", "else", "elif", "!", "time", "command"]);
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (isEnvAssignmentToken(tok)) {
      const envName = tok.value.slice(0, tok.value.indexOf("="));
      if (isGitTargetingEnvName(envName)) {
        hasGitEnvOverride = true;
      }
      idx += 1;
      continue;
    }
    if (!tok.quoted && tok.value === "&" && idx + 1 < tokens.length) {
      idx += 1;
      continue;
    }
    if (!tok.quoted && shellKeywords.has(tok.value)) {
      idx += 1;
      continue;
    }
    if (!tok.quoted && tok.value === "env") {
      idx += 1;
      while (idx < tokens.length && (isEnvAssignmentToken(tokens[idx]!) || (!tokens[idx]!.quoted && tokens[idx]!.value.startsWith("-")))) {
        const envTok = tokens[idx]!;
        if (isEnvAssignmentToken(envTok)) {
          const envName = envTok.value.slice(0, envTok.value.indexOf("="));
          if (isGitTargetingEnvName(envName)) {
            hasGitEnvOverride = true;
          }
          idx += 1;
        } else if (envTok.value === "-i" || envTok.value === "--ignore-environment" || envTok.value === "-") {
          hasGitEnvOverride = true;
          idx += 1;
        } else if ((envTok.value === "-C" || envTok.value === "--chdir") && idx + 1 < tokens.length) {
          const dirTok = tokens[idx + 1]!;
          targetDirs.push(dirTok.value);
          if (dirTok.dynamic) hasDynamicTargetDir = true;
          idx += 2;
        } else if (envTok.value.startsWith("--chdir=")) {
          targetDirs.push(envTok.value.slice("--chdir=".length));
          if (envTok.dynamic) hasDynamicTargetDir = true;
          idx += 1;
        } else if (envTok.value.startsWith("-C") && envTok.value.length > 2) {
          targetDirs.push(envTok.value.slice(2));
          if (envTok.dynamic) hasDynamicTargetDir = true;
          idx += 1;
        } else if ((envTok.value === "-u" || envTok.value === "--unset") && idx + 1 < tokens.length) {
          const unsetTok = tokens[idx + 1]!;
          if (isGitTargetingEnvName(unsetTok.value) || unsetTok.dynamic) {
            hasGitEnvOverride = true;
          }
          idx += 2;
        } else if (envTok.value.startsWith("--unset=")) {
          const unsetName = envTok.value.slice("--unset=".length);
          if (isGitTargetingEnvName(unsetName) || envTok.dynamic) {
            hasGitEnvOverride = true;
          }
          idx += 1;
        } else if (envTok.value === "--") {
          idx += 1;
          break;
        } else {
          hasOpaqueWrapper = true;
          idx += 1;
        }
      }
      continue;
    }
    if (!tok.quoted && tok.value === "sudo") {
      hasOpaqueWrapper = true;
      idx += 1;
      while (idx < tokens.length && !tokens[idx]!.quoted && tokens[idx]!.value.startsWith("-")) {
        if ((tokens[idx]!.value === "-u" || tokens[idx]!.value === "-g" || tokens[idx]!.value === "-D") && idx + 1 < tokens.length) {
          idx += 2;
        } else {
          idx += 1;
        }
      }
      continue;
    }
    break;
  }

  const cmd = tokens[idx];
  if (cmd === undefined) return { kind: "other" };

  if (!cmd.quoted && (cmd.value.toLowerCase() === "cd" || cmd.value.toLowerCase() === "set-location" || cmd.value.toLowerCase() === "pushd")) {
    let dirIdx = idx + 1;
    while (dirIdx < tokens.length && !tokens[dirIdx]!.quoted && /^-[LP-]|^-Path$/iu.test(tokens[dirIdx]!.value)) {
      dirIdx += 1;
    }
    const target = tokens[dirIdx];
    if (target !== undefined && target.value.length > 0 && target.value !== "-") {
      return { kind: "cd", dir: target.value, dynamic: target.dynamic };
    }
    return { kind: "other" };
  }

  if (!isGitExecutableName(cmd.value)) return { kind: "other" };

  let hasDynamicExpansion = segment.hasDynamic;
  let hasConfigEnv = false;
  const configOverrides: Array<{ key: string; value: string; raw: string; dynamic: boolean }> = [];
  let explicitGitDir: string | undefined;
  let explicitWorkTree: string | undefined;

  let i = idx + 1;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok.dynamic) hasDynamicExpansion = true;
    const val = tok.value;
    if (val === "--") {
      i += 1;
      break;
    }
    if (!val.startsWith("-")) break;
    if (GIT_GLOBAL_INFO_OPTIONS.has(val)) {
      return { kind: "other" };
    }
    if (GIT_GLOBAL_FLAG_OPTIONS.has(val)) {
      i += 1;
      continue;
    }
    if (val.startsWith("-C") && val.length > 2) {
      const dirVal = val.slice(2);
      targetDirs.push(dirVal);
      if (tok.dynamic || tok.hasUnquotedGlob || (!tok.quoted && dirVal.startsWith("~"))) {
        hasDynamicTargetDir = true;
      }
      i += 1;
      continue;
    }
    if (val.startsWith("-c") && val.length > 2) {
      configOverrides.push(parseConfigOverrideEntry(val.slice(2), tok.dynamic));
      i += 1;
      continue;
    }
    const eqIndex = val.indexOf("=");
    if (eqIndex > 0) {
      const optName = val.slice(0, eqIndex);
      const optValue = val.slice(eqIndex + 1);
      if (GIT_GLOBAL_VALUE_OPTIONS.has(optName)) {
        if (optName === "--git-dir") explicitGitDir = optValue;
        else if (optName === "--work-tree") explicitWorkTree = optValue;
        else if (optName === "--config-env") hasConfigEnv = true;
        i += 1;
        continue;
      }
    }
    if (GIT_GLOBAL_VALUE_OPTIONS.has(val)) {
      const next = tokens[i + 1];
      if (next !== undefined) {
        if (next.dynamic) hasDynamicExpansion = true;
        if (val === "-C") {
          targetDirs.push(next.value);
          if (next.dynamic || next.hasUnquotedGlob || (!next.quoted && next.value.startsWith("~"))) {
            hasDynamicTargetDir = true;
          }
        } else if (val === "-c") {
          configOverrides.push(parseConfigOverrideEntry(next.value, next.dynamic));
        } else if (val === "--git-dir") {
          explicitGitDir = next.value;
        } else if (val === "--work-tree") {
          explicitWorkTree = next.value;
        } else if (val === "--config-env") {
          hasConfigEnv = true;
        }
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    i += 1;
  }

  const subToken = tokens[i];
  if (subToken === undefined) return { kind: "other" };
  const sub = subToken.value.toLowerCase();
  if (!MARKED_GIT_SUBCOMMANDS.has(sub as MarkedGitSubcommand)) {
    return { kind: "other" };
  }
  const args = tokens.slice(i + 1).map((token) => {
    if (token.dynamic) hasDynamicExpansion = true;
    return token.value;
  });

  if (
    allowReadOnlyBypass &&
    explicitGitDir === undefined &&
    explicitWorkTree === undefined &&
    !hasConfigEnv &&
    !hasGitEnvOverride &&
    !hasOpaqueWrapper &&
    isSubcommandAlwaysReadOnly(sub as MarkedGitSubcommand, args, hasDynamicExpansion)
  ) {
    return { kind: "other" };
  }

  return {
    kind: "git",
    subcommand: sub as MarkedGitSubcommand,
    args,
    targetDirs,
    hasDynamicTargetDir,
    configOverrides,
    hasConfigEnv,
    hasGitEnvOverride,
    hasOpaqueWrapper,
    ...(explicitGitDir === undefined ? {} : { explicitGitDir }),
    ...(explicitWorkTree === undefined ? {} : { explicitWorkTree }),
    hasDynamicExpansion,
  };
}

type VariableAssignmentParse =
  | { kind: "none" }
  | { kind: "literal"; key: string; value: string }
  | { kind: "dynamic"; key?: string };

function variableMapKey(name: string, shellKind: PreviewShellKind): string {
  return shellKind === "powershell" ? name.toLowerCase() : name;
}

function isReservedVariableName(name: string, shellKind: PreviewShellKind): boolean {
  if (isGitTargetingEnvName(name)) return true;
  if (shellKind === "powershell") {
    return POWERSHELL_SPECIAL_VARS.has(name.toLowerCase());
  }
  return POSIX_SENSITIVE_VARS.has(name);
}

function isSinglePowerShellQuotedLiteral(raw: string): boolean {
  if (raw.length < 2) return false;
  const quote = raw[0];
  if (quote !== "'" && quote !== '"') return false;
  let i = 1;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (quote === "'") {
      if (ch === "'") {
        if (i + 1 < raw.length && raw[i + 1] === "'") {
          i += 2;
          continue;
        }
        return i === raw.length - 1;
      }
      i += 1;
      continue;
    }
    if (ch === "`" && i + 1 < raw.length) {
      i += 2;
      continue;
    }
    if (ch === '"') {
      return i === raw.length - 1;
    }
    i += 1;
  }
  return false;
}

function parseVariableAssignment(
  segment: ShellSegment,
  shellKind: PreviewShellKind,
): VariableAssignmentParse {
  if (segment.hasRedirection || segment.hasSubshellOrGroup || segment.nestedScripts.length > 0) {
    return { kind: "none" };
  }
  const tokens = segment.tokens;
  if (tokens.length === 0) return { kind: "none" };

  if (shellKind === "posix") {
    if (tokens.length !== 1) return { kind: "none" };
    const tok = tokens[0]!;
    if (tok.operator !== undefined) return { kind: "none" };
    const rawEq = tok.raw.indexOf("=");
    if (rawEq <= 0) return { kind: "none" };
    const name = tok.raw.slice(0, rawEq);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) return { kind: "none" };
    const key = variableMapKey(name, shellKind);
    if (isReservedVariableName(name, shellKind)) return { kind: "dynamic", key };
    if (tok.dynamic) return { kind: "dynamic", key };
    const rawRhs = tok.raw.slice(rawEq + 1);
    // Unquoted leading tilde (`dir=~/src`, `dir=~`) expands during POSIX assignment.
    if (rawRhs.startsWith("~")) return { kind: "dynamic", key };
    const valEq = tok.value.indexOf("=");
    if (valEq < 0) return { kind: "dynamic", key };
    return { kind: "literal", key, value: tok.value.slice(valEq + 1) };
  }

  // PowerShell scalar literal assignment: `$name = "literal"`, `$name = 'literal'`, `$name="literal"`, etc.
  const first = tokens[0]!;
  if (first.operator !== undefined) return { kind: "none" };

  if (tokens.length === 1) {
    const match = /^\$([A-Za-z_][A-Za-z0-9_]*)=(.*)$/su.exec(first.raw);
    if (match === null) return { kind: "none" };
    const name = match[1]!;
    const rawRhs = match[2]!;
    const key = variableMapKey(name, shellKind);
    if (isReservedVariableName(name, shellKind)) return { kind: "dynamic", key };
    if (!isSinglePowerShellQuotedLiteral(rawRhs)) return { kind: "dynamic", key };
    // Token parts should be: var($name), then literal("=<rhsValue>") with no dynamic parts after `$name`.
    if (
      first.parts.length === 2 &&
      first.parts[0]?.kind === "var" &&
      first.parts[0].name === name &&
      first.parts[1]?.kind === "literal" &&
      first.parts[1].text.startsWith("=")
    ) {
      return { kind: "literal", key, value: first.parts[1].text.slice(1) };
    }
    return { kind: "dynamic", key };
  }

  if (tokens.length === 3 && !tokens[1]!.quoted && tokens[1]!.value === "=") {
    const match = /^\$([A-Za-z_][A-Za-z0-9_]*)$/u.exec(first.raw);
    if (match === null) return { kind: "none" };
    const name = match[1]!;
    const key = variableMapKey(name, shellKind);
    const rhs = tokens[2]!;
    if (isReservedVariableName(name, shellKind)) return { kind: "dynamic", key };
    if (!rhs.quoted || rhs.dynamic || !isSinglePowerShellQuotedLiteral(rhs.raw)) {
      return { kind: "dynamic", key };
    }
    return { kind: "literal", key, value: rhs.value };
  }

  if (tokens.length === 2) {
    // `$name= "literal"`
    const lhsEqMatch = /^\$([A-Za-z_][A-Za-z0-9_]*)=$/u.exec(first.raw);
    if (lhsEqMatch !== null) {
      const name = lhsEqMatch[1]!;
      const key = variableMapKey(name, shellKind);
      const rhs = tokens[1]!;
      if (isReservedVariableName(name, shellKind)) return { kind: "dynamic", key };
      if (!rhs.quoted || rhs.dynamic || !isSinglePowerShellQuotedLiteral(rhs.raw)) {
        return { kind: "dynamic", key };
      }
      return { kind: "literal", key, value: rhs.value };
    }
    // `$name ="literal"`
    const lhsMatch = /^\$([A-Za-z_][A-Za-z0-9_]*)$/u.exec(first.raw);
    const rhsTok = tokens[1]!;
    if (lhsMatch !== null && rhsTok.raw.startsWith("=")) {
      const name = lhsMatch[1]!;
      const key = variableMapKey(name, shellKind);
      if (isReservedVariableName(name, shellKind)) return { kind: "dynamic", key };
      const rawRhs = rhsTok.raw.slice(1);
      if (!rhsTok.quoted || rhsTok.dynamic || !isSinglePowerShellQuotedLiteral(rawRhs)) {
        return { kind: "dynamic", key };
      }
      return { kind: "literal", key, value: rhsTok.value.slice(1) };
    }
  }

  // Catch multi-token assignments like `$name = expr1 + expr2` so we invalidate `$name`.
  if (tokens.length >= 2) {
    const lhsMatch = /^\$([A-Za-z_][A-Za-z0-9_]*)=?$/u.exec(first.raw);
    if (
      lhsMatch !== null &&
      (first.raw.endsWith("=") || (!tokens[1]!.quoted && tokens[1]!.value.startsWith("=")))
    ) {
      return { kind: "dynamic", key: variableMapKey(lhsMatch[1]!, shellKind) };
    }
  }

  return { kind: "none" };
}

function resolveTokenWithVars(
  token: ShellToken,
  vars: ReadonlyMap<string, string>,
  shellKind: PreviewShellKind,
): ShellToken {
  if (!token.dynamic || vars.size === 0) return token;
  let resolvedValue = "";
  const resolvedParts: TokenPart[] = [];
  for (const part of token.parts) {
    if (part.kind === "literal") {
      resolvedValue += part.text;
      pushLiteralPart(resolvedParts, part.text);
      continue;
    }
    if (part.kind === "dynamic") {
      return token;
    }
    const key = variableMapKey(part.name, shellKind);
    const val = vars.get(key);
    if (val === undefined) return token;
    if (part.quote === null) {
      if (val.length === 0) return token;
      if (shellKind === "posix") {
        // Unquoted POSIX expansion can word-split on whitespace or glob-expand.
        if (/[\s*?[\]]/u.test(val)) return token;
      } else {
        // In PowerShell, a standalone unquoted scalar variable passes as one argument,
        // but reject whitespace when combined with adjacent unquoted fragments.
        if (token.parts.length > 1 && /\s/u.test(val)) return token;
      }
    }
    resolvedValue += val;
    pushLiteralPart(resolvedParts, val);
  }
  return {
    ...token,
    value: resolvedValue,
    dynamic: false,
    parts: resolvedParts,
  };
}

function resolveSegmentWithVars(
  segment: ShellSegment,
  vars: ReadonlyMap<string, string>,
  shellKind: PreviewShellKind,
): ShellSegment {
  if (!segment.hasDynamic || vars.size === 0) return segment;
  const tokens = segment.tokens.map((token) => resolveTokenWithVars(token, vars, shellKind));
  const hasDynamic = tokens.some((token) => token.dynamic);
  return {
    ...segment,
    tokens,
    hasDynamic,
  };
}

function isSafeDirectoryChangeSegment(
  segment: ShellSegment,
  shellKind: PreviewShellKind,
): { ok: true; dir: string } | { ok: false } {
  if (segment.hasRedirection || segment.hasSubshellOrGroup || segment.nestedScripts.length > 0) {
    return { ok: false };
  }
  const tokens = segment.tokens;
  if (tokens.length < 2) return { ok: false };
  const cmd = tokens[0]!;
  if (cmd.quoted || cmd.dynamic) return { ok: false };
  const cmdLower = cmd.value.toLowerCase();
  if (cmdLower !== "cd" && cmdLower !== "set-location" && cmdLower !== "pushd") {
    return { ok: false };
  }
  let idx = 1;
  let literalPath = false;
  while (idx < tokens.length && !tokens[idx]!.quoted) {
    const flag = tokens[idx]!.value;
    if (shellKind === "posix" && (flag === "-L" || flag === "-P" || flag === "--")) {
      idx += 1;
      if (flag === "--") break;
      continue;
    }
    if (shellKind === "powershell" && /^-LiteralPath$/iu.test(flag)) {
      literalPath = true;
      idx += 1;
      continue;
    }
    if (shellKind === "powershell" && /^-Path$/iu.test(flag)) {
      idx += 1;
      continue;
    }
    if (flag.startsWith("-")) return { ok: false };
    break;
  }
  if (idx !== tokens.length - 1) return { ok: false };
  const target = tokens[idx]!;
  if (target.dynamic || target.value.length === 0) return { ok: false };
  const dir = target.value;
  if (dir.startsWith("-") || dir === "~" || dir.startsWith("~/") || dir.startsWith("~\\")) {
    return { ok: false };
  }
  if (shellKind === "powershell") {
    // Reject non-filesystem PowerShell providers like HKLM:, Env:, Cert:, Registry::, etc.
    if (/^[A-Za-z][A-Za-z0-9_.-]+:/u.test(dir)) return { ok: false };
    // PowerShell Set-Location expands wildcards unless -LiteralPath is used.
    if (!literalPath && /[*?[\]]/u.test(dir)) return { ok: false };
  } else {
    // Reject glob characters (including partially quoted forms like `"sr"*`).
    if (/[*?[\]]/u.test(dir)) return { ok: false };
    // An inherited CDPATH can redirect plain relative directory names in POSIX shells.
    const hasCdPath = (process.env.CDPATH ?? "").length > 0;
    const isExplicitRelativeOrAbs =
      dir === "." ||
      dir === ".." ||
      dir.startsWith("/") ||
      dir.startsWith("./") ||
      dir.startsWith("../");
    if (hasCdPath && !isExplicitRelativeOrAbs) return { ok: false };
  }
  return { ok: true, dir };
}

function hasUnsafeGitRedirection(segment: ShellSegment): boolean {
  if (!segment.hasRedirection) return false;
  for (const token of segment.tokens) {
    if (token.operator === undefined) continue;
    // Allow pure file-descriptor duplication like `2>&1` or `>&2`, reject file-writing and here-doc redirections.
    if (/^\d*[<>]&(?:\d+|-)$/u.test(token.operator)) continue;
    if (token.operator.includes(">") || token.operator.includes("<<")) return true;
  }
  return false;
}

function isAllowlistedReadOnlySegment(segment: ShellSegment, afterMarkedGit: boolean): boolean {
  if (segment.hasRedirection || segment.hasSubshellOrGroup || segment.nestedScripts.length > 0) {
    return false;
  }
  const tokens = segment.tokens;
  if (tokens.length === 0) return false;
  let idx = 0;
  if (!tokens[idx]!.quoted && tokens[idx]!.value === "&" && idx + 1 < tokens.length) {
    idx += 1;
  }
  const cmd = tokens[idx];
  if (cmd === undefined || cmd.quoted || cmd.dynamic) return false;
  const cmdLower = cmd.value.toLowerCase();

  if (READONLY_SHELL_COMMANDS.has(cmdLower)) {
    return !tokens.slice(idx + 1).some((tok) => tok.dynamic);
  }

  if (!isGitExecutableName(cmd.value)) return false;

  let i = idx + 1;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok.dynamic) return false;
    const val = tok.value;
    if (val === "--") {
      i += 1;
      break;
    }
    if (!val.startsWith("-")) break;
    if (GIT_GLOBAL_INFO_OPTIONS.has(val)) return true;
    if (GIT_GLOBAL_FLAG_OPTIONS.has(val)) {
      i += 1;
      continue;
    }
    if (val === "-C" && i + 1 < tokens.length && !tokens[i + 1]!.dynamic) {
      i += 2;
      continue;
    }
    if (val.startsWith("-C") && val.length > 2) {
      i += 1;
      continue;
    }
    // Reject -c, --config-env, --git-dir, --work-tree, or unknown global flags.
    return false;
  }

  const subTok = tokens[i];
  if (subTok === undefined || subTok.dynamic) return false;
  const sub = subTok.value.toLowerCase();
  const subArgs = tokens.slice(i + 1);
  if (subArgs.some((tok) => tok.dynamic)) return false;

  // Reject any flag that can write output to a file.
  for (const tok of subArgs) {
    if (tok.value === "--output" || tok.value.startsWith("--output=") || tok.value === "-o") {
      return false;
    }
  }

  if (READONLY_GIT_SUBCOMMANDS.has(sub) || (afterMarkedGit && sub === "status")) {
    return true;
  }

  if (sub === "branch") {
    for (let j = 0; j < subArgs.length; j++) {
      const arg = subArgs[j]!.value;
      if (arg === "--contains" || arg === "--no-contains" || arg === "--merged" || arg === "--no-merged") {
        j += 1;
        continue;
      }
      if (
        READONLY_GIT_BRANCH_FLAGS.has(arg) ||
        arg.startsWith("--color=") ||
        arg.startsWith("--abbrev=") ||
        arg.startsWith("--format=") ||
        arg.startsWith("--sort=")
      ) {
        continue;
      }
      return false;
    }
    return true;
  }

  return false;
}

export function classifyShellGitCommand(
  command: string,
  shellKind: PreviewShellKind = detectShell().kind,
): ClassifiedShellGitCommand {
  const { segments, hasOperators, hasSubshellOrGroup, hasTrailingBackground } = tokenizeShell(
    command,
    shellKind,
  );
  const foundSubcommands = new Set<MarkedGitSubcommand>();
  const reasons = new Set<string>();
  const hintTargetDirs: string[] = [];
  let hasDynamicTargetDir = false;

  const parsedSegments: Array<ReturnType<typeof parseGitSegment>> = [];
  let sawNonCdBeforeGit = false;
  let gitSegmentCount = 0;
  let hasAnyNestedMarkedGit = false;

  const resolvedVars = new Map<string, string>();
  const markedSubcommandVars = new Map<string, MarkedGitSubcommand>();
  const cdTargetDirs: string[] = [];
  let sawSafeCdBeforeGit = false;
  let sawConditionalAssignBeforeGit = false;
  let canUnwrapCompound = !hasSubshellOrGroup && !hasTrailingBackground;
  let directGitCandidate: Extract<ReturnType<typeof parseGitSegment>, { kind: "git" }> | undefined;

  for (const rawSegment of segments) {
    if (
      rawSegment.separatorBefore === "|" ||
      rawSegment.separatorBefore === "||" ||
      rawSegment.separatorBefore === "&"
    ) {
      canUnwrapCompound = false;
    }
    if (
      (sawSafeCdBeforeGit || sawConditionalAssignBeforeGit) &&
      gitSegmentCount === 0 &&
      rawSegment.separatorBefore !== "&&"
    ) {
      canUnwrapCompound = false;
    }

    for (const nested of rawSegment.nestedScripts) {
      const nestedClassified = classifyShellGitCommand(nested, shellKind);
      if (nestedClassified.kind === "direct") {
        foundSubcommands.add(nestedClassified.subcommand);
        hasAnyNestedMarkedGit = true;
        canUnwrapCompound = false;
        reasons.add("Marked Git command runs inside a nested shell substitution.");
      } else if (nestedClassified.kind === "complex") {
        for (const sub of nestedClassified.subcommands) foundSubcommands.add(sub);
        hasAnyNestedMarkedGit = true;
        canUnwrapCompound = false;
        reasons.add("Marked Git command runs inside a nested shell substitution.");
      }
    }

    const assignment = parseVariableAssignment(rawSegment, shellKind);
    if (assignment.kind === "literal") {
      if (gitSegmentCount === 0) {
        const lowerVal = assignment.value.toLowerCase();
        if (MARKED_GIT_SUBCOMMANDS.has(lowerVal as MarkedGitSubcommand)) {
          markedSubcommandVars.set(assignment.key, lowerVal as MarkedGitSubcommand);
        } else if (canUnwrapCompound && rawSegment.separatorBefore !== "&&" && rawSegment.separatorBefore !== "||") {
          // Unconditional overwrite clears a prior marked-subcommand binding only while the chain is deterministic.
          markedSubcommandVars.delete(assignment.key);
        }
        resolvedVars.set(assignment.key, assignment.value);
        if (rawSegment.separatorBefore === "&&") {
          sawConditionalAssignBeforeGit = true;
        }
      }
      if (!canUnwrapCompound || gitSegmentCount > 0) {
        canUnwrapCompound = false;
      }
      parsedSegments.push({ kind: "other" });
      continue;
    }
    if (assignment.kind === "dynamic") {
      if (assignment.key !== undefined) {
        resolvedVars.delete(assignment.key);
      }
      canUnwrapCompound = false;
      if (gitSegmentCount === 0 && rawSegment.tokens.length > 0) {
        sawNonCdBeforeGit = true;
      }
      parsedSegments.push({ kind: "other" });
      continue;
    }

    const effectiveVars =
      !canUnwrapCompound && markedSubcommandVars.size > 0
        ? new Map([...resolvedVars, ...markedSubcommandVars])
        : resolvedVars;
    const effectiveSegment =
      effectiveVars.size > 0
        ? resolveSegmentWithVars(rawSegment, effectiveVars, shellKind)
        : rawSegment;
    const usedResolvedVars = effectiveSegment !== rawSegment && rawSegment.hasDynamic;
    const allowReadOnlyBypass = canUnwrapCompound || !usedResolvedVars;
    const parsed = parseGitSegment(effectiveSegment, allowReadOnlyBypass);
    parsedSegments.push(parsed);

    if (parsed.kind === "cd") {
      if (gitSegmentCount === 0) {
        if (parsed.dynamic) hasDynamicTargetDir = true;
        else hintTargetDirs.push(parsed.dir);

        if (canUnwrapCompound) {
          const safeCd = isSafeDirectoryChangeSegment(effectiveSegment, shellKind);
          if (safeCd.ok) {
            cdTargetDirs.push(safeCd.dir);
            sawSafeCdBeforeGit = true;
          } else {
            canUnwrapCompound = false;
          }
        }
      } else {
        canUnwrapCompound = false;
      }
    } else if (parsed.kind === "git") {
      gitSegmentCount += 1;
      foundSubcommands.add(parsed.subcommand);
      if (hasUnsafeGitRedirection(effectiveSegment)) {
        canUnwrapCompound = false;
        reasons.add("Command uses output redirection or here-document syntax whose effects cannot be predicted safely.");
      }
      if (gitSegmentCount === 1) {
        directGitCandidate = parsed;
      } else {
        canUnwrapCompound = false;
      }
      if (parsed.hasDynamicExpansion) {
        reasons.add("Command contains dynamic shell variables or substitutions whose values cannot be resolved ahead of time.");
      }
      if (parsed.hasGitEnvOverride) {
        reasons.add("Command overrides Git environment variables that can change the repository, index, or working tree.");
      }
      if (parsed.hasOpaqueWrapper) {
        reasons.add("Command runs Git through a wrapper (such as sudo or env options) whose exact execution context cannot be predicted.");
      }
      if (parsed.hasDynamicTargetDir) {
        hasDynamicTargetDir = true;
      }
      if (gitSegmentCount === 1 && parsed.targetDirs.length > 0 && !parsed.hasDynamicTargetDir) {
        hintTargetDirs.push(...parsed.targetDirs);
      }
    } else {
      const readOnlyAllowed =
        canUnwrapCompound && isAllowlistedReadOnlySegment(effectiveSegment, gitSegmentCount > 0);
      if (!readOnlyAllowed) {
        canUnwrapCompound = false;
        if (gitSegmentCount === 0 && rawSegment.tokens.length > 0) {
          sawNonCdBeforeGit = true;
        }
      }
    }
  }

  if (foundSubcommands.size === 0) {
    return { kind: "none" };
  }

  if (
    canUnwrapCompound &&
    !hasAnyNestedMarkedGit &&
    gitSegmentCount === 1 &&
    directGitCandidate !== undefined
  ) {
    const combinedTargetDirs = [...cdTargetDirs, ...directGitCandidate.targetDirs];
    return {
      kind: "direct",
      subcommand: directGitCandidate.subcommand,
      args: directGitCandidate.args,
      targetDirs: combinedTargetDirs,
      hasDynamicTargetDir: directGitCandidate.hasDynamicTargetDir,
      configOverrides: directGitCandidate.configOverrides,
      hasConfigEnv: directGitCandidate.hasConfigEnv,
      hasGitEnvOverride: directGitCandidate.hasGitEnvOverride,
      hasOpaqueWrapper: directGitCandidate.hasOpaqueWrapper,
      ...(directGitCandidate.explicitGitDir === undefined
        ? {}
        : { explicitGitDir: directGitCandidate.explicitGitDir }),
      ...(directGitCandidate.explicitWorkTree === undefined
        ? {}
        : { explicitWorkTree: directGitCandidate.explicitWorkTree }),
      hasDynamicExpansion: directGitCandidate.hasDynamicExpansion,
    };
  }

  if (segments.length > 1 || hasOperators) {
    reasons.add(
      sawNonCdBeforeGit
        ? "Command chains multiple shell steps; earlier commands may modify the repository or working directory before Git runs."
        : "Command combines multiple shell steps or operators, so exact end-to-end consequences cannot be predicted reliably.",
    );
  }
  if (hasSubshellOrGroup) {
    reasons.add("Command uses shell grouping or subshells.");
  }
  if (reasons.size === 0) {
    reasons.add("Command structure is too complex to predict exact Git consequences.");
  }

  return {
    kind: "complex",
    subcommands: [...foundSubcommands],
    reasons: [...reasons],
    hintTargetDirs,
    hasDynamicTargetDir,
  };
}

interface ParsedPorcelainStatus {
  branchHead: string;
  branchOid: string;
  ahead?: number;
  behind?: number;
  stagedFiles: Array<{ path: string; status: string; origPath?: string }>;
  unstagedFiles: Array<{ path: string; status: string }>;
  dirtySubmodules: string[];
  unmergedFiles: string[];
  untrackedFiles: string[];
  ignoredFiles: string[];
  truncated: boolean;
  trackedFingerprintLines: string[];
  untrackedFingerprintLines: string[];
  ignoredFingerprintLines: string[];
}

function splitLeadingSpaces(input: string, maxSplits: number): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let count = 0; count < maxSplits; count++) {
    const idx = input.indexOf(" ", start);
    if (idx < 0) break;
    parts.push(input.slice(start, idx));
    start = idx + 1;
  }
  parts.push(input.slice(start));
  return parts;
}

function parsePorcelainV2Z(stdout: Buffer, truncated: boolean): ParsedPorcelainStatus {
  let branchHead = "(unknown)";
  let branchOid = "(unknown)";
  let ahead: number | undefined;
  let behind: number | undefined;
  const stagedFiles: Array<{ path: string; status: string; origPath?: string }> = [];
  const unstagedFiles: Array<{ path: string; status: string }> = [];
  const dirtySubmodules: string[] = [];
  const unmergedFiles: string[] = [];
  const untrackedFiles: string[] = [];
  const ignoredFiles: string[] = [];
  const trackedFingerprintLines: string[] = [];
  const untrackedFingerprintLines: string[] = [];
  const ignoredFingerprintLines: string[] = [];

  const parts = stdout.toString("utf8").split("\0");
  if (truncated && parts.length > 0) parts.pop();

  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]!;
    if (entry.length === 0) continue;
    if (entry.startsWith("# branch.oid ")) {
      branchOid = entry.slice("# branch.oid ".length);
      continue;
    }
    if (entry.startsWith("# branch.head ")) {
      branchHead = entry.slice("# branch.head ".length);
      continue;
    }
    if (entry.startsWith("# branch.ab ")) {
      const m = /^\+(\d+) -(\d+)$/u.exec(entry.slice("# branch.ab ".length));
      if (m !== null) {
        ahead = Number.parseInt(m[1]!, 10);
        behind = Number.parseInt(m[2]!, 10);
      }
      continue;
    }
    if (entry.startsWith("1 ")) {
      const fields = splitLeadingSpaces(entry, 8);
      if (fields.length < 9) continue;
      const xy = fields[1]!;
      const sub = fields[2]!;
      const filePath = fields[8]!;
      trackedFingerprintLines.push(entry);
      if (xy[0] !== undefined && xy[0] !== ".") {
        stagedFiles.push({ path: filePath, status: xy[0] });
      }
      if (xy[1] !== undefined && xy[1] !== ".") {
        unstagedFiles.push({ path: filePath, status: xy[1] });
      }
      if (sub.startsWith("S") && sub !== "S...") {
        dirtySubmodules.push(filePath);
      }
      continue;
    }
    if (entry.startsWith("2 ")) {
      const fields = splitLeadingSpaces(entry, 9);
      const origPath = parts[i + 1];
      if (origPath !== undefined) i += 1;
      if (fields.length < 10) continue;
      const xy = fields[1]!;
      const filePath = fields[9]!;
      trackedFingerprintLines.push(`${entry}\0${origPath ?? ""}`);
      if (xy[0] !== undefined && xy[0] !== ".") {
        stagedFiles.push({
          path: filePath,
          status: xy[0],
          ...(origPath === undefined ? {} : { origPath }),
        });
      }
      if (xy[1] !== undefined && xy[1] !== ".") {
        unstagedFiles.push({ path: filePath, status: xy[1] });
      }
      continue;
    }
    if (entry.startsWith("u ")) {
      const fields = splitLeadingSpaces(entry, 10);
      if (fields.length < 11) continue;
      const filePath = fields[10]!;
      trackedFingerprintLines.push(entry);
      unmergedFiles.push(filePath);
      continue;
    }
    if (entry.startsWith("? ")) {
      const filePath = entry.slice(2);
      untrackedFiles.push(filePath);
      untrackedFingerprintLines.push(entry);
      continue;
    }
    if (entry.startsWith("! ")) {
      const filePath = entry.slice(2);
      ignoredFiles.push(filePath);
      ignoredFingerprintLines.push(entry);
      continue;
    }
  }

  return {
    branchHead,
    branchOid,
    ...(ahead === undefined ? {} : { ahead }),
    ...(behind === undefined ? {} : { behind }),
    stagedFiles,
    unstagedFiles,
    dirtySubmodules,
    unmergedFiles,
    untrackedFiles,
    ignoredFiles,
    truncated,
    trackedFingerprintLines,
    untrackedFingerprintLines,
    ignoredFingerprintLines,
  };
}

export interface ProbeRefSpec {
  rev: string;
  kind: "commit" | "tree" | "local-branch" | "dwim-remote";
}

export interface ProbeSpec {
  targetDir: string;
  rawTargetDirs?: string[];
  includeUntrackedInFingerprint: boolean;
  includeIgnoredInFingerprint: boolean;
  recurseSubmodules?: "on" | "off" | "inherit";
  cleanDryRunArgs?: string[];
  safeConfigOverrides?: Array<{ key: string; value: string }>;
  refSpecs?: ProbeRefSpec[];
  ignoredCollisionTargetRev?: string;
  restoreWorktree?: {
    source?: string;
    pathspecs: string[];
    useWorkspaceScope?: boolean;
  };
  skipRepoProbe?: boolean;
}

interface RepoStateSnapshot {
  repoRoot?: string;
  gitDir?: string;
  notAGitRepo?: boolean;
  workspaceSubdirScoped: boolean;
  scopePaths?: string[];
  status?: ParsedPorcelainStatus;
  inProgressOps: string[];
  filterOverrides: Array<readonly [string, string]>;
  filtersDisabledError?: string;
  effectiveRecurseSubmodules: boolean;
  cleanDryRun?: {
    exitCode: number | null;
    items: string[];
    skippedRepos: string[];
    unrecognizedLines: string[];
    stderr: string;
    truncated: boolean;
    contentFingerprintTruncated: boolean;
    rawHash: string;
  };
  collidingIgnored?: {
    paths: string[];
    truncated: boolean;
    error?: string;
  };
  collidingUntrackedFingerprintTruncated?: boolean;
  restoreUntrackedTargets?: string[];
  restoreTargetsFingerprintTruncated?: boolean;
  restoreTargetsProbeError?: string;
  submoduleProbeError?: string;
  fingerprint: string;
  probeError?: string;
}

function sha256(parts: readonly (string | Buffer)[]): string {
  const hash = NodeCrypto.createHash("sha256");
  for (const part of parts) {
    hash.update(part);
    hash.update("\0");
  }
  return hash.digest("hex");
}

function normalizeGitRelPath(p: string): string {
  const normalized = process.platform === "win32" ? p.replace(/\\/gu, "/") : p;
  return normalized.replace(/\/+$/u, "");
}

function literalGitPathspecs(paths: readonly string[]): string[] {
  return paths.map((p) => `:(literal)${p}`);
}

function formatBoundedList(items: readonly string[], limit = MAX_PREVIEW_ITEMS): string[] {
  const shown = items.slice(0, limit).map((item) => `  - ${item}`);
  if (items.length > limit) {
    shown.push(`  - ... and ${items.length - limit} more`);
  }
  return shown;
}

function resolveTargetDir(
  workspace: Workspace,
  targetDirs: readonly string[],
): { dir: string; outsideWorkspace: boolean } {
  const tryRealpath = (p: string): string => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return p;
    }
  };
  let current = tryRealpath(workspace.cwd);
  for (const rawDir of targetDirs) {
    if (rawDir.length === 0) continue;
    let remainder = rawDir;
    if (path.isAbsolute(rawDir)) {
      const parsedRoot = path.parse(rawDir).root;
      current = tryRealpath(parsedRoot);
      remainder = rawDir.slice(parsedRoot.length);
    }
    const segments = remainder.split(process.platform === "win32" ? /[\\/]+/u : /\/+/u);
    for (const seg of segments) {
      if (seg.length === 0 || seg === ".") continue;
      if (seg === "..") {
        current = tryRealpath(current);
        current = path.dirname(current);
      } else {
        current = path.join(current, seg);
        current = tryRealpath(current);
      }
    }
  }
  const outsideWorkspace = !workspace.allowOutsideRoots && !workspace.contains(current);
  return { dir: current, outsideWorkspace };
}

function checkPathspecsWithinWorkspace(
  workspace: Workspace,
  targetDir: string,
  pathspecs: readonly string[],
): boolean {
  if (workspace.allowOutsideRoots) return true;
  for (const raw of pathspecs) {
    // Magic pathspecs like :(top) or :(glob) can target arbitrary paths in the repo.
    if (raw.startsWith(":(") || raw.startsWith(":/")) return false;
    const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(targetDir, raw);
    let canonical = candidate;
    try {
      canonical = fs.realpathSync.native(candidate);
    } catch {
      // Keep lexical resolution if path does not exist.
    }
    if (!workspace.contains(canonical)) return false;
  }
  return true;
}

function partitionConfigOverrides(
  overrides: ReadonlyArray<{ key: string; value: string; raw: string; dynamic: boolean }>,
  hasConfigEnv: boolean,
  workspace: Workspace,
  targetDir: string,
): { safeOverrides: Array<{ key: string; value: string }>; uncertainties: string[] } {
  const safeOverrides: Array<{ key: string; value: string }> = [];
  const uncertainties: string[] = [];
  if (hasConfigEnv) {
    uncertainties.push("Command uses --config-env, which is not applied during read-only preview.");
  }
  for (const entry of overrides) {
    const keyLower = entry.key.toLowerCase();
    if (entry.dynamic) {
      uncertainties.push(`Git configuration override "${entry.key}" uses dynamic shell expansion.`);
      continue;
    }
    const isSafeKey =
      SAFE_READONLY_GIT_CONFIG_KEYS.has(keyLower) ||
      keyLower.startsWith("advice.") ||
      keyLower.startsWith("color.");
    if (!isSafeKey) {
      uncertainties.push(
        `Git configuration override "${entry.key}" is not applied during read-only preview and may change command behavior.`,
      );
      continue;
    }
    if (keyLower === "core.excludesfile") {
      if (entry.value.startsWith("~")) {
        if (!workspace.allowOutsideRoots) {
          uncertainties.push(
            'Git configuration override "core.excludesFile" points outside the workspace roots and was not applied during preview.',
          );
          continue;
        }
      } else if (entry.value.trim().length > 0 && !workspace.allowOutsideRoots) {
        const resolved = path.isAbsolute(entry.value)
          ? path.resolve(entry.value)
          : path.resolve(targetDir, entry.value);
        let canonical = resolved;
        try {
          canonical = fs.realpathSync.native(resolved);
        } catch {
          // Keep lexical path.
        }
        if (!workspace.contains(canonical)) {
          uncertainties.push(
            'Git configuration override "core.excludesFile" points outside the workspace roots and was not applied during preview.',
          );
          continue;
        }
      }
    }
    safeOverrides.push({ key: entry.key, value: entry.value });
  }
  return { safeOverrides, uncertainties };
}

function safeConfigCliArgs(overrides?: ReadonlyArray<{ key: string; value: string }>): string[] {
  if (overrides === undefined || overrides.length === 0) return [];
  const out: string[] = [];
  for (const entry of overrides) {
    out.push("-c", `${entry.key}=${entry.value}`);
  }
  return out;
}

async function resolveGitRevisionOid(
  repoRoot: string,
  rev: string,
  kind: "commit" | "tree",
  signal: AbortSignal,
  timeoutMs: number,
): Promise<string | undefined> {
  const res = await runPreviewGit(
    ["rev-parse", "--verify", "--quiet", `${rev}^{${kind}}`],
    repoRoot,
    signal,
    { timeoutMs, maxStdoutBytes: 1024 },
  );
  if (res.exitCode !== 0) return undefined;
  const oid = res.stdout.toString("utf8").trim();
  return oid.length > 0 ? oid : undefined;
}

async function localBranchExists(
  repoRoot: string,
  branch: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<boolean> {
  const res = await runPreviewGit(
    ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
    repoRoot,
    signal,
    { timeoutMs, maxStdoutBytes: 1024 },
  );
  return res.exitCode === 0;
}

async function resolveDwimRemoteBranchOid(
  repoRoot: string,
  name: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<{ remoteRef: string; oid: string } | undefined> {
  const res = await runPreviewGit(
    ["for-each-ref", "--format=%(refname) %(objectname)", `refs/remotes/*/${name}`],
    repoRoot,
    signal,
    { timeoutMs, maxStdoutBytes: 16 * 1024 },
  );
  if (res.exitCode !== 0) return undefined;
  const lines = res.stdout
    .toString("utf8")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length !== 1) return undefined;
  const [remoteRef, oid] = lines[0]!.split(" ");
  if (remoteRef === undefined || oid === undefined) return undefined;
  return { remoteRef, oid };
}

async function isCommitContainedInAnyBranch(
  repoRoot: string,
  oid: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<boolean> {
  const res = await runPreviewGit(
    ["branch", "--contains", oid],
    repoRoot,
    signal,
    { timeoutMs, maxStdoutBytes: 16 * 1024 },
  );
  if (res.exitCode !== 0) return false;
  return res.stdout
    .toString("utf8")
    .split(/\r?\n/u)
    .some((line) => {
      const trimmed = line.replace(/^\*?\s+/u, "").trim();
      return trimmed.length > 0 && !trimmed.startsWith("(");
    });
}

async function probeRefSpecFingerprints(
  repoRoot: string,
  refSpecs: readonly ProbeRefSpec[] | undefined,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<string[]> {
  if (refSpecs === undefined || refSpecs.length === 0) return [];
  const results: string[] = [];
  for (const spec of refSpecs) {
    let resolved: string | undefined;
    if (spec.kind === "commit" || spec.kind === "tree") {
      resolved = await resolveGitRevisionOid(repoRoot, spec.rev, spec.kind, signal, timeoutMs);
    } else if (spec.kind === "local-branch") {
      resolved = await resolveGitRevisionOid(repoRoot, `refs/heads/${spec.rev}`, "commit", signal, timeoutMs);
    } else if (spec.kind === "dwim-remote") {
      const dwim = await resolveDwimRemoteBranchOid(repoRoot, spec.rev, signal, timeoutMs);
      resolved = dwim === undefined ? undefined : `${dwim.remoteRef}:${dwim.oid}`;
    }
    results.push(`${spec.kind}:${spec.rev}=${resolved ?? "missing"}`);
  }
  return results;
}

async function diffChangedPaths(
  repoRoot: string,
  fromRev: string,
  toRev: string,
  scopePaths: readonly string[] | undefined,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<{ paths: string[]; truncated: boolean; error?: string }> {
  try {
    const args = ["-c", "core.quotepath=false", "-c", "diff.relative=false", "diff", "--no-relative", "--name-only", "-z", fromRev, toRev];
    if (scopePaths !== undefined) {
      if (scopePaths.length === 0) return { paths: [], truncated: false };
      args.push("--", ...literalGitPathspecs(scopePaths));
    }
    const res = await runPreviewGit(args, repoRoot, signal, {
      timeoutMs,
      maxStdoutBytes: MAX_PROBE_STDOUT_BYTES,
    });
    if (res.exitCode !== 0) {
      return { paths: [], truncated: false, error: res.stderr || "git diff --name-only failed." };
    }
    const raw = res.stdout.toString("utf8").split("\0");
    if (res.stdoutTruncated && raw.length > 0) raw.pop();
    return {
      paths: raw.filter((entry) => entry.length > 0).map(normalizeGitRelPath),
      truncated: res.stdoutTruncated,
    };
  } catch (error) {
    throwIfAborted(signal);
    return { paths: [], truncated: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function pathAncestors(relPath: string): string[] {
  const parts = relPath.split("/");
  const ancestors: string[] = [];
  for (let i = 1; i < parts.length; i++) {
    ancestors.push(parts.slice(0, i).join("/"));
  }
  return ancestors;
}

function buildTargetPathCollisionIndex(targetPaths: readonly string[]): {
  exact: Set<string>;
  ancestors: Set<string>;
} {
  const exact = new Set<string>();
  const ancestors = new Set<string>();
  for (const raw of targetPaths) {
    const norm = normalizeGitRelPath(raw);
    if (norm.length === 0) continue;
    exact.add(norm);
    for (const anc of pathAncestors(norm)) {
      ancestors.add(anc);
    }
  }
  return { exact, ancestors };
}

function pathCollidesWithTargetIndex(
  candidate: string,
  index: { exact: Set<string>; ancestors: Set<string> },
): boolean {
  const norm = normalizeGitRelPath(candidate);
  if (norm.length === 0) return false;
  if (index.exact.has(norm) || index.ancestors.has(norm)) return true;
  for (const anc of pathAncestors(norm)) {
    if (index.exact.has(anc)) return true;
  }
  return false;
}

function fingerprintFileOrDirBounded(
  baseDir: string,
  relItems: readonly string[],
  maxEntries = 5000,
  maxTotalReadBytes = 4 * 1024 * 1024,
  maxDepth = 32,
): { parts: string[]; truncated: boolean } {
  const out: string[] = [];
  let remainingBytes = maxTotalReadBytes;
  let inspected = 0;
  let truncated = false;

  const visit = (absPath: string, label: string, depth: number): void => {
    if (inspected >= maxEntries) {
      truncated = true;
      return;
    }
    inspected += 1;
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(absPath);
    } catch {
      out.push(`${label}:missing`);
      return;
    }
    if (stat.isSymbolicLink()) {
      let target = "";
      try {
        target = fs.readlinkSync(absPath);
      } catch {
        // Ignore unreadable link target.
      }
      out.push(`${label}:link:${target}`);
      return;
    }
    if (stat.isFile()) {
      let contentHash = "";
      if (remainingBytes > 0) {
        try {
          const perFileBudget = Math.min(64 * 1024, remainingBytes);
          const fd = fs.openSync(absPath, "r");
          try {
            if (stat.size <= perFileBudget) {
              const buf = Buffer.allocUnsafe(stat.size);
              const bytesRead = fs.readSync(fd, buf, 0, stat.size, 0);
              remainingBytes -= bytesRead;
              contentHash = sha256([buf.subarray(0, bytesRead)]);
            } else {
              truncated = true;
              const headLen = Math.floor(perFileBudget / 2);
              const tailLen = perFileBudget - headLen;
              const headBuf = Buffer.allocUnsafe(headLen);
              const tailBuf = Buffer.allocUnsafe(tailLen);
              const headRead = fs.readSync(fd, headBuf, 0, headLen, 0);
              const tailRead = fs.readSync(fd, tailBuf, 0, tailLen, Math.max(0, stat.size - tailLen));
              remainingBytes -= headRead + tailRead;
              contentHash = sha256([headBuf.subarray(0, headRead), tailBuf.subarray(0, tailRead)]);
            }
          } finally {
            fs.closeSync(fd);
          }
        } catch {
          contentHash = "unreadable";
          truncated = true;
        }
      } else if (stat.size > 0) {
        truncated = true;
      }
      out.push(`${label}:file:${stat.size}:${Math.trunc(stat.mtimeMs)}:${Math.trunc(stat.ctimeMs)}:${contentHash}`);
      return;
    }
    if (stat.isDirectory()) {
      out.push(`${label}:dir:${Math.trunc(stat.mtimeMs)}`);
      let entries: string[] = [];
      try {
        entries = fs.readdirSync(absPath).sort();
      } catch {
        out.push(`${label}:dir-unreadable`);
        truncated = true;
        return;
      }
      if (depth >= maxDepth) {
        if (entries.length > 0) {
          out.push(`${label}:depth-truncated`);
          truncated = true;
        }
        return;
      }
      for (const name of entries) {
        if (inspected >= maxEntries) {
          out.push(`${label}:truncated`);
          truncated = true;
          break;
        }
        visit(path.join(absPath, name), `${label}/${name}`, depth + 1);
      }
    }
  };

  for (const item of relItems) {
    if (inspected >= maxEntries) {
      out.push("entries:truncated");
      truncated = true;
      break;
    }
    const cleanRel = normalizeGitRelPath(item);
    let stoppedAtAncestor = false;
    for (const anc of pathAncestors(cleanRel)) {
      try {
        const ancStat = fs.lstatSync(path.join(baseDir, ...anc.split("/")));
        if (ancStat.isSymbolicLink()) {
          visit(path.join(baseDir, ...anc.split("/")), anc, 0);
          stoppedAtAncestor = true;
          break;
        }
      } catch {
        break;
      }
    }
    if (!stoppedAtAncestor) {
      visit(path.join(baseDir, ...cleanRel.split("/")), cleanRel, 0);
    }
  }
  return { parts: out, truncated };
}

async function probeCollidingIgnoredFiles(
  repoRoot: string,
  targetRev: string,
  untrackedFiles: readonly string[],
  scopePaths: readonly string[] | undefined,
  safeOverrides: ReadonlyArray<{ key: string; value: string }> | undefined,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<{
  paths: string[];
  fingerprintParts: string[];
  truncated: boolean;
  untrackedFingerprintTruncated: boolean;
  error?: string;
}> {
  const targetOid = await resolveGitRevisionOid(repoRoot, targetRev, "commit", signal, timeoutMs);
  if (targetOid === undefined) {
    return {
      paths: [],
      fingerprintParts: [`ignored-target:${targetRev}=missing`],
      truncated: false,
      untrackedFingerprintTruncated: false,
    };
  }
  const diffPaths = await diffChangedPaths(repoRoot, "HEAD", targetOid, scopePaths, signal, timeoutMs);
  if (diffPaths.error !== undefined) {
    return {
      paths: [],
      fingerprintParts: [`ignored-diff-err:${diffPaths.error}`],
      truncated: diffPaths.truncated,
      untrackedFingerprintTruncated: false,
      error: diffPaths.error,
    };
  }
  if (diffPaths.paths.length === 0 && !diffPaths.truncated) {
    return {
      paths: [],
      fingerprintParts: [`ignored-collisions:${targetOid}:none`],
      truncated: false,
      untrackedFingerprintTruncated: false,
    };
  }

  const targetIndex = buildTargetPathCollisionIndex(diffPaths.paths);
  const collidingUntracked = untrackedFiles
    .map(normalizeGitRelPath)
    .filter((entry) => pathCollidesWithTargetIndex(entry, targetIndex));
  const untrackedContentFp = fingerprintFileOrDirBounded(repoRoot, collidingUntracked);

  const lsArgs = [
    "-c",
    "core.quotepath=false",
    ...safeConfigCliArgs(safeOverrides),
    "ls-files",
    "--others",
    "--ignored",
    "--exclude-standard",
    "-z",
  ];
  if (scopePaths !== undefined) {
    if (scopePaths.length === 0) {
      return {
        paths: [],
        fingerprintParts: [`ignored-collisions:${targetOid}:empty-scope`, ...untrackedContentFp.parts],
        truncated: false,
        untrackedFingerprintTruncated: untrackedContentFp.truncated,
      };
    }
    lsArgs.push("--", ...literalGitPathspecs(scopePaths));
  }
  const lsRes = await runPreviewGit(lsArgs, repoRoot, signal, {
    timeoutMs,
    maxStdoutBytes: MAX_PROBE_STDOUT_BYTES,
  });
  if (lsRes.exitCode !== 0) {
    return {
      paths: [],
      fingerprintParts: [`ignored-ls-err:${lsRes.stderr}`, ...untrackedContentFp.parts],
      truncated: diffPaths.truncated || lsRes.stdoutTruncated,
      untrackedFingerprintTruncated: untrackedContentFp.truncated,
      error: lsRes.stderr || "git ls-files --ignored failed.",
    };
  }
  const rawIgnored = lsRes.stdout.toString("utf8").split("\0");
  if (lsRes.stdoutTruncated && rawIgnored.length > 0) rawIgnored.pop();
  const colliding: string[] = [];
  for (const entry of rawIgnored) {
    if (entry.length === 0) continue;
    const norm = normalizeGitRelPath(entry);
    if (!pathCollidesWithTargetIndex(norm, targetIndex)) continue;
    colliding.push(norm);
  }
  const ignoredContentFp = fingerprintFileOrDirBounded(repoRoot, colliding);
  const fp: string[] = [
    `ignored-collisions:${targetOid}`,
    String(diffPaths.truncated || lsRes.stdoutTruncated || ignoredContentFp.truncated),
    ...ignoredContentFp.parts,
    "untracked-collisions",
    String(untrackedContentFp.truncated),
    ...untrackedContentFp.parts,
  ];
  return {
    paths: colliding,
    fingerprintParts: fp,
    truncated: diffPaths.truncated || lsRes.stdoutTruncated || ignoredContentFp.truncated,
    untrackedFingerprintTruncated: untrackedContentFp.truncated,
  };
}

type SubmoduleTargetResolution =
  | { kind: "gitlink"; oid: string }
  | { kind: "absent" }
  | { kind: "non-gitlink"; mode: string }
  | { kind: "error"; error: string };

async function resolveGitlinkTargets(
  parentDir: string,
  parentRev: string,
  relPaths: readonly string[],
  signal: AbortSignal,
  timeoutMs: number,
): Promise<Map<string, SubmoduleTargetResolution>> {
  const result = new Map<string, SubmoduleTargetResolution>();
  if (relPaths.length === 0) return result;
  try {
    const res = await runPreviewGit(
      [
        "-c",
        "core.quotepath=false",
        "ls-tree",
        "-z",
        parentRev,
        "--",
        ...literalGitPathspecs(relPaths),
      ],
      parentDir,
      signal,
      { timeoutMs, maxStdoutBytes: MAX_PROBE_STDOUT_BYTES },
    );
    if (res.exitCode !== 0) {
      const err = res.stderr || `git ls-tree exited with code ${res.exitCode}.`;
      for (const rel of relPaths) {
        result.set(rel, { kind: "error", error: err });
      }
      return result;
    }
    const entries = res.stdout.toString("utf8").split("\0");
    if (res.stdoutTruncated && entries.length > 0) entries.pop();
    for (const entry of entries) {
      if (entry.length === 0) continue;
      const match = /^([0-7]+)\s+(\S+)\s+([0-9a-f]+)\t(.+)$/u.exec(entry);
      if (match === null) continue;
      const mode = match[1]!;
      const type = match[2]!;
      const oid = match[3]!;
      const norm = normalizeGitRelPath(match[4]!);
      if (mode === "160000" && type === "commit") {
        result.set(norm, { kind: "gitlink", oid });
      } else {
        result.set(norm, { kind: "non-gitlink", mode });
      }
    }
    for (const rel of relPaths) {
      if (!result.has(rel)) {
        result.set(
          rel,
          res.stdoutTruncated
            ? { kind: "error", error: "git ls-tree output was truncated." }
            : { kind: "absent" },
        );
      }
    }
    return result;
  } catch (error) {
    throwIfAborted(signal);
    const err = error instanceof Error ? error.message : String(error);
    for (const rel of relPaths) {
      result.set(rel, { kind: "error", error: err });
    }
    return result;
  }
}

async function probeWorktreeRestoreCollisions(
  repoRoot: string,
  candidateCwd: string,
  source: string | undefined,
  candidatePathspecs: readonly string[],
  filterEnv: NodeJS.ProcessEnv,
  signal: AbortSignal,
  timeoutMs: number,
  displayPrefix = "",
): Promise<{
  matchedLocal: string[];
  truncated: boolean;
  error?: string;
  fingerprintParts: string[];
}> {
  const candidateArgs = [
    "-c",
    "core.quotepath=false",
    "-c",
    "diff.relative=false",
    "-c",
    "diff.submodule=short",
    "diff",
    "--no-relative",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--submodule=short",
    "--ignore-submodules=dirty",
    "--name-only",
    "--diff-filter=D",
    "-z",
    ...(source === undefined ? [] : [source]),
    "--",
    ...candidatePathspecs,
  ];
  try {
    const candidateRes = await runPreviewGit(candidateArgs, candidateCwd, signal, {
      timeoutMs,
      maxStdoutBytes: MAX_PROBE_STDOUT_BYTES,
      extraEnv: filterEnv,
    });
    if (candidateRes.exitCode !== 0) {
      const error = candidateRes.stderr || `git diff exited with code ${candidateRes.exitCode}.`;
      return {
        matchedLocal: [],
        truncated: false,
        error,
        fingerprintParts: [`restore-source-list-err:${displayPrefix}:${candidateRes.exitCode}:${error}`],
      };
    }
    const rawCandidates = candidateRes.stdout.toString("utf8").split("\0");
    if (candidateRes.stdoutTruncated && rawCandidates.length > 0) rawCandidates.pop();
    let truncated = candidateRes.stdoutTruncated;
    const matchedLocalSet = new Set<string>();
    for (const entry of rawCandidates) {
      if (entry.length === 0) continue;
      const norm = normalizeGitRelPath(entry);
      // Check ancestors FIRST so an intermediate symlink (which might point outside
      // the workspace) is detected as the collision itself and never traversed.
      let blockedByAncestor = false;
      for (const anc of pathAncestors(norm)) {
        try {
          const ancStat = fs.lstatSync(path.join(repoRoot, ...anc.split("/")));
          if (ancStat.isSymbolicLink() || !ancStat.isDirectory()) {
            matchedLocalSet.add(anc);
            blockedByAncestor = true;
            break;
          }
        } catch {
          // Ancestor does not exist on disk, so neither can any descendant.
          blockedByAncestor = true;
          break;
        }
      }
      if (blockedByAncestor) continue;
      const absPath = path.join(repoRoot, ...norm.split("/"));
      try {
        fs.lstatSync(absPath);
        matchedLocalSet.add(norm);
      } catch {
        // Path does not exist on disk.
      }
    }
    const matchedLocal = [...matchedLocalSet];
    const displayMatches = displayPrefix.length > 0 ? matchedLocal.map((p) => `${displayPrefix}${p}`) : matchedLocal;
    if (matchedLocal.length > 0) {
      const localFp = fingerprintFileOrDirBounded(repoRoot, matchedLocal);
      if (localFp.truncated) {
        truncated = true;
      }
      return {
        matchedLocal: displayMatches,
        truncated,
        fingerprintParts: [
          `restore-untracked-targets:${displayPrefix}`,
          String(truncated),
          ...localFp.parts,
        ],
      };
    }
    return {
      matchedLocal: [],
      truncated,
      fingerprintParts: [`restore-untracked-targets:${displayPrefix}:none`, String(truncated)],
    };
  } catch (error) {
    throwIfAborted(signal);
    const message = error instanceof Error ? error.message : String(error);
    return {
      matchedLocal: [],
      truncated: false,
      error: message,
      fingerprintParts: [`restore-source-list-err:${displayPrefix}:${message}`],
    };
  }
}

async function probeGitRepoState(
  spec: ProbeSpec,
  workspace: Workspace,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<RepoStateSnapshot> {
  const probeTimeout = Math.min(Math.max(1000, timeoutMs), MAX_PROBE_TIMEOUT_MS);
  const resolvedTarget =
    spec.rawTargetDirs !== undefined
      ? resolveTargetDir(workspace, spec.rawTargetDirs)
      : { dir: spec.targetDir, outsideWorkspace: !workspace.allowOutsideRoots && !workspace.contains(spec.targetDir) };
  const effectiveTargetDir = resolvedTarget.dir;
  if (spec.skipRepoProbe || resolvedTarget.outsideWorkspace) {
    return {
      workspaceSubdirScoped: false,
      inProgressOps: [],
      filterOverrides: [],
      effectiveRecurseSubmodules: false,
      fingerprint: sha256(["skip-repo-probe", effectiveTargetDir, String(resolvedTarget.outsideWorkspace)]),
    };
  }

  const repoInfo = await resolvePreviewGitRepoInfo(effectiveTargetDir, signal, probeTimeout);
  if (repoInfo.kind === "not-repo") {
    return {
      notAGitRepo: true,
      workspaceSubdirScoped: false,
      inProgressOps: [],
      filterOverrides: [],
      effectiveRecurseSubmodules: false,
      fingerprint: sha256(["not-repo", effectiveTargetDir]),
    };
  }
  if (repoInfo.kind === "error") {
    return {
      workspaceSubdirScoped: false,
      inProgressOps: [],
      filterOverrides: [],
      effectiveRecurseSubmodules: false,
      fingerprint: sha256(["repo-error", effectiveTargetDir, repoInfo.error]),
      probeError: repoInfo.error,
    };
  }
  const { repoRoot, gitDir } = repoInfo;

  const scopePaths = workspaceScopePathsForRepo(workspace, repoRoot);
  const workspaceSubdirScoped = scopePaths !== undefined;

  let filterOverrides: Array<readonly [string, string]> = [];
  try {
    filterOverrides = await disableGitFilterOverrides(repoRoot, signal, probeTimeout);
  } catch (error) {
    throwIfAborted(signal);
    const message = error instanceof Error ? error.message : String(error);
    // Stop immediately without running status/diff/clean so configured Git filters cannot execute before approval.
    return {
      repoRoot,
      gitDir,
      workspaceSubdirScoped,
      ...(scopePaths === undefined ? {} : { scopePaths }),
      inProgressOps: detectGitInProgressOperations(gitDir),
      filterOverrides: [],
      filtersDisabledError: message,
      effectiveRecurseSubmodules: false,
      fingerprint: sha256(["filter-disable-error", effectiveTargetDir, repoRoot, gitDir, message]),
    };
  }

  const filterEnv = gitConfigEnv(filterOverrides, buildChildEnv(process.env));
  const safeCfgArgs = safeConfigCliArgs(spec.safeConfigOverrides);

  const statusArgs = [
    "-c",
    "core.quotepath=false",
    "-c",
    "color.ui=never",
    "-c",
    "color.status=never",
    "-c",
    "status.submoduleSummary=false",
    ...safeCfgArgs,
    "status",
    "--porcelain=v2",
    "--branch",
    "--ignore-submodules=dirty",
    "-z",
    "--untracked-files=all",
  ];
  if (spec.includeIgnoredInFingerprint) {
    statusArgs.push("--ignored=matching");
  }
  if (scopePaths !== undefined) {
    if (scopePaths.length > 0) {
      statusArgs.push("--", ...literalGitPathspecs(scopePaths));
    } else {
      // No workspace root lies inside this repo; still get branch header safely without listing outside files.
      statusArgs.push("--", ":!");
    }
  }

  let status: ParsedPorcelainStatus | undefined;
  let statusError: string | undefined;
  try {
    const res = await runPreviewGit(statusArgs, repoRoot, signal, {
      timeoutMs: probeTimeout,
      maxStdoutBytes: MAX_PROBE_STDOUT_BYTES,
      extraEnv: filterEnv,
    });
    if (res.exitCode !== 0) {
      statusError = res.stderr || "git status failed.";
    } else {
      status = parsePorcelainV2Z(res.stdout, res.stdoutTruncated);
    }
  } catch (error) {
    throwIfAborted(signal);
    statusError = error instanceof Error ? error.message : String(error);
  }

  const inProgressOps = detectGitInProgressOperations(gitDir);

  let worktreeDiffHash = "";
  let stagedDiffHash = "";
  // Always keep parent diffs from implicitly entering submodules before submodule filters are disabled.
  const submoduleDiffFlag = "--ignore-submodules=dirty";
  const diffScopeTail =
    scopePaths !== undefined && scopePaths.length > 0
      ? ["--", ...literalGitPathspecs(scopePaths)]
      : ["--"];

  if (status !== undefined && (scopePaths === undefined || scopePaths.length > 0)) {
    if (
      status.unstagedFiles.length > 0 ||
      status.unmergedFiles.length > 0 ||
      (spec.recurseSubmodules && status.dirtySubmodules.length > 0)
    ) {
      try {
        const diffRes = await runPreviewGit(
          [
            "-c",
            "core.quotepath=false",
            ...safeCfgArgs,
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--submodule=short",
            submoduleDiffFlag,
            ...diffScopeTail,
          ],
          repoRoot,
          signal,
          { timeoutMs: probeTimeout, maxStdoutBytes: MAX_PROBE_STDOUT_BYTES, extraEnv: filterEnv },
        );
        worktreeDiffHash = sha256([String(diffRes.exitCode), String(diffRes.stdoutTruncated), diffRes.stdout]);
      } catch (error) {
        throwIfAborted(signal);
        worktreeDiffHash = `err:${error instanceof Error ? error.message : String(error)}`;
      }
    }
    if (status.stagedFiles.length > 0) {
      try {
        const stagedRes = await runPreviewGit(
          [
            "-c",
            "core.quotepath=false",
            ...safeCfgArgs,
            "diff",
            "--cached",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--submodule=short",
            submoduleDiffFlag,
            ...diffScopeTail,
          ],
          repoRoot,
          signal,
          { timeoutMs: probeTimeout, maxStdoutBytes: MAX_PROBE_STDOUT_BYTES, extraEnv: filterEnv },
        );
        stagedDiffHash = sha256([String(stagedRes.exitCode), String(stagedRes.stdoutTruncated), stagedRes.stdout]);
      } catch (error) {
        throwIfAborted(signal);
        stagedDiffHash = `err:${error instanceof Error ? error.message : String(error)}`;
      }
    }
  }

  let cleanDryRun: RepoStateSnapshot["cleanDryRun"];
  if (spec.cleanDryRunArgs !== undefined) {
    try {
      const cleanRes = await runPreviewGit(
        [...safeCfgArgs, ...spec.cleanDryRunArgs],
        effectiveTargetDir,
        signal,
        {
          timeoutMs: probeTimeout,
          maxStdoutBytes: MAX_PROBE_STDOUT_BYTES,
        },
      );
      const text = cleanRes.stdout.toString("utf8");
      const items: string[] = [];
      const skippedRepos: string[] = [];
      const unrecognizedLines: string[] = [];
      for (const rawLine of text.split(/\r?\n/u)) {
        const line = rawLine.trim();
        if (line.length === 0) continue;
        if (rawLine.startsWith("Would remove ")) {
          items.push(unquoteGitPath(rawLine.slice("Would remove ".length)));
        } else if (rawLine.startsWith("Would skip repository ")) {
          skippedRepos.push(unquoteGitPath(rawLine.slice("Would skip repository ".length)));
        } else {
          unrecognizedLines.push(rawLine);
        }
      }
      const itemContentFp = fingerprintFileOrDirBounded(effectiveTargetDir, items);
      cleanDryRun = {
        exitCode: cleanRes.exitCode,
        items,
        skippedRepos,
        unrecognizedLines,
        stderr: cleanRes.stderr,
        truncated: cleanRes.stdoutTruncated,
        contentFingerprintTruncated: itemContentFp.truncated,
        rawHash: sha256([
          String(cleanRes.exitCode),
          String(cleanRes.stdoutTruncated),
          cleanRes.stdout,
          cleanRes.stderr,
          String(itemContentFp.truncated),
          ...itemContentFp.parts,
        ]),
      };
    } catch (error) {
      throwIfAborted(signal);
      const message = error instanceof Error ? error.message : String(error);
      cleanDryRun = {
        exitCode: null,
        items: [],
        skippedRepos: [],
        unrecognizedLines: [],
        stderr: message,
        truncated: false,
        contentFingerprintTruncated: false,
        rawHash: sha256(["clean-err", message]),
      };
    }
  }

  // Resolve effective submodule recursion: explicit flag wins, otherwise honor Git's submodule.recurse setting.
  let effectiveRecurseSubmodules = spec.recurseSubmodules === "on";
  let submoduleProbeError: string | undefined;
  if (spec.recurseSubmodules === "inherit") {
    try {
      const cfgRes = await runPreviewGit(
        [...safeCfgArgs, "config", "--type=bool", "--get", "submodule.recurse"],
        repoRoot,
        signal,
        { timeoutMs: probeTimeout, maxStdoutBytes: 256 },
      );
      if (cfgRes.exitCode === 0) {
        effectiveRecurseSubmodules = cfgRes.stdout.toString("utf8").trim() === "true";
      } else if (cfgRes.exitCode !== 1) {
        submoduleProbeError =
          cfgRes.stderr || `Could not read submodule.recurse configuration (exit code ${cfgRes.exitCode}).`;
      }
    } catch (error) {
      throwIfAborted(signal);
      submoduleProbeError = `Could not read submodule.recurse configuration: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  // When submodule recursion is active (via flag or submodule.recurse=true), explicitly discover
  // gitlink entries from each repo's index (without touching submodule working trees), disable
  // each submodule's own filters first, and inspect recursively up to bounded depth and count.
  const MAX_SUBMODULE_DEPTH = 4;
  const MAX_INSPECTED_SUBMODULES = 20;
  const dirtySubmoduleFingerprints: string[] = [];
  const subRestoreUntrackedTargets: string[] = [];
  let subRestoreTargetsTruncated = false;
  let subRestoreProbeError: string | undefined;
  const subRestoreTargetsFp: string[] = [];

  if (effectiveRecurseSubmodules && status !== undefined && (scopePaths === undefined || scopePaths.length > 0)) {
    const discoverGitlinks = async (
      parentDir: string,
      applyWorkspaceScope: boolean,
      customPathspecs?: readonly string[],
      customCwd?: string,
    ): Promise<{ entries: Array<{ relPath: string; indexOid: string }>; error?: string }> => {
      const gitlinkArgs = [
        "-c",
        "core.quotepath=false",
        "ls-files",
        "--full-name",
        "--stage",
        "-z",
        ...(customPathspecs !== undefined
          ? ["--", ...customPathspecs]
          : applyWorkspaceScope && scopePaths !== undefined && scopePaths.length > 0
            ? ["--", ...literalGitPathspecs(scopePaths)]
            : []),
      ];
      try {
        const stageRes = await runPreviewGit(gitlinkArgs, customCwd ?? parentDir, signal, {
          timeoutMs: probeTimeout,
          maxStdoutBytes: MAX_PROBE_STDOUT_BYTES,
        });
        if (stageRes.exitCode !== 0) {
          return { entries: [], error: stageRes.stderr || "Could not list submodules from index." };
        }
        const rawEntries = stageRes.stdout.toString("utf8").split("\0");
        let err: string | undefined;
        if (stageRes.stdoutTruncated && rawEntries.length > 0) {
          rawEntries.pop();
          err = "Submodule listing was truncated; some submodules were not inspected.";
        }
        const seen = new Map<string, string>();
        for (const entry of rawEntries) {
          if (!entry.startsWith("160000 ")) continue;
          const tabIdx = entry.indexOf("\t");
          if (tabIdx < 0) continue;
          const headerParts = entry.slice(0, tabIdx).split(/\s+/u);
          const indexOid = headerParts[1] ?? "";
          const relSub = normalizeGitRelPath(entry.slice(tabIdx + 1));
          if (relSub.length > 0 && !seen.has(relSub)) {
            seen.set(relSub, indexOid);
          }
        }
        return {
          entries: [...seen.entries()].map(([relPath, indexOid]) => ({ relPath, indexOid })),
          ...(err === undefined ? {} : { error: err }),
        };
      } catch (error) {
        throwIfAborted(signal);
        return { entries: [], error: error instanceof Error ? error.message : String(error) };
      }
    };

    const topSubs = await discoverGitlinks(repoRoot, true);
    if (topSubs.error !== undefined) {
      submoduleProbeError = submoduleProbeError ?? topSubs.error;
    }

    const checkCollisions = spec.restoreWorktree !== undefined && spec.restoreWorktree.pathspecs.length > 0;
    let collisionTargetTopSubs: Set<string> | undefined;
    if (checkCollisions) {
      if (spec.restoreWorktree!.useWorkspaceScope === true) {
        collisionTargetTopSubs = new Set(topSubs.entries.map((e) => e.relPath));
      } else {
        const matched = await discoverGitlinks(
          repoRoot,
          false,
          spec.restoreWorktree!.pathspecs,
          effectiveTargetDir,
        );
        if (matched.error !== undefined) {
          subRestoreProbeError =
            subRestoreProbeError ??
            `Could not determine which submodules match restore pathspecs: ${matched.error}`;
          subRestoreTargetsFp.push(`sub-match-err:${matched.error}`);
        }
        collisionTargetTopSubs = new Set(matched.entries.map((e) => e.relPath));
      }
    }

    let topTargets: Map<string, SubmoduleTargetResolution> | undefined;
    if (checkCollisions && collisionTargetTopSubs !== undefined && collisionTargetTopSubs.size > 0) {
      const targetList = topSubs.entries.filter((e) => collisionTargetTopSubs!.has(e.relPath));
      if (spec.restoreWorktree!.source !== undefined) {
        topTargets = await resolveGitlinkTargets(
          repoRoot,
          spec.restoreWorktree!.source,
          targetList.map((e) => e.relPath),
          signal,
          probeTimeout,
        );
      } else {
        topTargets = new Map(
          targetList.map((e) => [
            e.relPath,
            e.indexOid.length > 0
              ? { kind: "gitlink", oid: e.indexOid }
              : { kind: "error", error: "Missing gitlink object ID in index." },
          ]),
        );
      }
    }

    const queue: Array<{
      relPath: string;
      absDir: string;
      depth: number;
      targetResolution?: SubmoduleTargetResolution;
    }> = topSubs.entries.map((entry) => ({
      relPath: entry.relPath,
      absDir: path.join(repoRoot, ...entry.relPath.split("/")),
      depth: 1,
      ...(topTargets?.has(entry.relPath) ? { targetResolution: topTargets.get(entry.relPath) } : {}),
    }));
    let inspectedSubmodules = 0;

    while (queue.length > 0) {
      if (inspectedSubmodules >= MAX_INSPECTED_SUBMODULES) {
        submoduleProbeError =
          submoduleProbeError ??
          `Repository has more than ${MAX_INSPECTED_SUBMODULES} submodules; remaining submodules were not inspected.`;
        break;
      }
      const item = queue.shift()!;
      const normSub = item.relPath;
      let canonicalSubDir = item.absDir;
      try {
        if (!fs.statSync(item.absDir).isDirectory()) continue;
        canonicalSubDir = fs.realpathSync.native(item.absDir);
      } catch {
        continue;
      }
      if (!workspace.allowOutsideRoots && !workspace.contains(canonicalSubDir)) {
        dirtySubmoduleFingerprints.push(`sub:${normSub}:outside-workspace`);
        submoduleProbeError =
          submoduleProbeError ??
          `Submodule "${normSub}" resolves outside the workspace roots and was not inspected.`;
        continue;
      }
      if (!fs.existsSync(path.join(canonicalSubDir, ".git"))) {
        continue;
      }
      inspectedSubmodules += 1;

      let subFilterOverrides: Array<readonly [string, string]>;
      try {
        subFilterOverrides = await disableGitFilterOverrides(canonicalSubDir, signal, probeTimeout);
      } catch (error) {
        throwIfAborted(signal);
        const msg = error instanceof Error ? error.message : String(error);
        submoduleProbeError =
          submoduleProbeError ?? `Could not disable Git filters in submodule "${normSub}": ${msg}`;
        dirtySubmoduleFingerprints.push(`sub:${normSub}:filter-err:${msg}`);
        continue;
      }

      try {
        const subFilterEnv = gitConfigEnv(subFilterOverrides, buildChildEnv(process.env));
        const subStatus = await runPreviewGit(
          [
            "-c",
            "core.quotepath=false",
            "-c",
            "status.submoduleSummary=false",
            "status",
            "--porcelain=v2",
            "--branch",
            "--ignore-submodules=dirty",
            "-z",
            "--untracked-files=all",
          ],
          canonicalSubDir,
          signal,
          { timeoutMs: probeTimeout, maxStdoutBytes: MAX_PROBE_STDOUT_BYTES, extraEnv: subFilterEnv },
        );
        const subDiff = await runPreviewGit(
          [
            "-c",
            "core.quotepath=false",
            "-c",
            "diff.submodule=short",
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--submodule=short",
            "--ignore-submodules=dirty",
            "--",
          ],
          canonicalSubDir,
          signal,
          { timeoutMs: probeTimeout, maxStdoutBytes: MAX_PROBE_STDOUT_BYTES, extraEnv: subFilterEnv },
        );
        const subStaged = await runPreviewGit(
          [
            "-c",
            "core.quotepath=false",
            "-c",
            "diff.submodule=short",
            "diff",
            "--cached",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--submodule=short",
            "--ignore-submodules=dirty",
            "--",
          ],
          canonicalSubDir,
          signal,
          { timeoutMs: probeTimeout, maxStdoutBytes: MAX_PROBE_STDOUT_BYTES, extraEnv: subFilterEnv },
        );

        if (subStatus.exitCode !== 0) {
          submoduleProbeError =
            submoduleProbeError ??
            `Could not inspect status of submodule "${normSub}": ${subStatus.stderr || "git status failed."}`;
        } else {
          if (subStatus.stdoutTruncated) {
            submoduleProbeError =
              submoduleProbeError ?? `Status output of submodule "${normSub}" was truncated.`;
          }
          const parsedSub = parsePorcelainV2Z(subStatus.stdout, subStatus.stdoutTruncated);
          const isDirty =
            parsedSub.stagedFiles.length > 0 ||
            parsedSub.unstagedFiles.length > 0 ||
            parsedSub.unmergedFiles.length > 0 ||
            parsedSub.untrackedFiles.length > 0 ||
            parsedSub.truncated ||
            subDiff.stdout.byteLength > 0 ||
            subStaged.stdout.byteLength > 0;
          if (isDirty && !status.dirtySubmodules.includes(normSub)) {
            status.dirtySubmodules.push(normSub);
          }
        }
        if (subDiff.exitCode !== 0) {
          submoduleProbeError =
            submoduleProbeError ??
            `Could not inspect working-tree diff of submodule "${normSub}": ${subDiff.stderr || "git diff failed."}`;
        } else if (subDiff.stdoutTruncated) {
          submoduleProbeError =
            submoduleProbeError ?? `Working-tree diff of submodule "${normSub}" was truncated.`;
        }
        if (subStaged.exitCode !== 0) {
          submoduleProbeError =
            submoduleProbeError ??
            `Could not inspect staged diff of submodule "${normSub}": ${subStaged.stderr || "git diff --cached failed."}`;
        } else if (subStaged.stdoutTruncated) {
          submoduleProbeError =
            submoduleProbeError ?? `Staged diff of submodule "${normSub}" was truncated.`;
        }

        dirtySubmoduleFingerprints.push(
          sha256([
            "sub",
            normSub,
            String(subStatus.exitCode),
            String(subStatus.stdoutTruncated),
            subStatus.stdout,
            String(subDiff.exitCode),
            String(subDiff.stdoutTruncated),
            subDiff.stdout,
            String(subStaged.exitCode),
            String(subStaged.stdoutTruncated),
            subStaged.stdout,
          ]),
        );

        // Check untracked/ignored overwrite collisions against this submodule's destination commit.
        if (item.targetResolution !== undefined) {
          if (item.targetResolution.kind === "gitlink") {
            const subTargetOid = item.targetResolution.oid;
            const subCollisions = await probeWorktreeRestoreCollisions(
              canonicalSubDir,
              canonicalSubDir,
              subTargetOid,
              ["."],
              subFilterEnv,
              signal,
              probeTimeout,
              `${normSub}/`,
            );
            if (subCollisions.error !== undefined) {
              subRestoreProbeError =
                subRestoreProbeError ??
                `Could not resolve destination commit ${subTargetOid.slice(0, 12)} inside submodule "${normSub}" (${subCollisions.error}); untracked/ignored file overwrite risks inside it are unknown.`;
            }
            if (subCollisions.truncated) {
              subRestoreTargetsTruncated = true;
            }
            subRestoreUntrackedTargets.push(...subCollisions.matchedLocal);
            subRestoreTargetsFp.push(`sub-target:${normSub}:${subTargetOid}`, ...subCollisions.fingerprintParts);
          } else if (item.targetResolution.kind === "error") {
            subRestoreProbeError =
              subRestoreProbeError ??
              `Could not resolve destination commit for submodule "${normSub}" (${item.targetResolution.error}); untracked/ignored file overwrite risks inside it are unknown.`;
            subRestoreTargetsFp.push(`sub-target-err:${normSub}:${item.targetResolution.error}`);
          } else if (item.targetResolution.kind === "non-gitlink") {
            subRestoreProbeError =
              subRestoreProbeError ??
              `Submodule "${normSub}" changes type in the target commit; untracked/ignored file overwrite risks inside it are unknown.`;
            subRestoreTargetsFp.push(`sub-target-type:${normSub}:${item.targetResolution.mode}`);
          } else {
            subRestoreTargetsFp.push(`sub-target-absent:${normSub}`);
          }
        }

        // Discover nested submodules safely from the submodule's index.
        const nestedSubs = await discoverGitlinks(canonicalSubDir, false);
        if (nestedSubs.error !== undefined) {
          submoduleProbeError = submoduleProbeError ?? nestedSubs.error;
        }
        if (nestedSubs.entries.length > 0) {
          if (item.depth >= MAX_SUBMODULE_DEPTH) {
            submoduleProbeError =
              submoduleProbeError ??
              `Submodule "${normSub}" contains nested submodules deeper than ${MAX_SUBMODULE_DEPTH} levels that were not inspected.`;
          } else {
            let nestedTargets: Map<string, SubmoduleTargetResolution> | undefined;
            if (item.targetResolution !== undefined) {
              if (item.targetResolution.kind === "gitlink") {
                nestedTargets = await resolveGitlinkTargets(
                  canonicalSubDir,
                  item.targetResolution.oid,
                  nestedSubs.entries.map((e) => e.relPath),
                  signal,
                  probeTimeout,
                );
              } else if (item.targetResolution.kind === "error" || item.targetResolution.kind === "non-gitlink") {
                const parentErr =
                  item.targetResolution.kind === "error"
                    ? item.targetResolution.error
                    : `Parent submodule "${normSub}" changes type in target commit.`;
                nestedTargets = new Map(
                  nestedSubs.entries.map((e) => [e.relPath, { kind: "error", error: parentErr }]),
                );
              }
            }
            for (const nestedEntry of nestedSubs.entries) {
              const nestedRel = nestedEntry.relPath;
              queue.push({
                relPath: `${normSub}/${nestedRel}`,
                absDir: path.join(canonicalSubDir, ...nestedRel.split("/")),
                depth: item.depth + 1,
                ...(nestedTargets?.has(nestedRel)
                  ? { targetResolution: nestedTargets.get(nestedRel) }
                  : {}),
              });
            }
          }
        }
      } catch (error) {
        throwIfAborted(signal);
        const msg = error instanceof Error ? error.message : String(error);
        submoduleProbeError =
          submoduleProbeError ?? `Could not inspect submodule "${normSub}": ${msg}`;
        dirtySubmoduleFingerprints.push(`sub:${normSub}:err:${msg}`);
      }
    }
  }

  const refSpecFingerprints = await probeRefSpecFingerprints(repoRoot, spec.refSpecs, signal, probeTimeout);

  let collidingIgnored: RepoStateSnapshot["collidingIgnored"];
  let collidingUntrackedFingerprintTruncated = false;
  let collidingIgnoredFp: string[] = [];
  if (spec.ignoredCollisionTargetRev !== undefined) {
    const probed = await probeCollidingIgnoredFiles(
      repoRoot,
      spec.ignoredCollisionTargetRev,
      status?.untrackedFiles ?? [],
      scopePaths,
      spec.safeConfigOverrides,
      signal,
      probeTimeout,
    );
    collidingIgnored = {
      paths: probed.paths,
      truncated: probed.truncated,
      ...(probed.error === undefined ? {} : { error: probed.error }),
    };
    collidingUntrackedFingerprintTruncated = probed.untrackedFingerprintTruncated;
    collidingIgnoredFp = probed.fingerprintParts;
  }

  let restoreUntrackedTargets: string[] | undefined;
  let restoreTargetsFingerprintTruncated = subRestoreTargetsTruncated;
  let restoreTargetsProbeError: string | undefined = subRestoreProbeError;
  let restoreTargetsFp: string[] = [...subRestoreTargetsFp];
  if (spec.restoreWorktree !== undefined && spec.restoreWorktree.pathspecs.length > 0) {
    // Compare the restore source (or index) against the working tree with rename detection disabled:
    // any path reported as deleted that still exists on disk (an untracked/ignored file absent from
    // the index, a directory replacing a tracked file, or a blocking non-directory ancestor) will be
    // overwritten by restore or hard reset. This avoids scanning unrelated ignored directories.
    const useWorkspaceScope = spec.restoreWorktree.useWorkspaceScope === true;
    const canRunRestoreCheck = !useWorkspaceScope || scopePaths === undefined || scopePaths.length > 0;
    const candidateCwd = useWorkspaceScope ? repoRoot : effectiveTargetDir;
    const candidatePathspecs = useWorkspaceScope
      ? scopePaths !== undefined
        ? literalGitPathspecs(scopePaths)
        : ["."]
      : spec.restoreWorktree.pathspecs;
    const combinedMatches: string[] = [];
    if (canRunRestoreCheck) {
      const rootCollisions = await probeWorktreeRestoreCollisions(
        repoRoot,
        candidateCwd,
        spec.restoreWorktree.source,
        candidatePathspecs,
        filterEnv,
        signal,
        probeTimeout,
      );
      if (rootCollisions.error !== undefined) {
        restoreTargetsProbeError = restoreTargetsProbeError ?? rootCollisions.error;
      }
      if (rootCollisions.truncated) {
        restoreTargetsFingerprintTruncated = true;
      }
      combinedMatches.push(...rootCollisions.matchedLocal);
      restoreTargetsFp = [...rootCollisions.fingerprintParts, ...restoreTargetsFp];
    }
    combinedMatches.push(...subRestoreUntrackedTargets);
    if (combinedMatches.length > 0) {
      restoreUntrackedTargets = [...new Set(combinedMatches)];
    }
  }

  const fingerprintParts: string[] = [
    effectiveTargetDir,
    repoRoot,
    gitDir,
    inProgressOps.join(","),
    status?.branchHead ?? "",
    status?.branchOid ?? "",
    String(status?.truncated ?? false),
    String(effectiveRecurseSubmodules),
    ...(status?.trackedFingerprintLines ?? []),
    worktreeDiffHash,
    stagedDiffHash,
    ...dirtySubmoduleFingerprints,
    submoduleProbeError ?? "",
    statusError ?? "",
    ...refSpecFingerprints,
    ...collidingIgnoredFp,
    ...restoreTargetsFp,
  ];
  if (spec.includeUntrackedInFingerprint && status !== undefined) {
    fingerprintParts.push("UNTRACKED", ...status.untrackedFingerprintLines);
  }
  if (spec.includeIgnoredInFingerprint && status !== undefined) {
    fingerprintParts.push("IGNORED", ...status.ignoredFingerprintLines);
  }
  if (cleanDryRun !== undefined) {
    fingerprintParts.push("CLEAN", cleanDryRun.rawHash);
  }

  return {
    repoRoot,
    gitDir,
    workspaceSubdirScoped,
    ...(scopePaths === undefined ? {} : { scopePaths }),
    ...(status === undefined ? {} : { status }),
    inProgressOps,
    filterOverrides,
    effectiveRecurseSubmodules,
    ...(cleanDryRun === undefined ? {} : { cleanDryRun }),
    ...(collidingIgnored === undefined ? {} : { collidingIgnored }),
    ...(collidingUntrackedFingerprintTruncated ? { collidingUntrackedFingerprintTruncated: true } : {}),
    ...(restoreUntrackedTargets === undefined ? {} : { restoreUntrackedTargets }),
    ...(restoreTargetsFingerprintTruncated ? { restoreTargetsFingerprintTruncated: true } : {}),
    ...(restoreTargetsProbeError === undefined ? {} : { restoreTargetsProbeError }),
    ...(submoduleProbeError === undefined ? {} : { submoduleProbeError }),
    fingerprint: sha256(fingerprintParts),
    ...(statusError === undefined ? {} : { probeError: statusError }),
  };
}

async function scopedDiffStat(
  cwd: string,
  gitArgs: readonly string[],
  filterOverrides: ReadonlyArray<readonly [string, string]>,
  signal: AbortSignal,
  timeoutMs: number,
  options?: { recurseSubmodules?: boolean; safeConfigOverrides?: ReadonlyArray<{ key: string; value: string }> },
): Promise<{ stat: string; truncated: boolean; error?: string }> {
  try {
    const res = await runPreviewGit(
      [
        "-c",
        "core.quotepath=false",
        "-c",
        "diff.submodule=short",
        ...safeConfigCliArgs(options?.safeConfigOverrides),
        "diff",
        "--stat=100,80",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--submodule=short",
        "--ignore-submodules=dirty",
        ...gitArgs,
      ],
      cwd,
      signal,
      {
        timeoutMs,
        maxStdoutBytes: 64 * 1024,
        extraEnv: gitConfigEnv(filterOverrides, buildChildEnv(process.env)),
      },
    );
    if (res.exitCode !== 0) {
      return { stat: "", truncated: false, error: res.stderr || "git diff failed." };
    }
    return { stat: res.stdout.toString("utf8").trimEnd(), truncated: res.stdoutTruncated };
  } catch (error) {
    throwIfAborted(signal);
    return { stat: "", truncated: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function repoDisplayLabel(workspace: Workspace, snapshot: RepoStateSnapshot, targetDir: string): string {
  if (snapshot.workspaceSubdirScoped) {
    return `${workspace.display(targetDir)} (subdirectory of a larger Git repository)`;
  }
  return snapshot.repoRoot ?? workspace.display(targetDir);
}

interface PreviewAnalysis {
  shouldPause: boolean;
  summaryLines: string[];
  uncertainties: string[];
  probeSpec: ProbeSpec;
  snapshot: RepoStateSnapshot;
}

function parseRecurseSubmodulesFlag(arg: string): "on" | "off" | undefined {
  if (arg === "--recurse-submodules") return "on";
  if (arg === "--no-recurse-submodules") return "off";
  if (arg.startsWith("--recurse-submodules=")) {
    const val = arg.slice("--recurse-submodules=".length).toLowerCase();
    return val !== "no" && val !== "false" && val !== "off" ? "on" : "off";
  }
  return undefined;
}

async function analyzeCleanCommand(
  cmd: DirectGitCommand,
  workspace: Workspace,
  targetDir: string,
  safeConfigOverrides: Array<{ key: string; value: string }>,
  configUncertainties: string[],
  signal: AbortSignal,
  timeoutMs: number,
): Promise<PreviewAnalysis> {
  let dryRun = false;
  let interactive = false;
  let help = false;
  let forceCount = 0;
  let includeDirectories = false;
  let includeIgnored = false;
  let onlyIgnored = false;
  const uncertainties: string[] = [...configUncertainties];
  const dryRunFlags: string[] = [];
  const pathspecs: string[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < cmd.args.length; i++) {
    const arg = cmd.args[i]!;
    if (afterDoubleDash) {
      pathspecs.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      help = true;
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--no-dry-run") {
      dryRun = false;
      continue;
    }
    if (arg === "--interactive") {
      interactive = true;
      continue;
    }
    if (arg === "--no-interactive") {
      interactive = false;
      continue;
    }
    if (arg === "--force") {
      forceCount += 1;
      dryRunFlags.push("-f");
      continue;
    }
    if (arg === "--quiet") {
      continue;
    }
    if (arg === "-e" || arg === "--exclude") {
      const pattern = cmd.args[i + 1];
      if (pattern !== undefined) {
        dryRunFlags.push("-e", pattern);
        i += 1;
      } else {
        uncertainties.push('Flag "-e/--exclude" is missing a pattern argument.');
      }
      continue;
    }
    if (arg.startsWith("--exclude=")) {
      dryRunFlags.push(arg);
      continue;
    }
    if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1) {
      let unknownShort = false;
      for (let j = 1; j < arg.length; j++) {
        const flag = arg[j]!;
        if (flag === "h") help = true;
        else if (flag === "n") dryRun = true;
        else if (flag === "i") interactive = true;
        else if (flag === "f") {
          forceCount += 1;
          dryRunFlags.push("-f");
        } else if (flag === "d") {
          includeDirectories = true;
          dryRunFlags.push("-d");
        } else if (flag === "x") {
          includeIgnored = true;
          dryRunFlags.push("-x");
        } else if (flag === "X") {
          onlyIgnored = true;
          dryRunFlags.push("-X");
        } else if (flag === "q") {
          // Omit -q in dry-run so output is visible.
        } else if (flag === "e") {
          const rest = arg.slice(j + 1);
          if (rest.length > 0) {
            dryRunFlags.push(`-e${rest}`);
          } else if (i + 1 < cmd.args.length) {
            dryRunFlags.push("-e", cmd.args[i + 1]!);
            i += 1;
          } else {
            uncertainties.push('Flag "-e" is missing a pattern argument.');
          }
          break;
        } else {
          unknownShort = true;
        }
      }
      if (unknownShort) {
        uncertainties.push(`Unrecognized clean option "${arg}".`);
      }
      continue;
    }
    if (arg.startsWith("--")) {
      uncertainties.push(`Unrecognized clean option "${arg}".`);
      continue;
    }
    pathspecs.push(arg);
  }

  if (cmd.hasDynamicExpansion) {
    uncertainties.push("Command contains dynamic shell expansion whose exact targets cannot be known ahead of time.");
  }

  if ((help || (dryRun && !interactive)) && uncertainties.length === 0) {
    const probeSpec: ProbeSpec = {
      targetDir,
      includeUntrackedInFingerprint: true,
      includeIgnoredInFingerprint: includeIgnored || onlyIgnored,
      skipRepoProbe: true,
    };
    const snapshot = await probeGitRepoState(probeSpec, workspace, signal, timeoutMs);
    return { shouldPause: false, summaryLines: [], uncertainties: [], probeSpec, snapshot };
  }

  const pathspecsInWorkspace = checkPathspecsWithinWorkspace(workspace, targetDir, pathspecs);
  if (!pathspecsInWorkspace) {
    uncertainties.push("Pathspecs target files outside the workspace roots and were not inspected before approval.");
  }

  const cleanDryRunArgs =
    interactive || !pathspecsInWorkspace
      ? undefined
      : [
          "-c",
          "core.quotepath=false",
          "clean",
          "-n",
          ...dryRunFlags,
          ...(pathspecs.length > 0 ? ["--", ...pathspecs] : []),
        ];

  const probeSpec: ProbeSpec = {
    targetDir,
    rawTargetDirs: cmd.targetDirs,
    includeUntrackedInFingerprint: true,
    includeIgnoredInFingerprint: includeIgnored || onlyIgnored,
    ...(safeConfigOverrides.length === 0 ? {} : { safeConfigOverrides }),
    ...(cleanDryRunArgs === undefined ? {} : { cleanDryRunArgs }),
  };
  const snapshot = await probeGitRepoState(probeSpec, workspace, signal, timeoutMs);
  if (snapshot.repoRoot === undefined) {
    if (snapshot.notAGitRepo === true && uncertainties.length === 0) {
      return { shouldPause: false, summaryLines: [], uncertainties: [], probeSpec, snapshot };
    }
    if (snapshot.probeError !== undefined) {
      uncertainties.push(`Could not inspect repository: ${snapshot.probeError}`);
    }
    return {
      shouldPause: true,
      summaryLines: ["Action: git clean"],
      uncertainties,
      probeSpec,
      snapshot,
    };
  }

  if (interactive) {
    uncertainties.push("Interactive clean (-i/--interactive) prompts for selections and cannot be predicted in advance.");
  }
  if (snapshot.probeError !== undefined) {
    uncertainties.push(`Could not inspect full repository status: ${snapshot.probeError}`);
  }
  if (snapshot.filtersDisabledError !== undefined) {
    uncertainties.push(`Could not disable Git filters for read-only inspection: ${snapshot.filtersDisabledError}`);
  }
  if (snapshot.cleanDryRun !== undefined) {
    if (snapshot.cleanDryRun.exitCode !== 0) {
      uncertainties.push(
        `Dry-run preview (git clean -n) failed: ${snapshot.cleanDryRun.stderr || "non-zero exit code"}.`,
      );
    }
    if (snapshot.cleanDryRun.unrecognizedLines.length > 0) {
      uncertainties.push(
        `Dry-run preview produced ${snapshot.cleanDryRun.unrecognizedLines.length} unrecognized output line(s); additional files may be deleted.`,
      );
    }
    if (snapshot.cleanDryRun.truncated) {
      uncertainties.push("Dry-run list was truncated at the output limit; additional files may also be deleted.");
    }
    if (snapshot.cleanDryRun.contentFingerprintTruncated) {
      uncertainties.push(
        "Cleanup target exceeded the bounded content-inspection limit (entries, depth, or size); subsequent edits to uninspected files may not invalidate this preview automatically.",
      );
    }
  }

  const items = snapshot.cleanDryRun?.items ?? [];
  const skippedRepos = snapshot.cleanDryRun?.skippedRepos ?? [];

  if (items.length === 0 && uncertainties.length === 0 && snapshot.inProgressOps.length === 0) {
    return { shouldPause: false, summaryLines: [], uncertainties: [], probeSpec, snapshot };
  }

  const summaryLines: string[] = [];
  const modeBits: string[] = [];
  if (includeDirectories) modeBits.push("untracked directories (-d)");
  if (includeIgnored) modeBits.push("ignored files (-x)");
  if (onlyIgnored) modeBits.push("only ignored files (-X)");
  if (forceCount >= 2) modeBits.push("nested git repositories (-ff)");
  summaryLines.push(
    `Action: git clean${modeBits.length > 0 ? ` (${modeBits.join(", ")})` : ""}`,
  );
  if (snapshot.status !== undefined) {
    summaryLines.push(
      `Repository: ${repoDisplayLabel(workspace, snapshot, targetDir)} (branch: ${snapshot.status.branchHead})`,
    );
  }
  if (snapshot.inProgressOps.length > 0) {
    summaryLines.push(`In-progress Git operation: ${snapshot.inProgressOps.join(", ")}`);
  }
  if (items.length > 0) {
    summaryLines.push(
      `Would permanently delete ${items.length}${snapshot.cleanDryRun?.truncated ? "+" : ""} untracked/ignored item(s):`,
    );
    summaryLines.push(...formatBoundedList(items));
  } else {
    summaryLines.push("No files were listed for deletion by the dry run.");
  }
  if (skippedRepos.length > 0) {
    summaryLines.push(`Would skip ${skippedRepos.length} nested repository/repositories:`);
    summaryLines.push(...formatBoundedList(skippedRepos, 10));
  }

  return {
    shouldPause: true,
    summaryLines,
    uncertainties,
    probeSpec,
    snapshot,
  };
}

async function analyzeResetCommand(
  cmd: DirectGitCommand,
  workspace: Workspace,
  targetDir: string,
  safeConfigOverrides: Array<{ key: string; value: string }>,
  configUncertainties: string[],
  signal: AbortSignal,
  timeoutMs: number,
): Promise<PreviewAnalysis> {
  const probeTimeout = Math.min(Math.max(1000, timeoutMs), MAX_PROBE_TIMEOUT_MS);
  let mode: "soft" | "mixed" | "hard" | "merge" | "keep" = "mixed";
  let explicitMode = false;
  let patchMode = false;
  let help = false;
  let recurseSubmodules: "on" | "off" | "inherit" = "inherit";
  const uncertainties: string[] = [...configUncertainties];
  const positionalBeforeDash: string[] = [];
  const pathspecsAfterDash: string[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < cmd.args.length; i++) {
    const arg = cmd.args[i]!;
    if (afterDoubleDash) {
      pathspecsAfterDash.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      help = true;
      continue;
    }
    if (arg === "--soft") {
      mode = "soft";
      explicitMode = true;
      continue;
    }
    if (arg === "--mixed") {
      mode = "mixed";
      explicitMode = true;
      continue;
    }
    if (arg === "--hard") {
      mode = "hard";
      explicitMode = true;
      continue;
    }
    if (arg === "--merge") {
      mode = "merge";
      explicitMode = true;
      continue;
    }
    if (arg === "--keep") {
      mode = "keep";
      explicitMode = true;
      continue;
    }
    if (arg === "-p" || arg === "--patch") {
      patchMode = true;
      continue;
    }
    const recurseFlag = parseRecurseSubmodulesFlag(arg);
    if (recurseFlag !== undefined) {
      recurseSubmodules = recurseFlag;
      continue;
    }
    if (arg === "-q" || arg === "--quiet" || arg === "-N" || arg === "--intent-to-add" || arg === "--no-refresh" || arg === "--refresh") {
      continue;
    }
    if (arg === "--pathspec-from-file" || arg.startsWith("--pathspec-from-file=")) {
      uncertainties.push("Reset reads pathspecs from a file, which is not expanded during preview.");
      if (arg === "--pathspec-from-file") i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      uncertainties.push(`Unrecognized reset option "${arg}".`);
      continue;
    }
    positionalBeforeDash.push(arg);
  }

  if (cmd.hasDynamicExpansion) {
    uncertainties.push("Command contains dynamic shell expansion whose exact arguments cannot be known ahead of time.");
  }
  if (help && uncertainties.length === 0) {
    const probeSpec: ProbeSpec = {
      targetDir,
      includeUntrackedInFingerprint: false,
      includeIgnoredInFingerprint: false,
      skipRepoProbe: true,
    };
    const snapshot = await probeGitRepoState(probeSpec, workspace, signal, timeoutMs);
    return { shouldPause: false, summaryLines: [], uncertainties: [], probeSpec, snapshot };
  }
  if (patchMode) {
    uncertainties.push("Interactive patch reset (-p/--patch) cannot be predicted in advance.");
  }

  const initialRepo = await resolvePreviewGitRepoInfo(targetDir, signal, probeTimeout);
  if (initialRepo.kind !== "repo") {
    const probeSpec: ProbeSpec = {
      targetDir,
      rawTargetDirs: cmd.targetDirs,
      includeUntrackedInFingerprint: false,
      includeIgnoredInFingerprint: false,
    };
    const snapshot = await probeGitRepoState(probeSpec, workspace, signal, timeoutMs);
    if (initialRepo.kind === "not-repo" && snapshot.notAGitRepo === true && uncertainties.length === 0) {
      return { shouldPause: false, summaryLines: [], uncertainties: [], probeSpec, snapshot };
    }
    if (initialRepo.kind === "error") {
      uncertainties.push(`Could not inspect repository: ${initialRepo.error}`);
    } else if (snapshot.probeError !== undefined) {
      uncertainties.push(`Could not inspect repository: ${snapshot.probeError}`);
    }
    return { shouldPause: true, summaryLines: ["Action: git reset"], uncertainties, probeSpec, snapshot };
  }
  const repoRoot = initialRepo.repoRoot;

  // Disambiguate target rev vs pathspecs before computing the unified fingerprint
  let targetRev: string | undefined;
  let pathspecs = [...pathspecsAfterDash];
  if (afterDoubleDash) {
    if (positionalBeforeDash.length === 1) {
      targetRev = positionalBeforeDash[0];
    } else if (positionalBeforeDash.length > 1) {
      uncertainties.push("Multiple revision arguments before -- could not be disambiguated.");
    }
  } else if (positionalBeforeDash.length === 1) {
    const candidate = positionalBeforeDash[0]!;
    const oid = await resolveGitRevisionOid(repoRoot, candidate, explicitMode ? "commit" : "tree", signal, probeTimeout);
    if (oid !== undefined) {
      targetRev = candidate;
    } else if (!explicitMode) {
      pathspecs = [candidate];
    } else {
      targetRev = candidate;
    }
  } else if (positionalBeforeDash.length > 1) {
    const first = positionalBeforeDash[0]!;
    const oid = await resolveGitRevisionOid(repoRoot, first, "tree", signal, probeTimeout);
    if (oid !== undefined) {
      targetRev = first;
      pathspecs = positionalBeforeDash.slice(1);
    } else {
      pathspecs = positionalBeforeDash;
    }
  }

  const hasPathspecs = pathspecs.length > 0;
  const refSpecs: ProbeRefSpec[] = [];
  if (targetRev !== undefined) {
    refSpecs.push({ rev: targetRev, kind: hasPathspecs ? "tree" : "commit" });
  }

  const checkResetCollisions = !hasPathspecs && (mode === "hard" || mode === "merge" || mode === "keep");
  const probeSpec: ProbeSpec = {
    targetDir,
    rawTargetDirs: cmd.targetDirs,
    includeUntrackedInFingerprint: checkResetCollisions,
    includeIgnoredInFingerprint: false,
    recurseSubmodules,
    ...(safeConfigOverrides.length === 0 ? {} : { safeConfigOverrides }),
    ...(refSpecs.length === 0 ? {} : { refSpecs }),
    ...(checkResetCollisions
      ? {
          restoreWorktree: {
            source: targetRev ?? "HEAD",
            pathspecs: ["."],
            useWorkspaceScope: true,
          },
        }
      : {}),
  };
  const snapshot = await probeGitRepoState(probeSpec, workspace, signal, timeoutMs);
  if (snapshot.repoRoot === undefined) {
    if (snapshot.notAGitRepo === true && uncertainties.length === 0) {
      return { shouldPause: false, summaryLines: [], uncertainties: [], probeSpec, snapshot };
    }
    if (snapshot.probeError !== undefined) {
      uncertainties.push(`Could not inspect repository: ${snapshot.probeError}`);
    }
    return { shouldPause: true, summaryLines: ["Action: git reset"], uncertainties, probeSpec, snapshot };
  }

  if (snapshot.probeError !== undefined) {
    uncertainties.push(`Could not inspect full repository status: ${snapshot.probeError}`);
  }
  if (snapshot.filtersDisabledError !== undefined) {
    uncertainties.push(`Could not disable Git filters for read-only inspection: ${snapshot.filtersDisabledError}`);
  } else if (
    snapshot.filterOverrides.length > 0 &&
    ((snapshot.status?.stagedFiles.length ?? 0) > 0 || (snapshot.status?.unstagedFiles.length ?? 0) > 0)
  ) {
    uncertainties.push(
      "Configured Git file-conversion filters were disabled during the read-only check, so filtered files may appear modified.",
    );
  }
  if (snapshot.status?.truncated) {
    uncertainties.push("Repository status output was truncated; additional files may be affected.");
  }

  const pathspecsInWorkspace = !hasPathspecs || checkPathspecsWithinWorkspace(workspace, targetDir, pathspecs);
  if (!pathspecsInWorkspace) {
    uncertainties.push("Pathspecs target files outside the workspace roots and were not inspected before approval.");
  }
  if (!hasPathspecs && snapshot.workspaceSubdirScoped) {
    uncertainties.push(
      "Workspace is a subdirectory of a larger Git repository; repository-wide reset may also affect files outside the workspace roots (not disclosed before approval).",
    );
  }

  let targetOid: string | undefined;
  if (targetRev !== undefined) {
    targetOid = await resolveGitRevisionOid(
      snapshot.repoRoot,
      targetRev,
      hasPathspecs ? "tree" : "commit",
      signal,
      probeTimeout,
    );
    if (targetOid === undefined) {
      uncertainties.push(`Target revision "${targetRev}" could not be resolved.`);
    }
  } else if (snapshot.status !== undefined && snapshot.status.branchOid !== "(initial)") {
    targetOid = snapshot.status.branchOid;
  }

  const branchOid = snapshot.status?.branchOid;
  const targetMovesHead =
    !hasPathspecs &&
    targetOid !== undefined &&
    branchOid !== undefined &&
    branchOid !== "(initial)" &&
    targetOid !== branchOid;

  const diffCwd = hasPathspecs ? targetDir : snapshot.repoRoot;
  const diffScope = hasPathspecs
    ? pathspecs
    : snapshot.scopePaths !== undefined
      ? literalGitPathspecs(snapshot.scopePaths)
      : [];
  const canRunDiff =
    snapshot.filtersDisabledError === undefined &&
    pathspecsInWorkspace &&
    (hasPathspecs || snapshot.scopePaths === undefined || snapshot.scopePaths.length > 0);
  if (snapshot.restoreTargetsFingerprintTruncated) {
    uncertainties.push(
      "Reset target overwrite inspection hit a size, entry, or depth limit; subsequent edits to uninspected files may not invalidate this preview automatically.",
    );
  }
  if (snapshot.restoreTargetsProbeError !== undefined) {
    uncertainties.push(
      `Could not check whether untracked/ignored files would be overwritten: ${snapshot.restoreTargetsProbeError}`,
    );
  }
  if (snapshot.submoduleProbeError !== undefined) {
    uncertainties.push(snapshot.submoduleProbeError);
  }

  let stagedDiff = { stat: "", truncated: false } as { stat: string; truncated: boolean; error?: string };
  if (canRunDiff) {
    const stagedDiffArgs = [
      "--cached",
      ...(targetRev === undefined ? [] : [targetRev]),
      "--",
      ...diffScope,
    ];
    stagedDiff = await scopedDiffStat(
      diffCwd,
      stagedDiffArgs,
      snapshot.filterOverrides,
      signal,
      probeTimeout,
      { safeConfigOverrides },
    );
    if (stagedDiff.error !== undefined) {
      uncertainties.push(`Could not inspect staged changes: ${stagedDiff.error}`);
    }
    if (stagedDiff.truncated) {
      uncertainties.push("Staged diff summary was truncated.");
    }
  }

  let worktreeDiff = { stat: "", truncated: false } as { stat: string; truncated: boolean; error?: string };
  if (canRunDiff && (mode === "hard" || mode === "merge" || mode === "keep")) {
    worktreeDiff = await scopedDiffStat(
      diffCwd,
      ["--", ...diffScope],
      snapshot.filterOverrides,
      signal,
      probeTimeout,
      { safeConfigOverrides },
    );
    if (worktreeDiff.error !== undefined) {
      uncertainties.push(`Could not inspect working tree changes: ${worktreeDiff.error}`);
    }
    if (worktreeDiff.truncated) {
      uncertainties.push("Working tree diff summary was truncated.");
    }
  }

  let rewoundCommits: string[] = [];
  let moreRewoundCommits = false;
  if (targetMovesHead && targetOid !== undefined) {
    const revList = await runPreviewGit(
      ["rev-list", "--oneline", "--max-count=11", `${targetOid}..HEAD`],
      snapshot.repoRoot,
      signal,
      { timeoutMs: probeTimeout, maxStdoutBytes: 16 * 1024 },
    );
    if (revList.exitCode === 0) {
      const lines = revList.stdout
        .toString("utf8")
        .split(/\r?\n/u)
        .filter((line) => line.length > 0);
      moreRewoundCommits = lines.length > 10;
      rewoundCommits = lines.slice(0, 10);
    }
  }

  const unmerged = snapshot.status?.unmergedFiles ?? [];
  const resetOverwriteTargets = snapshot.restoreUntrackedTargets ?? [];
  const effectiveRecurseSubmodules = snapshot.effectiveRecurseSubmodules;
  const hasStagedImpact = mode !== "soft" && (stagedDiff.stat.length > 0 || (!hasPathspecs && (snapshot.status?.stagedFiles.length ?? 0) > 0));
  const hasWorktreeImpact =
    (mode === "hard" || mode === "merge" || mode === "keep") &&
    (worktreeDiff.stat.length > 0 ||
      resetOverwriteTargets.length > 0 ||
      (snapshot.status?.unstagedFiles.length ?? 0) > 0 ||
      (effectiveRecurseSubmodules && (snapshot.status?.dirtySubmodules.length ?? 0) > 0));

  if (
    !targetMovesHead &&
    !hasStagedImpact &&
    !hasWorktreeImpact &&
    unmerged.length === 0 &&
    snapshot.inProgressOps.length === 0 &&
    uncertainties.length === 0
  ) {
    return { shouldPause: false, summaryLines: [], uncertainties: [], probeSpec, snapshot };
  }

  const summaryLines: string[] = [];
  summaryLines.push(
    `Action: git reset --${mode}${targetRev === undefined ? "" : ` ${targetRev}`}${hasPathspecs ? ` -- ${pathspecs.join(" ")}` : ""}`,
  );
  if (snapshot.status !== undefined) {
    summaryLines.push(
      `Repository: ${repoDisplayLabel(workspace, snapshot, targetDir)} (branch: ${snapshot.status.branchHead}, HEAD: ${snapshot.status.branchOid.slice(0, 12)})`,
    );
  }
  if (snapshot.inProgressOps.length > 0) {
    summaryLines.push(`In-progress Git operation: ${snapshot.inProgressOps.join(", ")}`);
  }
  if (targetMovesHead && targetOid !== undefined) {
    summaryLines.push(
      `Would move ${snapshot.status?.branchHead ?? "HEAD"} from ${branchOid?.slice(0, 12)} to ${targetOid.slice(0, 12)}.`,
    );
    if (rewoundCommits.length > 0) {
      summaryLines.push(
        `Commits that would be removed from the current branch (${rewoundCommits.length}${moreRewoundCommits ? "+" : ""}):`,
      );
      summaryLines.push(...rewoundCommits.map((line) => `  - ${line}`));
    }
  }
  if (mode === "hard") {
    if (worktreeDiff.stat.length > 0) {
      summaryLines.push("Would permanently discard uncommitted working-tree changes:");
      summaryLines.push(worktreeDiff.stat);
    } else if ((snapshot.status?.unstagedFiles.length ?? 0) > 0) {
      summaryLines.push("Would permanently discard uncommitted working-tree changes in:");
      summaryLines.push(...formatBoundedList(snapshot.status!.unstagedFiles.map((f) => f.path)));
    }
    if (effectiveRecurseSubmodules && (snapshot.status?.dirtySubmodules.length ?? 0) > 0) {
      summaryLines.push("Would discard uncommitted changes inside submodule(s):");
      summaryLines.push(...formatBoundedList(snapshot.status!.dirtySubmodules));
    }
    if (stagedDiff.stat.length > 0) {
      summaryLines.push("Would permanently discard staged changes:");
      summaryLines.push(stagedDiff.stat);
    }
  } else if (mode === "mixed") {
    if (stagedDiff.stat.length > 0) {
      summaryLines.push("Would unstage / update index entries:");
      summaryLines.push(stagedDiff.stat);
    }
  } else if (mode === "merge" || mode === "keep") {
    if (worktreeDiff.stat.length > 0) {
      summaryLines.push("Working tree has uncommitted changes that may conflict or be affected:");
      summaryLines.push(worktreeDiff.stat);
    }
    if (stagedDiff.stat.length > 0) {
      summaryLines.push("Staged changes that would be reset or checked:");
      summaryLines.push(stagedDiff.stat);
    }
  }
  if (resetOverwriteTargets.length > 0) {
    summaryLines.push(
      mode === "hard"
        ? "Would overwrite untracked/ignored file(s) on disk:"
        : "Untracked/ignored file(s) collide with target commit (may abort on untracked files or overwrite ignored files):",
    );
    summaryLines.push(...formatBoundedList(resetOverwriteTargets));
  }
  if (unmerged.length > 0) {
    summaryLines.push(`Unmerged/conflicted files (${unmerged.length}):`);
    summaryLines.push(...formatBoundedList(unmerged));
  }

  return { shouldPause: true, summaryLines, uncertainties, probeSpec, snapshot };
}

async function analyzeFileRestore(
  actionLabel: string,
  options: {
    worktree: boolean;
    staged: boolean;
    source?: string;
    pathspecs: string[];
    conflictSide?: "ours" | "theirs" | "merge";
    patchMode: boolean;
    recurseSubmodules: "on" | "off" | "inherit";
    safeConfigOverrides: Array<{ key: string; value: string }>;
    rawTargetDirs: string[];
    uncertainties: string[];
  },
  workspace: Workspace,
  targetDir: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<PreviewAnalysis> {
  const probeTimeout = Math.min(Math.max(1000, timeoutMs), MAX_PROBE_TIMEOUT_MS);
  const uncertainties = [...options.uncertainties];
  if (options.patchMode) {
    uncertainties.push("Interactive patch restore (-p/--patch) cannot be predicted in advance.");
  }

  const refSpecs: ProbeRefSpec[] = [];
  if (options.source !== undefined) {
    refSpecs.push({ rev: options.source, kind: "tree" });
  }

  const pathspecsInWorkspace = checkPathspecsWithinWorkspace(workspace, targetDir, options.pathspecs);

  const probeSpec: ProbeSpec = {
    targetDir,
    rawTargetDirs: options.rawTargetDirs,
    includeUntrackedInFingerprint: false,
    includeIgnoredInFingerprint: false,
    recurseSubmodules: options.recurseSubmodules,
    ...(options.safeConfigOverrides.length === 0 ? {} : { safeConfigOverrides: options.safeConfigOverrides }),
    ...(refSpecs.length === 0 ? {} : { refSpecs }),
    ...(options.worktree && pathspecsInWorkspace && options.pathspecs.length > 0
      ? {
          restoreWorktree: {
            ...(options.source === undefined ? {} : { source: options.source }),
            pathspecs: options.pathspecs,
          },
        }
      : {}),
  };
  const snapshot = await probeGitRepoState(probeSpec, workspace, signal, timeoutMs);
  if (snapshot.repoRoot === undefined) {
    if (snapshot.notAGitRepo === true && uncertainties.length === 0) {
      return { shouldPause: false, summaryLines: [], uncertainties: [], probeSpec, snapshot };
    }
    if (snapshot.probeError !== undefined) {
      uncertainties.push(`Could not inspect repository: ${snapshot.probeError}`);
    }
    return { shouldPause: true, summaryLines: [`Action: ${actionLabel}`], uncertainties, probeSpec, snapshot };
  }

  if (snapshot.probeError !== undefined) {
    uncertainties.push(`Could not inspect full repository status: ${snapshot.probeError}`);
  }
  if (snapshot.filtersDisabledError !== undefined) {
    uncertainties.push(`Could not disable Git filters for read-only inspection: ${snapshot.filtersDisabledError}`);
  } else if (
    snapshot.filterOverrides.length > 0 &&
    ((snapshot.status?.stagedFiles.length ?? 0) > 0 || (snapshot.status?.unstagedFiles.length ?? 0) > 0)
  ) {
    uncertainties.push(
      "Configured Git file-conversion filters were disabled during the read-only check, so filtered files may appear modified.",
    );
  }
  if (snapshot.status?.truncated) {
    uncertainties.push("Repository status output was truncated; additional files may be affected.");
  }

  if (options.pathspecs.length === 0 && !options.patchMode && uncertainties.length === 0) {
    return { shouldPause: false, summaryLines: [], uncertainties: [], probeSpec, snapshot };
  }

  if (!pathspecsInWorkspace) {
    uncertainties.push("Pathspecs target files outside the workspace roots and were not inspected before approval.");
  }
  if (snapshot.restoreTargetsFingerprintTruncated) {
    uncertainties.push(
      "Restore target content inspection hit a size, entry, or depth limit; subsequent edits to uninspected files may not invalidate this preview automatically.",
    );
  }
  if (snapshot.restoreTargetsProbeError !== undefined) {
    uncertainties.push(
      `Could not check whether untracked/ignored files would be overwritten: ${snapshot.restoreTargetsProbeError}`,
    );
  }
  if (snapshot.submoduleProbeError !== undefined) {
    uncertainties.push(snapshot.submoduleProbeError);
  }

  if (options.source !== undefined) {
    const resolved = await resolveGitRevisionOid(snapshot.repoRoot, options.source, "tree", signal, probeTimeout);
    if (resolved === undefined) {
      uncertainties.push(`Source revision "${options.source}" could not be resolved.`);
    }
  }

  let worktreeDiff = { stat: "", truncated: false } as { stat: string; truncated: boolean; error?: string };
  let stagedDiff = { stat: "", truncated: false } as { stat: string; truncated: boolean; error?: string };
  let scopedDirtySubmodules: string[] = [];

  if (snapshot.filtersDisabledError === undefined && pathspecsInWorkspace && options.worktree && options.pathspecs.length > 0) {
    const diffArgs =
      options.source !== undefined
        ? [options.source, "--", ...options.pathspecs]
        : ["--", ...options.pathspecs];
    worktreeDiff = await scopedDiffStat(targetDir, diffArgs, snapshot.filterOverrides, signal, probeTimeout, {
      safeConfigOverrides: options.safeConfigOverrides,
    });
    if (worktreeDiff.error !== undefined) {
      uncertainties.push(`Could not inspect working-tree diff: ${worktreeDiff.error}`);
    }
    if (worktreeDiff.truncated) {
      uncertainties.push("Working-tree diff summary was truncated.");
    }
    if (snapshot.effectiveRecurseSubmodules && (snapshot.status?.dirtySubmodules.length ?? 0) > 0) {
      const subRes = await runPreviewGit(
        [
          "-c",
          "core.quotepath=false",
          "ls-files",
          "--full-name",
          "--stage",
          "-z",
          "--",
          ...options.pathspecs,
        ],
        targetDir,
        signal,
        {
          timeoutMs: probeTimeout,
          maxStdoutBytes: MAX_PROBE_STDOUT_BYTES,
        },
      );
      if (subRes.exitCode !== 0) {
        uncertainties.push(
          `Could not match submodules against restore pathspecs: ${subRes.stderr || "git ls-files failed."}`,
        );
      } else {
        if (subRes.stdoutTruncated) {
          uncertainties.push("Submodule pathspec listing was truncated; additional dirty submodules may be affected.");
        }
        const dirtyList = snapshot.status!.dirtySubmodules.map(normalizeGitRelPath);
        const rawEntries = subRes.stdout.toString("utf8").split("\0");
        if (subRes.stdoutTruncated && rawEntries.length > 0) rawEntries.pop();
        const matched = new Set<string>();
        for (const entry of rawEntries) {
          if (!entry.startsWith("160000 ")) continue;
          const tabIdx = entry.indexOf("\t");
          if (tabIdx < 0) continue;
          const subPath = normalizeGitRelPath(entry.slice(tabIdx + 1));
          for (const dirtySub of dirtyList) {
            if (dirtySub === subPath || dirtySub.startsWith(`${subPath}/`)) {
              matched.add(dirtySub);
            }
          }
        }
        scopedDirtySubmodules = [...matched];
      }
    }
  }

  if (snapshot.filtersDisabledError === undefined && pathspecsInWorkspace && options.staged && options.pathspecs.length > 0) {
    const diffArgs = [
      "--cached",
      ...(options.source === undefined ? [] : [options.source]),
      "--",
      ...options.pathspecs,
    ];
    stagedDiff = await scopedDiffStat(targetDir, diffArgs, snapshot.filterOverrides, signal, probeTimeout, {
      safeConfigOverrides: options.safeConfigOverrides,
    });
    if (stagedDiff.error !== undefined) {
      uncertainties.push(`Could not inspect staged diff: ${stagedDiff.error}`);
    }
    if (stagedDiff.truncated) {
      uncertainties.push("Staged diff summary was truncated.");
    }
  }

  const unmerged = snapshot.status?.unmergedFiles ?? [];
  const untrackedTargets = snapshot.restoreUntrackedTargets ?? [];
  const hasConflictImpact = options.conflictSide !== undefined && unmerged.length > 0;
  const hasWorktreeImpact =
    worktreeDiff.stat.length > 0 || scopedDirtySubmodules.length > 0 || untrackedTargets.length > 0;
  const hasStagedImpact = stagedDiff.stat.length > 0;

  if (
    !hasWorktreeImpact &&
    !hasStagedImpact &&
    !hasConflictImpact &&
    !(unmerged.length > 0 && snapshot.inProgressOps.length > 0) &&
    uncertainties.length === 0
  ) {
    return { shouldPause: false, summaryLines: [], uncertainties: [], probeSpec, snapshot };
  }

  const summaryLines: string[] = [];
  const targets: string[] = [];
  if (options.worktree) targets.push("working tree");
  if (options.staged) targets.push("staged index");
  summaryLines.push(
    `Action: ${actionLabel} (${targets.join(" and ")}${options.source === undefined ? "" : ` from ${options.source}`}${options.conflictSide === undefined ? "" : `, --${options.conflictSide}`}${snapshot.effectiveRecurseSubmodules ? ", --recurse-submodules" : ""})`,
  );
  if (snapshot.status !== undefined) {
    summaryLines.push(
      `Repository: ${repoDisplayLabel(workspace, snapshot, targetDir)} (branch: ${snapshot.status.branchHead})`,
    );
  }
  if (snapshot.inProgressOps.length > 0) {
    summaryLines.push(`In-progress Git operation: ${snapshot.inProgressOps.join(", ")}`);
  }
  if (options.pathspecs.length > 0) {
    summaryLines.push(`Target path(s): ${options.pathspecs.slice(0, 10).join(", ")}${options.pathspecs.length > 10 ? ` (+${options.pathspecs.length - 10} more)` : ""}`);
  }
  if (worktreeDiff.stat.length > 0) {
    summaryLines.push("Would overwrite / discard working-tree changes:");
    summaryLines.push(worktreeDiff.stat);
  }
  if (untrackedTargets.length > 0) {
    summaryLines.push("Would overwrite untracked/ignored file(s) on disk:");
    summaryLines.push(...formatBoundedList(untrackedTargets));
  }
  if (scopedDirtySubmodules.length > 0) {
    summaryLines.push("Would discard uncommitted changes inside submodule(s):");
    summaryLines.push(...formatBoundedList(scopedDirtySubmodules));
  }
  if (stagedDiff.stat.length > 0) {
    summaryLines.push("Would unstage / overwrite staged changes:");
    summaryLines.push(stagedDiff.stat);
  }
  if (unmerged.length > 0) {
    summaryLines.push(`Unmerged/conflicted files in repository (${unmerged.length}):`);
    summaryLines.push(...formatBoundedList(unmerged));
  }

  return { shouldPause: true, summaryLines, uncertainties, probeSpec, snapshot };
}

async function analyzeRestoreCommand(
  cmd: DirectGitCommand,
  workspace: Workspace,
  targetDir: string,
  safeConfigOverrides: Array<{ key: string; value: string }>,
  configUncertainties: string[],
  signal: AbortSignal,
  timeoutMs: number,
): Promise<PreviewAnalysis> {
  let worktreeFlag = false;
  let stagedFlag = false;
  let source: string | undefined;
  let conflictSide: "ours" | "theirs" | "merge" | undefined;
  let patchMode = false;
  let help = false;
  let recurseSubmodules: "on" | "off" | "inherit" = "inherit";
  const uncertainties: string[] = [...configUncertainties];
  const pathspecs: string[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < cmd.args.length; i++) {
    const arg = cmd.args[i]!;
    if (afterDoubleDash) {
      pathspecs.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      help = true;
      continue;
    }
    if (arg === "-W" || arg === "--worktree") {
      worktreeFlag = true;
      continue;
    }
    if (arg === "-S" || arg === "--staged") {
      stagedFlag = true;
      continue;
    }
    if (arg === "-s" || arg === "--source") {
      const next = cmd.args[i + 1];
      if (next !== undefined) {
        source = next;
        i += 1;
      } else {
        uncertainties.push('Flag "-s/--source" is missing a revision argument.');
      }
      continue;
    }
    if (arg.startsWith("--source=")) {
      source = arg.slice("--source=".length);
      continue;
    }
    if (arg.startsWith("-s") && arg.length > 2) {
      source = arg.slice(2);
      continue;
    }
    if (arg === "--ours") {
      conflictSide = "ours";
      continue;
    }
    if (arg === "--theirs") {
      conflictSide = "theirs";
      continue;
    }
    if (arg === "-m" || arg === "--merge") {
      conflictSide = "merge";
      continue;
    }
    if (arg === "-p" || arg === "--patch") {
      patchMode = true;
      continue;
    }
    const recurseFlag = parseRecurseSubmodulesFlag(arg);
    if (recurseFlag !== undefined) {
      recurseSubmodules = recurseFlag;
      continue;
    }
    if (arg === "-q" || arg === "--quiet" || arg === "--overlay" || arg === "--no-overlay" || arg === "--ignore-unmerged" || arg === "--ignore-skip-worktree-bits" || arg === "--progress" || arg === "--no-progress") {
      continue;
    }
    if (arg === "--conflict" || arg.startsWith("--conflict=")) {
      conflictSide = "merge";
      if (arg === "--conflict") i += 1;
      continue;
    }
    if (arg === "--pathspec-from-file" || arg.startsWith("--pathspec-from-file=")) {
      uncertainties.push("Restore reads pathspecs from a file, which is not expanded during preview.");
      if (arg === "--pathspec-from-file") i += 1;
      continue;
    }
    if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1) {
      let unknown = false;
      for (let j = 1; j < arg.length; j++) {
        const flag = arg[j]!;
        if (flag === "h") help = true;
        else if (flag === "W") worktreeFlag = true;
        else if (flag === "S") stagedFlag = true;
        else if (flag === "p") patchMode = true;
        else if (flag === "m") conflictSide = "merge";
        else if (flag === "q") continue;
        else if (flag === "s") {
          const rest = arg.slice(j + 1);
          if (rest.length > 0) source = rest;
          else if (i + 1 < cmd.args.length) {
            source = cmd.args[i + 1];
            i += 1;
          } else {
            uncertainties.push('Flag "-s" is missing a revision argument.');
          }
          break;
        } else {
          unknown = true;
        }
      }
      if (unknown) uncertainties.push(`Unrecognized restore option "${arg}".`);
      continue;
    }
    if (arg.startsWith("-")) {
      uncertainties.push(`Unrecognized restore option "${arg}".`);
      continue;
    }
    pathspecs.push(arg);
  }

  if (cmd.hasDynamicExpansion) {
    uncertainties.push("Command contains dynamic shell expansion whose exact targets cannot be known ahead of time.");
  }

  if (help && uncertainties.length === 0) {
    const probeSpec: ProbeSpec = {
      targetDir,
      includeUntrackedInFingerprint: false,
      includeIgnoredInFingerprint: false,
      skipRepoProbe: true,
    };
    const snapshot = await probeGitRepoState(probeSpec, workspace, signal, timeoutMs);
    return { shouldPause: false, summaryLines: [], uncertainties: [], probeSpec, snapshot };
  }

  const worktree = worktreeFlag || !stagedFlag;
  const staged = stagedFlag;

  return await analyzeFileRestore(
    "git restore",
    {
      worktree,
      staged,
      ...(source === undefined ? {} : { source }),
      pathspecs,
      ...(conflictSide === undefined ? {} : { conflictSide }),
      patchMode,
      recurseSubmodules,
      safeConfigOverrides,
      rawTargetDirs: cmd.targetDirs,
      uncertainties,
    },
    workspace,
    targetDir,
    signal,
    timeoutMs,
  );
}

interface BranchSwitchIntent {
  actionLabel: string;
  targetRef?: string;
  createBranch?: string;
  forceCreateBranch?: string;
  orphanBranch?: string;
  detach: boolean;
  forceDiscard: boolean;
  mergeChanges: boolean;
  recurseSubmodules: "on" | "off" | "inherit";
  safeConfigOverrides: Array<{ key: string; value: string }>;
  rawTargetDirs: string[];
  uncertainties: string[];
}

async function analyzeBranchSwitch(
  intent: BranchSwitchIntent,
  workspace: Workspace,
  targetDir: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<PreviewAnalysis> {
  const probeTimeout = Math.min(Math.max(1000, timeoutMs), MAX_PROBE_TIMEOUT_MS);
  const uncertainties = [...intent.uncertainties];

  const effectiveTarget =
    intent.targetRef === "-"
      ? "@{-1}"
      : intent.targetRef ?? (intent.createBranch !== undefined || intent.forceCreateBranch !== undefined ? "HEAD" : undefined);

  const refSpecs: ProbeRefSpec[] = [];
  if (intent.orphanBranch === undefined && effectiveTarget !== undefined) {
    refSpecs.push({ rev: effectiveTarget, kind: "commit" });
    if (intent.targetRef !== undefined && intent.targetRef !== "-") {
      refSpecs.push({ rev: intent.targetRef, kind: "local-branch" });
      refSpecs.push({ rev: intent.targetRef, kind: "dwim-remote" });
    }
  }
  if (intent.createBranch !== undefined) {
    refSpecs.push({ rev: intent.createBranch, kind: "local-branch" });
  }
  if (intent.forceCreateBranch !== undefined) {
    refSpecs.push({ rev: intent.forceCreateBranch, kind: "local-branch" });
  }

  // Resolve DWIM remote target for ignored-collision checking if local ref doesn't exist
  let ignoredCollisionTargetRev: string | undefined;
  if (intent.orphanBranch === undefined && effectiveTarget !== undefined) {
    const repoCheck = await resolvePreviewGitRepoInfo(targetDir, signal, probeTimeout);
    if (repoCheck.kind === "repo") {
      const commitOid = await resolveGitRevisionOid(repoCheck.repoRoot, effectiveTarget, "commit", signal, probeTimeout);
      if (commitOid !== undefined) {
        ignoredCollisionTargetRev = effectiveTarget;
      } else if (intent.targetRef !== undefined && intent.targetRef !== "-") {
        const dwim = await resolveDwimRemoteBranchOid(repoCheck.repoRoot, intent.targetRef, signal, probeTimeout);
        if (dwim !== undefined) ignoredCollisionTargetRev = dwim.remoteRef;
      }
    }
  }

  const probeSpec: ProbeSpec = {
    targetDir,
    rawTargetDirs: intent.rawTargetDirs,
    includeUntrackedInFingerprint: true,
    includeIgnoredInFingerprint: false,
    recurseSubmodules: intent.recurseSubmodules,
    ...(intent.safeConfigOverrides.length === 0 ? {} : { safeConfigOverrides: intent.safeConfigOverrides }),
    ...(refSpecs.length === 0 ? {} : { refSpecs }),
    ...(ignoredCollisionTargetRev === undefined ? {} : { ignoredCollisionTargetRev }),
  };
  const snapshot = await probeGitRepoState(probeSpec, workspace, signal, timeoutMs);
  if (snapshot.repoRoot === undefined) {
    if (snapshot.notAGitRepo === true && uncertainties.length === 0) {
      return { shouldPause: false, summaryLines: [], uncertainties: [], probeSpec, snapshot };
    }
    if (snapshot.probeError !== undefined) {
      uncertainties.push(`Could not inspect repository: ${snapshot.probeError}`);
    }
    return { shouldPause: true, summaryLines: [`Action: ${intent.actionLabel}`], uncertainties, probeSpec, snapshot };
  }

  if (snapshot.probeError !== undefined) {
    uncertainties.push(`Could not inspect full repository status: ${snapshot.probeError}`);
  }
  if (snapshot.filtersDisabledError !== undefined) {
    uncertainties.push(`Could not disable Git filters for read-only inspection: ${snapshot.filtersDisabledError}`);
  } else if (
    snapshot.filterOverrides.length > 0 &&
    ((snapshot.status?.stagedFiles.length ?? 0) > 0 || (snapshot.status?.unstagedFiles.length ?? 0) > 0)
  ) {
    uncertainties.push(
      "Configured Git file-conversion filters were disabled during the read-only check, so filtered files may appear modified.",
    );
  }
  if (snapshot.status?.truncated) {
    uncertainties.push("Repository status output was truncated; additional files may be affected.");
  }
  if (snapshot.workspaceSubdirScoped) {
    uncertainties.push(
      "Workspace is a subdirectory of a larger Git repository; switching branches may also affect files outside the workspace roots (not disclosed before approval).",
    );
  }

  let forceOverwritesExistingBranch = false;
  if (intent.forceCreateBranch !== undefined) {
    forceOverwritesExistingBranch = await localBranchExists(
      snapshot.repoRoot,
      intent.forceCreateBranch,
      signal,
      probeTimeout,
    );
  }

  let targetOid: string | undefined;
  let willDetachHead = intent.detach;
  if (intent.orphanBranch === undefined && effectiveTarget !== undefined) {
    targetOid = await resolveGitRevisionOid(snapshot.repoRoot, effectiveTarget, "commit", signal, probeTimeout);
    if (targetOid === undefined && intent.targetRef !== undefined && intent.targetRef !== "-") {
      const dwim = await resolveDwimRemoteBranchOid(snapshot.repoRoot, intent.targetRef, signal, probeTimeout);
      if (dwim !== undefined) {
        targetOid = dwim.oid;
      }
    }
    if (targetOid === undefined) {
      uncertainties.push(`Target "${intent.targetRef ?? effectiveTarget}" could not be resolved to a commit or branch.`);
    } else if (
      intent.actionLabel === "git checkout" &&
      intent.createBranch === undefined &&
      intent.forceCreateBranch === undefined &&
      intent.targetRef !== undefined &&
      intent.targetRef !== "-"
    ) {
      const isLocal = await localBranchExists(snapshot.repoRoot, intent.targetRef, signal, probeTimeout);
      if (!isLocal) {
        const dwim = await resolveDwimRemoteBranchOid(snapshot.repoRoot, intent.targetRef, signal, probeTimeout);
        if (dwim === undefined) {
          willDetachHead = true;
        }
      }
    }
  }

  const currentlyDetached = snapshot.status?.branchHead === "(detached)";
  let leavingOrphanedDetachedCommits = false;
  if (
    currentlyDetached &&
    snapshot.status?.branchOid !== undefined &&
    snapshot.status.branchOid !== "(initial)" &&
    intent.createBranch === undefined &&
    intent.forceCreateBranch === undefined
  ) {
    const contained = await isCommitContainedInAnyBranch(
      snapshot.repoRoot,
      snapshot.status.branchOid,
      signal,
      probeTimeout,
    );
    leavingOrphanedDetachedCommits = !contained;
  }

  const branchOid = snapshot.status?.branchOid;
  const targetDiffersFromHead =
    targetOid !== undefined &&
    branchOid !== undefined &&
    branchOid !== "(initial)" &&
    targetOid !== branchOid;

  let collidingTracked: string[] = [];
  let collidingUntracked: string[] = [];
  let changedBetweenCommits = 0;

  if (targetDiffersFromHead && targetOid !== undefined) {
    const diffPaths = await diffChangedPaths(
      snapshot.repoRoot,
      "HEAD",
      targetOid,
      snapshot.scopePaths,
      signal,
      probeTimeout,
    );
    if (diffPaths.error !== undefined) {
      uncertainties.push(`Could not compare HEAD with target revision: ${diffPaths.error}`);
    }
    if (diffPaths.truncated) {
      uncertainties.push("File list between current HEAD and target was truncated; additional collisions may exist.");
    }
    changedBetweenCommits = diffPaths.paths.length;
    const targetIndex = buildTargetPathCollisionIndex(diffPaths.paths);
    const dirtyTracked = new Set([
      ...(snapshot.status?.stagedFiles.map((f) => normalizeGitRelPath(f.path)) ?? []),
      ...(snapshot.status?.unstagedFiles.map((f) => normalizeGitRelPath(f.path)) ?? []),
      ...(snapshot.status?.unmergedFiles.map(normalizeGitRelPath) ?? []),
    ]);
    collidingTracked = [...dirtyTracked].filter((p) => pathCollidesWithTargetIndex(p, targetIndex));
    collidingUntracked = (snapshot.status?.untrackedFiles ?? [])
      .map(normalizeGitRelPath)
      .filter((p) => pathCollidesWithTargetIndex(p, targetIndex));
  }

  const collidingIgnored = snapshot.collidingIgnored?.paths ?? [];
  if (snapshot.collidingIgnored?.error !== undefined) {
    uncertainties.push(`Could not check ignored-file collisions: ${snapshot.collidingIgnored.error}`);
  }
  if (snapshot.collidingIgnored?.truncated) {
    uncertainties.push(
      "Ignored-file collision inspection hit a size, entry, or depth limit; additional ignored files or edits may not be detected automatically.",
    );
  }
  if (snapshot.collidingUntrackedFingerprintTruncated) {
    uncertainties.push(
      "Colliding untracked-file content inspection hit a size, entry, or depth limit; subsequent edits to uninspected files may not invalidate this preview automatically.",
    );
  }
  if (snapshot.submoduleProbeError !== undefined) {
    uncertainties.push(snapshot.submoduleProbeError);
  }

  const stagedCount = snapshot.status?.stagedFiles.length ?? 0;
  const unstagedCount = snapshot.status?.unstagedFiles.length ?? 0;
  const unmergedCount = snapshot.status?.unmergedFiles.length ?? 0;
  const dirtySubmoduleCount = snapshot.effectiveRecurseSubmodules ? (snapshot.status?.dirtySubmodules.length ?? 0) : 0;
  const hasDirtyTracked = stagedCount > 0 || unstagedCount > 0 || unmergedCount > 0 || dirtySubmoduleCount > 0;

  if (
    !hasDirtyTracked &&
    collidingUntracked.length === 0 &&
    collidingIgnored.length === 0 &&
    !willDetachHead &&
    !currentlyDetached &&
    !forceOverwritesExistingBranch &&
    intent.orphanBranch === undefined &&
    snapshot.inProgressOps.length === 0 &&
    uncertainties.length === 0
  ) {
    return { shouldPause: false, summaryLines: [], uncertainties: [], probeSpec, snapshot };
  }

  const summaryLines: string[] = [];
  const targetDesc =
    intent.orphanBranch !== undefined
      ? `orphan branch "${intent.orphanBranch}"`
      : intent.forceCreateBranch !== undefined
        ? `force-create branch "${intent.forceCreateBranch}"${intent.targetRef ? ` at ${intent.targetRef}` : ""}`
        : intent.createBranch !== undefined
          ? `create branch "${intent.createBranch}"${intent.targetRef ? ` at ${intent.targetRef}` : ""}`
          : intent.targetRef ?? "current branch";
  summaryLines.push(
    `Action: ${intent.actionLabel} -> ${targetDesc}${intent.forceDiscard ? " (force / discard local changes)" : ""}${intent.mergeChanges ? " (merge local changes)" : ""}${snapshot.effectiveRecurseSubmodules ? " (--recurse-submodules)" : ""}`,
  );
  if (snapshot.status !== undefined) {
    summaryLines.push(
      `Repository: ${repoDisplayLabel(workspace, snapshot, targetDir)} (current: ${snapshot.status.branchHead}, HEAD: ${snapshot.status.branchOid.slice(0, 12)})`,
    );
  }
  if (snapshot.inProgressOps.length > 0) {
    summaryLines.push(`In-progress Git operation: ${snapshot.inProgressOps.join(", ")}`);
  }
  if (intent.orphanBranch !== undefined) {
    summaryLines.push(`Would switch to a new orphan branch "${intent.orphanBranch}" with an unrelated history.`);
  }
  if (forceOverwritesExistingBranch && intent.forceCreateBranch !== undefined) {
    summaryLines.push(`Would reset existing local branch "${intent.forceCreateBranch}" to ${targetOid?.slice(0, 12) ?? "target commit"}.`);
  }
  if (willDetachHead) {
    summaryLines.push("Would leave HEAD detached (not on any branch).");
  }
  if (currentlyDetached) {
    summaryLines.push(
      leavingOrphanedDetachedCommits
        ? `Currently on detached HEAD (${branchOid?.slice(0, 12)}) not contained in any local branch; switching away may orphan commits.`
        : `Currently on detached HEAD (${branchOid?.slice(0, 12)}).`,
    );
  }
  if (targetDiffersFromHead) {
    summaryLines.push(`Target differs from HEAD in ${changedBetweenCommits} file(s).`);
  }
  if (intent.forceDiscard && hasDirtyTracked) {
    const allDirty = [
      ...new Set([
        ...(snapshot.status?.stagedFiles.map((f) => f.path) ?? []),
        ...(snapshot.status?.unstagedFiles.map((f) => f.path) ?? []),
        ...(snapshot.status?.unmergedFiles ?? []),
        ...(snapshot.effectiveRecurseSubmodules ? (snapshot.status?.dirtySubmodules ?? []) : []),
      ]),
    ];
    summaryLines.push(`Force option would permanently discard local changes in ${allDirty.length} tracked item(s):`);
    summaryLines.push(...formatBoundedList(allDirty));
  } else if (hasDirtyTracked) {
    if (collidingTracked.length > 0) {
      summaryLines.push(
        `Local changes overlap with files changed on the target (${collidingTracked.length} file(s)); switch may fail or conflict:`,
      );
      summaryLines.push(...formatBoundedList(collidingTracked));
    }
    if (stagedCount > 0) {
      summaryLines.push(`Staged changes (${stagedCount} file(s)) would carry over or conflict:`);
      summaryLines.push(...formatBoundedList(snapshot.status!.stagedFiles.map((f) => f.path)));
    }
    if (unstagedCount > 0) {
      summaryLines.push(`Uncommitted working-tree edits (${unstagedCount} file(s)) would carry over or conflict:`);
      summaryLines.push(...formatBoundedList(snapshot.status!.unstagedFiles.map((f) => f.path)));
    }
    if (dirtySubmoduleCount > 0) {
      summaryLines.push(`Dirty submodule(s) (${dirtySubmoduleCount}) may be updated or reset:`);
      summaryLines.push(...formatBoundedList(snapshot.status!.dirtySubmodules));
    }
    if (unmergedCount > 0) {
      summaryLines.push(`Unmerged/conflicted files (${unmergedCount}):`);
      summaryLines.push(...formatBoundedList(snapshot.status!.unmergedFiles));
    }
  }
  if (collidingUntracked.length > 0) {
    summaryLines.push(`Untracked files collide with files in the target commit (${collidingUntracked.length}):`);
    summaryLines.push(...formatBoundedList(collidingUntracked));
  }
  if (collidingIgnored.length > 0) {
    summaryLines.push(
      `Ignored files would be overwritten by files tracked on the target (${collidingIgnored.length}):`,
    );
    summaryLines.push(...formatBoundedList(collidingIgnored));
  }

  return { shouldPause: true, summaryLines, uncertainties, probeSpec, snapshot };
}

async function analyzeSwitchCommand(
  cmd: DirectGitCommand,
  workspace: Workspace,
  targetDir: string,
  safeConfigOverrides: Array<{ key: string; value: string }>,
  configUncertainties: string[],
  signal: AbortSignal,
  timeoutMs: number,
): Promise<PreviewAnalysis> {
  let createBranch: string | undefined;
  let forceCreateBranch: string | undefined;
  let orphanBranch: string | undefined;
  let detach = false;
  let forceDiscard = false;
  let mergeChanges = false;
  let help = false;
  let recurseSubmodules: "on" | "off" | "inherit" = "inherit";
  const uncertainties: string[] = [...configUncertainties];
  const positional: string[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < cmd.args.length; i++) {
    const arg = cmd.args[i]!;
    if (afterDoubleDash) {
      positional.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      help = true;
      continue;
    }
    if (arg === "-c" || arg === "--create") {
      if (i + 1 < cmd.args.length) {
        createBranch = cmd.args[++i];
      } else {
        uncertainties.push('Flag "-c/--create" is missing a branch name.');
      }
      continue;
    }
    if (arg.startsWith("--create=")) {
      createBranch = arg.slice("--create=".length);
      continue;
    }
    if (arg === "-C" || arg === "--force-create") {
      if (i + 1 < cmd.args.length) {
        forceCreateBranch = cmd.args[++i];
      } else {
        uncertainties.push('Flag "-C/--force-create" is missing a branch name.');
      }
      continue;
    }
    if (arg.startsWith("--force-create=")) {
      forceCreateBranch = arg.slice("--force-create=".length);
      continue;
    }
    if (arg === "--orphan") {
      if (i + 1 < cmd.args.length) {
        orphanBranch = cmd.args[++i];
      } else {
        uncertainties.push('Flag "--orphan" is missing a branch name.');
      }
      continue;
    }
    if (arg.startsWith("--orphan=")) {
      orphanBranch = arg.slice("--orphan=".length);
      continue;
    }
    if (arg === "-d" || arg === "--detach") {
      detach = true;
      continue;
    }
    if (arg === "-f" || arg === "--force" || arg === "--discard-changes") {
      forceDiscard = true;
      continue;
    }
    if (arg === "-m" || arg === "--merge") {
      mergeChanges = true;
      continue;
    }
    if (arg === "--conflict" || arg.startsWith("--conflict=")) {
      mergeChanges = true;
      if (arg === "--conflict") i += 1;
      continue;
    }
    const recurseFlag = parseRecurseSubmodulesFlag(arg);
    if (recurseFlag !== undefined) {
      recurseSubmodules = recurseFlag;
      continue;
    }
    if (
      arg === "-q" ||
      arg === "--quiet" ||
      arg === "-t" ||
      arg === "--track" ||
      arg.startsWith("--track=") ||
      arg === "--no-track" ||
      arg === "--guess" ||
      arg === "--no-guess" ||
      arg === "--progress" ||
      arg === "--no-progress" ||
      arg === "--ignore-other-worktrees"
    ) {
      continue;
    }
    if (arg === "-") {
      positional.push(arg);
      continue;
    }
    if (arg.startsWith("-")) {
      uncertainties.push(`Unrecognized switch option "${arg}".`);
      continue;
    }
    positional.push(arg);
  }

  if (cmd.hasDynamicExpansion) {
    uncertainties.push("Command contains dynamic shell expansion whose exact target cannot be known ahead of time.");
  }
  if (help && uncertainties.length === 0) {
    const probeSpec: ProbeSpec = {
      targetDir,
      includeUntrackedInFingerprint: true,
      includeIgnoredInFingerprint: false,
      skipRepoProbe: true,
    };
    const snapshot = await probeGitRepoState(probeSpec, workspace, signal, timeoutMs);
    return { shouldPause: false, summaryLines: [], uncertainties: [], probeSpec, snapshot };
  }
  if (positional.length > 1) {
    uncertainties.push("Multiple positional arguments to git switch could not be disambiguated.");
  }

  return await analyzeBranchSwitch(
    {
      actionLabel: "git switch",
      ...(positional[0] === undefined ? {} : { targetRef: positional[0] }),
      ...(createBranch === undefined ? {} : { createBranch }),
      ...(forceCreateBranch === undefined ? {} : { forceCreateBranch }),
      ...(orphanBranch === undefined ? {} : { orphanBranch }),
      detach,
      forceDiscard,
      mergeChanges,
      recurseSubmodules,
      safeConfigOverrides,
      rawTargetDirs: cmd.targetDirs,
      uncertainties,
    },
    workspace,
    targetDir,
    signal,
    timeoutMs,
  );
}

async function analyzeCheckoutCommand(
  cmd: DirectGitCommand,
  workspace: Workspace,
  targetDir: string,
  safeConfigOverrides: Array<{ key: string; value: string }>,
  configUncertainties: string[],
  signal: AbortSignal,
  timeoutMs: number,
): Promise<PreviewAnalysis> {
  const probeTimeout = Math.min(Math.max(1000, timeoutMs), MAX_PROBE_TIMEOUT_MS);
  let createBranch: string | undefined;
  let forceCreateBranch: string | undefined;
  let orphanBranch: string | undefined;
  let detach = false;
  let forceDiscard = false;
  let mergeChanges = false;
  let conflictSide: "ours" | "theirs" | "merge" | undefined;
  let patchMode = false;
  let explicitTrack = false;
  let help = false;
  let recurseSubmodules: "on" | "off" | "inherit" = "inherit";
  const uncertainties: string[] = [...configUncertainties];
  const positionalBeforeDash: string[] = [];
  const pathspecsAfterDash: string[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < cmd.args.length; i++) {
    const arg = cmd.args[i]!;
    if (afterDoubleDash) {
      pathspecsAfterDash.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      help = true;
      continue;
    }
    if (arg === "-b") {
      if (i + 1 < cmd.args.length) createBranch = cmd.args[++i];
      else uncertainties.push('Flag "-b" is missing a branch name.');
      continue;
    }
    if (arg === "-B") {
      if (i + 1 < cmd.args.length) forceCreateBranch = cmd.args[++i];
      else uncertainties.push('Flag "-B" is missing a branch name.');
      continue;
    }
    if (arg === "--orphan") {
      if (i + 1 < cmd.args.length) orphanBranch = cmd.args[++i];
      else uncertainties.push('Flag "--orphan" is missing a branch name.');
      continue;
    }
    if (arg.startsWith("--orphan=")) {
      orphanBranch = arg.slice("--orphan=".length);
      continue;
    }
    if (arg === "-d" || arg === "--detach") {
      detach = true;
      continue;
    }
    if (arg === "-f" || arg === "--force") {
      forceDiscard = true;
      continue;
    }
    if (arg === "-m" || arg === "--merge") {
      mergeChanges = true;
      conflictSide = "merge";
      continue;
    }
    if (arg === "--ours") {
      conflictSide = "ours";
      continue;
    }
    if (arg === "--theirs") {
      conflictSide = "theirs";
      continue;
    }
    if (arg === "-p" || arg === "--patch") {
      patchMode = true;
      continue;
    }
    if (arg === "-t" || arg === "--track" || arg.startsWith("--track=")) {
      explicitTrack = true;
      continue;
    }
    const recurseFlag = parseRecurseSubmodulesFlag(arg);
    if (recurseFlag !== undefined) {
      recurseSubmodules = recurseFlag;
      continue;
    }
    if (
      arg === "-q" ||
      arg === "--quiet" ||
      arg === "--no-track" ||
      arg === "--guess" ||
      arg === "--no-guess" ||
      arg === "--overlay" ||
      arg === "--no-overlay" ||
      arg === "--progress" ||
      arg === "--no-progress" ||
      arg === "--ignore-other-worktrees" ||
      arg === "--ignore-skip-worktree-bits" ||
      arg === "-l"
    ) {
      continue;
    }
    if (arg === "--conflict" || arg.startsWith("--conflict=")) {
      mergeChanges = true;
      conflictSide = "merge";
      if (arg === "--conflict") i += 1;
      continue;
    }
    if (arg === "--pathspec-from-file" || arg.startsWith("--pathspec-from-file=")) {
      uncertainties.push("Checkout reads pathspecs from a file, which is not expanded during preview.");
      if (arg === "--pathspec-from-file") i += 1;
      continue;
    }
    if (arg === "-") {
      positionalBeforeDash.push(arg);
      continue;
    }
    if (arg.startsWith("-")) {
      uncertainties.push(`Unrecognized checkout option "${arg}".`);
      continue;
    }
    positionalBeforeDash.push(arg);
  }

  if (cmd.hasDynamicExpansion) {
    uncertainties.push("Command contains dynamic shell expansion whose exact targets cannot be known ahead of time.");
  }

  if (help && uncertainties.length === 0) {
    const probeSpec: ProbeSpec = {
      targetDir,
      includeUntrackedInFingerprint: true,
      includeIgnoredInFingerprint: false,
      skipRepoProbe: true,
    };
    const snapshot = await probeGitRepoState(probeSpec, workspace, signal, timeoutMs);
    return { shouldPause: false, summaryLines: [], uncertainties: [], probeSpec, snapshot };
  }

  if (afterDoubleDash || patchMode || conflictSide === "ours" || conflictSide === "theirs") {
    const source = positionalBeforeDash[0];
    if (positionalBeforeDash.length > 1) {
      uncertainties.push("Multiple revision arguments before -- could not be disambiguated.");
    }
    return await analyzeFileRestore(
      "git checkout",
      {
        worktree: true,
        staged: source !== undefined,
        ...(source === undefined ? {} : { source }),
        pathspecs: pathspecsAfterDash,
        ...(conflictSide === undefined ? {} : { conflictSide }),
        patchMode,
        recurseSubmodules,
        safeConfigOverrides,
        rawTargetDirs: cmd.targetDirs,
        uncertainties,
      },
      workspace,
      targetDir,
      signal,
      timeoutMs,
    );
  }

  if (
    createBranch !== undefined ||
    forceCreateBranch !== undefined ||
    orphanBranch !== undefined ||
    detach ||
    explicitTrack
  ) {
    if (positionalBeforeDash.length > 1) {
      uncertainties.push("Multiple positional arguments to branch checkout could not be disambiguated.");
    }
    return await analyzeBranchSwitch(
      {
        actionLabel: "git checkout",
        ...(positionalBeforeDash[0] === undefined ? {} : { targetRef: positionalBeforeDash[0] }),
        ...(createBranch === undefined ? {} : { createBranch }),
        ...(forceCreateBranch === undefined ? {} : { forceCreateBranch }),
        ...(orphanBranch === undefined ? {} : { orphanBranch }),
        detach,
        forceDiscard,
        mergeChanges,
        recurseSubmodules,
        safeConfigOverrides,
        rawTargetDirs: cmd.targetDirs,
        uncertainties,
      },
      workspace,
      targetDir,
      signal,
      timeoutMs,
    );
  }

  if (positionalBeforeDash.length === 0) {
    return await analyzeBranchSwitch(
      {
        actionLabel: "git checkout",
        detach: false,
        forceDiscard,
        mergeChanges,
        recurseSubmodules,
        safeConfigOverrides,
        rawTargetDirs: cmd.targetDirs,
        uncertainties,
      },
      workspace,
      targetDir,
      signal,
      timeoutMs,
    );
  }

  // Disambiguate positional arguments first, then delegate so probeSpec and snapshot always match!
  const checkoutRepo = await resolvePreviewGitRepoInfo(targetDir, signal, probeTimeout);
  if (checkoutRepo.kind !== "repo") {
    const probeSpec: ProbeSpec = {
      targetDir,
      rawTargetDirs: cmd.targetDirs,
      includeUntrackedInFingerprint: true,
      includeIgnoredInFingerprint: false,
    };
    const snapshot = await probeGitRepoState(probeSpec, workspace, signal, timeoutMs);
    if (checkoutRepo.kind === "not-repo" && snapshot.notAGitRepo === true && uncertainties.length === 0) {
      return { shouldPause: false, summaryLines: [], uncertainties: [], probeSpec, snapshot };
    }
    if (checkoutRepo.kind === "error") {
      uncertainties.push(`Could not inspect repository: ${checkoutRepo.error}`);
    } else if (snapshot.probeError !== undefined) {
      uncertainties.push(`Could not inspect repository: ${snapshot.probeError}`);
    }
    return { shouldPause: true, summaryLines: ["Action: git checkout"], uncertainties, probeSpec, snapshot };
  }
  const repoRoot = checkoutRepo.repoRoot;

  if (positionalBeforeDash.length === 1) {
    const arg = positionalBeforeDash[0]!;
    if (arg === "-") {
      return await analyzeBranchSwitch(
        {
          actionLabel: "git checkout",
          targetRef: "-",
          detach: false,
          forceDiscard,
          mergeChanges,
          recurseSubmodules,
          safeConfigOverrides,
          rawTargetDirs: cmd.targetDirs,
          uncertainties,
        },
        workspace,
        targetDir,
        signal,
        timeoutMs,
      );
    }

    const commitOid = await resolveGitRevisionOid(repoRoot, arg, "commit", signal, probeTimeout);
    const dwim = commitOid === undefined ? await resolveDwimRemoteBranchOid(repoRoot, arg, signal, probeTimeout) : undefined;
    const withinWorkspace = checkPathspecsWithinWorkspace(workspace, targetDir, [arg]);
    let isPath = false;
    if (withinWorkspace) {
      const candidateFsPath = path.resolve(targetDir, arg);
      const existsOnDisk = fs.existsSync(candidateFsPath);
      const trackedInIndex =
        !existsOnDisk
          ? (
              await runPreviewGit(["--literal-pathspecs", "ls-files", "--error-unmatch", "--", arg], targetDir, signal, {
                timeoutMs: probeTimeout,
                maxStdoutBytes: 4096,
              })
            ).exitCode === 0
          : false;
      isPath = existsOnDisk || trackedInIndex;
    }
    const isRef = commitOid !== undefined || dwim !== undefined;

    if (isPath && !isRef) {
      return await analyzeFileRestore(
        "git checkout",
        {
          worktree: true,
          staged: false,
          pathspecs: [arg],
          ...(conflictSide === undefined ? {} : { conflictSide }),
          patchMode: false,
          recurseSubmodules,
          safeConfigOverrides,
          rawTargetDirs: cmd.targetDirs,
          uncertainties,
        },
        workspace,
        targetDir,
        signal,
        timeoutMs,
      );
    }
    if (isRef && isPath) {
      uncertainties.push(`"${arg}" matches both a Git revision and a path; use "--" to disambiguate.`);
    }
    return await analyzeBranchSwitch(
      {
        actionLabel: "git checkout",
        targetRef: arg,
        detach: false,
        forceDiscard,
        mergeChanges,
        recurseSubmodules,
        safeConfigOverrides,
        rawTargetDirs: cmd.targetDirs,
        uncertainties,
      },
      workspace,
      targetDir,
      signal,
      timeoutMs,
    );
  }

  const first = positionalBeforeDash[0]!;
  const firstTreeOid = await resolveGitRevisionOid(repoRoot, first, "tree", signal, probeTimeout);
  if (firstTreeOid !== undefined) {
    return await analyzeFileRestore(
      "git checkout",
      {
        worktree: true,
        staged: true,
        source: first,
        pathspecs: positionalBeforeDash.slice(1),
        ...(conflictSide === undefined ? {} : { conflictSide }),
        patchMode: false,
        recurseSubmodules,
        safeConfigOverrides,
        rawTargetDirs: cmd.targetDirs,
        uncertainties,
      },
      workspace,
      targetDir,
      signal,
      timeoutMs,
    );
  }

  return await analyzeFileRestore(
    "git checkout",
    {
      worktree: true,
      staged: false,
      pathspecs: positionalBeforeDash,
      ...(conflictSide === undefined ? {} : { conflictSide }),
      patchMode: false,
      recurseSubmodules,
      safeConfigOverrides,
      rawTargetDirs: cmd.targetDirs,
      uncertainties,
    },
    workspace,
    targetDir,
    signal,
    timeoutMs,
  );
}

async function analyzeComplexCommand(
  cmd: ComplexGitCommand,
  workspace: Workspace,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<PreviewAnalysis> {
  const { dir, outsideWorkspace } = cmd.hasDynamicTargetDir
    ? { dir: workspace.cwd, outsideWorkspace: false }
    : resolveTargetDir(workspace, cmd.hintTargetDirs);
  const includeIgnored = cmd.subcommands.includes("clean");
  const probeSpec: ProbeSpec = {
    targetDir: dir,
    ...(cmd.hasDynamicTargetDir ? {} : { rawTargetDirs: cmd.hintTargetDirs }),
    includeUntrackedInFingerprint: true,
    includeIgnoredInFingerprint: includeIgnored,
    skipRepoProbe: outsideWorkspace || cmd.hasDynamicTargetDir,
  };
  const snapshot = await probeGitRepoState(probeSpec, workspace, signal, timeoutMs);
  const uncertainties = [...cmd.reasons];
  if (cmd.hasDynamicTargetDir) {
    uncertainties.push("Target directory uses dynamic shell expansion and cannot be resolved ahead of time.");
  } else if (outsideWorkspace) {
    uncertainties.push("Target directory is outside the workspace roots, so repository state was not inspected.");
  } else if (snapshot.filtersDisabledError !== undefined) {
    uncertainties.push(`Could not disable Git filters for read-only inspection: ${snapshot.filtersDisabledError}`);
  } else if (snapshot.repoRoot === undefined) {
    uncertainties.push(
      snapshot.probeError !== undefined
        ? `Could not inspect repository: ${snapshot.probeError}`
        : "Starting directory is not a Git repository, but a chained step may enter a repository before the Git command runs.",
    );
  } else if (snapshot.probeError !== undefined) {
    uncertainties.push(`Could not inspect full repository status: ${snapshot.probeError}`);
  } else if (snapshot.status?.truncated) {
    uncertainties.push("Repository status output was truncated.");
  }

  const summaryLines: string[] = [];
  summaryLines.push(`Action: compound shell command containing git ${cmd.subcommands.join(", ")}`);
  if (snapshot.repoRoot !== undefined && snapshot.status !== undefined) {
    summaryLines.push(
      `Current repository snapshot (${repoDisplayLabel(workspace, snapshot, dir)}, branch: ${snapshot.status.branchHead}, HEAD: ${snapshot.status.branchOid.slice(0, 12)}):`,
    );
    if (snapshot.inProgressOps.length > 0) {
      summaryLines.push(`  - In-progress operation: ${snapshot.inProgressOps.join(", ")}`);
    }
    summaryLines.push(
      `  - Staged: ${snapshot.status.stagedFiles.length}, Unstaged tracked: ${snapshot.status.unstagedFiles.length}, Conflicted: ${snapshot.status.unmergedFiles.length}, Untracked: ${snapshot.status.untrackedFiles.length}`,
    );
  }

  return {
    shouldPause: true,
    summaryLines,
    uncertainties,
    probeSpec,
    snapshot,
  };
}

export interface PendingGitPreview {
  id: string;
  sessionId: string;
  cwd: string;
  command: string;
  shellKind: PreviewShellKind;
  background: boolean;
  persistent: boolean;
  yieldMs?: number;
  stateFingerprint: string;
  probeSpec: ProbeSpec;
  createdAt: number;
}

export interface VerifiedGitPreview {
  stateFingerprint: string;
  probeSpec: ProbeSpec;
}

export type GitPreviewOutcome =
  | { action: "execute"; verifiedPreview?: VerifiedGitPreview }
  | {
      action: "preview";
      previewId: string;
      output: string;
      rawOutput: Record<string, unknown>;
    };

export interface GitPreviewRequest {
  sessionId: string;
  workspace: Workspace;
  command: string;
  background: boolean;
  persistent: boolean;
  yieldMs?: number;
  previewId?: string;
  notice?: string;
  shellKind?: PreviewShellKind;
  timeoutMs: number;
  signal: AbortSignal;
  store: Map<string, PendingGitPreview>;
}

function storePendingPreview(
  store: Map<string, PendingGitPreview>,
  entry: PendingGitPreview,
): void {
  store.set(entry.id, entry);
  while (store.size > MAX_PENDING_PREVIEWS_PER_SESSION) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

function formatPreviewOutput(
  command: string,
  background: boolean,
  previewId: string,
  summaryLines: readonly string[],
  uncertainties: readonly string[],
  notice?: string,
): string {
  const lines: string[] = ["Git consequence preview (command not executed):"];
  if (notice !== undefined) {
    lines.push(`Note: ${notice}`);
  }
  lines.push(`Command: ${command}${background ? " (background)" : ""}`);
  if (summaryLines.length > 0) {
    lines.push("");
    lines.push(...summaryLines);
  }
  if (uncertainties.length > 0) {
    lines.push("");
    lines.push("Uncertainty:");
    for (const note of uncertainties) {
      lines.push(`  - ${note}`);
    }
  }
  lines.push("");
  lines.push(`preview_id: ${previewId}`);
  lines.push(
    "To proceed, repeat this exact shell call with preview_id set to the value above, or choose a different action.",
  );
  return truncateMiddle(lines.join("\n"), MAX_MODEL_OUTPUT_CHARS);
}

export async function isVerifiedGitPreviewStillFresh(
  verified: VerifiedGitPreview,
  workspace: Workspace,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  throwIfAborted(signal);
  const budgetMs = Math.min(Math.max(1, timeoutMs), MAX_PROBE_TIMEOUT_MS);
  const deadlineController = new AbortController();
  const timer = setTimeout(() => deadlineController.abort(new Error("Git preview check timed out.")), budgetMs);
  timer.unref?.();
  const combinedSignal = AbortSignal.any([signal, deadlineController.signal]);
  try {
    const current = await probeGitRepoState(verified.probeSpec, workspace, combinedSignal, budgetMs);
    return current.fingerprint === verified.stateFingerprint;
  } catch (error) {
    if (signal.aborted) throw abortError();
    if (deadlineController.signal.aborted) return false;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function evaluateGitCommandPreview(
  request: GitPreviewRequest,
): Promise<GitPreviewOutcome> {
  throwIfAborted(request.signal);
  const effectiveShellKind = request.shellKind ?? detectShell().kind;
  const classified = classifyShellGitCommand(request.command, effectiveShellKind);
  if (classified.kind === "none") {
    return { action: "execute" };
  }

  const budgetMs = Math.min(Math.max(1, request.timeoutMs), MAX_PROBE_TIMEOUT_MS);
  const deadlineController = new AbortController();
  const deadlineTimer = setTimeout(
    () => deadlineController.abort(new Error("Git preview check timed out.")),
    budgetMs,
  );
  deadlineTimer.unref?.();
  const probeSignal = AbortSignal.any([request.signal, deadlineController.signal]);

  try {
    let staleOrInvalidNotice: string | undefined = request.notice;
    if (request.previewId !== undefined) {
      const existing = request.store.get(request.previewId);
      if (existing === undefined) {
        staleOrInvalidNotice =
          "The provided preview_id is invalid, expired, or has already been used. Generated a fresh preview.";
      } else if (Date.now() - existing.createdAt > PREVIEW_TTL_MS) {
        request.store.delete(request.previewId);
        staleOrInvalidNotice =
          "The provided preview_id has expired. Generated a fresh preview.";
      } else if (
        existing.sessionId !== request.sessionId ||
        existing.cwd !== request.workspace.cwd ||
        existing.command !== request.command ||
        existing.shellKind !== effectiveShellKind ||
        existing.background !== request.background ||
        existing.persistent !== request.persistent ||
        existing.yieldMs !== request.yieldMs
      ) {
        staleOrInvalidNotice =
          "The provided preview_id does not match this exact command, working directory, session, or execution mode. Generated a fresh preview.";
      } else {
        request.store.delete(request.previewId);
        const currentSnapshot = await probeGitRepoState(
          existing.probeSpec,
          request.workspace,
          probeSignal,
          budgetMs,
        );
        if (currentSnapshot.fingerprint === existing.stateFingerprint) {
          return {
            action: "execute",
            verifiedPreview: {
              stateFingerprint: existing.stateFingerprint,
              probeSpec: existing.probeSpec,
            },
          };
        }
        staleOrInvalidNotice =
          "Repository state changed since the previous preview. Review the refreshed preview before proceeding.";
      }
    }

    let analysis: PreviewAnalysis;
    if (classified.kind === "complex") {
      analysis = await analyzeComplexCommand(classified, request.workspace, probeSignal, budgetMs);
    } else if (classified.hasDynamicTargetDir) {
      const probeSpec: ProbeSpec = {
        targetDir: request.workspace.cwd,
        includeUntrackedInFingerprint: true,
        includeIgnoredInFingerprint: classified.subcommand === "clean",
        skipRepoProbe: true,
      };
      const snapshot = await probeGitRepoState(probeSpec, request.workspace, probeSignal, budgetMs);
      analysis = {
        shouldPause: true,
        summaryLines: [`Action: git ${classified.subcommand}`],
        uncertainties: [
          "Target directory (-C) uses dynamic shell expansion and cannot be resolved ahead of time.",
        ],
        probeSpec,
        snapshot,
      };
    } else {
      const { dir, outsideWorkspace } = resolveTargetDir(request.workspace, classified.targetDirs);
      if (
        outsideWorkspace ||
        classified.explicitGitDir !== undefined ||
        classified.explicitWorkTree !== undefined ||
        classified.hasGitEnvOverride ||
        classified.hasOpaqueWrapper
      ) {
        const reasons: string[] = [];
        if (outsideWorkspace) {
          reasons.push("Target directory is outside the workspace roots, so repository state was not inspected.");
        }
        if (classified.explicitGitDir !== undefined || classified.explicitWorkTree !== undefined) {
          reasons.push("Command overrides --git-dir or --work-tree, so consequences were not predicted automatically.");
        }
        if (classified.hasGitEnvOverride) {
          reasons.push("Command overrides Git environment variables that can change the repository, index, or working tree.");
        }
        if (classified.hasOpaqueWrapper) {
          reasons.push("Command runs Git through a wrapper (such as sudo or env options) whose exact execution context cannot be predicted.");
        }
        const probeSpec: ProbeSpec = {
          targetDir: dir,
          rawTargetDirs: classified.targetDirs,
          includeUntrackedInFingerprint: true,
          includeIgnoredInFingerprint: classified.subcommand === "clean",
          skipRepoProbe: true,
        };
        const snapshot = await probeGitRepoState(probeSpec, request.workspace, probeSignal, budgetMs);
        analysis = {
          shouldPause: true,
          summaryLines: [`Action: git ${classified.subcommand}`],
          uncertainties: reasons,
          probeSpec,
          snapshot,
        };
      } else {
        const { safeOverrides, uncertainties: configUncertainties } = partitionConfigOverrides(
          classified.configOverrides,
          classified.hasConfigEnv,
          request.workspace,
          dir,
        );
        if (classified.subcommand === "clean") {
          analysis = await analyzeCleanCommand(
            classified,
            request.workspace,
            dir,
            safeOverrides,
            configUncertainties,
            probeSignal,
            budgetMs,
          );
        } else if (classified.subcommand === "reset") {
          analysis = await analyzeResetCommand(
            classified,
            request.workspace,
            dir,
            safeOverrides,
            configUncertainties,
            probeSignal,
            budgetMs,
          );
        } else if (classified.subcommand === "restore") {
          analysis = await analyzeRestoreCommand(
            classified,
            request.workspace,
            dir,
            safeOverrides,
            configUncertainties,
            probeSignal,
            budgetMs,
          );
        } else if (classified.subcommand === "switch") {
          analysis = await analyzeSwitchCommand(
            classified,
            request.workspace,
            dir,
            safeOverrides,
            configUncertainties,
            probeSignal,
            budgetMs,
          );
        } else {
          analysis = await analyzeCheckoutCommand(
            classified,
            request.workspace,
            dir,
            safeOverrides,
            configUncertainties,
            probeSignal,
            budgetMs,
          );
        }
      }
    }

    if (!analysis.shouldPause) {
      return { action: "execute" };
    }

    const previewId = `gitprev_${NodeCrypto.randomBytes(10).toString("hex")}`;
    storePendingPreview(request.store, {
      id: previewId,
      sessionId: request.sessionId,
      cwd: request.workspace.cwd,
      command: request.command,
      shellKind: effectiveShellKind,
      background: request.background,
      persistent: request.persistent,
      ...(request.yieldMs === undefined ? {} : { yieldMs: request.yieldMs }),
      stateFingerprint: analysis.snapshot.fingerprint,
      probeSpec: analysis.probeSpec,
      createdAt: Date.now(),
    });

    const output = formatPreviewOutput(
      request.command,
      request.background,
      previewId,
      analysis.summaryLines,
      analysis.uncertainties,
      staleOrInvalidNotice,
    );

    return {
      action: "preview",
      previewId,
      output,
      rawOutput: {
        preview: true,
        preview_id: previewId,
        command: request.command,
        ...(request.background ? { background: true } : {}),
        ...(staleOrInvalidNotice === undefined ? {} : { refreshed: true, notice: staleOrInvalidNotice }),
        ...(analysis.snapshot.repoRoot !== undefined && !analysis.snapshot.workspaceSubdirScoped
          ? { repoRoot: analysis.snapshot.repoRoot }
          : {}),
        uncertainties: analysis.uncertainties,
      },
    };
  } catch (error) {
    if (request.signal.aborted) {
      throw abortError();
    }
    if (deadlineController.signal.aborted) {
      const previewId = `gitprev_${NodeCrypto.randomBytes(10).toString("hex")}`;
      const { dir, outsideWorkspace } = resolveTargetDir(request.workspace, []);
      const fallbackSpec: ProbeSpec = {
        targetDir: dir,
        rawTargetDirs: [],
        includeUntrackedInFingerprint: true,
        includeIgnoredInFingerprint: true,
        skipRepoProbe: true,
      };
      storePendingPreview(request.store, {
        id: previewId,
        sessionId: request.sessionId,
        cwd: request.workspace.cwd,
        command: request.command,
        shellKind: effectiveShellKind,
        background: request.background,
        persistent: request.persistent,
        ...(request.yieldMs === undefined ? {} : { yieldMs: request.yieldMs }),
        stateFingerprint: sha256(["skip-repo-probe", dir, String(outsideWorkspace)]),
        probeSpec: fallbackSpec,
        createdAt: Date.now(),
      });
      const uncertainties = [
        `Git preview inspection timed out after ${budgetMs} ms before completing.`,
      ];
      const output = formatPreviewOutput(
        request.command,
        request.background,
        previewId,
        [],
        uncertainties,
        request.notice,
      );
      return {
        action: "preview",
        previewId,
        output,
        rawOutput: {
          preview: true,
          preview_id: previewId,
          command: request.command,
          ...(request.background ? { background: true } : {}),
          uncertainties,
        },
      };
    }
    throw error;
  } finally {
    clearTimeout(deadlineTimer);
  }
}
