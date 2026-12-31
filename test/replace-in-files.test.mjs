import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { buildSystemPrompt } from "../dist/prompt.js";
import {
  TOOL_DEFINITIONS,
  ToolInputError,
  describeToolCall,
  executeTool,
  prepareEdit,
  toolKindForName,
} from "../dist/tools.js";
import { Workspace } from "../dist/workspace.js";

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pocket-harness-${name}-`));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function contextFor(workspace) {
  return {
    workspace,
    config: { shellTimeoutMs: 15_000, webSearchUrl: "" },
    signal: new AbortController().signal,
  };
}

test("replace_in_files rewrites 375+ files in one call while honoring gitignore, noisy, binary, .git, and private exclusions", async () => {
  const root = tempDir("replace-bulk");
  try {
    const srcDir = path.join(root, "src");
    const ignoredDir = path.join(root, "ignored");
    const privateDir = path.join(root, ".private-store");
    const gitDir = path.join(root, ".git");
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(ignoredDir, { recursive: true });
    fs.mkdirSync(privateDir, { recursive: true });
    fs.mkdirSync(gitDir, { recursive: true });

    fs.writeFileSync(path.join(root, ".gitignore"), "ignored/\n", "utf8");
    fs.writeFileSync(path.join(ignoredDir, "skip.ts"), 'import { x } from "@old/pkg";\n', "utf8");
    fs.writeFileSync(path.join(privateDir, "secret.ts"), 'import { x } from "@old/pkg";\n', "utf8");
    fs.writeFileSync(path.join(gitDir, "config"), "@old/pkg\n", "utf8");
    fs.writeFileSync(path.join(root, "package-lock.json"), '{"name":"@old/pkg"}\n', "utf8");
    fs.writeFileSync(path.join(srcDir, "binary.dat"), Buffer.from([0x00, 0x40, 0x6f, 0x6c, 0x64]));

    for (let i = 0; i < 375; i++) {
      const sub = path.join(srcDir, `mod-${i % 10}`);
      fs.mkdirSync(sub, { recursive: true });
      fs.writeFileSync(
        path.join(sub, `file-${i}.ts`),
        `import { fn${i} } from "@old/pkg";\nexport const v = ${i};\n`,
        "utf8",
      );
    }

    const workspace = new Workspace(root, [], { privateDirectories: [privateDir] });
    const context = contextFor(workspace);

    assert.ok(TOOL_DEFINITIONS.some((t) => t.function.name === "replace_in_files"));
    assert.equal(toolKindForName("replace_in_files"), "edit");

    // Dry run first (read-only, no permission required, writes nothing)
    const dryDesc = describeToolCall(
      "replace_in_files",
      { pattern: "@old/pkg", replacement: "@new/pkg", include: "**/*.ts", dry_run: true },
      workspace,
    );
    assert.equal(dryDesc.kind, "read");
    assert.equal(dryDesc.requiresPermission, false);

    const dryRes = await executeTool(
      "replace_in_files",
      { pattern: "@old/pkg", replacement: "@new/pkg", include: "**/*.ts", dry_run: true },
      context,
    );
    assert.equal(dryRes.isError, false, dryRes.output);
    assert.equal(dryRes.rawOutput?.matchedFiles, 375);
    assert.equal(dryRes.rawOutput?.replacements, 375);
    assert.match(dryRes.output, /Dry run \(no files written\): 375 replacement\(s\) across 375 file\(s\)/);
    assert.match(fs.readFileSync(path.join(srcDir, "mod-0", "file-0.ts"), "utf8"), /@old\/pkg/);

    // Apply across all 375 files in one call
    const applyRes = await executeTool(
      "replace_in_files",
      { pattern: "@old/pkg", replacement: "@new/pkg" },
      context,
    );
    assert.equal(applyRes.isError, false, applyRes.output);
    assert.equal(applyRes.rawOutput?.matchedFiles, 375);
    assert.equal(applyRes.rawOutput?.replacements, 375);
    assert.match(applyRes.output, /checkpoint limit/i);

    assert.match(fs.readFileSync(path.join(srcDir, "mod-0", "file-0.ts"), "utf8"), /@new\/pkg/);
    assert.match(fs.readFileSync(path.join(srcDir, "mod-4", "file-374.ts"), "utf8"), /@new\/pkg/);
    // Excluded files remain untouched
    assert.match(fs.readFileSync(path.join(ignoredDir, "skip.ts"), "utf8"), /@old\/pkg/);
    assert.match(fs.readFileSync(path.join(privateDir, "secret.ts"), "utf8"), /@old\/pkg/);
    assert.match(fs.readFileSync(path.join(gitDir, "config"), "utf8"), /@old\/pkg/);
    assert.match(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"), /@old\/pkg/);
  } finally {
    removeDir(root);
  }
});

test("replace_in_files preserves CRLF, handles literal $1 vs regex capture/lookbehind, exclude globs, max_files cap, and concurrent-change rejection", async () => {
  const root = tempDir("replace-modes");
  try {
    const workspace = new Workspace(root);
    const context = contextFor(workspace);

    // 1. Literal $1/$& + CRLF preservation
    const crlfPath = path.join(root, "crlf.txt");
    fs.writeFileSync(crlfPath, "hello old\r\nsecond old\r\n", "utf8");
    const litRes = await executeTool(
      "replace_in_files",
      { path: "crlf.txt", pattern: "old", replacement: "$1-$&" },
      context,
    );
    assert.equal(litRes.isError, false, litRes.output);
    assert.equal(fs.readFileSync(crlfPath, "utf8"), "hello $1-$&\r\nsecond $1-$&\r\n");

    // 2. Regex mode with lookbehind + capture groups + exclude glob
    const aPath = path.join(root, "a.ts");
    const bPath = path.join(root, "b.test.ts");
    fs.writeFileSync(aPath, 'import { foo } from "old/bar";\n', "utf8");
    fs.writeFileSync(bPath, 'import { foo } from "old/bar";\n', "utf8");

    const regexRes = await executeTool(
      "replace_in_files",
      {
        pattern: '(?<=from ")old/([a-z]+)(?=")',
        replacement: "new/$1",
        regex: true,
        include: "**/*.ts",
        exclude: "**/*.test.ts",
      },
      context,
    );
    assert.equal(regexRes.isError, false, regexRes.output);
    assert.equal(fs.readFileSync(aPath, "utf8"), 'import { foo } from "new/bar";\n');
    assert.equal(fs.readFileSync(bPath, "utf8"), 'import { foo } from "old/bar";\n');

    // 3. max_files cap aborts without writing any file
    fs.writeFileSync(path.join(root, "c1.txt"), "needle\n", "utf8");
    fs.writeFileSync(path.join(root, "c2.txt"), "needle\n", "utf8");
    fs.writeFileSync(path.join(root, "c3.txt"), "needle\n", "utf8");
    const capped = await executeTool(
      "replace_in_files",
      { pattern: "needle", replacement: "pin", include: "c*.txt", max_files: 2 },
      context,
    );
    assert.equal(capped.isError, true);
    assert.match(capped.output, /max_files \(2\)/);
    assert.equal(fs.readFileSync(path.join(root, "c1.txt"), "utf8"), "needle\n");

    // 4. Concurrent file modification after prepareEdit preview rejects commit cleanly
    const prepared = await prepareEdit(
      "replace_in_files",
      { pattern: "needle", replacement: "pin", include: "c*.txt" },
      context,
    );
    assert.ok(prepared.preview);
    fs.writeFileSync(path.join(root, "c2.txt"), "changed concurrently\n", "utf8");
    await assert.rejects(() => prepared.commit(), /changed|modified/i);
    assert.equal(fs.readFileSync(path.join(root, "c1.txt"), "utf8"), "needle\n");
    assert.equal(fs.readFileSync(path.join(root, "c2.txt"), "utf8"), "changed concurrently\n");

    // 5. Validation errors & system prompt
    assert.throws(
      () => describeToolCall("replace_in_files", { pattern: "", replacement: "x" }, workspace),
      ToolInputError,
    );
    assert.throws(
      () => describeToolCall("replace_in_files", { pattern: "same", replacement: "same" }, workspace),
      ToolInputError,
    );
    assert.throws(
      () =>
        describeToolCall(
          "replace_in_files",
          { pattern: "a", replacement: "b", path: "a.ts", paths: ["b.test.ts"] },
          workspace,
        ),
      ToolInputError,
    );
    assert.throws(
      () =>
        describeToolCall(
          "replace_in_files",
          { pattern: "[unclosed", replacement: "b", regex: true },
          workspace,
        ),
      ToolInputError,
    );

    assert.match(buildSystemPrompt(workspace), /replace_in_files/);
    assert.doesNotMatch(
      buildSystemPrompt(workspace, undefined, { disabledTools: ["replace_in_files"] }),
      /replace_in_files/,
    );
  } finally {
    removeDir(root);
  }
});

test("replace_in_files review regressions: parent gitignore, explicit ignored file, NUL-free control-byte binary, output size cap, emoji ^ regex, and explicit scan limit", async () => {
  const root = tempDir("replace-regressions");
  try {
    // Set up a repo root with .gitignore and a subdirectory workspace
    fs.mkdirSync(path.join(root, ".git"), { recursive: true });
    fs.writeFileSync(path.join(root, ".gitignore"), "settings.local\n", "utf8");
    const subDir = path.join(root, "sub");
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, "settings.local"), "token=old\n", "utf8");
    fs.writeFileSync(path.join(subDir, "app.ts"), "token=old\n", "utf8");

    const subWorkspace = new Workspace(subDir);
    const subContext = contextFor(subWorkspace);

    // 1. Subdirectory workspace honors parent repo .gitignore (both dir walk and explicit path)
    const subRes = await executeTool(
      "replace_in_files",
      { pattern: "old", replacement: "new" },
      subContext,
    );
    assert.equal(subRes.isError, false, subRes.output);
    assert.equal(fs.readFileSync(path.join(subDir, "app.ts"), "utf8"), "token=new\n");
    assert.equal(fs.readFileSync(path.join(subDir, "settings.local"), "utf8"), "token=old\n");

    const explicitIgnored = await executeTool(
      "replace_in_files",
      { path: "settings.local", pattern: "old", replacement: "new" },
      subContext,
    );
    assert.equal(explicitIgnored.isError, false, explicitIgnored.output);
    assert.equal(explicitIgnored.rawOutput?.matchedFiles, 0);
    assert.equal(fs.readFileSync(path.join(subDir, "settings.local"), "utf8"), "token=old\n");

    // 2. Binary file with disallowed C0 control bytes (no NUL) is skipped in directory scan
    fs.writeFileSync(path.join(subDir, "ctrl.bin"), Buffer.from([0x01, 0x02, 0x6f, 0x6c, 0x64]));
    const ctrlScan = await executeTool(
      "replace_in_files",
      { pattern: "old", replacement: "new", dry_run: true },
      subContext,
    );
    assert.equal(ctrlScan.isError, false, ctrlScan.output);
    assert.equal(ctrlScan.rawOutput?.matchedFiles, 0);

    // 3. Per-file output size cap blocks 1KB -> >20MB expansion
    fs.writeFileSync(path.join(subDir, "expand.txt"), "a".repeat(1024), "utf8");
    const bigExpansion = await executeTool(
      "replace_in_files",
      { path: "expand.txt", pattern: "a", replacement: "b".repeat(25_000) },
      subContext,
    );
    assert.equal(bigExpansion.isError, true);
    assert.match(bigExpansion.output, /per-file limit/i);

    // 4. Zero-width `^` regex on emoji-leading file completes cleanly without timing out
    const emojiPath = path.join(subDir, "emoji.txt");
    fs.writeFileSync(emojiPath, "🚀 hello\nworld\n", "utf8");
    const emojiRes = await executeTool(
      "replace_in_files",
      { path: "emoji.txt", pattern: "^", replacement: "> ", regex: true },
      subContext,
    );
    assert.equal(emojiRes.isError, false, emojiRes.output);
    assert.equal(fs.readFileSync(emojiPath, "utf8"), "> 🚀 hello\nworld\n");

    // 5. Explicit multi-path list respects searchMaxVisitedFiles budget
    const cappedExplicit = await executeTool(
      "replace_in_files",
      { paths: ["app.ts", "emoji.txt"], pattern: "hello", replacement: "hi" },
      { ...subContext, searchMaxVisitedFiles: 1 },
    );
    assert.equal(cappedExplicit.isError, true);
    assert.match(cappedExplicit.output, /maximum file limit \(1\)/i);
  } finally {
    removeDir(root);
  }
});
