import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describeToolCall, executeTool } from "../dist/tools.js";
import { Workspace } from "../dist/workspace.js";

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pocket-analytics-${name}-`));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function writeFile(root, relative, content) {
  const filePath = path.join(root, relative);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function makeContext(root) {
  return {
    workspace: new Workspace(root),
    config: { shellTimeoutMs: 5000, webSearchUrl: "" },
    signal: new AbortController().signal,
  };
}

test("glob supports include_stats, min/max size and line thresholds, size/lines sorting, and totals", async (t) => {
  const root = tempDir("glob-stats");
  t.after(() => removeDir(root));

  writeFile(root, "small.ts", "export const a = 1;\n"); // 1 line, 20 bytes
  writeFile(root, "medium.ts", Array.from({ length: 50 }, (_, i) => `const x${i} = ${i};`).join("\n") + "\n"); // 50 lines
  writeFile(root, "large.ts", Array.from({ length: 450 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n"); // 450 lines
  writeFile(root, "huge-one-line.ts", `export const big = "${"z".repeat(20_000)}";\n`); // 1 line, >20KB
  writeFile(root, "data.bin", Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04])); // binary

  const context = makeContext(root);

  // 1. Threshold >= 400 lines sorted by lines descending (exact real-world case!)
  const over400 = await executeTool("glob", { pattern: "**/*.ts", min_lines: 400, sort: "lines" }, context);
  assert.equal(over400.isError, false);
  assert.deepEqual(over400.rawOutput.files, ["large.ts"]);
  assert.equal(over400.rawOutput.entries[0].lines, 450);
  assert.equal(over400.rawOutput.totals.files, 1);
  assert.equal(over400.rawOutput.totals.lines, 450);
  assert.match(over400.output, /large\.ts \(450 lines, \d+ bytes\)/);
  assert.match(over400.output, /Total: 1 file, 450 lines, \d+ bytes/);

  // 2. Sort by lines across all files (including binary, which ranks after text files)
  const byLines = await executeTool("glob", { pattern: "**/*", sort: "lines" }, context);
  assert.equal(byLines.isError, false);
  assert.equal(byLines.rawOutput.files[0], "large.ts");
  assert.equal(byLines.rawOutput.files[1], "medium.ts");
  assert.equal(byLines.rawOutput.files.at(-1), "data.bin");
  assert.equal(byLines.rawOutput.entries.at(-1).isBinary, true);
  assert.match(byLines.output, /data\.bin \(binary, 5 bytes\)/);

  // 3. Sort by byte size descending + limit with full totals
  const bySize = await executeTool("glob", { pattern: "**/*.ts", sort: "size", limit: 2 }, context);
  assert.equal(bySize.isError, false);
  assert.deepEqual(bySize.rawOutput.files, ["huge-one-line.ts", "large.ts"]);
  assert.equal(bySize.rawOutput.totals.files, 2);
  assert.equal(bySize.rawOutput.totals.totalMatchedFiles, 4);
  assert.match(bySize.output, /showing top 2 of 4 matched/);

  // 4. Range filter: max_lines excludes large.ts and binary
  const boundedLines = await executeTool("glob", { pattern: "**/*", min_lines: 2, max_lines: 100 }, context);
  assert.equal(boundedLines.isError, false);
  assert.deepEqual(boundedLines.rawOutput.files, ["medium.ts"]);

  // 5. Byte range filter
  const bigBytes = await executeTool("glob", { pattern: "**/*", min_bytes: 15_000, max_bytes: 30_000 }, context);
  assert.equal(bigBytes.isError, false);
  assert.deepEqual(bigBytes.rawOutput.files, ["huge-one-line.ts"]);

  // 6. Validation errors
  for (const bad of [
    { pattern: "**/*", min_bytes: 100, max_bytes: 50 },
    { pattern: "**/*", min_lines: 100, max_lines: 50 },
    { pattern: "**/*", type: "dirs", min_lines: 1 },
    { pattern: "**/*", type: "dirs", sort: "size" },
    { pattern: "**/*", sort: "lines", cursor: "abc" },
  ]) {
    const res = await executeTool("glob", bad, context);
    assert.equal(res.isError, true, `expected error for ${JSON.stringify(bad)}`);
  }
});

test("search_files output_mode: counts returns sorted per-file counts and accurate totals past per-file cap", async (t) => {
  const root = tempDir("search-counts");
  t.after(() => removeDir(root));

  writeFile(root, "a.ts", "needle one\n"); // 1 match
  writeFile(root, "b.ts", Array.from({ length: 25 }, () => "needle needle").join("\n") + "\n"); // 50 matches (>15 cap!)
  writeFile(root, "c.ts", "needle\nother\nneedle\nneedle\n"); // 3 matches
  writeFile(root, "none.ts", "nothing here\n");
  writeFile(root, "bin.dat", Buffer.from([0x00, ...Buffer.from("needle")]));

  const context = makeContext(root);

  const res = await executeTool("search_files", { pattern: "needle", output_mode: "counts" }, context);
  assert.equal(res.isError, false);
  assert.equal(res.rawOutput.outputMode, "counts");
  assert.equal(res.rawOutput.totalMatches, 54);
  assert.equal(res.rawOutput.matchedFiles, 3);
  assert.deepEqual(res.rawOutput.counts, [
    { path: "b.ts", matches: 50 },
    { path: "c.ts", matches: 3 },
    { path: "a.ts", matches: 1 },
  ]);
  assert.match(res.output, /b\.ts: 50 matches\nc\.ts: 3 matches\na\.ts: 1 match\nTotal: 54 matches across 3 files/);

  // Top-N cap via max_results still reports accurate total across all matched files
  const top2 = await executeTool("search_files", { pattern: "needle", output_mode: "counts", max_results: 2 }, context);
  assert.equal(top2.isError, false);
  assert.equal(top2.rawOutput.counts.length, 2);
  assert.equal(top2.rawOutput.totalMatches, 54);
  assert.equal(top2.rawOutput.matchedFiles, 3);
  assert.equal(top2.rawOutput.truncated, true);
  assert.match(top2.output, /showing top 2/);

  // Multiline counts
  const multi = await executeTool(
    "search_files",
    { pattern: "needle\\nother\\nneedle", multiline: true, output_mode: "counts" },
    context,
  );
  assert.equal(multi.isError, false);
  assert.equal(multi.rawOutput.totalMatches, 1);
  assert.deepEqual(multi.rawOutput.counts, [{ path: "c.ts", matches: 1 }]);

  // Validation: cursor and context_lines > 0 disallowed in counts mode
  const badCursor = await executeTool("search_files", { pattern: "needle", output_mode: "counts", cursor: "abc" }, context);
  assert.equal(badCursor.isError, true);
  const badCtx = await executeTool("search_files", { pattern: "needle", output_mode: "counts", context_lines: 2 }, context);
  assert.equal(badCtx.isError, true);
});

test("read_file supports batch paths for metadata_only and outline while enforcing workspace boundaries", async (t) => {
  const root = tempDir("read-batch");
  const outside = tempDir("read-batch-outside");
  t.after(() => {
    removeDir(root);
    removeDir(outside);
  });

  writeFile(root, "one.ts", "export function alpha() { return 1; }\n");
  writeFile(root, "two.ts", "export class Beta {}\nexport const x = 2;\n");
  writeFile(root, "bin.bin", Buffer.from([0x00, 0x01, 0x02]));
  writeFile(outside, "secret.ts", "export const secret = 1;\n");

  const context = makeContext(root);

  // Batch metadata_only
  const metaDesc = describeToolCall("read_file", { paths: ["one.ts", "two.ts"], metadata_only: true }, context.workspace);
  assert.equal(metaDesc.title, "Inspect 2 files");

  const metaBatch = await executeTool(
    "read_file",
    { paths: ["one.ts", "two.ts", "bin.bin", "missing.ts"], metadata_only: true },
    context,
  );
  assert.equal(metaBatch.isError, false);
  assert.equal(metaBatch.rawOutput.metadataOnly, true);
  assert.equal(metaBatch.rawOutput.items.length, 4);
  assert.equal(metaBatch.rawOutput.items[0].lines, 1);
  assert.equal(metaBatch.rawOutput.items[1].lines, 2);
  assert.equal(metaBatch.rawOutput.items[2].isBinary, true);
  assert.equal(metaBatch.rawOutput.items[3].isError, true);
  assert.equal(metaBatch.rawOutput.totals.files, 3);
  assert.equal(metaBatch.rawOutput.totals.lines, 3);
  assert.match(metaBatch.output, /Total: 3 files, 3 lines, \d+ bytes/);
  assert.doesNotMatch(metaBatch.output, /export function alpha/);

  // Batch outline
  const outlineDesc = describeToolCall("read_file", { paths: ["one.ts", "two.ts"], outline: true }, context.workspace);
  assert.equal(outlineDesc.title, "Outline 2 files");

  const outlineBatch = await executeTool("read_file", { paths: ["one.ts", "two.ts"], outline: true }, context);
  assert.equal(outlineBatch.isError, false);
  assert.equal(outlineBatch.rawOutput.outline, true);
  assert.equal(outlineBatch.rawOutput.items.length, 2);
  assert.match(outlineBatch.output, /alpha/);
  assert.match(outlineBatch.output, /Beta/);

  // Validation: paths requires metadata_only or outline, cannot combine with path/offset, and enforces workspace boundary
  for (const bad of [
    { paths: ["one.ts"] },
    { paths: ["one.ts"], metadata_only: true, outline: true },
    { path: "one.ts", paths: ["two.ts"], metadata_only: true },
    { paths: ["one.ts"], metadata_only: true, offset: 1 },
    { paths: ["one.ts", path.join(outside, "secret.ts")], metadata_only: true },
  ]) {
    const res = await executeTool("read_file", bad, context);
    assert.equal(res.isError, true, `expected error for ${JSON.stringify(bad)}`);
  }
});

test("review regressions: bounded >5MB line filters/sorting mark incomplete, counts zero-match omits cursor, and truncated glob keeps totals", async (t) => {
  const root = tempDir("review-regressions");
  t.after(() => removeDir(root));

  // 1. >5 MiB file whose first 5 MiB has no newline, followed by 10 newlines
  const hugeBuf = Buffer.concat([Buffer.alloc(5 * 1024 * 1024 + 16, 0x61), Buffer.from("\n".repeat(10), "utf8")]);
  writeFile(root, "huge.txt", hugeBuf);
  writeFile(root, "small.txt", "a\nb\nc\n");
  const context = makeContext(root);

  const minRes = await executeTool("glob", { pattern: "*.txt", min_lines: 5 }, context);
  assert.equal(minRes.rawOutput.complete, false);
  assert.ok(minRes.rawOutput.incompleteReasons.includes("bounded_line_count"));

  const maxRes = await executeTool("glob", { pattern: "*.txt", max_lines: 20 }, context);
  assert.equal(maxRes.rawOutput.complete, false);
  assert.ok(maxRes.rawOutput.incompleteReasons.includes("bounded_line_count"));

  const sortRes = await executeTool("glob", { pattern: "*.txt", sort: "lines" }, context);
  assert.equal(sortRes.rawOutput.complete, false);
  assert.ok(sortRes.rawOutput.incompleteReasons.includes("bounded_line_count"));

  // 2. counts mode zero-match on visited-file truncation must NOT emit an unusable cursor
  const limitedCtx = { ...context, searchMaxVisitedFiles: 1 };
  const zeroCounts = await executeTool(
    "search_files",
    { pattern: "NO_SUCH_TOKEN_XYZ", output_mode: "counts" },
    limitedCtx,
  );
  assert.equal(zeroCounts.isError, false);
  assert.equal(zeroCounts.rawOutput.cursor, undefined);
  assert.doesNotMatch(zeroCounts.output, /pass cursor/i);

  // 3. counts mode result-limit footer says "showing top N matching files", not "stopped at N matches"
  writeFile(root, "m1.txt", "HIT\n");
  writeFile(root, "m2.txt", "HIT\nHIT\n");
  const cappedCounts = await executeTool(
    "search_files",
    { pattern: "HIT", output_mode: "counts", max_results: 1 },
    context,
  );
  assert.match(cappedCounts.output, /showing top 1/);
  assert.doesNotMatch(cappedCounts.output, /stopped at 1 matches/);

  // 4. path-sorted glob with include_stats truncated by output budget retains Total: footer
  const manyDir = tempDir("glob-totals-budget");
  t.after(() => removeDir(manyDir));
  for (let i = 0; i < 400; i++) {
    writeFile(manyDir, `very-long-directory-name-for-budget-testing/file-number-${String(i).padStart(4, "0")}-${"x".repeat(40)}.txt`, "hello\n");
  }
  const truncatedGlob = await executeTool(
    "glob",
    { pattern: "**/*.txt", include_stats: true, limit: 400 },
    makeContext(manyDir),
  );
  assert.equal(truncatedGlob.rawOutput.truncated, true);
  assert.ok(truncatedGlob.rawOutput.incompleteReasons.includes("output_budget"));
  assert.match(truncatedGlob.output, /Total: \d+ files, \d+ lines, \d+ bytes/);
});
