import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  clearOutlineCache,
  detectOutline,
  detectOutlineCached,
  findEnclosingSymbol,
  getOutlineCacheStats,
} from "../dist/outline.js";
import { MAX_ACP_TEXT_CHARS, describeToolCall, executeTool } from "../dist/tools.js";
import { Workspace } from "../dist/workspace.js";

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pocket-harness-${name}-`));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function writeFile(root, relative, content) {
  const filePath = path.join(root, relative);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function makeContext(root) {
  return {
    workspace: new Workspace(root),
    config: { shellTimeoutMs: 5000, webSearchUrl: "" },
    signal: new AbortController().signal,
  };
}

test("detectOutline extracts declarations across TS, Python, Go, Rust, Markdown, JSON, YAML, and TOML", async () => {
  const tsLines = [
    "import {",
    "  type ImportedType,",
    "} from './types.js';",
    "/* function fakeInBlockComment() {} */",
    "// function fakeInLineComment() {}",
    "export interface Config {",
    "  port: number;",
    "}",
    "export type Mode = 'fast' | 'safe';",
    "export const helper = async (x: number) => {",
    "  if (x > 0) {",
    "    return x;",
    "  }",
    "  return 0;",
    "};",
    "export class Server {",
    "  constructor(private cfg: Config) {}",
    "  async start(): Promise<void> {",
    "    for (const i of [1, 2]) {",
    "      console.log(i);",
    "    }",
    "  }",
    "}",
    "function topLevel() {",
    "  return true;",
    "}",
  ];
  const tsOut = detectOutline("server.ts", tsLines);
  assert.equal(tsOut.supported, true);
  assert.equal(tsOut.language, "ts");
  assert.deepEqual(
    tsOut.entries.map((e) => [e.line, e.kind]),
    [
      [6, "interface"],
      [9, "type"],
      [10, "function"],
      [16, "class"],
      [17, "method"],
      [18, "method"],
      [24, "function"],
    ],
  );

  const pyLines = [
    '"""',
    "def fake_in_docstring():",
    "    pass",
    '"""',
    "class Worker:",
    "    async def run(self):",
    "        return 1",
    "def main():",
    "    pass",
  ];
  const pyOut = detectOutline("worker.py", pyLines);
  assert.equal(pyOut.language, "python");
  assert.deepEqual(
    pyOut.entries.map((e) => [e.line, e.kind]),
    [
      [5, "class"],
      [6, "function"],
      [8, "function"],
    ],
  );

  const goOut = detectOutline("main.go", [
    "package main",
    "type Store struct {",
    "}",
    "func (s *Store) Get(id string) string {",
    "  return id",
    "}",
  ]);
  assert.deepEqual(
    goOut.entries.map((e) => [e.line, e.kind]),
    [
      [2, "struct"],
      [4, "function"],
    ],
  );

  const rustOut = detectOutline("lib.rs", [
    "pub struct Engine;",
    "impl Engine {",
    "  pub async fn run(&self) {}",
    "}",
  ]);
  assert.deepEqual(
    rustOut.entries.map((e) => [e.line, e.kind]),
    [
      [1, "struct"],
      [2, "impl"],
      [3, "function"],
    ],
  );

  const mdOut = detectOutline("README.md", [
    "# Title",
    "```bash",
    "# comment inside fence",
    "```",
    "## Usage",
  ]);
  assert.deepEqual(
    mdOut.entries.map((e) => [e.line, e.signature]),
    [
      [1, "# Title"],
      [5, "## Usage"],
    ],
  );

  const jsonOut = detectOutline("package.json", [
    "{",
    '  "name": "demo",',
    '  "scripts": {',
    '    "build": "tsc"',
    "  },",
    '  "version": "1.0.0"',
    "}",
  ]);
  assert.deepEqual(
    jsonOut.entries.map((e) => [e.line, e.signature]),
    [
      [2, '"name"'],
      [3, '"scripts"'],
      [6, '"version"'],
    ],
  );

  const yamlOut = detectOutline("config.yaml", [
    "---",
    "server:",
    "  port: 8080",
    "database:",
    "  url: postgres://",
  ]);
  assert.deepEqual(
    yamlOut.entries.map((e) => [e.line, e.signature]),
    [
      [2, "server"],
      [4, "database"],
    ],
  );

  const tomlOut = detectOutline("Cargo.toml", [
    "[package]",
    'name = "demo"',
    "[[bin]]",
    'name = "cli"',
  ]);
  assert.deepEqual(
    tomlOut.entries.map((e) => [e.line, e.signature]),
    [
      [1, "[package]"],
      [3, "[[bin]]"],
    ],
  );

  const unknownOut = detectOutline("data.xyz", ["line 1", "line 2"]);
  assert.equal(unknownOut.supported, false);
  assert.equal(unknownOut.language, null);
  assert.deepEqual(unknownOut.entries, []);
});

test("findEnclosingSymbol respects closed braces and indentation", async () => {
  const lines = [
    "class Service {",
    "  first() {",
    "    const insideFirst = 1;",
    "  }",
    "  items = [",
    "    'insideClassProp',",
    "  ];",
    "}",
    "const topLevelArr = [",
    "  'afterClassClosed',",
    "];",
  ];
  const outline = detectOutline("service.ts", lines);
  assert.equal(findEnclosingSymbol(outline, 2, lines)?.signature, "first()");
  assert.equal(findEnclosingSymbol(outline, 5, lines)?.signature, "class Service");
  assert.equal(findEnclosingSymbol(outline, 9, lines), undefined);
});

