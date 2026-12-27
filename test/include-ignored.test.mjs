import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describeToolCall, executeTool, prepareEdit } from "../dist/tools.js";
import { Workspace } from "../dist/workspace.js";

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pocket-include-ignored-${name}-`));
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

function normalizeList(items) {
  return items.map((p) => p.replace(/\\/g, "/")).sort();
}

test("glob and search_files support all four combinations of include_ignored and include_noisy with nested rules and negations", async (t) => {
  const root = tempDir("matrix");
  t.after(() => removeDir(root));

  // Root ignore + negation, nested ignore + negation, and .git/info/exclude
  writeFile(root, ".gitignore", "ignored/\n*.log\n!keep.log\n");
  writeFile(root, "sub/.gitignore", "*.tmp\n!keep.tmp\n");
  writeFile(root, ".git/info/exclude", "excluded.txt\n");
  writeFile(root, ".git/HEAD", "ref: refs/heads/main\nTOKEN_SHARED\n");

  // Tracked non-noisy files (including negated ones)
  writeFile(root, "src/app.ts", "TOKEN_SHARED tracked\n");
  writeFile(root, "keep.log", "TOKEN_SHARED negated-log\n");
  writeFile(root, "sub/keep.tmp", "TOKEN_SHARED negated-tmp\n");

  // Tracked noisy files
  writeFile(root, "package-lock.json", '{"token":"TOKEN_SHARED"}\n');
  writeFile(root, "vendor/lib.min.js", "var x='TOKEN_SHARED';\n");

  // Gitignored non-noisy files (root rule, nested rule, .git/info/exclude)
  writeFile(root, "ignored/build.ts", "TOKEN_SHARED ignored-dir\n");
  writeFile(root, "drop.log", "TOKEN_SHARED ignored-log\n");
  writeFile(root, "sub/drop.tmp", "TOKEN_SHARED nested-ignored-tmp\n");
  writeFile(root, "excluded.txt", "TOKEN_SHARED git-info-exclude\n");

  // Gitignored noisy files (lockfile, .min.js, and single-line minified file for search_files)
  writeFile(root, "ignored/app.min.js", "var y='TOKEN_SHARED';\n");
  writeFile(root, "ignored/yarn.lock", "TOKEN_SHARED ignored-lock\n");
  writeFile(root, "ignored/minified.js", `const a="${"x".repeat(5000)}";const b="TOKEN_SHARED";`);

  const context = makeContext(root);

  // 1. Default (include_ignored: false, include_noisy: false)
  const g00 = await executeTool("glob", { pattern: "**/*" }, context);
  const f00 = normalizeList(g00.rawOutput.files);
  assert.ok(f00.includes("src/app.ts"));
  assert.ok(f00.includes("keep.log"));
  assert.ok(f00.includes("sub/keep.tmp"));
  assert.ok(!f00.includes("package-lock.json"));
  assert.ok(!f00.includes("vendor/lib.min.js"));
  assert.ok(!f00.includes("ignored/build.ts"));
  assert.ok(!f00.includes("drop.log"));
  assert.ok(!f00.includes("sub/drop.tmp"));
  assert.ok(!f00.includes("excluded.txt"));
  assert.ok(!f00.includes("ignored/app.min.js"));
  assert.ok(!f00.includes(".git/HEAD"));

  const s00 = await executeTool("search_files", { pattern: "TOKEN_SHARED", output_mode: "files" }, context);
  const sf00 = normalizeList(s00.rawOutput.files);
  assert.deepEqual(sf00, ["keep.log", "src/app.ts", "sub/keep.tmp"]);

  // 2. include_ignored: true, include_noisy: false
  const g10 = await executeTool("glob", { pattern: "**/*", include_ignored: true }, context);
  const f10 = normalizeList(g10.rawOutput.files);
  assert.ok(f10.includes("src/app.ts"));
  assert.ok(f10.includes("ignored/build.ts"));
  assert.ok(f10.includes("drop.log"));
  assert.ok(f10.includes("sub/drop.tmp"));
  assert.ok(f10.includes("excluded.txt"));
  // Noisy files still excluded (both tracked and ignored)
  assert.ok(!f10.includes("package-lock.json"));
  assert.ok(!f10.includes("vendor/lib.min.js"));
  assert.ok(!f10.includes("ignored/app.min.js"));
  assert.ok(!f10.includes("ignored/yarn.lock"));
  // .git still skipped
  assert.ok(!f10.some((p) => p.startsWith(".git/")));

  const s10 = await executeTool(
    "search_files",
    { pattern: "TOKEN_SHARED", output_mode: "files", include_ignored: true },
    context,
  );
  const sf10 = normalizeList(s10.rawOutput.files);
  assert.deepEqual(sf10, [
    "drop.log",
    "excluded.txt",
    "ignored/build.ts",
    "keep.log",
    "src/app.ts",
    "sub/drop.tmp",
    "sub/keep.tmp",
  ]);
  // Minified ignored file was skipped as noisy
  assert.ok(!sf10.includes("ignored/minified.js"));

  // 3. include_ignored: false, include_noisy: true
  const g01 = await executeTool("glob", { pattern: "**/*", include_noisy: true }, context);
  const f01 = normalizeList(g01.rawOutput.files);
  assert.ok(f01.includes("package-lock.json"));
  assert.ok(f01.includes("vendor/lib.min.js"));
  assert.ok(!f01.includes("ignored/build.ts"));
  assert.ok(!f01.includes("ignored/app.min.js"));
  assert.ok(!f01.includes("drop.log"));
  assert.ok(!f01.includes("sub/drop.tmp"));

  const s01 = await executeTool(
    "search_files",
    { pattern: "TOKEN_SHARED", output_mode: "files", include_noisy: true },
    context,
  );
  const sf01 = normalizeList(s01.rawOutput.files);
  assert.deepEqual(sf01, ["keep.log", "package-lock.json", "src/app.ts", "sub/keep.tmp", "vendor/lib.min.js"]);

  // 4. include_ignored: true, include_noisy: true
  const g11 = await executeTool("glob", { pattern: "**/*", include_ignored: true, include_noisy: true }, context);
  const f11 = normalizeList(g11.rawOutput.files);
  assert.ok(f11.includes("package-lock.json"));
  assert.ok(f11.includes("vendor/lib.min.js"));
  assert.ok(f11.includes("ignored/build.ts"));
  assert.ok(f11.includes("ignored/app.min.js"));
  assert.ok(f11.includes("ignored/yarn.lock"));
  assert.ok(f11.includes("ignored/minified.js"));
  assert.ok(f11.includes("drop.log"));
  assert.ok(f11.includes("sub/drop.tmp"));
  assert.ok(f11.includes("excluded.txt"));
  assert.ok(!f11.some((p) => p.startsWith(".git/")));

  const s11 = await executeTool(
    "search_files",
    { pattern: "TOKEN_SHARED", output_mode: "files", include_ignored: true, include_noisy: true },
    context,
  );
  const sf11 = normalizeList(s11.rawOutput.files);
  assert.deepEqual(sf11, [
    "drop.log",
    "excluded.txt",
    "ignored/app.min.js",
    "ignored/build.ts",
    "ignored/minified.js",
    "ignored/yarn.lock",
    "keep.log",
    "package-lock.json",
    "src/app.ts",
    "sub/drop.tmp",
    "sub/keep.tmp",
    "vendor/lib.min.js",
  ]);
});

test("pagination carries include_ignored and include_noisy forward and rejects mismatched filter cursors", async (t) => {
  const root = tempDir("pagination");
  t.after(() => removeDir(root));

  writeFile(root, ".gitignore", "ignored/\n");
  for (let i = 1; i <= 5; i++) {
    writeFile(root, `ignored/f${i}.txt`, `PAGED_MATCH ${i}\n`);
  }
  // File with > 15 matches inside ignored dir to test capped-file resume with include_ignored: true
  writeFile(
    root,
    "ignored/many.txt",
    Array.from({ length: 20 }, (_, i) => `PAGED_MATCH line ${i + 1}`).join("\n") + "\n",
  );
  writeFile(root, "ignored/skip.min.js", "PAGED_MATCH noisy\n");

  const context = makeContext(root);

  // Glob pagination with include_ignored: true, include_noisy: false
  const globCollected = [];
  let globCursor;
  let firstGlobCursor;
  for (let page = 0; page < 10; page++) {
    const res = await executeTool(
      "glob",
      { pattern: "**/*.txt", limit: 2, include_ignored: true, ...(globCursor ? { cursor: globCursor } : {}) },
      context,
    );
    globCollected.push(...res.rawOutput.files.map((p) => p.replace(/\\/g, "/")));
    globCursor = res.rawOutput.cursor;
    firstGlobCursor ??= globCursor;
    if (!globCursor) break;
  }
  assert.ok(firstGlobCursor, "expected glob to paginate");
  assert.deepEqual(globCollected.sort(), [
    "ignored/f1.txt",
    "ignored/f2.txt",
    "ignored/f3.txt",
    "ignored/f4.txt",
    "ignored/f5.txt",
    "ignored/many.txt",
  ]);

  // Reusing cursor with different include_ignored must be rejected
  const badGlob = await executeTool(
    "glob",
    { pattern: "**/*.txt", limit: 2, include_ignored: false, cursor: firstGlobCursor },
    context,
  );
  assert.equal(badGlob.isError, true);
  assert.match(badGlob.output, /cursor does not match/i);

  // Search pagination with include_ignored: true, include_noisy: false (including capped file replay!)
  const searchMatches = [];
  let searchCursor;
  let firstSearchCursor;
  for (let page = 0; page < 20; page++) {
    const res = await executeTool(
      "search_files",
      {
        pattern: "PAGED_MATCH",
        output_mode: "matches",
        max_results: 6,
        include_ignored: true,
        ...(searchCursor ? { cursor: searchCursor } : {}),
      },
      context,
    );
    for (const line of res.output.split("\n")) {
      const m = line.match(/^(.+?):(\d+):\d+-\d+:/);
      if (m) searchMatches.push(`${m[1].replace(/\\/g, "/")}:${m[2]}`);
    }
    searchCursor = res.rawOutput.cursor;
    firstSearchCursor ??= searchCursor;
    if (!searchCursor) break;
  }
  assert.ok(firstSearchCursor, "expected search_files to paginate");
  // 5 files * 1 match + many.txt * 20 matches = 25 matches, and skip.min.js excluded
  assert.equal(searchMatches.length, 25);
  assert.equal(new Set(searchMatches).size, 25);
  assert.ok(searchMatches.includes("ignored/many.txt:20"));
  assert.ok(!searchMatches.some((m) => m.includes("skip.min.js")));

  // Reusing cursor with include_ignored: false must be rejected
  const badSearch = await executeTool(
    "search_files",
    { pattern: "PAGED_MATCH", output_mode: "matches", max_results: 6, include_ignored: false, cursor: firstSearchCursor },
    context,
  );
  assert.equal(badSearch.isError, true);
  assert.match(badSearch.output, /cursor does not match/i);
});

test("include_ignored keeps workspace and Git metadata boundaries for search and deletion", async (t) => {
  const root = tempDir("boundary");
  const outside = tempDir("outside");
  t.after(() => {
    removeDir(root);
    removeDir(outside);
  });

  writeFile(root, ".gitignore", "ignored/\n");
  writeFile(root, "ignored/keep-me.tmp", "secret\n");
  writeFile(root, "tracked.tmp", "deletable\n");
  writeFile(outside, "secret.txt", "OUTSIDE_SECRET\n");

  const context = makeContext(root);

  // Workspace boundary: direct outside path rejected even with include_ignored: true
  const outsideGlob = await executeTool("glob", { pattern: "**/*", path: outside, include_ignored: true }, context);
  assert.equal(outsideGlob.isError, true);
  assert.match(outsideGlob.output, /outside the workspace/i);
  const outsideSearch = await executeTool(
    "search_files",
    { pattern: "OUTSIDE_SECRET", path: outside, include_ignored: true },
    context,
  );
  assert.equal(outsideSearch.isError, true);
  assert.match(outsideSearch.output, /outside the workspace/i);

  // Glob deletion still honors .gitignore and previews the matched paths.
  const desc = describeToolCall("delete_file", { pattern: "**/*.tmp" }, context.workspace);
  assert.equal(desc.requiresPermission, true);

  const prepared = await prepareEdit("delete_file", { pattern: "**/*.tmp" }, context);
  assert.deepEqual(
    prepared.result.rawOutput.paths.map((p) => path.relative(root, p).replace(/\\/g, "/")),
    ["tracked.tmp"],
  );
  // Direct executeTool previews the action and leaves the files in place.
  const directDelete = await executeTool("delete_file", { pattern: "**/*.tmp" }, context);
  assert.match(directDelete.output, /Nothing deleted.*preview_id/);
  assert.equal(fs.existsSync(path.join(root, "ignored/keep-me.tmp")), true);
  assert.equal(fs.existsSync(path.join(root, "tracked.tmp")), true);
  const sameMatches = await executeTool("delete_file", { pattern: "tracked.tmp" }, context);
  const changedOption = await executeTool("delete_file", {
    pattern: "tracked.tmp", include_ignored: true, preview_id: sameMatches.rawOutput.preview_id,
  }, context);
  assert.match(changedOption.output, /previous delete preview is no longer valid/);
  assert.notEqual(changedOption.rawOutput.preview_id, sameMatches.rawOutput.preview_id);
  const narrowDelete = await executeTool("delete_file", { pattern: "ignored/*.tmp", include_ignored: true }, context);
  assert.deepEqual(narrowDelete.rawOutput.paths, [path.join(context.workspace.cwd, "ignored", "keep-me.tmp")]);
  assert.match(narrowDelete.output, /Nothing deleted.*preview_id/);

  // Direct path inside an ignored directory and type: "dirs" with include_ignored: true
  const directGlob = await executeTool(
    "glob",
    { pattern: "*", path: "ignored", include_ignored: true },
    context,
  );
  assert.equal(directGlob.isError, false);
  assert.deepEqual(normalizeList(directGlob.rawOutput.files), ["ignored/keep-me.tmp"]);

  const dirGlob = await executeTool(
    "glob",
    { pattern: "**/*", type: "dirs", include_ignored: true },
    context,
  );
  assert.equal(dirGlob.isError, false);
  assert.ok(normalizeList(dirGlob.rawOutput.files).includes("ignored/"));

  // Explicit .git directory start path is still skipped even with include_ignored: true
  writeFile(root, ".git/config", "GIT_INTERNAL_SECRET\n");
  writeFile(root, ".git/protected.tmp", "keep\n");
  const gitDelete = await executeTool("delete_file", { pattern: ".git/*.tmp", include_ignored: true }, context);
  assert.deepEqual(gitDelete.rawOutput.paths, []);
  const broadDelete = await executeTool("delete_file", { pattern: "**/*.tmp", include_ignored: true }, context);
  assert.deepEqual(broadDelete.rawOutput.paths.map((p) => path.relative(root, p).replace(/\\/g, "/")), ["ignored/keep-me.tmp", "tracked.tmp"]);
  assert.equal(fs.existsSync(path.join(root, ".git/protected.tmp")), true);
  const gitDirGlob = await executeTool("glob", { pattern: "**/*", path: ".git", include_ignored: true }, context);
  assert.equal(gitDirGlob.isError, false);
  assert.deepEqual(gitDirGlob.rawOutput.files, []);
  const gitDirSearch = await executeTool(
    "search_files",
    { pattern: "GIT_INTERNAL_SECRET", path: ".git", include_ignored: true },
    context,
  );
  assert.equal(gitDirSearch.isError, false);
  assert.equal(gitDirSearch.rawOutput.matches, 0);

  // Worktree-style regular .git pointer file is also skipped in both default and include_ignored modes
  const worktreeRoot = tempDir("worktree-gitfile");
  t.after(() => removeDir(worktreeRoot));
  writeFile(worktreeRoot, ".git", "gitdir: /somewhere/else\nWORKTREE_GITFILE_TOKEN\n");
  writeFile(worktreeRoot, "app.ts", "WORKTREE_GITFILE_TOKEN\n");
  const wtCtx = makeContext(worktreeRoot);
  for (const include_ignored of [false, true]) {
    const wtGlob = await executeTool("glob", { pattern: "**/*", include_ignored }, wtCtx);
    assert.deepEqual(normalizeList(wtGlob.rawOutput.files), ["app.ts"]);
    const wtSearch = await executeTool(
      "search_files",
      { pattern: "WORKTREE_GITFILE_TOKEN", output_mode: "files", include_ignored },
      wtCtx,
    );
    assert.deepEqual(normalizeList(wtSearch.rawOutput.files), ["app.ts"]);
  }
});
