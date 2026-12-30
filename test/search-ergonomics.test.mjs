import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import vm from "node:vm";

import {
  DEFAULT_SEARCH_TIME_BUDGET_MS,
  MAX_ACP_TEXT_CHARS,
  MAX_SEARCH_VISITED_FILES,
  describeToolCall,
  executeTool,
  toolResultForAcp,
} from "../dist/tools.js";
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

test("search_files matches mode returns substrings and resumes within the same line", async (t) => {
  const root = tempDir("search-spans");
  t.after(() => removeDir(root));
  writeFile(root, "tokens.txt", "😀 key=12 key=34\r\nkey=56");
  const ctx = makeContext(root);
  const query = { path: "tokens.txt", pattern: "(?<=key=)\\d+", output_mode: "matches", max_results: 1 };
  const expected = [
    { path: "tokens.txt", line: 1, column: 8, endLine: 1, endColumn: 10, text: "12" },
    { path: "tokens.txt", line: 1, column: 15, endLine: 1, endColumn: 17, text: "34" },
    { path: "tokens.txt", line: 2, column: 5, endLine: 2, endColumn: 7, text: "56" },
  ];
  let cursor;
  for (const [index, match] of expected.entries()) {
    const result = await executeTool("search_files", { ...query, cursor }, ctx);
    assert.equal(result.isError, false, result.output);
    assert.equal(result.rawOutput.matches, 1);
    assert.deepEqual(result.rawOutput.matchDetails, [match]);
    assert.match(result.output, new RegExp(`^tokens[.]txt:${match.line}:${match.column}-${match.endLine}:${match.endColumn}: "${match.text}"`));
    assert.equal(result.rawOutput.complete, index === expected.length - 1);
    cursor = result.rawOutput.cursor;
    assert.equal(typeof cursor, index === expected.length - 1 ? "undefined" : "string");
  }
});

test("search_files multiline spans preserve ranges across CRLF, CR, and LF", async (t) => {
  const root = tempDir("search-multiline");
  t.after(() => removeDir(root));
  writeFile(root, "src/visible.txt", "before\r\nBEGIN[.]\rbody\nEND\r\nafter");
  writeFile(root, "src/ignored.txt", "BEGIN[.]\nbody\nEND");
  writeFile(root, ".gitignore", "src/ignored.txt\n");
  const ctx = makeContext(root);
  const query = { pattern: "^BEGIN\\[\\.\\]\\n[\\s\\S]*?^END$", multiline: true, include: "**/*.txt" };
  const result = await executeTool("search_files", query, ctx);
  assert.equal(result.isError, false, result.output);
  assert.equal(result.rawOutput.complete, true);
  assert.equal(result.rawOutput.outputMode, "matches");
  assert.equal(result.rawOutput.multiline, true);
  assert.equal(result.rawOutput.matches, 1);
  const [span] = result.rawOutput.matchDetails;
  assert.equal(span.path.replaceAll("\\", "/"), "src/visible.txt");
  assert.deepEqual({ ...span, path: undefined }, {
    path: undefined, line: 2, column: 1, endLine: 4, endColumn: 4, text: "BEGIN[.]\nbody\nEND",
  });

  const literal = await executeTool("search_files", {
    pattern: "begin[.]\r\nBODY\rEND", literal: true, multiline: true, output_mode: "files",
  }, ctx);
  assert.equal(literal.isError, false, literal.output);
  assert.deepEqual(literal.rawOutput.files.map((file) => file.replaceAll("\\", "/")), ["src/visible.txt"]);
  const description = describeToolCall("search_files", query, ctx.workspace);
  assert.equal(description.rawInput.multiline, true);
  assert.equal(description.rawInput.output_mode, "matches");

  for (const [args, error] of [
    [{ pattern: "one\ntwo" }, /line breaks/],
    [{ ...query, output_mode: "content" }, /requires output_mode/],
    [{ ...query, context_lines: 1 }, /context_lines/],
    [{ ...query, pattern: "[" }, /Invalid regular expression/],
  ]) {
    const invalid = await executeTool("search_files", args, ctx);
    assert.equal(invalid.isError, true, invalid.output);
    assert.match(invalid.output, error);
  }
});

test("search_files paginates empty matches and respects literal casing after Unicode expansion", async (t) => {
  const root = tempDir("search-span-boundaries");
  t.after(() => removeDir(root));
  writeFile(root, "boundary.txt", "a\n\nb");
  writeFile(root, "unicode.txt", "İK");
  const ctx = makeContext(root);
  const query = { pattern: "a|$", path: "boundary.txt", output_mode: "matches", max_results: 1 };
  let cursor;
  for (const [line, column, text] of [[1, 1, "a"], [1, 2, ""], [2, 1, ""], [3, 2, ""]]) {
    const result = await executeTool("search_files", { ...query, cursor }, ctx);
    assert.equal(result.isError, false, result.output);
    const [match] = result.rawOutput.matchDetails;
    assert.deepEqual([match.line, match.column, match.text], [line, column, text]);
    cursor = result.rawOutput.cursor;
    assert.equal(typeof cursor, line === 3 ? "undefined" : "string");
  }
  const literal = await executeTool("search_files", {
    pattern: "ik", path: "unicode.txt", literal: true, output_mode: "matches",
  }, ctx);
  assert.deepEqual(literal.rawOutput.matchDetails, []);
  const expanded = await executeTool("search_files", {
    pattern: "i\u0307k", path: "unicode.txt", literal: true, output_mode: "matches",
  }, ctx);
  assert.deepEqual(expanded.rawOutput.matchDetails, [
    { path: "unicode.txt", line: 1, column: 1, endLine: 1, endColumn: 3, text: "İK" },
  ]);
});

test("search_files preserves multiline cursors through per-file and output limits", async (t) => {
  const root = tempDir("search-span-limits");
  t.after(() => removeDir(root));
  const text = "item\n" + "x".repeat(700) + "\nend";
  for (let i = 0; i < 8; i++) writeFile(root, `file-${i}.txt`, Array(18).fill(text).join("\n"));
  const query = { pattern: "^item\\n[\\s\\S]*?^end$", multiline: true, max_results: 300 };
  const ctx = makeContext(root);
  const found = new Set();
  const reasons = new Set();
  let cursor;
  for (let page = 0; page < 30; page++) {
    const result = await executeTool("search_files", { ...query, cursor }, ctx);
    assert.equal(result.isError, false, result.output);
    assert.ok(result.rawOutput.matches > 0, result.output);
    for (const reason of result.rawOutput.incompleteReasons) reasons.add(reason);
    for (const span of result.rawOutput.matchDetails) {
      const key = `${span.path}:${span.line}`;
      assert.equal(found.has(key), false, key);
      found.add(key);
      assert.equal(span.endLine, span.line + 2);
      assert.equal(span.endColumn, 4);
      assert.equal(span.textTruncated, true);
    }
    cursor = result.rawOutput.cursor;
    if (cursor === undefined) break;
  }
  assert.equal(cursor, undefined);
  assert.ok(reasons.has("per_file_limit"));
  assert.ok(reasons.has("output_budget"));
  assert.deepEqual(found, new Set(Array.from({ length: 8 }, (_, i) =>
    Array.from({ length: 18 }, (_, j) => `file-${i}.txt:${3 * j + 1}`),
  ).flat()));
});

test("search_files bounds failing multiline regexes and keeps matches found before a probe timeout", async (t) => {
  const root = tempDir("search-span-timeout");
  t.after(() => removeDir(root));
  writeFile(root, "hard.txt", `ok\n${"a".repeat(42)}!`);
  const ctx = makeContext(root);
  const query = { pattern: "^ok$|^(a+)+$", path: "hard.txt", multiline: true };
  const first = await executeTool("search_files", { ...query, max_results: 1 }, ctx);
  assert.equal(first.isError, false, first.output);
  assert.equal(first.rawOutput.matches, 1);
  assert.deepEqual(first.rawOutput.incompleteReasons, ["probe_inconclusive"]);
  assert.equal(typeof first.rawOutput.cursor, "string");
  const resumed = await executeTool("search_files", { ...query, cursor: first.rawOutput.cursor }, ctx);
  assert.equal(resumed.isError, true, resumed.output);
  assert.match(resumed.output, /timed out while scanning hard\.txt/);
});

test("search_files returns 5 context lines by default, merges blocks, clips cleanly, and supports context_lines: 0", async () => {
  const root = tempDir("search-context");
  try {
    const defaultLines = Array.from({ length: 30 }, (_, index) => `row ${index + 1}`);
    defaultLines[14] = "default target";
    writeFile(root, "src/default-ctx.ts", defaultLines.join("\n") + "\n");

    const ctx = makeContext(root);
    const defaultRes = await executeTool("search_files", { pattern: "default target", path: "src/default-ctx.ts" }, ctx);
    assert.equal(defaultRes.isError, false);
    assert.equal(defaultRes.rawOutput.matches, 1);
    assert.equal(defaultRes.rawOutput.contextLines, 5);
    assert.match(defaultRes.output, /^src[\\/]default-ctx\.ts\n/);
    assert.match(defaultRes.output, /^10- row 10$/m);
    assert.doesNotMatch(defaultRes.output, /^9- row 9$/m);
    assert.match(defaultRes.output, /^15: default target$/m);
    assert.match(defaultRes.output, /^20- row 20$/m);
    assert.doesNotMatch(defaultRes.output, /^21- row 21$/m);

    writeFile(
      root,
      "src/example.ts",
      [
        "line 1",
        "  indented 2",
        "target A",
        "line 4",
        "line 5",
        "line 6",
        "line 7",
        "target B",
        "line 9",
        "line 10",
        "line 11",
        "line 12",
        "line 13",
        "target C",
        "last line",
      ].join("\n") + "\n",
    );
    writeFile(root, "src/other.ts", "alpha\ntarget D\n");

    const res = await executeTool("search_files", { pattern: "target [ABCD]", context_lines: 2 }, ctx);
    assert.equal(res.isError, false);
    assert.equal(res.rawOutput.matches, 4);
    assert.equal(res.rawOutput.truncated, false);
    assert.equal(res.rawOutput.complete, true);
    assert.deepEqual(res.rawOutput.incompleteReasons, []);

    const expectedPrefix = [
      "src/example.ts",
      "1- line 1",
      "2-   indented 2",
      "3: target A",
      "4- line 4",
      "5- line 5",
      "6- line 6",
      "7- line 7",
      "8: target B",
      "9- line 9",
      "10- line 10",
      "--",
      "12- line 12",
      "13- line 13",
      "14: target C",
      "15- last line",
      "",
      "src/other.ts",
      "1- alpha",
      "2: target D",
    ].join("\n");
    assert.equal(res.output.replace(/\\/g, "/"), expectedPrefix);

    // Compact mode (context_lines: 0) emits file headers and match lines only with no -- separators.
    const compact = await executeTool(
      "search_files",
      { pattern: "target [ABCD]", context_lines: 0 },
      ctx,
    );
    assert.equal(compact.isError, false);
    assert.equal(compact.rawOutput.matches, 4);
    assert.doesNotMatch(compact.output, /^--$/m);
    assert.doesNotMatch(compact.output, /^\d+- /m);
    assert.equal(
      compact.output.replace(/\\/g, "/"),
      [
        "src/example.ts",
        "3: target A",
        "8: target B",
        "14: target C",
        "",
        "src/other.ts",
        "2: target D",
      ].join("\n"),
    );

    // Default max_results is 100.
    const manyLines = Array.from({ length: 105 }, (_, index) => `many-hit-${index + 1}`);
    writeFile(root, "many.txt", manyLines.join("\n") + "\n");
    const defaultLimitRes = await executeTool(
      "search_files",
      { pattern: "many-hit-", path: "many.txt", context_lines: 0 },
      ctx,
    );
    assert.equal(defaultLimitRes.isError, false);
    assert.equal(defaultLimitRes.rawOutput.matches, 100);
    assert.equal(defaultLimitRes.rawOutput.truncated, true);
    assert.match(defaultLimitRes.output, /stopped at 100 matches/);

    // Long lines are clipped visibly with read_file hint while preserving indentation.
    writeFile(root, "long.txt", `    ${"x".repeat(300)} target\n`);
    const clipped = await executeTool("search_files", { pattern: "target", path: "long.txt", context_lines: 0 }, ctx);
    assert.equal(clipped.isError, false);
    assert.match(clipped.output, /^long\.txt\n1:     x+\.\.\. \[line clipped; use read_file for full line\]$/);
  } finally {
    removeDir(root);
  }
});