test("read_file outline mode lists declarations, rejects range params, handles unsupported extensions, and budgets huge outlines", async () => {
  const root = tempDir("read-outline");
  try {
    writeFile(
      root,
      "src/app.ts",
      [
        "export interface AppConfig {",
        "  name: string;",
        "}",
        "export async function startApp(cfg: AppConfig): Promise<void> {",
        "  console.log(cfg.name);",
        "}",
      ].join("\n") + "\n",
    );
    writeFile(root, "notes.xyz", "just plain text\n");
    fs.writeFileSync(path.join(root, "binary.ts"), Buffer.from([0x00, 0x01, 0x02, 0x61]));

    // Large file with 400 long-signature functions to verify ACP output budgeting.
    const hugeDecls = Array.from(
      { length: 400 },
      (_, i) => `export async function veryLongDeclarationNameNumber_${String(i).padStart(3, "0")}(paramA: string, paramB: number): Promise<void> {\n  return;\n}`,
    );
    writeFile(root, "src/huge.ts", hugeDecls.join("\n") + "\n");

    const ctx = makeContext(root);

    const desc = describeToolCall("read_file", { path: "src/app.ts", outline: true }, ctx.workspace);
    assert.match(desc.title, /^Outline /);
    assert.equal(desc.rawInput.outline, true);

    const res = await executeTool("read_file", { path: "src/app.ts", outline: true }, ctx);
    assert.equal(res.isError, false);
    assert.equal(res.rawOutput.outline, true);
    assert.equal(res.rawOutput.supported, true);
    assert.equal(res.rawOutput.symbols, 2);
    assert.match(res.output, /L1: export interface AppConfig/);
    assert.match(res.output, /L4: export async function startApp/);

    // Invalid outline cursor or top_level_only without outline is rejected.
    const badCursor = await executeTool("read_file", { path: "src/app.ts", outline: true, cursor: "abc" }, ctx);
    assert.equal(badCursor.isError, true);
    assert.match(badCursor.output, /Invalid read_file outline cursor/);
    const badTopLevel = await executeTool("read_file", { path: "src/app.ts", top_level_only: true }, ctx);
    assert.equal(badTopLevel.isError, true);
    assert.match(badTopLevel.output, /only be used with "outline: true"/);

    // Unsupported extension returns a helpful non-error fallback.
    const unsupported = await executeTool("read_file", { path: "notes.xyz", outline: true }, ctx);
    assert.equal(unsupported.isError, false);
    assert.equal(unsupported.rawOutput.supported, false);
    assert.match(unsupported.output, /Outline is not supported for \.xyz/);

    // Binary file with supported extension errors cleanly.
    const bin = await executeTool("read_file", { path: "binary.ts", outline: true }, ctx);
    assert.equal(bin.isError, true);
    assert.match(bin.output, /binary file/);

    // Huge outline stays within MAX_ACP_TEXT_CHARS, returns a continuation cursor, and pages to completion.
    const huge = await executeTool("read_file", { path: "src/huge.ts", outline: true }, ctx);
    assert.equal(huge.isError, false);
    assert.equal(huge.rawOutput.truncated, true);
    assert.ok(huge.rawOutput.symbols < 400);
    assert.ok(huge.output.length <= MAX_ACP_TEXT_CHARS);
    assert.match(huge.output, /showing \d+ of 400 declarations; output limit reached/);
    assert.ok(typeof huge.rawOutput.cursor === "string" && huge.rawOutput.cursor.length > 0);

    let totalPagedSymbols = huge.rawOutput.symbols;
    let nextCursor = huge.rawOutput.cursor;
    for (let page = 0; page < 10 && nextCursor; page++) {
      const nextPage = await executeTool("read_file", { path: "src/huge.ts", outline: true, cursor: nextCursor }, ctx);
      assert.equal(nextPage.isError, false);
      assert.ok(nextPage.output.length <= MAX_ACP_TEXT_CHARS);
      totalPagedSymbols += nextPage.rawOutput.symbols;
      nextCursor = nextPage.rawOutput.cursor;
    }
    assert.equal(nextCursor, undefined);
    assert.equal(totalPagedSymbols, 400);

    // Offset and limit filter declarations by starting line and page cleanly.
    const fromLater = await executeTool("read_file", { path: "src/huge.ts", outline: true, offset: 390, limit: 5 }, ctx);
    assert.equal(fromLater.isError, false);
    assert.equal(fromLater.rawOutput.symbols, 5);
    assert.ok(typeof fromLater.rawOutput.cursor === "string");
    assert.match(fromLater.output, /L391:/);

    // top_level_only omits nested declarations.
    writeFile(root, "src/nested.ts", [
      "export class Service {",
      "  async run() {",
      "    function inner() {}",
      "  }",
      "}",
      "export function helper() {}",
    ].join("\n") + "\n");
    const fullNested = await executeTool("read_file", { path: "src/nested.ts", outline: true }, ctx);
    const topOnly = await executeTool("read_file", { path: "src/nested.ts", outline: true, top_level_only: true }, ctx);
    assert.ok(fullNested.rawOutput.symbols > topOnly.rawOutput.symbols);
    assert.equal(topOnly.rawOutput.symbols, 2);
    assert.match(topOnly.output, /Service/);
    assert.match(topOnly.output, /helper/);
    assert.doesNotMatch(topOnly.output, /run\(/);

    // top_level_only keeps pretty-printed JSON root keys, same-line JSON root keys, and filters nested Markdown headings.
    writeFile(root, "src/config.json", '{\n  "name": "demo",\n  "nested": {\n    "k": 1\n  }\n}\n');
    const jsonTop = await executeTool("read_file", { path: "src/config.json", outline: true, top_level_only: true }, ctx);
    assert.equal(jsonTop.isError, false);
    assert.equal(jsonTop.rawOutput.symbols, 2);
    assert.match(jsonTop.output, /"name"/);
    assert.match(jsonTop.output, /"nested"/);

    writeFile(root, "src/inline.json", '{"a": {\n  "x": 1\n}, "b": 2}\n');
    const inlineJsonTop = await executeTool("read_file", { path: "src/inline.json", outline: true, top_level_only: true }, ctx);
    assert.equal(inlineJsonTop.isError, false);
    assert.equal(inlineJsonTop.rawOutput.symbols, 2);
    assert.match(inlineJsonTop.output, /"a"/);
    assert.match(inlineJsonTop.output, /"b"/);

    writeFile(root, "src/doc.md", "# Chapter 1\n\n## Section 1.1\n\n# Chapter 2\n\n## Section 2.1\n");
    const mdTop = await executeTool("read_file", { path: "src/doc.md", outline: true, top_level_only: true }, ctx);
    assert.equal(mdTop.isError, false);
    assert.equal(mdTop.rawOutput.symbols, 2);
    assert.match(mdTop.output, /# Chapter 1/);
    assert.match(mdTop.output, /# Chapter 2/);
    assert.doesNotMatch(mdTop.output, /Section 1\.1/);

    // Continuing a top_level_only cursor works without repeating top_level_only.
    const mdPage1 = await executeTool("read_file", { path: "src/doc.md", outline: true, top_level_only: true, limit: 1 }, ctx);
    assert.equal(mdPage1.rawOutput.symbols, 1);
    assert.ok(typeof mdPage1.rawOutput.cursor === "string");
    const mdPage2 = await executeTool("read_file", { path: "src/doc.md", outline: true, cursor: mdPage1.rawOutput.cursor }, ctx);
    assert.equal(mdPage2.isError, false);
    assert.equal(mdPage2.rawOutput.symbols, 1);
    assert.equal(mdPage2.rawOutput.topLevelOnly, true);
    assert.match(mdPage2.output, /# Chapter 2/);

    // Offset past the last declaration reports "no matching structural declarations in this range".
    const pastRange = await executeTool("read_file", { path: "src/doc.md", outline: true, offset: 999 }, ctx);
    assert.equal(pastRange.isError, false);
    assert.match(pastRange.output, /no matching structural declarations in this range/);
  } finally {
    removeDir(root);
  }
});

test("search_files adds enclosing-symbol labels per block when declaration is outside context, and skips them in compact/unsupported modes", async () => {
  const root = tempDir("search-enclosing-labels");
  try {
    const body = [
      "export async function handleDeepSearch(query: string): Promise<void> {",
      "  const nearHit = 'NEAR_TARGET';",
      ...Array.from({ length: 12 }, (_, i) => `  const filler${i} = ${i};`),
      "  const deepHit = 'DEEP_TARGET';",
      "  return;",
      "}",
    ].join("\n") + "\n";
    writeFile(root, "src/search.ts", body);
    writeFile(root, "notes.txt", "function notCode() {\n  DEEP_TARGET\n}\n");

    const ctx = makeContext(root);

    // Match deep inside handleDeepSearch (declaration L1 is outside ±2 context) gets labeled.
    const deep = await executeTool(
      "search_files",
      { pattern: "DEEP_TARGET", path: "src/search.ts", context_lines: 2 },
      ctx,
    );
    assert.equal(deep.isError, false);
    assert.equal(deep.rawOutput.matches, 1);
    assert.match(deep.output, /^src[\\/]search\.ts\n# in export async function handleDeepSearch\(query: string\): Promise<void> \(L1\)\n/);
    assert.match(deep.output, /\n15:   const deepHit = 'DEEP_TARGET';/);

    // Match near L1 where the declaration is already visible inside context does NOT duplicate the label.
    const near = await executeTool(
      "search_files",
      { pattern: "NEAR_TARGET", path: "src/search.ts", context_lines: 2 },
      ctx,
    );
    assert.equal(near.isError, false);
    assert.equal(near.rawOutput.matches, 1);
    assert.doesNotMatch(near.output, /^# in /m);

    // Compact mode (context_lines: 0) skips enclosing labels.
    const compact = await executeTool(
      "search_files",
      { pattern: "DEEP_TARGET", path: "src/search.ts", context_lines: 0 },
      ctx,
    );
    assert.equal(compact.isError, false);
    assert.doesNotMatch(compact.output, /^# in /m);

    // Unsupported extension (.txt) skips enclosing labels.
    const txt = await executeTool(
      "search_files",
      { pattern: "DEEP_TARGET", path: "notes.txt", context_lines: 1 },
      ctx,
    );
    assert.equal(txt.isError, false);
    assert.doesNotMatch(txt.output, /^# in /m);

    // output_mode: "files" does not emit enclosing labels.
    const filesMode = await executeTool(
      "search_files",
      { pattern: "DEEP_TARGET", path: "src/search.ts", output_mode: "files" },
      ctx,
    );
    assert.equal(filesMode.isError, false);
    assert.doesNotMatch(filesMode.output, /^# in /m);
  } finally {
    removeDir(root);
  }
});

test("detectOutline and findEnclosingSymbol handle review regressions across languages, strings, scopes, and performance", async () => {
  // 1. Single-line / bodyless declarations must NOT enclose subsequent indented lines.
  const singleLineTs = [
    "export type Mode = 'fast' | 'safe';",
    "const arr = [",
    "  'topLevelItem',",
    "];",
    "class Box {",
    "  constructor(private x: number) {}",
    "  data = [",
    "    'boxItem',",
    "  ];",
    "}",
  ];
  const singleOut = detectOutline("single.ts", singleLineTs);
  assert.equal(findEnclosingSymbol(singleOut, 2, singleLineTs), undefined);
  assert.equal(findEnclosingSymbol(singleOut, 7, singleLineTs)?.signature, "class Box");

  // 2. Python dedent + raw/f/assigned triple-quoted strings.
  const pyLines = [
    "def first():",
    '    doc = r"""',
    "def fake_inside_assigned_raw():",
    "    pass",
    '"""',
    "    return 1",
    "",
    "items = [",
    '    "TARGET",',
    "]",
  ];
  const pyOut = detectOutline("dedent.py", pyLines);
  assert.deepEqual(pyOut.entries.map((e) => e.line), [1]);
  assert.equal(findEnclosingSymbol(pyOut, 5, pyLines)?.signature, "def first():");
  assert.equal(findEnclosingSymbol(pyOut, 8, pyLines), undefined);

  // 3. Multiline JS/TS template strings do not create fake declarations or leak braces.
  const tplLines = [
    "export function render() {",
    "  const sql = `",
    "function fakeInsideTemplate() {",
    "  }",
    "`;",
    "  return sql;",
    "}",
  ];
  const tplOut = detectOutline("tpl.ts", tplLines);
  assert.deepEqual(tplOut.entries.map((e) => e.line), [1]);
  assert.equal(findEnclosingSymbol(tplOut, 5, tplLines)?.signature, "export function render()");

  // 4. Rust lifetimes do not swallow comments or break brace tracking.
  const rustLines = [
    "pub struct Wrapper<'a> { // trailing comment",
    "  pub value: &'a str,",
    "}",
    "pub struct Empty;",
    "const X: &[u8] = &[",
    "  1,",
    "];",
  ];
  const rustOut = detectOutline("wrap.rs", rustLines);
  assert.equal(rustOut.entries[0]?.signature, "pub struct Wrapper<'a>");
  assert.equal(findEnclosingSymbol(rustOut, 1, rustLines)?.signature, "pub struct Wrapper<'a>");
  assert.equal(findEnclosingSymbol(rustOut, 5, rustLines), undefined);

  // 5. Markdown indented code is not a heading, and peer headings do not enclose each other.
  const mdLines = [
    "# First",
    "    # indented code comment",
    "## Child",
    "body text",
    "# Second",
  ];
  const mdOut = detectOutline("doc.md", mdLines);
  assert.deepEqual(mdOut.entries.map((e) => [e.line, e.signature]), [
    [1, "# First"],
    [3, "## Child"],
    [5, "# Second"],
  ]);
  assert.equal(findEnclosingSymbol(mdOut, 2, mdLines)?.signature, "# First");
  assert.equal(findEnclosingSymbol(mdOut, 3, mdLines)?.signature, "## Child");
  assert.equal(findEnclosingSymbol(mdOut, 4, mdLines), undefined);

  // 6. TOML peer sections do not enclose each other.
  const tomlLines = [
    "[package]",
    'name = "demo"',
    "[dependencies]",
    'serde = "1"',
  ];
  const tomlOut = detectOutline("Cargo.toml", tomlLines);
  assert.equal(findEnclosingSymbol(tomlOut, 1, tomlLines)?.signature, "[package]");
  assert.equal(findEnclosingSymbol(tomlOut, 2, tomlLines), undefined);
  assert.equal(findEnclosingSymbol(tomlOut, 3, tomlLines)?.signature, "[dependencies]");

  // 7. Inline JSON and JSONC comments.
  const inlineJsonOut = detectOutline("inline.json", ['{"a":1,"b":{"nested":2},"c":3}']);
  assert.deepEqual(inlineJsonOut.entries.map((e) => e.signature), ['"a"', '"b"', '"c"']);
  const jsoncOut = detectOutline("settings.jsonc", [
    "{",
    "  // comment",
    '  "alpha": 1,',
    "  /* block comment */",
    '  "beta": 2',
    "}",
  ]);
  assert.deepEqual(jsoncOut.entries.map((e) => e.signature), ['"alpha"', '"beta"']);

  // 8. C/C++ (next-line brace + destructor), Java (package-private), C# (default-private), Shell.
  const cppOut = detectOutline("engine.cpp", [
    "class Engine",
    "{",
    "  ~Engine()",
    "  {",
    "  }",
    "};",
    "int compute(int x)",
    "{",
    "  return x + 1;",
    "}",
  ]);
  assert.deepEqual(cppOut.entries.map((e) => [e.line, e.kind]), [
    [1, "class"],
    [3, "function"],
    [7, "function"],
  ]);

  const javaOut = detectOutline("App.java", [
    "class App {",
    "  void helper(int x) {",
    "    System.out.println(x);",
    "  }",
    "}",
  ]);
  assert.deepEqual(javaOut.entries.map((e) => [e.line, e.kind]), [
    [1, "class"],
    [2, "method"],
  ]);

  const csOut = detectOutline("App.cs", [
    "class App",
    "{",
    "  string Format(int x)",
    "  {",
    "    return x.ToString();",
    "  }",
    "}",
  ]);
  assert.deepEqual(csOut.entries.map((e) => [e.line, e.kind]), [
    [1, "class"],
    [3, "method"],
  ]);

  const shOut = detectOutline("build.sh", [
    "#!/usr/bin/env bash",
    "build_all() {",
    "  echo ok",
    "}",
    "function deploy {",
    "  echo deploy",
    "}",
  ]);
  assert.deepEqual(shOut.entries.map((e) => [e.line, e.kind]), [
    [2, "function"],
    [5, "function"],
  ]);

  // 9. Performance guard: 40 KB whitespace line + 2000-line file stays fast (< 250ms).
  const started = Date.now();
  const longWs = [`function huge(${" ".repeat(40_000)})`];
  const longOut = detectOutline("ws.ts", longWs);
  assert.equal(longOut.entries.length, 1);
  const manyFns = [];
  for (let i = 0; i < 400; i++) {
    manyFns.push(`function fn_${i}() {`, "  return 1;", "}");
  }
  manyFns.push("const tail = [", "  'outside',", "];");
  const manyOut = detectOutline("many.ts", manyFns);
  for (let k = 0; k < 20; k++) {
    assert.equal(findEnclosingSymbol(manyOut, manyFns.length - 2, manyFns), undefined);
  }
  assert.ok(Date.now() - started < 500, `outline + enclosure took too long: ${Date.now() - started}ms`);
});

test("read_file outline handles empty files, outline: false with range, and abort signal", async () => {
  const root = tempDir("outline-edge-cases");
  try {
    writeFile(root, "empty.ts", "// just a comment\n");
    writeFile(root, "lines.ts", "a\nb\nc\nd\n");
    const ctx = makeContext(root);

    const empty = await executeTool("read_file", { path: "empty.ts", outline: true }, ctx);
    assert.equal(empty.isError, false);
    assert.equal(empty.rawOutput.symbols, 0);
    assert.match(empty.output, /no structural declarations found/);

    const normalRead = await executeTool("read_file", { path: "lines.ts", outline: false, offset: 2, limit: 2 }, ctx);
    assert.equal(normalRead.isError, false);
    assert.match(normalRead.output, /2 \| b/);
    assert.match(normalRead.output, /3 \| c/);

    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(
      () =>
        executeTool("read_file", { path: "lines.ts", outline: true }, {
          ...ctx,
          signal: aborted.signal,
        }),
      /aborted|AbortError/i,
    );
  } finally {
    removeDir(root);
  }
});

test("detectOutline and findEnclosingSymbol handle nested scopes, JS regexes, Go raw strings, shell ${#var}, Python continuations, TS destructured params, and inline C-family bodies", async () => {
  // 1. JS regex literals /[/*]/ and /\{/ must not hide declarations or leak braces.
  const regexTs = [
    "function first() {",
    "  const a = /[/*]/;",
    "  const b = /\\{/;",
    "  return a;",
    "}",
    "function second() {",
    "  return 2;",
    "}",
  ];
  const regexOut = detectOutline("re.ts", regexTs);
  assert.deepEqual(regexOut.entries.map((e) => [e.line, e.endLine]), [
    [1, 5],
    [6, 8],
  ]);

  // 2. Multiline TS destructured parameter must not close function scope early.
  const destructTs = [
    "export function configure(",
    "  { host, port }: Options,",
    ") {",
    "  const url = `${host}:${port}`;",
    "  return url;",
    "}",
  ];
  const destructOut = detectOutline("cfg.ts", destructTs);
  assert.equal(findEnclosingSymbol(destructOut, 3, destructTs)?.signature, "export function configure(");

  // 3. Python multiline signature and parenthesized expression do not close scope prematurely.
  const pyCont = [
    "def compute(",
    "x,",
    "y,",
    "):",
    "    total = (",
    "x +",
    "y",
    "    )",
    "    return total",
  ];
  const pyContOut = detectOutline("cont.py", pyCont);
  assert.equal(findEnclosingSymbol(pyContOut, 8, pyCont)?.signature, "def compute(");

  // 4. Go multiline raw strings must not produce fake declarations.
  const goRaw = [
    "package main",
    "const tmpl = `",
    "func fakeInRawString() {}",
    "`",
    "func realFunc() {",
    "  return",
    "}",
  ];
  const goRawOut = detectOutline("raw.go", goRaw);
  assert.deepEqual(goRawOut.entries.map((e) => e.line), [5]);

  // 5. Shell ${#name} must not be treated as a comment hiding closing '}'.
  const shLines = [
    "count_len() { echo ${#name}; }",
    "after_fn() {",
    "  echo ok",
    "}",
  ];
  const shOut = detectOutline("len.sh", shLines);
  assert.deepEqual(shOut.entries.map((e) => [e.line, e.endLine]), [
    [1, 1],
    [2, 4],
  ]);

  // 6. Single-line C++, Java, and C# inline methods + non-backtracking Java throws.
  const inlineCpp = detectOutline("inline.cpp", ["int foo() { return 1; }"]);
  assert.equal(inlineCpp.entries.length, 1);
  const inlineJava = detectOutline("Inline.java", [
    "class Inline {",
    "  void run() {}",
    `  void risky() throws ${"A".repeat(2000)}`,
    "}",
  ]);
  assert.deepEqual(inlineJava.entries.map((e) => e.line), [1, 2]);
  const inlineCs = detectOutline("Inline.cs", ["class Inline {", "  int Get() { return 1; }", "}"]);
  assert.deepEqual(inlineCs.entries.map((e) => e.line), [1, 2]);

  // 7. Deeply nested scopes stay fast (O(N), no per-brace stack rescan).
  const started = Date.now();
  const nestedLines = [];
  for (let i = 0; i < 1200; i++) nestedLines.push("function f() {");
  for (let i = 0; i < 1200; i++) nestedLines.push("}");
  const nestedOut = detectOutline("nested.ts", nestedLines);
  assert.equal(nestedOut.entries.length, 1200);
  assert.ok(Date.now() - started < 500, `deeply nested outline took too long: ${Date.now() - started}ms`);
});

test("detectOutline handles division perf, regex after if(...), TS object return types, nested multiline fns, Python backslash continuations, C# verbatim strings, shell heredocs, and single-line C++ structs", async () => {
  // 1. 128 KB division expression stays linear time (< 500ms).
  const divStart = Date.now();
  const longDiv = [`const v = ${"a++ / ".repeat(20_000)}1;`];
  detectOutline("div.js", longDiv);
  assert.ok(Date.now() - divStart < 500, `division line took too long: ${Date.now() - divStart}ms`);

  // 2. Regex literal after `if (...)` does not hide following declarations.
  const ifRegex = [
    "function alpha(x: boolean) {",
    "  if (x) /[/*]/.test('a');",
    "  return 1;",
    "}",
    "function beta() {",
    "  return 2;",
    "}",
  ];
  const ifRegexOut = detectOutline("if-re.ts", ifRegex);
  assert.deepEqual(ifRegexOut.entries.map((e) => [e.line, e.endLine]), [
    [1, 4],
    [5, 7],
  ]);

  // 3. Multiline TS function returning `{ value: string }` binds body brace, not return type brace.
  const retObj = [
    "export function getInfo(",
    "  id: string,",
    "): { value: string } {",
    "  const out = { value: id };",
    "  return out;",
    "}",
  ];
  const retObjOut = detectOutline("ret-obj.ts", retObj);
  assert.equal(findEnclosingSymbol(retObjOut, 3, retObj)?.signature, "export function getInfo(");

  // 4. Nested multiline function does not overwrite outer pending function.
  const nestedMulti = [
    "function outer(",
    "  cb = function inner(",
    "    x: number,",
    "  ) {",
    "    return x;",
    "  },",
    ") {",
    "  return cb(1);",
    "}",
  ];
  const nestedMultiOut = detectOutline("nested-multi.ts", nestedMulti);
  assert.equal(findEnclosingSymbol(nestedMultiOut, 7, nestedMulti)?.signature, "function outer(");

  // 5. Python backslash continuation does not prematurely close function scope.
  const pyBackslash = [
    "def calc(a, b):",
    "    total = a + \\",
    "b",
    "    return total",
  ];
  const pyBackslashOut = detectOutline("bs.py", pyBackslash);
  assert.equal(findEnclosingSymbol(pyBackslashOut, 3, pyBackslash)?.signature, "def calc(a, b):");

  // 6. C# multiline verbatim string does not create fake declarations or close scopes.
  const csVerbatim = [
    "class Demo {",
    '  string text = @"',
    "void FakeMethod() {}",
    "}",
    '";',
    "  void RealMethod() {",
    "    return;",
    "  }",
    "}",
  ];
  const csVerbOut = detectOutline("Demo.cs", csVerbatim);
  assert.deepEqual(csVerbOut.entries.map((e) => e.line), [1, 6]);
  assert.equal(findEnclosingSymbol(csVerbOut, 6, csVerbatim)?.signature, "void RealMethod()");

  // 7. Shell heredoc does not create fake declarations or close scopes.
  const shHeredoc = [
    "run_job() {",
    "  cat <<'EOF'",
    "fake_fn() {",
    "}",
    "EOF",
    "  echo done",
    "}",
  ];
  const shHdOut = detectOutline("job.sh", shHeredoc);
  assert.deepEqual(shHdOut.entries.map((e) => [e.line, e.endLine]), [[1, 7]]);
  assert.equal(findEnclosingSymbol(shHdOut, 5, shHeredoc)?.signature, "run_job()");

  // 8. Single-line C++ struct definition is detected; forward declaration is skipped.
  const cppStructs = [
    "struct ForwardOnly;",
    "struct InlineDef { int x; };",
  ];
  const cppStructOut = detectOutline("structs.hpp", cppStructs);
  assert.deepEqual(cppStructOut.entries.map((e) => [e.line, e.kind]), [[2, "struct"]]);

  // 9. Repeated `of / "[";` (160 KB) stays strictly linear time (< 500ms).
  const ofStart = Date.now();
  detectOutline("of-re.js", ['of / "["; '.repeat(16_000)]);
  assert.ok(Date.now() - ofStart < 500, `repeated of / "[" took too long: ${Date.now() - ofStart}ms`);

  // 10. Multiline `if (...)` followed by regex literal does not hide later declarations.
  const multiIfRegex = [
    "function first(a: boolean, b: boolean) {",
    "  if (",
    "    a &&",
    "    b",
    "  ) /[/*]/.test('x');",
    "  return 1;",
    "}",
    "function second() {",
    "  return 2;",
    "}",
  ];
  const multiIfOut = detectOutline("multi-if.ts", multiIfRegex);
  assert.deepEqual(multiIfOut.entries.map((e) => [e.line, e.endLine]), [
    [1, 7],
    [8, 10],
  ]);

  // 11. Semicolon inside a multiline TS return type does not close the pending function scope.
  const multiRetType = [
    "export function load(",
    "  id: string,",
    "): {",
    "  value: string;",
    "} {",
    "  const v = id;",
    "  return { value: v };",
    "}",
  ];
  const multiRetOut = detectOutline("multi-ret.ts", multiRetType);
  assert.equal(findEnclosingSymbol(multiRetOut, 5, multiRetType)?.signature, "export function load(");

  // 12. Quoted `<<EOF` in shell does not trigger a false heredoc, and `<<EOF.txt` uses full delimiter.
  const quotedHeredoc = [
    'echo "<<EOF"',
    "cat <<EOF.txt",
    "fake_fn() {}",
    "EOF.txt",
    "real_fn() {",
    "  echo ok",
    "}",
  ];
  const quotedHdOut = detectOutline("quoted-hd.sh", quotedHeredoc);
  assert.deepEqual(quotedHdOut.entries.map((e) => [e.line, e.endLine]), [[5, 7]]);

  // 13. TS return type starting on the line after `):` does not bind as function body.
  const nextLineRet = [
    "export function fetchItem(",
    "  id: string,",
    "):",
    "  {",
    "    id: string;",
    "  } {",
    "  return { id };",
    "}",
  ];
  const nextLineRetOut = detectOutline("next-ret.ts", nextLineRet);
  assert.equal(findEnclosingSymbol(nextLineRetOut, 6, nextLineRet)?.signature, "export function fetchItem(");

  // 14. C# interpolated verbatim strings `@$"..."` and `$@"..."` (including quotes inside `{...}`) are skipped across lines.
  const csInterpVerb = [
    "class Demo {",
    '  string a = @$"hello {"world"}',
    "void FakeA() {}",
    '";',
    '  string b = $@"',
    "void FakeB() {}",
    '";',
    "  void Real() {",
    "    return;",
    "  }",
    "}",
  ];
  const csInterpOut = detectOutline("Interp.cs", csInterpVerb);
  assert.deepEqual(csInterpOut.entries.map((e) => e.line), [1, 8]);

  // 15. Multiple shell heredocs on a single command are all tracked in FIFO order, and huge queues stay linear.
  const multiHeredoc = [
    "outer() {",
    "  cmd <<EOF1 <<EOF2",
    "fake1() {}",
    "EOF1",
    "fake2() {}",
    "}",
    "EOF2",
    "  echo inside_outer",
    "}",
  ];
  const multiHdOut = detectOutline("multi-hd.sh", multiHeredoc);
  assert.deepEqual(multiHdOut.entries.map((e) => [e.line, e.endLine]), [[1, 9]]);
  assert.equal(findEnclosingSymbol(multiHdOut, 7, multiHeredoc)?.signature, "outer()");

  const hugeHdStart = Date.now();
  detectOutline("huge-hd.sh", [`cmd ${"<<E ".repeat(140_000)}`, ...Array(1000).fill("E")]);
  assert.ok(Date.now() - hugeHdStart < 500, `huge heredoc queue took too long: ${Date.now() - hugeHdStart}ms`);
});

test("read_file suggests outline: true on partial reads of large supported files, and shell disables/strips ANSI colors", async () => {
  const root = tempDir("outline-hint-and-ansi");
  try {
    const bigTs = Array.from({ length: 350 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n";
    writeFile(root, "src/big.ts", bigTs);
    writeFile(root, "src/small.ts", "export const a = 1;\nexport const b = 2;\n");
    writeFile(root, "big.txt", Array.from({ length: 350 }, (_, i) => `line ${i}`).join("\n") + "\n");

    const ctx = makeContext(root);

    // Large supported file partial read (from line 1 or later offset) includes outline hint.
    const bigRead = await executeTool("read_file", { path: "src/big.ts" }, ctx);
    assert.equal(bigRead.isError, false);
    assert.match(bigRead.output.split("\n")[0], /use outline: true to list declarations/);

    const laterRead = await executeTool("read_file", { path: "src/big.ts", offset: 100, limit: 50 }, ctx);
    assert.equal(laterRead.isError, false);
    assert.match(laterRead.output.split("\n")[0], /use outline: true to list declarations/);

    // Small file and unsupported extension do NOT include outline hint.
    const smallRead = await executeTool("read_file", { path: "src/small.ts" }, ctx);
    assert.doesNotMatch(smallRead.output.split("\n")[0], /outline: true/);

    const txtRead = await executeTool("read_file", { path: "big.txt" }, ctx);
    assert.doesNotMatch(txtRead.output.split("\n")[0], /outline: true/);

    // Shell clears FORCE_COLOR, sets NO_COLOR=1 and TERM=dumb, and strips raw CSI/OSC/DCS/APC escapes
    // written directly to stdout (bypassing PowerShell $PSStyle rendering). A lone C1 character is text.
    const streamed = [];
    const shellCmd =
      process.platform === "win32"
        ? '[Console]::Out.WriteLine("NO_COLOR=" + $env:NO_COLOR + " FORCE=" + $env:FORCE_COLOR + " TERM=" + $env:TERM + " " + [char]27 + "[32;1mGREEN" + [char]27 + "(B" + [char]27 + "]8;;https://example.com" + [char]7 + "LINK" + [char]27 + "_APC" + [char]27 + "\\OK" + [char]0x9d + "KEPT END")'
        : 'printf "NO_COLOR=%s FORCE=%s TERM=%s \\033[32;1mGREEN\\033(B\\033]8;;https://example.com\\007LINK\\033_APC\\033\\\\OK\\xC2\\x9DKEPT END\\n" "$NO_COLOR" "$FORCE_COLOR" "$TERM"';
    const prevForce = process.env.FORCE_COLOR;
    process.env.FORCE_COLOR = "1";
    try {
      const shellRes = await executeTool(
        "shell",
        { command: shellCmd },
        { ...ctx, onOutput: (_s, chunk) => streamed.push(chunk) },
      );
      assert.equal(shellRes.isError, false);
      assert.match(shellRes.output, /NO_COLOR=1 FORCE= TERM=dumb GREENLINKOK\u009dKEPT END/);
      assert.doesNotMatch(shellRes.output, /\x1b/);
      assert.doesNotMatch(shellRes.rawOutput.stdout, /\x1b/);
      assert.doesNotMatch(streamed.join(""), /\x1b/);
      assert.match(streamed.join(""), /KEPT END/);
    } finally {
      if (prevForce === undefined) delete process.env.FORCE_COLOR;
      else process.env.FORCE_COLOR = prevForce;
    }
  } finally {
    removeDir(root);
  }
});

test("outline cache is shared across search_files and read_file, catches same-size same-mtime edits, and stays bounded", async () => {
  const root = tempDir("outline-cache");
  clearOutlineCache();
  try {
    const fileA = "src/service.ts";
    const filler = Array.from({ length: 8 }, (_, i) => `  const step${i} = ${i};`);
    const original = [
      "export function alphaOne(): string {",
      ...filler,
      '  return "NEEDLE_TOKEN";',
      "}",
      "",
    ].join("\n");
    const sameSizeReplacement = [
      "export function bravoTwo(): string {",
      ...filler,
      '  return "NEEDLE_TOKEN";',
      "}",
      "",
    ].join("\n");
    assert.equal(Buffer.byteLength(original, "utf8"), Buffer.byteLength(sameSizeReplacement, "utf8"));

    writeFile(root, fileA, original);
    const fullPathA = path.join(root, fileA);
    const fixedTime = new Date(1_700_000_000_000);
    fs.utimesSync(fullPathA, fixedTime, fixedTime);
    const origStat = fs.statSync(fullPathA);
    const ctx = makeContext(root);

    // First search populates the outline cache.
    const firstSearch = await executeTool("search_files", { pattern: "NEEDLE_TOKEN", path: "src", context_lines: 2 }, ctx);
    assert.equal(firstSearch.isError, false);
    assert.match(firstSearch.output, /# in export function alphaOne\(\): string \(L1\)/);
    assert.equal(getOutlineCacheStats().misses, 1);
    assert.equal(getOutlineCacheStats().hits, 0);

    // Follow-up search and read_file outline mode on the unchanged file both hit the cache.
    const secondSearch = await executeTool("search_files", { pattern: "NEEDLE_TOKEN", path: "src", context_lines: 2 }, ctx);
    assert.equal(secondSearch.isError, false);
    assert.match(secondSearch.output, /# in export function alphaOne\(\): string \(L1\)/);
    assert.equal(getOutlineCacheStats().hits, 1);

    const outlineRead = await executeTool("read_file", { path: fileA, outline: true }, ctx);
    assert.equal(outlineRead.isError, false);
    assert.match(outlineRead.output, /alphaOne/);
    assert.equal(getOutlineCacheStats().hits, 2);
    assert.equal(getOutlineCacheStats().misses, 1);

    // Hostile edit: same byte size AND identical mtime restored via utimesSync must still invalidate.
    fs.writeFileSync(fullPathA, sameSizeReplacement, "utf8");
    fs.utimesSync(fullPathA, fixedTime, fixedTime);
    const editedStat = fs.statSync(fullPathA);
    assert.equal(editedStat.size, origStat.size);
    assert.equal(editedStat.mtimeMs, origStat.mtimeMs);

    const afterEditSearch = await executeTool("search_files", { pattern: "NEEDLE_TOKEN", path: "src", context_lines: 2 }, ctx);
    assert.equal(afterEditSearch.isError, false);
    assert.match(afterEditSearch.output, /# in export function bravoTwo\(\): string \(L1\)/);
    assert.doesNotMatch(afterEditSearch.output, /alphaOne/);
    assert.equal(getOutlineCacheStats().misses, 2);

    const afterEditOutline = await executeTool("read_file", { path: fileA, outline: true }, ctx);
    assert.equal(afterEditOutline.isError, false);
    assert.match(afterEditOutline.output, /bravoTwo/);
    assert.doesNotMatch(afterEditOutline.output, /alphaOne/);
    assert.equal(getOutlineCacheStats().hits, 3);

    // Empty file and unsupported file edge cases.
    const emptyPath = path.join(root, "src/empty.ts");
    const emptyOut = detectOutlineCached(emptyPath, [], {
      filePath: emptyPath,
      size: 0,
      mtimeMs: 1,
      content: Buffer.alloc(0),
    });
    assert.equal(emptyOut.supported, true);
    assert.deepEqual(emptyOut.entries, []);

    const unsupportedBefore = getOutlineCacheStats();
    const unsupportedOut = detectOutlineCached(path.join(root, "plain.xyz"), ["hello"], {
      filePath: path.join(root, "plain.xyz"),
      size: 5,
      mtimeMs: 1,
      content: "hello",
    });
    assert.equal(unsupportedOut.supported, false);
    assert.equal(getOutlineCacheStats().files, unsupportedBefore.files);

    // LRU bounding: inserting 300 distinct files never exceeds the 256-file cap.
    clearOutlineCache();
    for (let i = 0; i < 300; i++) {
      const p = path.join(root, `gen/file_${i}.ts`);
      const text = `export function fn_${i}() { return ${i}; }\n`;
      const lines = text.split("\n");
      detectOutlineCached(p, lines, {
        filePath: p,
        size: Buffer.byteLength(text),
        mtimeMs: 1000 + i,
        content: text,
      });
    }
    const bounded = getOutlineCacheStats();
    assert.equal(bounded.files, 256);
    assert.equal(bounded.entries, 256);
    assert.equal(bounded.misses, 300);

    // Most recent file is still cached; oldest evicted file misses.
    const latestText = "export function fn_299() { return 299; }\n";
    detectOutlineCached(path.join(root, "gen/file_299.ts"), latestText.split("\n"), {
      filePath: path.join(root, "gen/file_299.ts"),
      size: Buffer.byteLength(latestText),
      mtimeMs: 1299,
      content: latestText,
    });
    assert.equal(getOutlineCacheStats().hits, 1);

    const oldestText = "export function fn_0() { return 0; }\n";
    detectOutlineCached(path.join(root, "gen/file_0.ts"), oldestText.split("\n"), {
      filePath: path.join(root, "gen/file_0.ts"),
      size: Buffer.byteLength(oldestText),
      mtimeMs: 1000,
      content: oldestText,
    });
    assert.equal(getOutlineCacheStats().misses, 301);
    assert.equal(getOutlineCacheStats().files, 256);

    // Different decoded content (e.g., BOM-stripped vs BOM-preserved) for the same path and mtime never cross-contaminates.
    clearOutlineCache();
    const bomPath = path.join(root, "docs/bom.md");
    const withBom = "\uFEFF# Top Heading\nbody\n";
    const withoutBom = "# Top Heading\nbody\n";
    const bomRawOut = detectOutlineCached(bomPath, withBom.split("\n"), {
      filePath: bomPath,
      size: withBom.length,
      mtimeMs: 5000,
      content: withBom,
    });
    assert.deepEqual(bomRawOut.entries, []);
    const bomStrippedOut = detectOutlineCached(bomPath, withoutBom.split("\n"), {
      filePath: bomPath,
      size: withoutBom.length,
      mtimeMs: 5000,
      content: withoutBom,
    });
    assert.equal(bomStrippedOut.entries.length, 1);
    assert.equal(bomStrippedOut.entries[0].signature, "# Top Heading");
  } finally {
    clearOutlineCache();
    removeDir(root);
  }
});
