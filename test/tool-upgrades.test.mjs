import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  describeToolCall,
  executeTool,
  MAX_MODEL_OUTPUT_CHARS,
} from "../dist/tools.js";
import { Workspace } from "../dist/workspace.js";

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pocket-upgrades-${name}-`));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function writeFile(root, relative, content) {
  const filePath = path.join(root, relative);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function makeContext(root, extra = {}) {
  return {
    workspace: new Workspace(root),
    config: { shellTimeoutMs: 5000, webSearchUrl: "" },
    signal: new AbortController().signal,
    ...extra,
  };
}

test("read_file symbol reads exact declaration span and handles ambiguity, disambiguation, and errors", async (t) => {
  const root = tempDir("read-symbol");
  const outside = tempDir("read-symbol-outside");
  t.after(() => {
    removeDir(root);
    removeDir(outside);
  });

  writeFile(
    root,
    "app.ts",
    [
      "export function greet(name: string): string {",
      "  return `hello ${name}`;",
      "}",
      "",
      "export class Alpha {",
      "  render(): string {",
      "    return 'alpha';",
      "  }",
      "}",
      "",
      "export class Beta {",
      "  render(): string {",
      "    return 'beta';",
      "  }",
      "}",
      "",
      "export const computeSum = (a: number, b: number) => {",
      "  return a + b;",
      "};",
    ].join("\n") + "\n",
  );
  writeFile(root, "doc.md", "# Overview\nIntro line\n## Usage\nRun it.\n## Details\nMore.\n");
  writeFile(root, "config.json", '{\n  "name": "demo",\n  "scripts": {\n    "test": "node --test"\n  }\n}\n');
  writeFile(root, "notes.txt", "plain text file\n");
  writeFile(outside, "secret.ts", "export function hidden() { return 1; }\n");

  const context = makeContext(root);

  // 1. Exact top-level function match
  const desc = describeToolCall("read_file", { path: "app.ts", symbol: "greet" }, context.workspace);
  assert.match(desc.title, /Read symbol "greet" in app\.ts/);
  assert.deepEqual(desc.rawInput, { path: path.join(context.workspace.cwd, "app.ts"), symbol: "greet" });

  const greetRes = await executeTool("read_file", { path: "app.ts", symbol: "greet" }, context);
  assert.equal(greetRes.isError, false);
  assert.equal(greetRes.rawOutput.matched, true);
  assert.equal(greetRes.rawOutput.offset, 1);
  assert.equal(greetRes.rawOutput.endLine, 3);
  assert.equal(greetRes.rawOutput.kind, "function");
  assert.match(greetRes.output, /1 \| export function greet/);
  assert.match(greetRes.output, /3 \| \}/);
  assert.doesNotMatch(greetRes.output, /class Alpha/);

  // 2. Arrow function match + case-insensitive fallback
  const arrowRes = await executeTool("read_file", { path: "app.ts", symbol: "computesum" }, context);
  assert.equal(arrowRes.isError, false);
  assert.equal(arrowRes.rawOutput.matched, true);
  assert.equal(arrowRes.rawOutput.offset, 17);
  assert.equal(arrowRes.rawOutput.endLine, 19);
  assert.match(arrowRes.output, /return a \+ b/);

  // 3. Ambiguous method name lists all candidates clearly
  const ambigRes = await executeTool("read_file", { path: "app.ts", symbol: "render" }, context);
  assert.equal(ambigRes.isError, false);
  assert.equal(ambigRes.rawOutput.matched, false);
  assert.equal(ambigRes.rawOutput.ambiguous, true);
  assert.equal(ambigRes.rawOutput.matches.length, 2);
  assert.deepEqual(
    ambigRes.rawOutput.matches.map((m) => [m.qualifiedName, m.line, m.endLine]),
    [
      ["Alpha.render", 6, 8],
      ["Beta.render", 12, 14],
    ],
  );
  assert.match(ambigRes.output, /Multiple declarations matched symbol "render"/);
  assert.match(ambigRes.output, /Alpha\.render/);
  assert.match(ambigRes.output, /Beta\.render/);

  // 4. Disambiguate with qualified name (dot or ::)
  const betaDot = await executeTool("read_file", { path: "app.ts", symbol: "Beta.render" }, context);
  assert.equal(betaDot.isError, false);
  assert.equal(betaDot.rawOutput.matched, true);
  assert.equal(betaDot.rawOutput.offset, 12);
  assert.equal(betaDot.rawOutput.endLine, 14);
  assert.match(betaDot.output, /return 'beta'/);
  assert.doesNotMatch(betaDot.output, /return 'alpha'/);

  const betaColon = await executeTool("read_file", { path: "app.ts", symbol: "Beta::render" }, context);
  assert.equal(betaColon.isError, false);
  assert.equal(betaColon.rawOutput.matched, true);
  assert.equal(betaColon.rawOutput.offset, 12);

  // 5. Markdown heading and JSON key
  const mdRes = await executeTool("read_file", { path: "doc.md", symbol: "Usage" }, context);
  assert.equal(mdRes.isError, false);
  assert.equal(mdRes.rawOutput.matched, true);
  assert.equal(mdRes.rawOutput.offset, 3);
  assert.equal(mdRes.rawOutput.endLine, 4);
  assert.match(mdRes.output, /Run it\./);

  const jsonRes = await executeTool("read_file", { path: "config.json", symbol: "scripts" }, context);
  assert.equal(jsonRes.isError, false);
  assert.equal(jsonRes.rawOutput.matched, true);
  assert.equal(jsonRes.rawOutput.offset, 3);
  assert.equal(jsonRes.rawOutput.endLine, 5);
  assert.match(jsonRes.output, /node --test/);

  // 6. Not found with close-match suggestions
  const notFound = await executeTool("read_file", { path: "app.ts", symbol: "compu" }, context);
  assert.equal(notFound.isError, false);
  assert.equal(notFound.rawOutput.matched, false);
  assert.equal(notFound.rawOutput.suggestions.length, 1);
  assert.equal(notFound.rawOutput.suggestions[0].name, "computeSum");

  // 7. Unsupported language
  const unsup = await executeTool("read_file", { path: "notes.txt", symbol: "plain" }, context);
  assert.equal(unsup.isError, false);
  assert.equal(unsup.rawOutput.supported, false);
  assert.equal(unsup.rawOutput.matched, false);

  // 8. Workspace boundary and invalid argument combinations
  const outsideRes = await executeTool("read_file", { path: path.join(outside, "secret.ts"), symbol: "hidden" }, context);
  assert.equal(outsideRes.isError, true);
  assert.match(outsideRes.output, /outside the workspace roots/i);

  for (const bad of [
    { path: "app.ts", symbol: "   " },
    { path: "app.ts", symbol: "greet", offset: 1 },
    { path: "app.ts", symbol: "greet", limit: 10 },
    { path: "app.ts", symbol: "greet", outline: true },
    { path: "app.ts", symbol: "greet", metadata_only: true },
    { paths: ["app.ts"], symbol: "greet", outline: true },
  ]) {
    const res = await executeTool("read_file", bad, context);
    assert.equal(res.isError, true, `expected error for ${JSON.stringify(bad)}`);
  }
});

test("search_files supports exclude globs, multi-path search, cursor pagination, and workspace boundaries", async (t) => {
  const root = tempDir("search-multi-exclude");
  const outside = tempDir("search-outside");
  t.after(() => {
    removeDir(root);
    removeDir(outside);
  });

  writeFile(root, "pkgA/a1.ts", "const target = 'a1';\n");
  writeFile(root, "pkgA/a2.ts", "const target = 'a2';\n");
  writeFile(root, "pkgA/a3.test.ts", "const target = 'a3-test';\n");
  writeFile(root, "pkgB/b1.ts", "const target = 'b1';\n");
  writeFile(root, "pkgB/b2.ts", "const target = 'b2';\n");
  writeFile(root, "pkgB/b3.test.ts", "const target = 'b3-test';\n");
  writeFile(root, "pkgC/c1.ts", "const target = 'c1';\n");
  writeFile(outside, "ext.ts", "const target = 'outside';\n");

  const context = makeContext(root);

  // 1. Exclude glob filters out test files while keeping source files
  const excluded = await executeTool(
    "search_files",
    { pattern: "target", paths: ["pkgA", "pkgB"], exclude: "**/*.test.ts", output_mode: "files" },
    context,
  );
  assert.equal(excluded.isError, false);
  assert.deepEqual(
    excluded.rawOutput.files.map((p) => p.replace(/\\/g, "/")),
    ["pkgA/a1.ts", "pkgA/a2.ts", "pkgB/b1.ts", "pkgB/b2.ts"],
  );
  assert.equal(excluded.rawOutput.complete, true);

  // 2. Paginate across multiple paths while carrying exclude across cursors
  const collected = [];
  let cursor;
  let pages = 0;
  do {
    pages += 1;
    const page = await executeTool(
      "search_files",
      {
        pattern: "target",
        paths: ["pkgA", "pkgB"],
        exclude: "**/*.test.ts",
        output_mode: "files",
        max_results: 2,
        ...(cursor === undefined ? {} : { cursor }),
      },
      context,
    );
    assert.equal(page.isError, false);
    collected.push(...page.rawOutput.files.map((p) => p.replace(/\\/g, "/")));
    cursor = page.rawOutput.cursor;
  } while (cursor !== undefined && pages < 10);

  assert.equal(pages, 2);
  assert.deepEqual(collected, ["pkgA/a1.ts", "pkgA/a2.ts", "pkgB/b1.ts", "pkgB/b2.ts"]);

  // 3. Reusing cursor with changed exclude or changed paths must fail
  const firstPage = await executeTool(
    "search_files",
    {
      pattern: "target",
      paths: ["pkgA", "pkgB"],
      exclude: "**/*.test.ts",
      output_mode: "files",
      max_results: 2,
    },
    context,
  );
  assert.ok(firstPage.rawOutput.cursor);

  const wrongExclude = await executeTool(
    "search_files",
    {
      pattern: "target",
      paths: ["pkgA", "pkgB"],
      exclude: "**/*.spec.ts",
      output_mode: "files",
      max_results: 2,
      cursor: firstPage.rawOutput.cursor,
    },
    context,
  );
  assert.equal(wrongExclude.isError, true);
  assert.match(wrongExclude.output, /does not match these search arguments/i);

  const wrongPaths = await executeTool(
    "search_files",
    {
      pattern: "target",
      paths: ["pkgA", "pkgC"],
      exclude: "**/*.test.ts",
      output_mode: "files",
      max_results: 2,
      cursor: firstPage.rawOutput.cursor,
    },
    context,
  );
  assert.equal(wrongPaths.isError, true);
  assert.match(wrongPaths.output, /does not match this path/i);

  // 4. Missing paths in multi-path search are skipped and mark results incomplete across output modes
  const withMissing = await executeTool(
    "search_files",
    { pattern: "target", paths: ["pkgA", "does-not-exist", "pkgC"], exclude: "**/*.test.ts", output_mode: "counts" },
    context,
  );
  assert.equal(withMissing.isError, false);
  assert.equal(withMissing.rawOutput.totalMatches, 3);
  assert.equal(withMissing.rawOutput.complete, false);
  assert.equal(withMissing.rawOutput.truncated, false);
  assert.deepEqual(withMissing.rawOutput.incompleteReasons, ["missing_paths"]);
  assert.equal(withMissing.rawOutput.skipped.missingPaths, 1);

  for (const outputMode of ["content", "files", "matches"]) {
    const partial = await executeTool(
      "search_files",
      { pattern: "target", paths: ["does-not-exist", "pkgA"], exclude: "**/*.test.ts", output_mode: outputMode },
      context,
    );
    assert.equal(partial.isError, false);
    assert.equal(partial.rawOutput.complete, false);
    assert.equal(partial.rawOutput.truncated, false);
    assert.deepEqual(partial.rawOutput.incompleteReasons, ["missing_paths"]);
    assert.equal(partial.rawOutput.skipped.missingPaths, 1);
    assert.match(partial.output, /skipped 1 missing path/);
  }

  // All requested paths missing: zero files searched, marked incomplete, labeled incomplete (not note)
  const allMissing = await executeTool(
    "search_files",
    { pattern: "target", paths: ["missing-a", "missing-b"] },
    context,
  );
  assert.equal(allMissing.isError, false);
  assert.equal(allMissing.rawOutput.searchedFiles, 0);
  assert.equal(allMissing.rawOutput.complete, false);
  assert.equal(allMissing.rawOutput.truncated, false);
  assert.deepEqual(allMissing.rawOutput.incompleteReasons, ["missing_paths"]);
  assert.equal(allMissing.rawOutput.skipped.missingPaths, 2);
  assert.match(allMissing.output, /\(incomplete:.*skipped 2 missing paths/);

  const allMissingWithInclude = await executeTool(
    "search_files",
    { pattern: "target", paths: ["missing-a", "missing-b"], include: "**/*.ts" },
    context,
  );
  assert.equal(allMissingWithInclude.isError, false);
  assert.equal(allMissingWithInclude.rawOutput.complete, false);
  assert.deepEqual(allMissingWithInclude.rawOutput.incompleteReasons, ["missing_paths"]);
  assert.match(allMissingWithInclude.output, /matched 0 checked files/);
  assert.match(allMissingWithInclude.output, /\(incomplete:.*skipped 2 missing paths/);

  // Multi-path search pagination ending on a missing root stops without cursor, preserves all files, and marks final page incomplete
  const trailingAll = await executeTool(
    "search_files",
    {
      pattern: "target",
      paths: ["pkgA", "pkgC", "does-not-exist"],
      exclude: "**/*.test.ts",
      output_mode: "files",
    },
    context,
  );
  const trailingPages = [];
  const trailingFiles = [];
  let trailingCursor;
  for (let i = 0; i < 6; i++) {
    const page = await executeTool(
      "search_files",
      {
        pattern: "target",
        paths: ["pkgA", "pkgC", "does-not-exist"],
        exclude: "**/*.test.ts",
        output_mode: "files",
        max_results: 2,
        ...(trailingCursor === undefined ? {} : { cursor: trailingCursor }),
      },
      context,
    );
    assert.equal(page.isError, false);
    trailingPages.push(page);
    trailingFiles.push(...page.rawOutput.files);
    trailingCursor = page.rawOutput.cursor;
    if (trailingCursor === undefined) break;
  }
  assert.equal(trailingCursor, undefined);
  assert.ok(trailingPages.length >= 2);
  assert.deepEqual(trailingFiles, trailingAll.rawOutput.files);
  const finalTrailing = trailingPages.at(-1);
  assert.equal(finalTrailing.rawOutput.truncated, false);
  assert.equal(finalTrailing.rawOutput.complete, false);
  assert.deepEqual(finalTrailing.rawOutput.incompleteReasons, ["missing_paths"]);
  assert.equal(finalTrailing.rawOutput.skipped.missingPaths, 1);

  // Resuming a capped file whose root disappeared between pages reports incomplete with missing_paths
  writeFile(root, "pkgCap/many.ts", Array.from({ length: 20 }, (_, i) => `const hit${i} = "capneedle";`).join("\n"));
  const firstCapPage = await executeTool(
    "search_files",
    { pattern: "capneedle", paths: ["pkgCap", "pkgC"] },
    context,
  );
  assert.equal(firstCapPage.isError, false);
  assert.equal(firstCapPage.rawOutput.complete, false);
  assert.ok(firstCapPage.rawOutput.incompleteReasons.includes("per_file_limit"));
  assert.ok(firstCapPage.rawOutput.cursor);
  fs.renameSync(path.join(root, "pkgCap"), path.join(root, "pkgCapRenamed"));
  try {
    const resumedAfterRename = await executeTool(
      "search_files",
      { pattern: "capneedle", paths: ["pkgCap", "pkgC"], cursor: firstCapPage.rawOutput.cursor },
      context,
    );
    assert.equal(resumedAfterRename.isError, false);
    assert.equal(resumedAfterRename.rawOutput.complete, false);
    assert.equal(resumedAfterRename.rawOutput.truncated, false);
    assert.deepEqual(resumedAfterRename.rawOutput.incompleteReasons, ["missing_paths"]);
    assert.equal(resumedAfterRename.rawOutput.skipped.missingPaths, 1);
    assert.match(resumedAfterRename.output, /\(incomplete:.*skipped 1 missing path/);
  } finally {
    fs.rmSync(path.join(root, "pkgCapRenamed"), { recursive: true, force: true });
  }

  // Non-matching narrowed include inside an existing root stays complete
  const nonMatchingSubdir = await executeTool(
    "search_files",
    { pattern: "target", paths: ["pkgA", "pkgC"], include: "nonexistent-sub/**/*.ts" },
    context,
  );
  assert.equal(nonMatchingSubdir.isError, false);
  assert.equal(nonMatchingSubdir.rawOutput.complete, true);
  assert.deepEqual(nonMatchingSubdir.rawOutput.incompleteReasons, []);

  // 5. Workspace boundary enforced on paths
  const outsidePath = await executeTool(
    "search_files",
    { pattern: "target", paths: ["pkgA", outside] },
    context,
  );
  assert.equal(outsidePath.isError, true);
  assert.match(outsidePath.output, /outside the workspace roots/i);

  // 6. Overlapping roots do not duplicate results across pagination cursors
  const overlapPages = [];
  let overlapCursor;
  for (let i = 0; i < 10; i++) {
    const page = await executeTool(
      "search_files",
      {
        pattern: "target",
        paths: ["pkgA", "pkgA/a1.ts", "pkgB"],
        exclude: "**/*.test.ts",
        output_mode: "files",
        max_results: 1,
        ...(overlapCursor === undefined ? {} : { cursor: overlapCursor }),
      },
      context,
    );
    assert.equal(page.isError, false);
    overlapPages.push(...page.rawOutput.files.map((p) => p.replace(/\\/g, "/")));
    overlapCursor = page.rawOutput.cursor;
    if (overlapCursor === undefined) break;
  }
  assert.deepEqual(overlapPages, ["pkgA/a1.ts", "pkgA/a2.ts", "pkgB/b1.ts", "pkgB/b2.ts"]);

  // 6b. Explicitly named noisy/minified file root is still searched after an overlapping directory root
  writeFile(root, "pkgA/bundle.js", `const target="${"z".repeat(6000)}";\n`);
  const explicitNoisyAfterDir = await executeTool(
    "search_files",
    { pattern: "target", paths: ["pkgA", "pkgA/bundle.js"], output_mode: "files" },
    context,
  );
  assert.equal(explicitNoisyAfterDir.isError, false);
  assert.ok(
    explicitNoisyAfterDir.rawOutput.files.map((p) => p.replace(/\\/g, "/")).includes("pkgA/bundle.js"),
    "expected explicit noisy file root to still be searched after directory root",
  );

  // 7. Validation errors
  for (const bad of [
    { pattern: "target", path: "pkgA", paths: ["pkgB"] },
    { pattern: "target", paths: [] },
    { pattern: "target", exclude: "   " },
  ]) {
    const res = await executeTool("search_files", bad, context);
    assert.equal(res.isError, true, `expected error for ${JSON.stringify(bad)}`);
  }
});

test("list_dir summary aggregates folder file counts, line counts, and byte sizes honoring depth, gitignore, and noisy rules", async (t) => {
  const root = tempDir("list-dir-summary");
  t.after(() => removeDir(root));

  writeFile(root, ".gitignore", "ignored-dir/\n*.log\n");
  writeFile(root, "README.md", "line1\nline2\n"); // 2 lines
  writeFile(root, "package-lock.json", '{"lockfileVersion": 3}\n'); // noisy by filename
  writeFile(root, "dist-bundle.js", `const x="${"a".repeat(6000)}";\n`); // noisy by minified content
  writeFile(root, "src/index.ts", "a\nb\nc\n"); // 3 lines
  writeFile(root, "src/core/engine.ts", "1\n2\n3\n4\n5\n"); // 5 lines
  writeFile(root, "src/core/deep/worker.ts", "x\ny\n"); // 2 lines
  writeFile(root, "assets/logo.bin", Buffer.from([0x00, 0x01, 0x02, 0x03])); // binary, 4 bytes
  writeFile(root, "ignored-dir/gen.ts", "ignored1\nignored2\n");
  writeFile(root, "debug.log", "ignored log\n");

  const context = makeContext(root);

  // 1. Depth 1 rollup (root "." includes README.md + .gitignore = 2 files, 4 lines)
  const d1 = await executeTool("list_dir", { path: ".", summary: true, depth: 1 }, context);
  assert.equal(d1.isError, false);
  assert.equal(d1.rawOutput.summary, true);
  assert.equal(d1.rawOutput.depth, 1);
  assert.deepEqual(
    d1.rawOutput.folders.map((f) => ({ folder: f.folder, files: f.files, lines: f.lines, binaryFiles: f.binaryFiles })),
    [
      { folder: ".", files: 2, lines: 4, binaryFiles: 0 },
      { folder: "assets/", files: 1, lines: 0, binaryFiles: 1 },
      { folder: "src/", files: 3, lines: 10, binaryFiles: 0 },
    ],
  );
  assert.equal(d1.rawOutput.totals.files, 6);
  assert.equal(d1.rawOutput.totals.textFiles, 5);
  assert.equal(d1.rawOutput.totals.binaryFiles, 1);
  assert.equal(d1.rawOutput.totals.lines, 14);
  assert.equal(d1.rawOutput.skipped.noisy, 2);
  assert.match(d1.output, /skipped 2 noisy\/generated files/);

  // 2. Depth 2 rollup separates src/ and src/core/ (rolling src/core/deep/ into src/core/)
  const d2 = await executeTool("list_dir", { path: ".", summary: true, depth: 2 }, context);
  assert.equal(d2.isError, false);
  assert.deepEqual(
    d2.rawOutput.folders.map((f) => [f.folder, f.files, f.lines]),
    [
      [".", 2, 4],
      ["assets/", 1, 0],
      ["src/", 1, 3],
      ["src/core/", 2, 7],
    ],
  );

  // 3. include_noisy and include_ignored include lockfile and ignored files
  const all = await executeTool(
    "list_dir",
    { path: ".", summary: true, depth: 1, include_noisy: true, include_ignored: true },
    context,
  );
  assert.equal(all.isError, false);
  assert.equal(all.rawOutput.skipped.noisy, 0);
  const folderNames = all.rawOutput.folders.map((f) => f.folder);
  assert.ok(folderNames.includes("ignored-dir/"));
  // Root "." now has README.md + .gitignore + package-lock.json + dist-bundle.js + debug.log = 5 files
  const rootBucket = all.rawOutput.folders.find((f) => f.folder === ".");
  assert.equal(rootBucket.files, 5);

  // 4. Validation: depth/include_noisy/include_ignored require summary: true
  for (const bad of [
    { path: ".", depth: 2 },
    { path: ".", include_noisy: true },
    { path: ".", include_ignored: true },
    { path: ".", summary: true, depth: 0 },
    { path: ".", summary: true, depth: 9 },
  ]) {
    const res = await executeTool("list_dir", bad, context);
    assert.equal(res.isError, true, `expected error for ${JSON.stringify(bad)}`);
  }
});

test("read_file slices reads targeted slices in one call within output budget and workspace boundaries", async (t) => {
  const root = tempDir("read-slices");
  const outside = tempDir("read-slices-outside");
  t.after(() => {
    removeDir(root);
    removeDir(outside);
  });

  writeFile(root, "a.ts", Array.from({ length: 20 }, (_, i) => `a-line-${i + 1}`).join("\n") + "\n");
  writeFile(root, "b.ts", Array.from({ length: 20 }, (_, i) => `b-line-${i + 1}`).join("\n") + "\n");
  writeFile(root, "big.txt", Array.from({ length: 120 }, (_, i) => `row-${i + 1}-${"x".repeat(400)}`).join("\n") + "\n");
  writeFile(outside, "secret.txt", "top secret\n");

  const context = makeContext(root);

  // 1. Multiple targeted slices across files and same file
  const desc = describeToolCall(
    "read_file",
    {
      slices: [
        { path: "a.ts", offset: 3, limit: 2 },
        { path: "b.ts", offset: 10, limit: 3 },
        { path: "a.ts", offset: 18, limit: 2 },
      ],
    },
    context.workspace,
  );
  assert.equal(desc.title, "Read 3 slices");
  assert.equal(desc.locations.length, 2); // deduplicated

  const res = await executeTool(
    "read_file",
    {
      slices: [
        { path: "a.ts", offset: 3, limit: 2 },
        { path: "b.ts", offset: 10, limit: 3 },
        { path: "a.ts", offset: 18, limit: 2 },
      ],
    },
    context,
  );
  assert.equal(res.isError, false);
  assert.equal(res.rawOutput.requestedSlices, 3);
  assert.equal(res.rawOutput.emittedSlices, 3);
  assert.equal(res.rawOutput.omittedSlices, 0);
  assert.equal(res.rawOutput.truncated, false);
  assert.match(res.output, /3 \| a-line-3/);
  assert.match(res.output, /4 \| a-line-4/);
  assert.match(res.output, /10 \| b-line-10/);
  assert.match(res.output, /12 \| b-line-12/);
  assert.match(res.output, /18 \| a-line-18/);
  assert.doesNotMatch(res.output, /a-line-10/);

  // 2. Output budget enforcement across large slices (both multi-slice and single-slice truncation)
  const budgeted = await executeTool(
    "read_file",
    {
      slices: [
        { path: "big.txt", offset: 1, limit: 120 },
        { path: "a.ts", offset: 1, limit: 5 },
      ],
    },
    context,
  );
  assert.equal(budgeted.isError, false);
  assert.ok(budgeted.output.length <= MAX_MODEL_OUTPUT_CHARS);
  assert.equal(budgeted.rawOutput.truncated, true);
  assert.equal(budgeted.rawOutput.omittedSlices, 1);

  const singleTruncated = await executeTool(
    "read_file",
    {
      slices: [{ path: "big.txt", offset: 1, limit: 120 }],
    },
    context,
  );
  assert.equal(singleTruncated.isError, false);
  assert.ok(singleTruncated.output.length <= MAX_MODEL_OUTPUT_CHARS);
  assert.equal(singleTruncated.rawOutput.truncated, true);
  assert.equal(singleTruncated.rawOutput.omittedSlices, 0);

  // 2b. Complete slice from a >5 MB file reports truncated: false
  const hugeLine = "h".repeat(100) + "\n";
  writeFile(root, "over5mb.txt", hugeLine.repeat(55_000)); // ~5.5 MB
  const completeLargeSlice = await executeTool(
    "read_file",
    { slices: [{ path: "over5mb.txt", offset: 1, limit: 2 }] },
    context,
  );
  assert.equal(completeLargeSlice.isError, false);
  assert.equal(completeLargeSlice.rawOutput.truncated, false);
  assert.equal(completeLargeSlice.rawOutput.omittedSlices, 0);
  assert.match(completeLargeSlice.output, /1 \| h+/);
  assert.match(completeLargeSlice.output, /2 \| h+/);

  // 3. Per-slice missing file error does not abort valid slices
  const partial = await executeTool(
    "read_file",
    {
      slices: [
        { path: "missing.ts", offset: 1, limit: 5 },
        { path: "a.ts", offset: 1, limit: 2 },
      ],
    },
    context,
  );
  assert.equal(partial.isError, false);
  assert.equal(partial.rawOutput.slices[0].isError, true);
  assert.equal(partial.rawOutput.slices[1].offset, 1);
  assert.match(partial.output, /1 \| a-line-1/);

  // 4. Workspace boundary enforced upfront
  const outsideSlice = await executeTool(
    "read_file",
    {
      slices: [
        { path: "a.ts", offset: 1, limit: 2 },
        { path: path.join(outside, "secret.txt"), offset: 1, limit: 1 },
      ],
    },
    context,
  );
  assert.equal(outsideSlice.isError, true);
  assert.match(outsideSlice.output, /outside the workspace roots/i);

  // 5. Validation errors
  for (const bad of [
    { slices: [] },
    { slices: [{ path: "a.ts", extra: 1 }] },
    { slices: [{ path: "" }] },
    { path: "a.ts", slices: [{ path: "a.ts" }] },
    { slices: [{ path: "a.ts" }], offset: 1 },
    { slices: [{ path: "a.ts" }], outline: true },
  ]) {
    const err = await executeTool("read_file", bad, context);
    assert.equal(err.isError, true, `expected error for ${JSON.stringify(bad)}`);
  }
});