test("search_files labels unselected matches in after-context as context and reports inconclusive probes", async () => {
  const root = tempDir("search-limit-context");
  try {
    writeFile(root, "capped.txt", "before\nmatch one\nmatch two\nafter\n");
    const ctx = makeContext(root);

    const capped = await executeTool(
      "search_files",
      { pattern: "match", path: "capped.txt", max_results: 1, context_lines: 2 },
      ctx,
    );
    assert.equal(capped.isError, false);
    assert.equal(capped.rawOutput.matches, 1);
    assert.equal(capped.rawOutput.truncated, true);
    assert.equal(capped.rawOutput.complete, false);
    assert.deepEqual(capped.rawOutput.incompleteReasons, ["result_limit"]);
    assert.match(capped.output, /^capped\.txt\n1- before\n2: match one\n3- match two\n4- after/m);
    assert.match(capped.output, /stopped at 1 matches/);

    // Probe timeout after max_results is reached reports completeness unknown, not confirmed truncation.
    writeFile(root, "timeout-probe.txt", `MATCH\n${"a".repeat(30)}!\n`);
    const probed = await executeTool(
      "search_files",
      { pattern: "^MATCH$|(a+)+$", path: "timeout-probe.txt", max_results: 1 },
      ctx,
    );
    assert.equal(probed.isError, false);
    assert.equal(probed.rawOutput.matches, 1);
    assert.equal(probed.rawOutput.truncated, false);
    assert.equal(probed.rawOutput.complete, false);
    assert.deepEqual(probed.rawOutput.incompleteReasons, ["probe_inconclusive"]);
    assert.match(probed.output, /timeout-probe\.txt\n1: MATCH/);
    assert.match(probed.output, /completeness unknown/);
  } finally {
    removeDir(root);
  }
});

test("search_files supports literal mode, include filter, files output mode, and validates inputs", async () => {
  const root = tempDir("search-options");
  try {
    writeFile(root, ".gitignore", "ignored.ts\n");
    writeFile(root, "src/a.ts", "const x = arr[0].fn(a+b)?$;\nconst y = arr[0].fn(a+b)?$;\n");
    writeFile(root, "src/b.tsx", "const Z = ARR[0].FN(A+B)?$;\n");
    writeFile(root, "src/c.md", "arr[0].fn(a+b)?$\n");
    writeFile(root, "ignored.ts", "arr[0].fn(a+b)?$\n");

    const ctx = makeContext(root);

    // Literal mode matches regex metacharacters verbatim, case-insensitively by default.
    const lit = await executeTool(
      "search_files",
      { pattern: "arr[0].fn(a+b)?$", literal: true, include: "**/*.{ts,tsx}" },
      ctx,
    );
    assert.equal(lit.isError, false);
    assert.equal(lit.rawOutput.matches, 3);
    assert.match(lit.output, /src[\\/]a\.ts\n1:/);
    assert.match(lit.output, /src[\\/]b\.tsx\n1:/);
    assert.doesNotMatch(lit.output, /c\.md/);
    assert.doesNotMatch(lit.output, /ignored\.ts/);

    // Literal mode with case_sensitive: true.
    const litSensitive = await executeTool(
      "search_files",
      { pattern: "arr[0].fn(a+b)?$", literal: true, case_sensitive: true, include: "**/*.{ts,tsx}" },
      ctx,
    );
    assert.equal(litSensitive.isError, false);
    assert.equal(litSensitive.rawOutput.matches, 2);
    assert.doesNotMatch(litSensitive.output, /b\.tsx/);

    // Explicit file path matches basename against include.
    const nonMatchingInclude = await executeTool(
      "search_files",
      { pattern: "arr", literal: true, path: "src/c.md", include: "*.ts" },
      ctx,
    );
    assert.equal(nonMatchingInclude.isError, false);
    assert.equal(nonMatchingInclude.rawOutput.matches, 0);
    assert.match(nonMatchingInclude.output, /No matches for "arr"/);

    // output_mode: "files" returns one path per file and caps by file count.
    const filesMode = await executeTool(
      "search_files",
      { pattern: "arr[0].fn(a+b)?$", literal: true, output_mode: "files" },
      ctx,
    );
    assert.equal(filesMode.isError, false);
    assert.equal(filesMode.rawOutput.outputMode, "files");
    assert.equal(filesMode.rawOutput.matches, 3);
    assert.equal(filesMode.rawOutput.files.length, 3);
    assert.equal(filesMode.rawOutput.truncated, false);

    const filesCapped = await executeTool(
      "search_files",
      { pattern: "arr[0].fn(a+b)?$", literal: true, output_mode: "files", max_results: 2, context_lines: 0 },
      ctx,
    );
    assert.equal(filesCapped.isError, false);
    assert.equal(filesCapped.rawOutput.matches, 2);
    assert.equal(filesCapped.rawOutput.files.length, 2);
    assert.equal(filesCapped.rawOutput.truncated, true);
    assert.match(filesCapped.output, /stopped at 2 matching files/);

    // Reject nonzero context_lines in files mode, line breaks in pattern, and empty include.
    const badContext = await executeTool(
      "search_files",
      { pattern: "arr", output_mode: "files", context_lines: 1 },
      ctx,
    );
    assert.equal(badContext.isError, true);
    assert.match(badContext.output, /context_lines/);

    const multilineLiteral = await executeTool(
      "search_files",
      { pattern: "a\nb", literal: true },
      ctx,
    );
    assert.equal(multilineLiteral.isError, true);
    assert.match(multilineLiteral.output, /line breaks/);

    const multilineRegex = await executeTool(
      "search_files",
      { pattern: "a\nb" },
      ctx,
    );
    assert.equal(multilineRegex.isError, true);
    assert.match(multilineRegex.output, /line breaks/);

    const emptyInclude = await executeTool(
      "search_files",
      { pattern: "arr", include: "   " },
      ctx,
    );
    assert.equal(emptyInclude.isError, true);
    assert.match(emptyInclude.output, /include/);

    const descriptor = describeToolCall(
      "search_files",
      { pattern: "arr", literal: true, include: "*.ts", output_mode: "files" },
      ctx.workspace,
    );
    assert.equal(descriptor.rawInput.literal, true);
    assert.equal(descriptor.rawInput.include, "*.ts");
    assert.equal(descriptor.rawInput.output_mode, "files");
  } finally {
    removeDir(root);
  }
});

test("search_files reports skipped oversized files on zero matches and keeps binary skips non-incomplete", async () => {
  const root = tempDir("search-skips");
  try {
    writeFile(root, "small.txt", "nothing here\n");
    fs.writeFileSync(path.join(root, "binary.bin"), Buffer.from([0x00, 0x01, 0x02, 0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65]));
    const ctx = makeContext(root);

    // Binary file alone does not mark search incomplete.
    const onlyBinary = await executeTool("search_files", { pattern: "needle" }, ctx);
    assert.equal(onlyBinary.isError, false);
    assert.equal(onlyBinary.rawOutput.matches, 0);
    assert.equal(onlyBinary.rawOutput.complete, true);
    assert.equal(onlyBinary.rawOutput.skipped.binary, 1);
    assert.equal(onlyBinary.rawOutput.skipped.oversized, 0);
    assert.doesNotMatch(onlyBinary.output, /incomplete/);

    // Oversized file marks zero-match search incomplete and reports it in text.
    fs.writeFileSync(path.join(root, "huge.txt"), "needle\n" + "a".repeat(1_050_000));
    const withOversized = await executeTool("search_files", { pattern: "needle" }, ctx);
    assert.equal(withOversized.isError, false);
    assert.equal(withOversized.rawOutput.matches, 0);
    assert.equal(withOversized.rawOutput.truncated, false);
    assert.equal(withOversized.rawOutput.complete, false);
    assert.deepEqual(withOversized.rawOutput.incompleteReasons, ["oversized_files"]);
    assert.equal(withOversized.rawOutput.skipped.oversized, 1);
    assert.match(withOversized.output, /incomplete:.*skipped 1 oversized file/);
  } finally {
    removeDir(root);
  }
});

test("search_files and glob budget complete records within ACP text limit with intact footer", async () => {
  const root = tempDir("search-budget");
  try {
    const longLine = "match " + "z".repeat(240);
    const body = Array.from({ length: 120 }, () => longLine).join("\n") + "\n";
    writeFile(root, "big.txt", body);

    const ctx = makeContext(root);
    const searchRes = await executeTool(
      "search_files",
      { pattern: "match", path: "big.txt", max_results: 120, context_lines: 0 },
      ctx,
    );
    assert.equal(searchRes.isError, false);
    assert.ok(searchRes.output.length <= MAX_ACP_TEXT_CHARS);
    assert.equal(searchRes.rawOutput.truncated, true);
    assert.equal(searchRes.rawOutput.complete, false);
    assert.ok(searchRes.rawOutput.incompleteReasons.includes("output_budget"));
    assert.match(searchRes.output, /\.\.\. \(.*output limit reached.*\)$/);
    const acpSearch = toolResultForAcp(searchRes);
    assert.equal(acpSearch[0].content.text, searchRes.output);

    // Glob output budget test with many long nested paths.
    const deepPrefix = "a".repeat(40) + "/" + "b".repeat(40) + "/" + "c".repeat(40);
    for (let i = 0; i < 220; i++) {
      writeFile(root, `${deepPrefix}/file-${String(i).padStart(4, "0")}.txt`, "x");
    }
    const globRes = await executeTool("glob", { pattern: "**/*.txt", limit: 220 }, ctx);
    assert.equal(globRes.isError, false);
    assert.ok(globRes.output.length <= MAX_ACP_TEXT_CHARS);
    assert.equal(globRes.rawOutput.truncated, true);
    assert.equal(globRes.rawOutput.complete, false);
    assert.ok(globRes.rawOutput.incompleteReasons.includes("output_budget"));
    assert.match(globRes.output, /\.\.\. \(.*output limit reached.*\)$/);
    const emittedFileLines = globRes.output.split("\n").slice(0, -1);
    assert.equal(emittedFileLines.length, globRes.rawOutput.files.length);
    const acpGlob = toolResultForAcp(globRes);
    assert.equal(acpGlob[0].content.text, globRes.output);
  } finally {
    removeDir(root);
  }
});

test("search_files collects all matches across 500-line chunk boundaries in both regex and literal modes", async () => {
  const root = tempDir("search-chunks");
  try {
    const lines = [];
    for (let i = 0; i < 40; i++) lines.push(`hit-first-${i}`);
    for (let i = 0; i < 480; i++) lines.push(`filler-${i}`);
    for (let i = 0; i < 40; i++) lines.push(`hit-second-${i}`);
    writeFile(root, "multi-chunk.txt", lines.join("\n") + "\n");

    const ctx = makeContext(root);
    for (const literal of [false, true]) {
      const res = await executeTool(
        "search_files",
        { pattern: "hit-", path: "multi-chunk.txt", max_results: 80, context_lines: 0, literal },
        ctx,
      );
      assert.equal(res.isError, false);
      assert.equal(res.rawOutput.matches, 80);
      assert.equal(res.rawOutput.truncated, false);
      assert.equal(res.rawOutput.complete, true);
      assert.match(res.output, /hit-first-39/);
      assert.match(res.output, /hit-second-39/);
    }
  } finally {
    removeDir(root);
  }
});

test("unreadable .gitignore skips its directory and marks search_files and glob incomplete", async () => {
  const root = tempDir("unreadable-gitignore");
  try {
    writeFile(root, "ok.txt", "needle\n");
    writeFile(root, "sub/secret.txt", "needle\n");
    // Making .gitignore a directory causes readFile to fail with EISDIR on all platforms.
    fs.mkdirSync(path.join(root, "sub", ".gitignore"), { recursive: true });

    const ctx = makeContext(root);
    const searchRes = await executeTool("search_files", { pattern: "needle" }, ctx);
    assert.equal(searchRes.isError, false);
    assert.match(searchRes.output, /ok\.txt\n1: needle/);
    assert.doesNotMatch(searchRes.output, /secret\.txt/);
    assert.equal(searchRes.rawOutput.complete, false);
    assert.ok(searchRes.rawOutput.incompleteReasons.includes("unreadable_entries"));
    assert.equal(searchRes.rawOutput.skipped.unreadable, 1);
    assert.match(searchRes.output, /skipped 1 unreadable entry/);

    const globRes = await executeTool("glob", { pattern: "**/*.txt" }, ctx);
    assert.equal(globRes.isError, false);
    assert.match(globRes.output, /ok\.txt/);
    assert.doesNotMatch(globRes.output, /secret\.txt/);
    assert.equal(globRes.rawOutput.complete, false);
    assert.ok(globRes.rawOutput.incompleteReasons.includes("unreadable_entries"));
    assert.equal(globRes.rawOutput.skipped.unreadable, 1);
    assert.match(globRes.output, /skipped 1 unreadable directory/);
  } finally {
    removeDir(root);
  }
});

test("zero-match search_files bounds long patterns within ACP output limit and keeps footer intact", async () => {
  const root = tempDir("long-nomatch");
  try {
    writeFile(root, "a.txt", "hello\n");
    fs.writeFileSync(path.join(root, "huge.txt"), "x".repeat(1_050_000));
    const ctx = makeContext(root);
    const hugePattern = "q".repeat(30_000);

    const res = await executeTool("search_files", { pattern: hugePattern, literal: true }, ctx);
    assert.equal(res.isError, false);
    assert.equal(res.rawOutput.matches, 0);
    assert.ok(res.output.length <= MAX_ACP_TEXT_CHARS);
    assert.match(res.output, /incomplete:.*skipped 1 oversized file/);
    assert.equal(toolResultForAcp(res)[0].content.text, res.output);
  } finally {
    removeDir(root);
  }
});

test("search_files preserves deterministic order across concurrent prefetch windows and handles anchored linear regexes", async () => {
  const root = tempDir("search-concurrent-order");
  try {
    for (let i = 0; i < 30; i++) {
      const name = `f_${String(i).padStart(2, "0")}.txt`;
      const body = i % 3 === 0 ? `header\nTARGET_${i}\nfooter\n` : `header\nother_${i}\nfooter\n`;
      writeFile(root, name, body);
    }
    const ctx = makeContext(root);
    const anchored = await executeTool(
      "search_files",
      { pattern: "^TARGET_\\d+$", context_lines: 0, output_mode: "files" },
      ctx,
    );
    assert.equal(anchored.isError, false);
    assert.equal(anchored.rawOutput.complete, true);
    assert.deepEqual(
      anchored.rawOutput.files,
      Array.from({ length: 10 }, (_, k) => `f_${String(k * 3).padStart(2, "0")}.txt`),
    );

    const capped = await executeTool(
      "search_files",
      { pattern: "target_", literal: true, max_results: 3, output_mode: "files" },
      ctx,
    );
    assert.equal(capped.isError, false);
    assert.equal(capped.rawOutput.truncated, true);
    assert.deepEqual(capped.rawOutput.files, ["f_00.txt", "f_03.txt", "f_06.txt"]);
  } finally {
    removeDir(root);
  }
});

test("search_files handles Unicode case folding, replacement chars, and does not report unreadable dirs past stop point", async () => {
  const root = tempDir("search-edge-cases");
  try {
    writeFile(root, "kelvin.txt", "temp \u212A value\n");
    fs.writeFileSync(path.join(root, "bad-utf8.txt"), Buffer.from([0x61, 0xff, 0x62, 0x0a]));
    const ctx = makeContext(root);

    const kelvin = await executeTool(
      "search_files",
      { pattern: "k", literal: true, case_sensitive: false, output_mode: "files" },
      ctx,
    );
    assert.equal(kelvin.isError, false);
    assert.deepEqual(kelvin.rawOutput.files, ["kelvin.txt"]);

    const replacement = await executeTool(
      "search_files",
      { pattern: "\uFFFD", literal: true, case_sensitive: true, output_mode: "files" },
      ctx,
    );
    assert.equal(replacement.isError, false);
    assert.deepEqual(replacement.rawOutput.files, ["bad-utf8.txt"]);

    // Early stop on result_limit must not attribute unreadable directories prefetched past the stop point.
    const stopRoot = tempDir("search-stop-unreadable");
    try {
      writeFile(stopRoot, "a.txt", "needle\n");
      writeFile(stopRoot, "b.txt", "needle\n");
      fs.mkdirSync(path.join(stopRoot, "z_dir", ".gitignore"), { recursive: true });
      writeFile(stopRoot, "z_dir/c.txt", "needle\n");
      const stopRes = await executeTool(
        "search_files",
        { pattern: "needle", literal: true, max_results: 1, output_mode: "files" },
        makeContext(stopRoot),
      );
      assert.equal(stopRes.isError, false);
      assert.deepEqual(stopRes.rawOutput.files, ["a.txt"]);
      assert.deepEqual(stopRes.rawOutput.incompleteReasons, ["result_limit"]);
      assert.equal(stopRes.rawOutput.skipped.unreadable, 0);
      assert.equal(stopRes.rawOutput.visitedFiles, 2);
    } finally {
      removeDir(stopRoot);
    }
  } finally {
    removeDir(root);
  }
});

test("search_files distinguishes zero-file include filters, hints on repeated folder prefixes, and reports searched file counts", async () => {
  const root = tempDir("search-empty-diagnostics");
  try {
    writeFile(root, "src/shell.ts", "export const isWin = process.platform === 'win32';\n");
    writeFile(root, "src/nested/deep.ts", "export const deep = true;\n");
    fs.mkdirSync(path.join(root, "empty"), { recursive: true });
    fs.writeFileSync(path.join(root, "src/data.bin"), Buffer.from([0x00, 0x01, 0x02, 0x77, 0x69, 0x6e]));

    const ctx = makeContext(root);

    // Repeating the search folder in include reports 0 matched files and suggests the relative filter.
    const repeated = await executeTool(
      "search_files",
      { pattern: "win32", path: "src", include: "src/*.ts" },
      ctx,
    );
    assert.equal(repeated.isError, false);
    assert.equal(repeated.rawOutput.matches, 0);
    assert.equal(repeated.rawOutput.includedFiles, 0);
    assert.equal(repeated.rawOutput.searchedFiles, 0);
    assert.match(repeated.output, /include "src\/\*\.ts" matched 0 files/);
    assert.match(repeated.output, /include is relative to path; try "\*\.ts"/);

    // Leading ./ in repeated prefix is also caught.
    const dotSlashRepeated = await executeTool(
      "search_files",
      { pattern: "win32", path: "src", include: "./src/**/*.ts" },
      ctx,
    );
    assert.equal(dotSlashRepeated.isError, false);
    assert.match(dotSlashRepeated.output, /include "\.\/src\/\*\*\/\*\.ts" matched 0 files/);
    assert.match(dotSlashRepeated.output, /try "\*\*\/\*\.ts"/);

    // Nested folder repeated in full or by basename.
    const nestedFull = await executeTool(
      "search_files",
      { pattern: "deep", path: "src/nested", include: "src/nested/*.ts" },
      ctx,
    );
    assert.match(nestedFull.output, /matched 0 files/);
    assert.match(nestedFull.output, /try "\*\.ts"/);

    const nestedBase = await executeTool(
      "search_files",
      { pattern: "deep", path: "src/nested", include: "nested/*.ts" },
      ctx,
    );
    assert.match(nestedBase.output, /matched 0 files/);
    assert.match(nestedBase.output, /try "\*\.ts"/);

    // Partial name prefix (src-other vs src) does not trigger a false stripped suggestion.
    const partialPrefix = await executeTool(
      "search_files",
      { pattern: "win32", path: "src", include: "src-other/*.ts" },
      ctx,
    );
    assert.match(partialPrefix.output, /include "src-other\/\*\.ts" matched 0 files/);
    assert.doesNotMatch(partialPrefix.output, /try "/);
    assert.match(partialPrefix.output, /include is relative to src/);

    // Non-matching include at workspace root reports 0 files without a misleading suggestion.
    const rootNoIncludeMatch = await executeTool(
      "search_files",
      { pattern: "win32", include: "*.py" },
      ctx,
    );
    assert.match(rootNoIncludeMatch.output, /include "\*\.py" matched 0 files/);
    assert.doesNotMatch(rootNoIncludeMatch.output, /try "/);

    // Explicit file with a directory path in include notes basename matching.
    const fileWithSlashInclude = await executeTool(
      "search_files",
      { pattern: "win32", path: "src/shell.ts", include: "src/*.ts" },
      ctx,
    );
    assert.equal(fileWithSlashInclude.rawOutput.includedFiles, 0);
    assert.match(fileWithSlashInclude.output, /include "src\/\*\.ts" matched 0 files/);
    assert.match(fileWithSlashInclude.output, /matches its basename/);

    // Normal empty search reports how many files were actually searched.
    const normalMiss = await executeTool(
      "search_files",
      { pattern: "does-not-exist", path: "src" },
      ctx,
    );
    assert.equal(normalMiss.isError, false);
    assert.equal(normalMiss.rawOutput.matches, 0);
    assert.equal(normalMiss.rawOutput.searchedFiles, 2);
    assert.equal(normalMiss.rawOutput.includedFiles, 3);
    assert.match(normalMiss.output, /\(searched 2 files\)/);

    const singleFileMiss = await executeTool(
      "search_files",
      { pattern: "does-not-exist", path: "src/shell.ts" },
      ctx,
    );
    assert.equal(singleFileMiss.rawOutput.searchedFiles, 1);
    assert.match(singleFileMiss.output, /\(searched 1 file\)/);

    // Include matching only a binary file does not falsely say include matched 0 files.
    const binaryOnlyInclude = await executeTool(
      "search_files",
      { pattern: "win", path: "src", include: "*.bin" },
      ctx,
    );
    assert.equal(binaryOnlyInclude.rawOutput.includedFiles, 1);
    assert.equal(binaryOnlyInclude.rawOutput.searchedFiles, 0);
    assert.equal(binaryOnlyInclude.rawOutput.skipped.binary, 1);
    assert.doesNotMatch(binaryOnlyInclude.output, /matched 0 files/);
    assert.match(binaryOnlyInclude.output, /\(searched 0 files\)/);

    // Empty directory without include reports searched 0 files.
    const emptyDirRes = await executeTool(
      "search_files",
      { pattern: "anything", path: "empty" },
      ctx,
    );
    assert.equal(emptyDirRes.rawOutput.searchedFiles, 0);
    assert.match(emptyDirRes.output, /\(searched 0 files\)/);

    // Very long include string is bounded in output.
    const hugeInclude = `${"a".repeat(250)}/*.ts`;
    const hugeRes = await executeTool(
      "search_files",
      { pattern: "anything", path: "src", include: hugeInclude },
      ctx,
    );
    assert.equal(hugeRes.isError, false);
    assert.ok(hugeRes.output.length < 400);
    assert.match(hugeRes.output, /\.\.\." matched 0 files/);
  } finally {
    removeDir(root);
  }
});

test("search_files steps down default context to preserve coverage and honors explicit context_lines", async () => {
  const root = tempDir("search-budget-stepdown");
  try {
    const pad = "x".repeat(70);
    // Create 8 files with 1 match each surrounded by 10 lines -> at ±5 (~11 lines * ~90 chars * 8 = ~8KB),
    // tune slightly larger so ±5 exceeds 8KB while ±2 fits easily.
    for (let i = 0; i < 12; i++) {
      const lines = Array.from({ length: 21 }, (_, idx) => `ctx ${idx + 1} ${pad}`);
      lines[10] = `STEP_MED_${i} ${pad}`;
      writeFile(root, `med/f_${String(i).padStart(2, "0")}.ts`, lines.join("\n") + "\n");
    }
    const ctx = makeContext(root);
    const medRes = await executeTool("search_files", { pattern: "STEP_MED_", path: "med", literal: true }, ctx);
    assert.equal(medRes.isError, false);
    assert.equal(medRes.rawOutput.matches, 12);
    assert.equal(medRes.rawOutput.complete, true);
    assert.equal(medRes.rawOutput.truncated, false);
    assert.ok(medRes.rawOutput.contextLines === 2 || medRes.rawOutput.contextLines === 1, `expected reduced context 2 or 1, got ${medRes.rawOutput.contextLines}`);
    assert.match(medRes.output, /context reduced to \d+ lines? to fit/);
    assert.match(medRes.output, /STEP_MED_0/);
    assert.match(medRes.output, /STEP_MED_11/);

    // Many matches across files: even ±1 exceeds 8KB, so default steps down to 0 and keeps all matches.
    for (let i = 0; i < 40; i++) {
      const lines = Array.from({ length: 15 }, (_, idx) => `wide ${idx + 1} ${pad}`);
      lines[7] = `STEP_WIDE_${i} ${pad}`;
      writeFile(root, `wide/w_${String(i).padStart(2, "0")}.ts`, lines.join("\n") + "\n");
    }
    const wideRes = await executeTool("search_files", { pattern: "STEP_WIDE_", path: "wide", literal: true }, ctx);
    assert.equal(wideRes.isError, false);
    assert.equal(wideRes.rawOutput.matches, 40);
    assert.equal(wideRes.rawOutput.contextLines, 0);
    assert.equal(wideRes.rawOutput.complete, true);
    assert.equal(wideRes.rawOutput.truncated, false);
    assert.match(wideRes.output, /context omitted to fit; re-run with context_lines and a narrower path for context/);
    assert.match(wideRes.output, /STEP_WIDE_0/);
    assert.match(wideRes.output, /STEP_WIDE_39/);

    // Explicit context_lines is honored and truncates at the hard output budget with a lower-context hint.
    const explicitRes = await executeTool(
      "search_files",
      { pattern: "STEP_WIDE_", path: "wide", literal: true, context_lines: 10 },
      ctx,
    );
    assert.equal(explicitRes.isError, false);
    assert.equal(explicitRes.rawOutput.contextLines, 10);
    assert.equal(explicitRes.rawOutput.truncated, true);
    assert.ok(explicitRes.rawOutput.incompleteReasons.includes("output_budget"));
    assert.ok(explicitRes.rawOutput.matches < 40);
    assert.match(explicitRes.output, /lower context_lines/);
  } finally {
    removeDir(root);
  }
});

test("search_files caps matches per file in directory searches without starving later files or single-file searches", async () => {
  const root = tempDir("search-per-file-cap");
  try {
    const denseLines = Array.from({ length: 40 }, (_, i) => `CAP_NEEDLE dense line ${i + 1}`);
    writeFile(root, "a_dense.ts", denseLines.join("\n") + "\n");
    writeFile(root, "b_exact15.ts", Array.from({ length: 15 }, (_, i) => `EXACT_NEEDLE ${i + 1}`).join("\n") + "\n");
    writeFile(root, "c_later.ts", "CAP_NEEDLE later one\nCAP_NEEDLE later two\n");

    const ctx = makeContext(root);

    // Directory search caps a_dense.ts at 15, reports 25 more, and still returns c_later.ts.
    const dirRes = await executeTool("search_files", { pattern: "CAP_NEEDLE", literal: true, context_lines: 0 }, ctx);
    assert.equal(dirRes.isError, false);
    assert.equal(dirRes.rawOutput.matches, 17);
    assert.equal(dirRes.rawOutput.truncated, true);
    assert.equal(dirRes.rawOutput.complete, false);
    assert.deepEqual(dirRes.rawOutput.incompleteReasons, ["per_file_limit"]);
    assert.match(dirRes.output, /\.\.\. 25 more matches in a_dense\.ts; narrow with path, include, or pattern/);
    assert.match(dirRes.output, /c_later\.ts\n1: CAP_NEEDLE later one\n2: CAP_NEEDLE later two/);
    assert.match(dirRes.output, /capped at 15 matches per file/);

    // Exactly 15 matches in a file during a directory search is complete (not capped).
    const exactRes = await executeTool("search_files", { pattern: "EXACT_NEEDLE", literal: true, context_lines: 0 }, ctx);
    assert.equal(exactRes.isError, false);
    assert.equal(exactRes.rawOutput.matches, 15);
    assert.equal(exactRes.rawOutput.truncated, false);
    assert.equal(exactRes.rawOutput.complete, true);
    assert.deepEqual(exactRes.rawOutput.incompleteReasons, []);
    assert.doesNotMatch(exactRes.output, /more matches/);

    // Single-file search is NOT subject to the per-file directory cap.
    const singleFileRes = await executeTool(
      "search_files",
      { pattern: "CAP_NEEDLE", path: "a_dense.ts", literal: true, context_lines: 0 },
      ctx,
    );
    assert.equal(singleFileRes.isError, false);
    assert.equal(singleFileRes.rawOutput.matches, 40);
    assert.equal(singleFileRes.rawOutput.truncated, false);
    assert.equal(singleFileRes.rawOutput.complete, true);
    assert.deepEqual(singleFileRes.rawOutput.incompleteReasons, []);
  } finally {
    removeDir(root);
  }
});

test("search_files handles per-file probe timeout after confirmed hit, incomplete zero-file traversal, and long empty-search paths", async () => {
  const root = tempDir("search-review-edge-cases");
  try {
    // 16 matches followed by a pathological line in the same chunk must still confirm per_file_limit.
    const trickyLines = [
      ...Array.from({ length: 16 }, () => "MATCH"),
      `${"a".repeat(30)}!`,
    ];
    writeFile(root, "tricky/a.txt", trickyLines.join("\n") + "\n");
    const ctx = makeContext(root);
    const trickyRes = await executeTool(
      "search_files",
      { pattern: "^MATCH$|(a+)+$", path: "tricky", context_lines: 0 },
      ctx,
    );
    assert.equal(trickyRes.isError, false);
    assert.equal(trickyRes.rawOutput.matches, 15);
    assert.equal(trickyRes.rawOutput.truncated, true);
    assert.equal(trickyRes.rawOutput.complete, false);
    assert.ok(trickyRes.rawOutput.incompleteReasons.includes("per_file_limit"));
    assert.ok(trickyRes.rawOutput.incompleteReasons.includes("probe_inconclusive"));
    assert.match(trickyRes.output, /\.\.\. 1\+ more matches in tricky[\\/]a\.txt/);

    // Unreadable directory during include-filtered zero-match search qualifies the diagnosis.
    fs.mkdirSync(path.join(root, "blocked", "sub", ".gitignore"), { recursive: true });
    const blockedRes = await executeTool(
      "search_files",
      { pattern: "needle", path: "blocked", include: "*.ts" },
      ctx,
    );
    assert.equal(blockedRes.isError, false);
    assert.equal(blockedRes.rawOutput.matches, 0);
    assert.equal(blockedRes.rawOutput.complete, false);
    assert.ok(blockedRes.rawOutput.incompleteReasons.includes("unreadable_entries"));
    assert.match(blockedRes.output, /matched 0 checked files/);
    assert.doesNotMatch(blockedRes.output, /matched 0 files\./);

    // Long nested path on empty search is bounded well within MAX_ACP_TEXT_CHARS.
    const segments = Array.from({ length: 10 }, (_, i) => `segment_${i}_${"p".repeat(45)}`);
    const longRel = segments.join("/");
    fs.mkdirSync(path.join(root, ...segments), { recursive: true });
    const longPathRes = await executeTool(
      "search_files",
      { pattern: "needle", path: longRel, include: "*.ts" },
      ctx,
    );
    assert.equal(longPathRes.isError, false);
    assert.ok(longPathRes.output.length <= MAX_ACP_TEXT_CHARS);
    assert.ok(longPathRes.output.length < 1_000, `expected bounded empty response, got ${longPathRes.output.length}`);
    assert.match(longPathRes.output, /matched 0 files/);
  } finally {
    removeDir(root);
  }
});

test("search_files and glob use time budget with higher ceiling and only count filter-matching files", async () => {
  const root = tempDir("search-filter-and-budget");
  try {
    assert.equal(MAX_SEARCH_VISITED_FILES, 100_000);
    assert.equal(DEFAULT_SEARCH_TIME_BUDGET_MS, 16_000);

    // 25 non-matching .txt files and 4 matching .ts files; ceiling of 5 must NOT stop early when filtering for .ts.
    for (let i = 0; i < 25; i++) {
      writeFile(root, `noise_${String(i).padStart(2, "0")}.txt`, "needle\n");
    }
    for (let i = 0; i < 4; i++) {
      writeFile(root, `src/mod_${i}.ts`, `export const v${i} = "needle";\n`);
    }

    const boundedCtx = { ...makeContext(root), searchMaxVisitedFiles: 5 };
    const filteredSearch = await executeTool(
      "search_files",
      { pattern: "needle", literal: true, include: "**/*.ts", output_mode: "files" },
      boundedCtx,
    );
    assert.equal(filteredSearch.isError, false);
    assert.equal(filteredSearch.rawOutput.complete, true);
    assert.equal(filteredSearch.rawOutput.visitedFiles, 4);
    assert.equal(filteredSearch.rawOutput.files.length, 4);

    const filteredGlob = await executeTool("glob", { pattern: "**/*.ts" }, boundedCtx);
    assert.equal(filteredGlob.isError, false);
    assert.equal(filteredGlob.rawOutput.complete, true);
    assert.equal(filteredGlob.rawOutput.visitedFiles, 4);
    assert.equal(filteredGlob.rawOutput.files.length, 4);

    // Time budget expiration stops cleanly with time_budget reason and continuation cursor.
    const timedOutCtx = { ...makeContext(root), searchTimeBudgetMs: 0 };
    const timedSearch = await executeTool("search_files", { pattern: "needle", literal: true }, timedOutCtx);
    assert.equal(timedSearch.isError, false);
    assert.equal(timedSearch.rawOutput.complete, false);
    assert.equal(timedSearch.rawOutput.truncated, true);
    assert.ok(timedSearch.rawOutput.incompleteReasons.includes("time_budget"));
    assert.match(timedSearch.output, /search time budget/);

    const timedGlob = await executeTool("glob", { pattern: "**/*" }, timedOutCtx);
    assert.equal(timedGlob.isError, false);
    assert.equal(timedGlob.rawOutput.complete, false);
    assert.equal(timedGlob.rawOutput.truncated, true);
    assert.ok(timedGlob.rawOutput.incompleteReasons.includes("time_budget"));
    assert.match(timedGlob.output, /search time budget/);
  } finally {
    removeDir(root);
  }
});

test("search_files skips noisy/generated files by default with a clear note and supports include_noisy: true", async () => {
  const root = tempDir("search-noisy-files");
  try {
    writeFile(root, "src/app.ts", "const targetToken = 'from-app';\n");
    writeFile(root, "small-config.json", '{"targetToken":"small-one-liner"}');
    writeFile(root, "package-lock.json", '{\n  "name": "targetToken"\n}\n');
    writeFile(root, "dist/app.min.js", "var a='targetToken';");
    writeFile(root, "dist/app.js.map", '{"sources":["targetToken"]}');
    writeFile(root, "generated/blob.txt", "var x = 'targetToken'; " + "a".repeat(5_000));

    const ctx = makeContext(root);

    // Default directory search skips lockfile, .min.js, .js.map, and large single-line minified file,
    // keeps real source and small 1-line JSON, and reports skipped count + include_noisy hint.
    const defaultRes = await executeTool(
      "search_files",
      { pattern: "targetToken", literal: true, output_mode: "files" },
      ctx,
    );
    assert.equal(defaultRes.isError, false);
    assert.deepEqual(
      defaultRes.rawOutput.files.map((f) => f.replace(/\\/g, "/")),
      ["small-config.json", "src/app.ts"],
    );
    assert.equal(defaultRes.rawOutput.skipped.noisy, 4);
    assert.match(defaultRes.output, /skipped 4 noisy\/generated files \(pass include_noisy: true to include\)/);

    // Zero-match search also reports skipped noisy files clearly.
    const onlyInNoisy = await executeTool(
      "search_files",
      { pattern: "from-app-missing", literal: true },
      ctx,
    );
    assert.equal(onlyInNoisy.isError, false);
    assert.equal(onlyInNoisy.rawOutput.matches, 0);
    assert.equal(onlyInNoisy.rawOutput.skipped.noisy, 4);
    assert.match(onlyInNoisy.output, /skipped 4 noisy\/generated files \(pass include_noisy: true to include\)/);

    // include_noisy: true searches everything.
    const withNoisy = await executeTool(
      "search_files",
      { pattern: "targetToken", literal: true, include_noisy: true, output_mode: "files" },
      ctx,
    );
    assert.equal(withNoisy.isError, false);
    assert.equal(withNoisy.rawOutput.skipped.noisy, 0);
    assert.equal(withNoisy.rawOutput.files.length, 6);
    assert.doesNotMatch(withNoisy.output, /noisy\/generated/);

    // Explicit file path or explicit noisy include still searches without include_noisy: true.
    const explicitFile = await executeTool(
      "search_files",
      { pattern: "targetToken", path: "package-lock.json", literal: true },
      ctx,
    );
    assert.equal(explicitFile.isError, false);
    assert.equal(explicitFile.rawOutput.matches, 1);
    assert.equal(explicitFile.rawOutput.skipped.noisy, 0);

    const explicitInclude = await executeTool(
      "search_files",
      { pattern: "targetToken", include: "**/*.min.js", literal: true, output_mode: "files" },
      ctx,
    );
    assert.equal(explicitInclude.isError, false);
    assert.deepEqual(
      explicitInclude.rawOutput.files.map((f) => f.replace(/\\/g, "/")),
      ["dist/app.min.js"],
    );
    assert.equal(explicitInclude.rawOutput.skipped.noisy, 0);
  } finally {
    removeDir(root);
  }
});

test("search_files emits a compact overflow summary and paginates completely via cursor (and glob too)", async () => {
  const root = tempDir("search-cursor-summary");
  try {
    for (let i = 0; i < 8; i++) {
      const folder = i < 4 ? "alpha" : "beta";
      writeFile(root, `${folder}/f_${String(i).padStart(2, "0")}.ts`, `hit_${i} common_token\n`);
    }
    const ctx = makeContext(root);

    // Paginate search_files with max_results: 3 until complete, checking summary and zero duplicates/misses.
    const seenFiles = [];
    let cursor;
    let pages = 0;
    while (true) {
      pages += 1;
      assert.ok(pages <= 5, "pagination should terminate quickly");
      const res = await executeTool(
        "search_files",
        {
          pattern: "common_token",
          literal: true,
          max_results: 3,
          context_lines: 0,
          ...(cursor === undefined ? {} : { cursor }),
        },
        ctx,
      );
      assert.equal(res.isError, false);
      const matchedInPage = [...res.output.matchAll(/(?:alpha|beta)[\\/]f_\d+\.ts/g)].map((m) =>
        m[0].replace(/\\/g, "/"),
      );
      seenFiles.push(...new Set(matchedInPage));
      if (pages === 1) {
        assert.equal(res.rawOutput.truncated, true);
        assert.ok(typeof res.rawOutput.cursor === "string" && res.rawOutput.cursor.length > 0);
        assert.ok(typeof res.rawOutput.overflowSummary === "string");
        assert.match(res.output, /Summary \(3 matched files/);
        assert.match(res.output, /pass cursor: "/);
      }
      if (res.rawOutput.complete) break;
      cursor = res.rawOutput.cursor;
      assert.ok(cursor, "incomplete page must provide cursor");
    }
    assert.deepEqual(seenFiles, [
      "alpha/f_00.ts",
      "alpha/f_01.ts",
      "alpha/f_02.ts",
      "alpha/f_03.ts",
      "beta/f_04.ts",
      "beta/f_05.ts",
      "beta/f_06.ts",
      "beta/f_07.ts",
    ]);

    // Paginate glob with limit: 3 until complete.
    const globSeen = [];
    let globCursor;
    let globPages = 0;
    while (true) {
      globPages += 1;
      assert.ok(globPages <= 5, "glob pagination should terminate quickly");
      const res = await executeTool(
        "glob",
        { pattern: "**/*.ts", limit: 3, ...(globCursor === undefined ? {} : { cursor: globCursor }) },
        ctx,
      );
      assert.equal(res.isError, false);
      globSeen.push(...res.rawOutput.files.map((f) => f.replace(/\\/g, "/")));
      if (res.rawOutput.complete) break;
      globCursor = res.rawOutput.cursor;
      assert.ok(globCursor, "incomplete glob must provide cursor");
    }
    assert.deepEqual(globSeen, seenFiles);

    // Invalid cursor and mismatched-path cursor are rejected cleanly.
    const badCursor = await executeTool(
      "search_files",
      { pattern: "common_token", cursor: "not-a-valid-cursor!" },
      ctx,
    );
    assert.equal(badCursor.isError, true);
    assert.match(badCursor.output, /Invalid search_files cursor/);

    const firstPage = await executeTool(
      "search_files",
      { pattern: "common_token", literal: true, max_results: 2, output_mode: "files" },
      ctx,
    );
    const wrongPath = await executeTool(
      "search_files",
      { pattern: "common_token", path: "alpha", cursor: firstPage.rawOutput.cursor },
      ctx,
    );
    assert.equal(wrongPath.isError, true);
    assert.match(wrongPath.output, /does not match this path/);

    // Query mismatch (different pattern/filter) is rejected cleanly.
    const wrongQuery = await executeTool(
      "search_files",
      { pattern: "other_token", literal: true, output_mode: "files", cursor: firstPage.rawOutput.cursor },
      ctx,
    );
    assert.equal(wrongQuery.isError, true);
    assert.match(wrongQuery.output, /does not match these search arguments/);
  } finally {
    removeDir(root);
  }
});

test("review regressions: output-budget cursor drops no files, intra-file cursor preserves all matches, and heuristics avoid false skips", async () => {
  const root = tempDir("search-review-regressions");
  try {
    const ctx = makeContext(root);

    // 1. Output-budget pagination in glob across 260 long-path files must return all 260 with zero drops/duplicates.
    const longDir = "a".repeat(40) + "/" + "b".repeat(40) + "/" + "c".repeat(40);
    for (let i = 0; i < 260; i++) {
      writeFile(root, `${longDir}/item_${String(i).padStart(4, "0")}.txt`, `item ${i}\n`);
    }
    const globCollected = [];
    let gCursor;
    for (let page = 0; page < 10; page++) {
      const res = await executeTool(
        "glob",
        { pattern: `${longDir}/*.txt`, limit: 300, ...(gCursor === undefined ? {} : { cursor: gCursor }) },
        ctx,
      );
      assert.equal(res.isError, false);
      globCollected.push(...res.rawOutput.files);
      if (res.rawOutput.complete) break;
      gCursor = res.rawOutput.cursor;
      assert.ok(gCursor, "expected continuation cursor on output_budget truncation");
    }
    assert.equal(globCollected.length, 260);
    assert.equal(new Set(globCollected).size, 260);

    // 2. Intra-file continuation preserves every match inside a boundary file (both directory and explicit file).
    const multiLines = Array.from({ length: 10 }, (_, i) => `line_${i + 1} intra_needle`);
    writeFile(root, "intra/one.ts", multiLines.join("\n") + "\n");
    writeFile(root, "intra/two.ts", "two_a intra_needle\ntwo_b intra_needle\n");

    const collectAllMatchLines = async (baseArgs) => {
      const lines = [];
      let cur;
      for (let page = 0; page < 10; page++) {
        const res = await executeTool("search_files", { ...baseArgs, ...(cur === undefined ? {} : { cursor: cur }) }, ctx);
        assert.equal(res.isError, false);
        for (const m of res.output.matchAll(/(?:line_\d+|two_[ab]) intra_needle/g)) {
          lines.push(m[0]);
        }
        if (res.rawOutput.complete) break;
        cur = res.rawOutput.cursor;
        assert.ok(cur, "expected cursor when more matches remain");
      }
      return lines;
    };

    const dirIntra = await collectAllMatchLines({
      pattern: "intra_needle",
      path: "intra",
      literal: true,
      max_results: 4,
      context_lines: 0,
    });
    assert.equal(dirIntra.length, 12);
    assert.equal(new Set(dirIntra).size, 12);

    const singleFileIntra = await collectAllMatchLines({
      pattern: "intra_needle",
      path: "intra/one.ts",
      literal: true,
      max_results: 3,
      context_lines: 0,
    });
    assert.equal(singleFileIntra.length, 10);
    assert.equal(new Set(singleFileIntra).size, 10);

    // 3. Normal multiline Markdown with 600-char paragraphs (>4KB total) is NOT mistaken for minified,
    //    while .tsx.map/.jsx.map ARE skipped, and include "**/block.json" does NOT disable noisy skipping.
    const paragraphs = Array.from({ length: 12 }, (_, i) => `Paragraph ${i}: ${"word ".repeat(120)} prose_needle`);
    writeFile(root, "docs/guide.md", paragraphs.join("\n") + "\n");
    writeFile(root, "maps/app.tsx.map", '{"sources":["prose_needle"]}');
    writeFile(root, "maps/app.jsx.map", '{"sources":["prose_needle"]}');
    writeFile(root, "cfg/block.json", '{"v":"prose_needle"}');

    const proseRes = await executeTool(
      "search_files",
      { pattern: "prose_needle", literal: true, output_mode: "files" },
      ctx,
    );
    assert.equal(proseRes.isError, false);
    const proseFiles = proseRes.rawOutput.files.map((f) => f.replace(/\\/g, "/"));
    assert.ok(proseFiles.includes("docs/guide.md"));
    assert.ok(proseFiles.includes("cfg/block.json"));
    assert.ok(!proseFiles.includes("maps/app.tsx.map"));
    assert.ok(!proseFiles.includes("maps/app.jsx.map"));
    assert.equal(proseRes.rawOutput.skipped.noisy, 2);

    // 4. Single-file overflow emits a summary, and files-mode overflow summary omits match counts.
    const singleOverflow = await executeTool(
      "search_files",
      { pattern: "intra_needle", path: "intra/one.ts", literal: true, max_results: 3, context_lines: 0 },
      ctx,
    );
    assert.match(singleOverflow.output, /Summary \(1 matched file:/);

    const filesOverflow = await executeTool(
      "search_files",
      { pattern: "item", path: longDir, literal: true, max_results: 3, output_mode: "files" },
      ctx,
    );
    assert.match(filesOverflow.output, /Summary \(3 matched files/);
    assert.doesNotMatch(filesOverflow.output, /3 matches/);

    // 5. Clipped single context block on output_budget resumes from the last actually emitted match line
    //    (both directory search and explicit single-file search) without losing remaining matches.
    const clippedLines = [];
    for (let i = 0; i < 300; i++) {
      if (i % 20 === 0) {
        clippedLines.push(`CLIP_HIT_${String(i / 20).padStart(2, "0")} ${"x".repeat(220)}`);
      } else {
        clippedLines.push(`filler_${i} ${"y".repeat(220)}`);
      }
    }
    writeFile(root, "clipped/big.ts", clippedLines.join("\n") + "\n");
    for (const targetPath of ["clipped", "clipped/big.ts"]) {
      const seenHits = [];
      let cur;
      for (let page = 0; page < 10; page++) {
        const res = await executeTool(
          "search_files",
          {
            pattern: "CLIP_HIT_",
            path: targetPath,
            literal: true,
            context_lines: 10,
            max_results: 100,
            ...(cur === undefined ? {} : { cursor: cur }),
          },
          ctx,
        );
        assert.equal(res.isError, false);
        for (const m of res.output.matchAll(/^\d+: (CLIP_HIT_\d+)/gm)) {
          seenHits.push(m[1]);
        }
        if (res.rawOutput.complete) break;
        cur = res.rawOutput.cursor;
        assert.ok(cur, `expected cursor for clipped block on ${targetPath}`);
      }
      assert.equal(seenHits.length, 15, `expected all 15 clipped hits for ${targetPath}`);
      assert.equal(new Set(seenHits).size, 15, `expected no duplicate clipped hits for ${targetPath}`);
    }
  } finally {
    removeDir(root);
  }
});

test("glob skips noisy files by default with a note and supports include_noisy, and search_files paginates past per-file caps", async () => {
  const root = tempDir("glob-noisy-and-perfile-cursor");
  try {
    writeFile(root, "src/app.ts", "export const ok = true;\n");
    writeFile(root, "package-lock.json", "{}\n");
    writeFile(root, "dist/app.min.js", "var x=1;\n");
    writeFile(root, "dist/app.js.map", "{}\n");

    const ctx = makeContext(root);

    // 1. glob skips noisy files by default, reports note, and does not count them toward visitedFiles.
    const defaultGlob = await executeTool("glob", { pattern: "**/*" }, ctx);
    assert.equal(defaultGlob.isError, false);
    assert.deepEqual(
      defaultGlob.rawOutput.files.map((f) => f.replace(/\\/g, "/")),
      ["src/app.ts"],
    );
    assert.equal(defaultGlob.rawOutput.skipped.noisy, 3);
    assert.equal(defaultGlob.rawOutput.visitedFiles, 1);
    assert.match(defaultGlob.output, /skipped 3 noisy\/generated files \(pass include_noisy: true to include\)/);

    // include_noisy: true returns all files.
    const noisyGlob = await executeTool("glob", { pattern: "**/*", include_noisy: true }, ctx);
    assert.equal(noisyGlob.isError, false);
    assert.equal(noisyGlob.rawOutput.files.length, 4);
    assert.equal(noisyGlob.rawOutput.skipped.noisy, 0);
    assert.doesNotMatch(noisyGlob.output, /noisy\/generated/);

    // Explicit noisy pattern still matches without include_noisy: true.
    const explicitGlob = await executeTool("glob", { pattern: "**/*.min.js" }, ctx);
    assert.equal(explicitGlob.isError, false);
    assert.deepEqual(
      explicitGlob.rawOutput.files.map((f) => f.replace(/\\/g, "/")),
      ["dist/app.min.js"],
    );
    assert.equal(explicitGlob.rawOutput.skipped.noisy, 0);

    // 2. search_files per-file cap continuation returns later files on page 1 AND paginates remaining in-file matches.
    const denseRoot = tempDir("perfile-cursor-dir");
    try {
      const denseLines = Array.from({ length: 35 }, (_, i) => `DENSE_HIT_${String(i + 1).padStart(2, "0")}`);
      writeFile(denseRoot, "a_dense.ts", denseLines.join("\n") + "\n");
      writeFile(denseRoot, "b_later.ts", "DENSE_HIT_LATER_1\nDENSE_HIT_LATER_2\n");
      const denseCtx = makeContext(denseRoot);

      const collected = [];
      let cur;
      let pages = 0;
      while (true) {
        pages += 1;
        assert.ok(pages <= 5, "per-file cap pagination should finish in 3 pages");
        const res = await executeTool(
          "search_files",
          {
            pattern: "DENSE_HIT_",
            literal: true,
            context_lines: 0,
            ...(cur === undefined ? {} : { cursor: cur }),
          },
          denseCtx,
        );
        assert.equal(res.isError, false);
        const pageHits = [...res.output.matchAll(/^\d+: (DENSE_HIT_[A-Z0-9_]+)/gm)].map((m) => m[1]);
        if (pages === 1) {
          // Page 1 shows first 15 of a_dense.ts AND both hits from b_later.ts (no starvation).
          assert.equal(pageHits.length, 17);
          assert.ok(pageHits.includes("DENSE_HIT_LATER_1"));
          assert.ok(pageHits.includes("DENSE_HIT_LATER_2"));
          assert.equal(res.rawOutput.complete, false);
          assert.ok(res.rawOutput.cursor);
        }
        collected.push(...pageHits);
        if (res.rawOutput.complete) break;
        cur = res.rawOutput.cursor;
        assert.ok(cur, "expected cursor while capped matches remain");
      }
      assert.equal(pages, 3);
      assert.equal(collected.length, 37);
      assert.equal(new Set(collected).size, 37);

      // Two 20-match files resumed with max_results: 5 must not drop the second capped file,
      // and a zero-match timeout during replay must preserve the cursor.
      const twoRoot = tempDir("perfile-two-capped");
      try {
        writeFile(twoRoot, "a.ts", Array.from({ length: 20 }, (_, i) => `TWO_HIT_A_${i + 1}`).join("\n") + "\n");
        writeFile(twoRoot, "b.ts", Array.from({ length: 20 }, (_, i) => `TWO_HIT_B_${i + 1}`).join("\n") + "\n");
        const twoCtx = makeContext(twoRoot);
        const p1 = await executeTool("search_files", { pattern: "TWO_HIT_", literal: true, context_lines: 0 }, twoCtx);
        assert.equal(p1.isError, false);
        assert.equal(p1.rawOutput.matches, 30);
        assert.ok(p1.rawOutput.cursor);

        // Timeout during replay returns zero matches WITH cursor preserved.
        const timedOutReplay = await executeTool(
          "search_files",
          { pattern: "TWO_HIT_", literal: true, context_lines: 0, max_results: 5, cursor: p1.rawOutput.cursor },
          { ...twoCtx, searchTimeBudgetMs: 0 },
        );
        assert.equal(timedOutReplay.isError, false);
        assert.equal(timedOutReplay.rawOutput.matches, 0);
        assert.ok(timedOutReplay.rawOutput.cursor, "timeout during capped replay must preserve cursor");

        const p2 = await executeTool(
          "search_files",
          { pattern: "TWO_HIT_", literal: true, context_lines: 0, max_results: 5, cursor: timedOutReplay.rawOutput.cursor },
          twoCtx,
        );
        assert.equal(p2.isError, false);
        assert.equal(p2.rawOutput.matches, 5);
        assert.ok(p2.rawOutput.visitedFiles >= 1);
        assert.ok(p2.rawOutput.cursor, "second capped file must not be dropped when first fills max_results");

        const p3 = await executeTool(
          "search_files",
          { pattern: "TWO_HIT_", literal: true, context_lines: 0, max_results: 5, cursor: p2.rawOutput.cursor },
          twoCtx,
        );
        assert.equal(p3.isError, false);
        assert.equal(p3.rawOutput.matches, 5);
        assert.equal(p3.rawOutput.complete, true);
        assert.equal(p3.rawOutput.cursor, undefined);

        // Crafted cursor with .. in cappedFiles path is rejected cleanly.
        const decoded = JSON.parse(Buffer.from(p1.rawOutput.cursor, "base64url").toString("utf8"));
        decoded.cappedFiles = [{ path: "../outside.ts", afterLine: 1 }];
        const forged = Buffer.from(JSON.stringify(decoded), "utf8").toString("base64url");
        const forgedRes = await executeTool(
          "search_files",
          { pattern: "TWO_HIT_", literal: true, context_lines: 0, cursor: forged },
          twoCtx,
        );
        assert.equal(forgedRes.isError, true);
        assert.match(forgedRes.output, /Invalid search_files cursor/);
      } finally {
        removeDir(twoRoot);
      }

      // glob pagination does not double-count skipped noisy files across pages, and brace patterns/deno.lock work.
      const globPageRoot = tempDir("glob-noisy-pages");
      try {
        writeFile(globPageRoot, "a.ts", "x");
        writeFile(globPageRoot, "b.min.js", "x");
        writeFile(globPageRoot, "c.ts", "x");
        writeFile(globPageRoot, "d.min.js", "x");
        writeFile(globPageRoot, "deno.lock", "{}");
        writeFile(globPageRoot, "gradle.lockfile", "");
        const gCtx = makeContext(globPageRoot);

        const gp1 = await executeTool("glob", { pattern: "**/*", limit: 1 }, gCtx);
        assert.equal(gp1.isError, false);
        assert.deepEqual(gp1.rawOutput.files, ["a.ts"]);
        assert.equal(gp1.rawOutput.skipped.noisy, 0);
        assert.ok(gp1.rawOutput.cursor);

        const gp2 = await executeTool("glob", { pattern: "**/*", limit: 1, cursor: gp1.rawOutput.cursor }, gCtx);
        assert.equal(gp2.isError, false);
        assert.deepEqual(gp2.rawOutput.files, ["c.ts"]);
        assert.equal(gp2.rawOutput.skipped.noisy, 4);
        assert.equal(gp2.rawOutput.complete, true);

        const braceRes = await executeTool("glob", { pattern: "**/{deno.lock,a.ts}" }, gCtx);
        assert.equal(braceRes.isError, false);
        assert.equal(braceRes.rawOutput.files.length, 2);

        // Explicit wildcard lockb matches bun.lockb, while directory brace {map,src} does NOT disable noisy skipping.
        writeFile(globPageRoot, "bun.lockb", "x");
        writeFile(globPageRoot, "src/app.min.js", "x");
        const lockbRes = await executeTool("glob", { pattern: "**/*.lockb" }, gCtx);
        assert.equal(lockbRes.rawOutput.files.length, 1);
        const dirMapRes = await executeTool("glob", { pattern: "**/{map,src}/**/*.js" }, gCtx);
        assert.equal(dirMapRes.rawOutput.files.length, 0);
        assert.equal(dirMapRes.rawOutput.skipped.noisy, 1);

        // Resumed walk preserves startAfterLine even when prefetch ran while probing:
        // page 1 max_results=20 (15 from a + 5 from b), page 2 max_results=5 (5 remaining from a),
        // page 3 must still return the remaining 15 from b.
        const splitRoot = tempDir("perfile-preserve-afterline");
        try {
          writeFile(splitRoot, ".gitignore", "ignored.ts\n");
          writeFile(splitRoot, "ignored.ts", "SPLIT_HIT_IGNORED\n");
          writeFile(splitRoot, "a.ts", Array.from({ length: 20 }, (_, i) => `SPLIT_HIT_A_${i + 1}`).join("\n") + "\n");
          writeFile(splitRoot, "b.ts", Array.from({ length: 20 }, (_, i) => `SPLIT_HIT_B_${i + 1}`).join("\n") + "\n");
          const sCtx = makeContext(splitRoot);
          const s1 = await executeTool(
            "search_files",
            { pattern: "SPLIT_HIT_", literal: true, context_lines: 0, max_results: 20 },
            sCtx,
          );
          assert.equal(s1.rawOutput.matches, 20);
          assert.ok(s1.rawOutput.cursor);

          // Forged cursor injecting a gitignored file in cappedFiles must NOT leak gitignored contents.
          const dec = JSON.parse(Buffer.from(s1.rawOutput.cursor, "base64url").toString("utf8"));
          dec.cappedFiles = [{ path: "ignored.ts", afterLine: 1 }];
          const forgedIgnoreCursor = Buffer.from(JSON.stringify(dec), "utf8").toString("base64url");
          const forgedIgnoreRes = await executeTool(
            "search_files",
            { pattern: "SPLIT_HIT_", literal: true, context_lines: 0, max_results: 5, cursor: forgedIgnoreCursor },
            sCtx,
          );
          assert.doesNotMatch(forgedIgnoreRes.output, /SPLIT_HIT_IGNORED/);

          const s2 = await executeTool(
            "search_files",
            { pattern: "SPLIT_HIT_", literal: true, context_lines: 0, max_results: 5, cursor: s1.rawOutput.cursor },
            sCtx,
          );
          assert.equal(s2.rawOutput.matches, 5);
          assert.ok(s2.rawOutput.cursor);

          const s3 = await executeTool(
            "search_files",
            { pattern: "SPLIT_HIT_", literal: true, context_lines: 0, max_results: 20, cursor: s2.rawOutput.cursor },
            sCtx,
          );
          assert.equal(s3.rawOutput.matches, 15);
          assert.equal(s3.rawOutput.complete, true);
        } finally {
          removeDir(splitRoot);
        }
      } finally {
        removeDir(globPageRoot);
      }
    } finally {
      removeDir(denseRoot);
    }
  } finally {
    removeDir(root);
  }
});

test("glob supports directory matching (type), modification time filtering/sorting, and multi-path search", async () => {
  const root = tempDir("glob-dirs-mtime-paths");
  try {
    writeFile(root, ".gitignore", "ignored_dir/\n");
    writeFile(root, "ignored_dir/sessions/a.json", "{}");
    writeFile(root, "alpha/sessions/s1.jsonl", "{}");
    writeFile(root, "beta/nested/sessions/s2.jsonl", "{}");
    writeFile(root, "beta/old.jsonl", "{}");
    writeFile(root, "beta/mid.jsonl", "{}");
    writeFile(root, "beta/new.jsonl", "{}");

    const nowSec = Math.floor(Date.now() / 1000);
    const oldTime = nowSec - 10 * 86_400; // 10 days ago
    const midTime = nowSec - 3 * 3_600;   // 3 hours ago
    const newTime = nowSec - 60;          // 1 minute ago
    fs.utimesSync(path.join(root, "beta/old.jsonl"), oldTime, oldTime);
    fs.utimesSync(path.join(root, "beta/mid.jsonl"), midTime, midTime);
    fs.utimesSync(path.join(root, "beta/new.jsonl"), newTime, newTime);

    const ctx = makeContext(root);

    // 1. Directory matching (type: "dirs") finds non-ignored matching directories with trailing / and supports cursor.
    const dirsAll = await executeTool("glob", { pattern: "**/sessions", type: "dirs" }, ctx);
    assert.equal(dirsAll.isError, false);
    assert.deepEqual(
      dirsAll.rawOutput.files.map((f) => f.replace(/\\/g, "/")),
      ["alpha/sessions/", "beta/nested/sessions/"],
    );

    const dirPage1 = await executeTool("glob", { pattern: "**/sessions", type: "dirs", limit: 1 }, ctx);
    assert.equal(dirPage1.isError, false);
    assert.deepEqual(dirPage1.rawOutput.files.map((f) => f.replace(/\\/g, "/")), ["alpha/sessions/"]);
    assert.ok(dirPage1.rawOutput.cursor);
    const dirPage2 = await executeTool(
      "glob",
      { pattern: "**/sessions", type: "dirs", limit: 1, cursor: dirPage1.rawOutput.cursor },
      ctx,
    );
    assert.equal(dirPage2.isError, false);
    assert.deepEqual(dirPage2.rawOutput.files.map((f) => f.replace(/\\/g, "/")), ["beta/nested/sessions/"]);
    assert.equal(dirPage2.rawOutput.complete, true);

    // type: "all" returns both directories and files.
    const allEntries = await executeTool("glob", { pattern: "**/*", path: "alpha", type: "all" }, ctx);
    assert.equal(allEntries.isError, false);
    assert.deepEqual(
      allEntries.rawOutput.files.map((f) => f.replace(/\\/g, "/")),
      ["alpha/sessions/", "alpha/sessions/s1.jsonl"],
    );

    // 2. modified_within, modified_since, and sort: "mtime" (newest first).
    const recentRes = await executeTool(
      "glob",
      { pattern: "*.jsonl", path: "beta", modified_within: "1d", sort: "mtime" },
      ctx,
    );
    assert.equal(recentRes.isError, false);
    assert.deepEqual(
      recentRes.rawOutput.files.map((f) => f.replace(/\\/g, "/")),
      ["beta/new.jsonl", "beta/mid.jsonl"],
    );

    const sinceIso = new Date((midTime - 60) * 1000).toISOString();
    const sinceRes = await executeTool(
      "glob",
      { pattern: "*.jsonl", path: "beta", modified_since: sinceIso, sort: "mtime" },
      ctx,
    );
    assert.equal(sinceRes.isError, false);
    assert.deepEqual(
      sinceRes.rawOutput.files.map((f) => f.replace(/\\/g, "/")),
      ["beta/new.jsonl", "beta/mid.jsonl"],
    );

    const top2Newest = await executeTool(
      "glob",
      { pattern: "*.jsonl", path: "beta", sort: "mtime", limit: 2 },
      ctx,
    );
    assert.equal(top2Newest.isError, false);
    assert.equal(top2Newest.rawOutput.truncated, true);
    assert.ok(top2Newest.rawOutput.incompleteReasons.includes("result_limit"));
    assert.equal(top2Newest.rawOutput.cursor, undefined);
    assert.deepEqual(
      top2Newest.rawOutput.files.map((f) => f.replace(/\\/g, "/")),
      ["beta/new.jsonl", "beta/mid.jsonl"],
    );

    // 3. Multi-path search skips missing paths as incomplete and paginates across roots via cursor.
    const multiAll = await executeTool(
      "glob",
      { pattern: "**/*.jsonl", paths: ["alpha", "does-not-exist", "beta"] },
      ctx,
    );
    assert.equal(multiAll.isError, false);
    assert.equal(multiAll.rawOutput.complete, false);
    assert.equal(multiAll.rawOutput.truncated, false);
    assert.deepEqual(multiAll.rawOutput.incompleteReasons, ["missing_paths"]);
    assert.equal(multiAll.rawOutput.skipped.missingPaths, 1);
    assert.match(multiAll.output, /skipped 1 missing path/);
    assert.equal(multiAll.rawOutput.files.length, 5);

    const multiCollected = [];
    let mCur;
    for (let page = 0; page < 6; page++) {
      const res = await executeTool(
        "glob",
        {
          pattern: "**/*.jsonl",
          paths: ["alpha", "does-not-exist", "beta"],
          limit: 2,
          ...(mCur === undefined ? {} : { cursor: mCur }),
        },
        ctx,
      );
      assert.equal(res.isError, false);
      multiCollected.push(...res.rawOutput.files.map((f) => f.replace(/\\/g, "/")));
      mCur = res.rawOutput.cursor;
      if (mCur === undefined) break;
    }
    assert.equal(mCur, undefined);
    assert.deepEqual(
      multiCollected,
      multiAll.rawOutput.files.map((f) => f.replace(/\\/g, "/")),
    );

    // Multi-path glob ending on a missing root finishes pagination without a cursor while reporting incomplete.
    const trailingCollected = [];
    let tCur;
    let lastTrailingRes;
    for (let page = 0; page < 6; page++) {
      const res = await executeTool(
        "glob",
        {
          pattern: "**/*.jsonl",
          paths: ["alpha", "beta", "does-not-exist"],
          limit: 2,
          ...(tCur === undefined ? {} : { cursor: tCur }),
        },
        ctx,
      );
      assert.equal(res.isError, false);
      lastTrailingRes = res;
      trailingCollected.push(...res.rawOutput.files.map((f) => f.replace(/\\/g, "/")));
      tCur = res.rawOutput.cursor;
      if (tCur === undefined) break;
    }
    assert.equal(tCur, undefined);
    assert.equal(lastTrailingRes.rawOutput.truncated, false);
    assert.equal(lastTrailingRes.rawOutput.complete, false);
    assert.deepEqual(lastTrailingRes.rawOutput.incompleteReasons, ["missing_paths"]);
    assert.equal(lastTrailingRes.rawOutput.skipped.missingPaths, 1);
    assert.deepEqual(
      trailingCollected,
      multiAll.rawOutput.files.map((f) => f.replace(/\\/g, "/")),
    );

    // Sorted glob with missing path reports incomplete as well.
    const sortedWithMissing = await executeTool(
      "glob",
      { pattern: "**/*.jsonl", paths: ["does-not-exist", "beta"], sort: "mtime" },
      ctx,
    );
    assert.equal(sortedWithMissing.isError, false);
    assert.equal(sortedWithMissing.rawOutput.complete, false);
    assert.deepEqual(sortedWithMissing.rawOutput.incompleteReasons, ["missing_paths"]);
    assert.equal(sortedWithMissing.rawOutput.skipped.missingPaths, 1);

    // Validation checks.
    const bothPathAndPaths = await executeTool("glob", { pattern: "*", path: "alpha", paths: ["beta"] }, ctx);
    assert.equal(bothPathAndPaths.isError, true);
    const mtimeWithCursor = await executeTool(
      "glob",
      { pattern: "*", sort: "mtime", cursor: dirPage1.rawOutput.cursor },
      ctx,
    );
    assert.equal(mtimeWithCursor.isError, true);
    const badDuration = await executeTool("glob", { pattern: "*", modified_within: "abc" }, ctx);
    assert.equal(badDuration.isError, true);
    const badSince = await executeTool("glob", { pattern: "*", modified_since: "not-a-date" }, ctx);
    assert.equal(badSince.isError, true);
    const subMsDuration = await executeTool("glob", { pattern: "*", modified_within: "0.1ms" }, ctx);
    assert.equal(subMsDuration.isError, true);

    // Duplicate and all-missing paths skip cleanly, report incomplete, and label the output as incomplete.
    const dupMissing = await executeTool("glob", { pattern: "*", paths: ["missing-a", "missing-a"] }, ctx);
    assert.equal(dupMissing.isError, false);
    assert.equal(dupMissing.rawOutput.complete, false);
    assert.equal(dupMissing.rawOutput.truncated, false);
    assert.deepEqual(dupMissing.rawOutput.incompleteReasons, ["missing_paths"]);
    assert.equal(dupMissing.rawOutput.skipped.missingPaths, 1);
    assert.match(dupMissing.output, /\(incomplete:.*skipped 1 missing path/);

    const allMissingGlob = await executeTool("glob", { pattern: "*", paths: ["missing-a", "missing-b"] }, ctx);
    assert.equal(allMissingGlob.isError, false);
    assert.equal(allMissingGlob.rawOutput.complete, false);
    assert.equal(allMissingGlob.rawOutput.truncated, false);
    assert.deepEqual(allMissingGlob.rawOutput.incompleteReasons, ["missing_paths"]);
    assert.equal(allMissingGlob.rawOutput.skipped.missingPaths, 2);
    assert.match(allMissingGlob.output, /\(incomplete:.*skipped 2 missing paths/);

    // sort: "mtime" still reports visited_file_limit even when > limit matches were found.
    const mtimeTrunc = await executeTool(
      "glob",
      { pattern: "*.jsonl", path: "beta", sort: "mtime", limit: 1 },
      { ...ctx, searchMaxVisitedFiles: 2 },
    );
    assert.equal(mtimeTrunc.isError, false);
    assert.ok(mtimeTrunc.rawOutput.incompleteReasons.includes("result_limit"));
    assert.ok(mtimeTrunc.rawOutput.incompleteReasons.includes("visited_file_limit"));

    // describeToolCall preserves paths array when caller passed paths.
    const singlePathsDesc = describeToolCall("glob", { pattern: "*", paths: ["alpha"] }, ctx.workspace);
    assert.ok(Array.isArray(singlePathsDesc.rawInput.paths));
    assert.equal(singlePathsDesc.rawInput.path, undefined);

    // Forged search_files cursor with rootIndex only is rejected.
    const forgedRootIdx = Buffer.from(
      JSON.stringify({ v: 1, tool: "search_files", root: "0".repeat(16), query: "0".repeat(16), rootIndex: 1 }),
      "utf8",
    ).toString("base64url");
    const forgedSearch = await executeTool("search_files", { pattern: "x", cursor: forgedRootIdx }, ctx);
    assert.equal(forgedSearch.isError, true);
    assert.match(forgedSearch.output, /Invalid search_files cursor/);
  } finally {
    removeDir(root);
  }
});

test("search_files restarts edited files when resuming either kind of line cursor", async () => {
  const root = tempDir("search-cursor-edited");
  try {
    const context = makeContext(root);
    const file = "matches.txt";
    const body = Array.from({ length: 40 }, (_, index) => `match_${index}\n`).join("");
    for (const args of [{ path: file, max_results: 15 }, { path: ".", max_results: 50 }]) {
      writeFile(root, file, body);
      const query = { pattern: "match_", literal: true, context_lines: 0, ...args };
      const first = await executeTool("search_files", query, context);
      assert.ok(first.rawOutput.cursor);
      const filePath = path.join(root, file);
      const { mtime } = fs.statSync(filePath);
      // Keep the file size unchanged and make the mtime change independent of clock resolution.
      writeFile(root, file, body.replace("match_0", "match_A"));
      fs.utimesSync(filePath, mtime, new Date(mtime.getTime() + 2000));
      const second = await executeTool("search_files", { ...query, cursor: first.rawOutput.cursor }, context);
      assert.equal(second.isError, false, second.output);
      assert.match(second.output, /^1: match_A$/m);
    }

    writeFile(root, file, body);
    const query = { pattern: "match_", path: file, literal: true, max_results: 15, context_lines: 0 };
    const first = await executeTool("search_files", query, context);
    writeFile(root, file, body.split("\n").slice(15).join("\n"));
    const second = await executeTool("search_files", { ...query, cursor: first.rawOutput.cursor }, context);
    assert.match(second.output, /^1: match_15$/m);
    assert.equal(second.rawOutput.matches, 15);
  } finally {
    removeDir(root);
  }
});

test("search_files whole-file regex pre-check handles quantifiers, anchors, CRLF, and disables pre-check for negative lookarounds", async () => {
  const root = tempDir("search-regex-precheck");
  try {
    writeFile(root, "lf.txt", "alpha  beta\nfoo\nbar\nbaz\n");
    writeFile(root, "crlf.txt", "first line\r\nexact_anchor\r\nfoo_123\r\n");
    writeFile(root, "lookaround.txt", "foo\nbar\nkeep\n");
    writeFile(root, "nomatch.txt", "nothing relevant here\njust plain lines\n");

    const ctx = makeContext(root);

    // Quantifiers and alternations (\s+, \w*, .*, (a|b))
    const wsRes = await executeTool("search_files", { pattern: "alpha\\s+beta", context_lines: 0 }, ctx);
    assert.equal(wsRes.isError, false);
    assert.equal(wsRes.rawOutput.matches, 1);
    assert.match(wsRes.output, /^lf\.txt\n1: alpha  beta$/);

    const altRes = await executeTool("search_files", { pattern: "(exact_anchor|alpha\\s+beta)", context_lines: 0 }, ctx);
    assert.equal(altRes.isError, false);
    assert.equal(altRes.rawOutput.matches, 2);
    assert.match(altRes.output, /crlf\.txt\n2: exact_anchor/);
    assert.match(altRes.output, /lf\.txt\n1: alpha  beta/);

    // Multiline anchors (^ and $) on both LF and CRLF files
    const anchorRes = await executeTool("search_files", { pattern: "^exact_anchor$", context_lines: 0 }, ctx);
    assert.equal(anchorRes.isError, false);
    assert.equal(anchorRes.rawOutput.matches, 1);
    assert.match(anchorRes.output, /^crlf\.txt\n2: exact_anchor$/);

    // Negative lookahead across newline: on single-line "foo", foo(?!\nbar) MUST match
    // (a naive whole-file /m pre-check would falsely skip lookaround.txt because "foo\nbar" fails the lookahead).
    const negLookahead = await executeTool(
      "search_files",
      { pattern: "foo(?!\\nbar)", path: "lookaround.txt", context_lines: 0 },
      ctx,
    );
    assert.equal(negLookahead.isError, false);
    assert.equal(negLookahead.rawOutput.matches, 1);
    assert.match(negLookahead.output, /^lookaround\.txt\n1: foo$/);

    // Negative lookbehind across newline: on single-line "bar", (?<!foo\n)bar MUST match.
    const negLookbehind = await executeTool(
      "search_files",
      { pattern: "(?<!foo\\n)bar", path: "lookaround.txt", context_lines: 0 },
      ctx,
    );
    assert.equal(negLookbehind.isError, false);
    assert.equal(negLookbehind.rawOutput.matches, 1);
    assert.match(negLookbehind.output, /^lookaround\.txt\n2: bar$/);

    // Escaped negative lookahead literal text still works cleanly.
    writeFile(root, "literal-paren.txt", "test(?!x)\n");
    const escapedLookahead = await executeTool(
      "search_files",
      { pattern: "test\\(\\?!x\\)", path: "literal-paren.txt", context_lines: 0 },
      ctx,
    );
    assert.equal(escapedLookahead.isError, false);
    assert.equal(escapedLookahead.rawOutput.matches, 1);

    // Repeated whole-file timeouts still allow the line-by-line scan to finish.
    const btDir = tempDir("search-crossline-bt");
    try {
      const wsBody = `${" \n".repeat(40)}x\n`;
      for (let i = 0; i < 6; i++) {
        writeFile(btDir, `f${i}.txt`, i === 5 ? `${wsBody}  Z\n` : wsBody);
      }
      const btStarted = Date.now();
      const btRes = await executeTool(
        "search_files",
        { pattern: "(\\s+)+Z$", context_lines: 0 },
        makeContext(btDir),
      );
      assert.equal(btRes.isError, false);
      assert.equal(btRes.rawOutput.complete, true);
      assert.equal(btRes.rawOutput.matches, 1);
      assert.ok(Date.now() - btStarted < 1000, "cross-line backtracking should not exhaust search budget");
    } finally {
      removeDir(btDir);
    }
  } finally {
    removeDir(root);
  }
});

test("search_files retries the whole-file precheck after a timeout and preserves the line scan budget", async (t) => {
  const root = tempDir("search-precheck-budget");
  try {
    writeFile(root, "a.txt", "first Z\n");
    writeFile(root, "b.txt", "second Z\n");
    const precheckTimeouts = [];
    const lineTimeouts = [];
    let elapsed = 0;
    const now = Date.now;
    t.mock.method(Date, "now", () => now() + elapsed);
    const runInContext = vm.Script.prototype.runInContext;
    t.mock.method(vm.Script.prototype, "runInContext", function (context, options) {
      if (context.wholeText) {
        precheckTimeouts.push(options.timeout);
        if (precheckTimeouts.length === 1) {
          elapsed += options.timeout;
          throw Object.assign(new Error("Simulated VM timeout"), { code: "ERR_SCRIPT_EXECUTION_TIMEOUT" });
        }
      } else if (context.lineIds?.length > 0) {
        lineTimeouts.push(options.timeout);
      }
      return runInContext.call(this, context, options);
    });
    const res = await executeTool("search_files", { pattern: "(\\s+)+Z$", context_lines: 0 }, makeContext(root));
    assert.equal(res.isError, false, res.output);
    assert.equal(res.rawOutput.matches, 2);
    assert.equal(precheckTimeouts.length, 2);
    assert.ok(precheckTimeouts[0] > 25);
    assert.deepEqual(lineTimeouts, [500, 500]);
  } finally {
    removeDir(root);
  }
});
