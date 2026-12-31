import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { buildSystemPrompt, formatNodeSnippetWindowsNote, formatShellEnvironmentNote } from "../dist/prompt.js";
import { toolBatchInfo } from "../dist/agent/helpers.js";
import { HarnessCore } from "../dist/agent.js";
import { SessionStore } from "../dist/sessionStore.js";
import { describeToolCall, executeTool, formatEditNotFoundHint, renameWithWindowsRetry } from "../dist/tools.js";
import { commitPendingWrites, createDirectoriesTracking, PartialRollbackError, removeEmptyDirectories, writeTextFileAtomic } from "../dist/tools/edit/atomic.js";
import { hasWindowsAlternateDataStream, Workspace } from "../dist/workspace.js";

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

function readFile(root, relative) {
  return fs.readFileSync(path.join(root, relative), "utf8");
}

function contextFor(root) {
  return {
    workspace: new Workspace(root),
    config: { shellTimeoutMs: 5000, webSearchUrl: "" },
    signal: new AbortController().signal,
  };
}

test("batch edits and patches preserve existing POSIX file modes", { skip: process.platform === "win32" }, async () => {
  const root = tempDir("edit-modes");
  try {
    writeFile(root, "run.sh", "before\n");
    writeFile(root, "secret.txt", "before\n");
    fs.chmodSync(path.join(root, "run.sh"), 0o751);
    fs.chmodSync(path.join(root, "secret.txt"), 0o600);
    const context = contextFor(root);
    const batch = await executeTool("edit_batch", { edits: [{ path: "run.sh", old_string: "before", new_string: "after" }] }, context);
    assert.equal(batch.isError, false, batch.output);
    assert.equal(fs.statSync(path.join(root, "run.sh")).mode & 0o777, 0o751);
    const patch = ["--- a/secret.txt", "+++ b/secret.txt", "@@ -1 +1 @@", "-before", "+after", ""].join("\n");
    const applied = await executeTool("apply_patch", { patch }, context);
    assert.equal(applied.isError, false, applied.output);
    assert.equal(fs.statSync(path.join(root, "secret.txt")).mode & 0o777, 0o600);
  } finally {
    removeDir(root);
  }
});

test("edit_batch applies multiple edits across files atomically", async () => {
  const root = tempDir("edit-batch");
  try {
    writeFile(root, "a.txt", "alpha\nbeta\ngamma\ndelta\n");
    writeFile(root, "b.txt", "one\ntwo\none\n");
    const context = contextFor(root);

    const descriptor = describeToolCall(
      "edit_batch",
      {
        edits: [
          { path: "a.txt", old_string: "beta", new_string: "BETA" },
          { path: "b.txt", old_string: "two", new_string: "TWO" },
        ],
      },
      context.workspace,
    );
    assert.equal(descriptor.kind, "edit");
    assert.equal(descriptor.requiresPermission, true);
    assert.equal(descriptor.locations.length, 2);

    const applied = await executeTool(
      "edit_batch",
      {
        edits: [
          { path: "a.txt", old_string: "beta", new_string: "BETA" },
          { path: "a.txt", old_string: "gamma", new_string: "GAMMA" },
          { path: "b.txt", old_string: "two", new_string: "TWO" },
          { path: "b.txt", old_string: "one", new_string: "1", replace_all: true },
        ],
      },
      context,
    );
    assert.equal(applied.isError, false);
    assert.match(applied.output, /Applied 5 edit\(s\) across 2 file\(s\)/);
    assert.equal(applied.rawOutput.replacements, 5);
    assert.equal(applied.rawOutput.files.length, 2);
    assert.equal(applied.acpContent.length, 2);
    assert.equal(applied.acpContent[0].type, "diff");
    assert.equal(readFile(root, "a.txt"), "alpha\nBETA\nGAMMA\ndelta\n");
    assert.equal(readFile(root, "b.txt"), "1\nTWO\n1\n");

    const failed = await executeTool(
      "edit_batch",
      {
        edits: [
          { path: "a.txt", old_string: "alpha", new_string: "ALPHA" },
          { path: "b.txt", old_string: "missing", new_string: "x" },
        ],
      },
      context,
    );
    assert.equal(failed.isError, true);
    assert.match(failed.output, /old_string was not found in b\.txt/);
    assert.equal(readFile(root, "a.txt"), "alpha\nBETA\nGAMMA\ndelta\n");
    assert.equal(readFile(root, "b.txt"), "1\nTWO\n1\n");
  } finally {
    removeDir(root);
  }
});

test("apply_patch handles removed -- lines and final-newline markers", async () => {
  const root = tempDir("apply-patch-edges");
  try {
    writeFile(root, "sql.txt", "alpha\n-- note\nomega\n");
    writeFile(root, "add-newline.txt", "plain");
    writeFile(root, "remove-newline.txt", "plain\n");
    const context = contextFor(root);
    const patch = [
      "--- a/sql.txt",
      "+++ b/sql.txt",
      "@@ -1,3 +1,2 @@",
      " alpha",
      "--- note",
      " omega",
      "--- /dev/null",
      "+++ b/no-newline.txt",
      "@@ -0,0 +1 @@",
      "+created",
      "\\ No newline at end of file",
      "--- a/add-newline.txt",
      "+++ b/add-newline.txt",
      "@@ -1 +1 @@",
      "-plain",
      "\\ No newline at end of file",
      "+plain",
      "--- a/remove-newline.txt",
      "+++ b/remove-newline.txt",
      "@@ -1 +1 @@",
      "-plain",
      "+plain",
      "\\ No newline at end of file",
      "",
    ].join("\n");
    const result = await executeTool("apply_patch", { patch }, context);
    assert.equal(result.isError, false, result.output);
    assert.equal(readFile(root, "sql.txt"), "alpha\nomega\n");
    assert.equal(readFile(root, "no-newline.txt"), "created");
    assert.equal(readFile(root, "add-newline.txt"), "plain\n");
    assert.equal(readFile(root, "remove-newline.txt"), "plain");
  } finally {
    removeDir(root);
  }
});

test("apply_patch applies unified diffs, creates, deletes, and preserves CRLF, with atomic validation", async () => {
  const root = tempDir("apply-patch");
  try {
    writeFile(root, "a.txt", "alpha\nbeta\ngamma\ndelta\n");
    writeFile(root, "b.txt", "one\ntwo\n");
    writeFile(root, "delete.txt", "old\n");
    writeFile(root, "crlf.txt", "first\r\nsecond\r\n");

    const patch = [
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1,4 +1,5 @@",
      " alpha",
      "-beta",
      "+BETA",
      " gamma",
      " delta",
      "+epsilon",
      "--- a/b.txt",
      "+++ b/b.txt",
      "@@ -1,2 +1,2 @@",
      " one",
      "-two",
      "+TWO",
      "--- /dev/null",
      "+++ b/new/created.txt",
      "@@ -0,0 +1,2 @@",
      "+line one",
      "+line two",
      "--- a/delete.txt",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-old",
      "--- a/crlf.txt",
      "+++ b/crlf.txt",
      "@@ -1,2 +1,2 @@",
      " first",
      "-second",
      "+SECOND",
      "",
    ].join("\n");

    const context = contextFor(root);
    const descriptor = describeToolCall("apply_patch", { patch }, context.workspace);
    assert.equal(descriptor.kind, "edit");
    assert.equal(descriptor.requiresPermission, true);
    assert.equal(descriptor.locations.length, 5);

    const applied = await executeTool("apply_patch", { patch }, context);
    assert.equal(applied.isError, false);
    assert.match(applied.output, /Applied patch to 5 file\(s\)/);
    assert.equal(readFile(root, "a.txt"), "alpha\nBETA\ngamma\ndelta\nepsilon\n");
    assert.equal(readFile(root, "b.txt"), "one\nTWO\n");
    assert.equal(readFile(root, "new/created.txt"), "line one\nline two\n");
    assert.equal(fs.existsSync(path.join(root, "delete.txt")), false);
    assert.equal(readFile(root, "crlf.txt"), "first\r\nSECOND\r\n");
    assert.ok(applied.acpContent.some((content) => content.type === "diff" && content.newText.includes("epsilon")));
    assert.ok(applied.acpContent.some((content) => content.type === "diff" && content.oldText === null));

    const beforeA = readFile(root, "a.txt");
    const beforeB = readFile(root, "b.txt");
    const badPatch = [
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1,2 +1,2 @@",
      " wrong-context",
      "-BETA",
      "+beta",
      "--- a/b.txt",
      "+++ b/b.txt",
      "@@ -1,2 +1,2 @@",
      " one",
      "-TWO",
      "+two",
      "",
    ].join("\n");
    const mismatch = await executeTool("apply_patch", { patch: badPatch }, context);
    assert.equal(mismatch.isError, true);
    assert.match(mismatch.output, /does not match/);
    assert.equal(readFile(root, "a.txt"), beforeA);
    assert.equal(readFile(root, "b.txt"), beforeB);

    const editsForm = await executeTool(
      "apply_patch",
      { edits: [{ path: "b.txt", old_string: "one", new_string: "ONE" }] },
      context,
    );
    assert.equal(editsForm.isError, false);
    assert.equal(readFile(root, "b.txt"), "ONE\nTWO\n");

    const both = await executeTool(
      "apply_patch",
      { edits: [{ path: "b.txt", old_string: "ONE", new_string: "one" }], patch },
      context,
    );
    assert.equal(both.isError, true);
    assert.match(both.output, /either "patch" or "edits", not both/);
  } finally {
    removeDir(root);
  }
});

test("edit_file and edit_batch report nearest-match hints on near-misses", async () => {
  const root = tempDir("edit-near-miss");
  try {
    writeFile(
      root,
      "WorkLog.tsx",
      [
        "export function WorkLog() {",
        '  return <div className="flex items-center h-6 min-w-8 gap-2">Log</div>;',
        "}",
        "",
      ].join("\n"),
    );
    writeFile(root, "crlf.txt", "line one\r\nline two\r\nline three\r\n");
    const context = contextFor(root);

    // Single-line substring near-miss inside a longer line
    const singleMiss = await executeTool(
      "edit_file",
      {
        path: "WorkLog.tsx",
        old_string: "h-6 min-w-6",
        new_string: "h-7 min-w-7",
      },
      context,
    );
    assert.equal(singleMiss.isError, true);
    assert.match(singleMiss.output, /old_string was not found in WorkLog\.tsx/);
    assert.match(singleMiss.output, /Nearest match at line 2, col 54:/);
    assert.match(singleMiss.output, /expected "h-6 min-w-6", found "h-6 min-w-8"/);

    // Multi-line block near-miss in edit_batch
    const multiMiss = await executeTool(
      "edit_batch",
      {
        edits: [
          {
            path: "WorkLog.tsx",
            old_string: [
              "export function WorkLog() {",
              '  return <div className="flex items-center h-6 min-w-6 gap-2">Log</div>;',
              "}",
            ].join("\n"),
            new_string: "export function WorkLog() { return null; }",
          },
        ],
      },
      context,
    );
    assert.equal(multiMiss.isError, true);
    assert.match(multiMiss.output, /Edit 1 failed: old_string was not found in WorkLog\.tsx/);
    assert.match(multiMiss.output, /Nearest match at line 2, col 54:/);

    // LF old_string succeeds on the first try in CRLF-only files and preserves CRLF
    const crlfOk = await executeTool(
      "edit_file",
      {
        path: "crlf.txt",
        old_string: "line one\nline two",
        new_string: "line 1\nline 2",
      },
      context,
    );
    assert.equal(crlfOk.isError, false, crlfOk.output);
    assert.equal(readFile(root, "crlf.txt"), "line 1\r\nline 2\r\nline three\r\n");

    const crlfBatchOk = await executeTool(
      "edit_batch",
      {
        edits: [
          {
            path: "crlf.txt",
            old_string: "line 2\nline three",
            new_string: "line two\nline 3",
          },
        ],
      },
      context,
    );
    assert.equal(crlfBatchOk.isError, false, crlfBatchOk.output);
    assert.equal(readFile(root, "crlf.txt"), "line 1\r\nline two\r\nline 3\r\n");

    const crlfPatchEditsOk = await executeTool(
      "apply_patch",
      {
        edits: [
          {
            path: "crlf.txt",
            old_string: "line 1\nline two",
            new_string: "LINE 1\nLINE 2",
          },
        ],
      },
      context,
    );
    assert.equal(crlfPatchEditsOk.isError, false, crlfPatchEditsOk.output);
    assert.equal(readFile(root, "crlf.txt"), "LINE 1\r\nLINE 2\r\nline 3\r\n");

    // Mixed line-ending file reports the matched region's actual line endings
    const mixedHint = formatEditNotFoundHint(
      "header\r\nsection\nalpha\nbeta\n",
      "alpha\r\nbeta",
    );
    assert.ok(mixedHint);
    assert.match(mixedHint, /file region uses LF, old_string uses CRLF/);

    // Both sides mixed CRLF/LF on different lines gives a non-contradictory hint
    const bothMixedHint = formatEditNotFoundHint(
      "alpha\r\nbeta\ngamma\n",
      "alpha\nbeta\r\ngamma",
    );
    assert.ok(bothMixedHint);
    assert.match(bothMixedHint, /both contain mixed CRLF\/LF, but on different lines/);

    // Multiline > 20 lines with shared prefix picks the closer later block
    const sharedPrefix = Array.from({ length: 22 }, (_, i) => `  step(${i});`).join("\n");
    const blockA = `${sharedPrefix}\n  return "wrong_a";\n  return "wrong_b";\n  return "wrong_c";`;
    const blockB = `${sharedPrefix}\n  return "right_a";\n  return "right_b";\n  return "right_c";`;
    const needle = `${sharedPrefix}\n  return "right_a";\n  return "right_b";\n  return "right_X";`;
    const longBlockHint = formatEditNotFoundHint(`${blockA}\n\n${blockB}\n`, needle);
    assert.ok(longBlockHint);
    assert.match(longBlockHint, /found "  return \\"right_c\\";"/);

    // Multiline block where the longest line changed completely is still found
    const changedLongestHint = formatEditNotFoundHint(
      "function demo() {\n  const a = 1;\n  const totallyDifferentVeryLongIdentifierNameHere = true;\n  const b = 2;\n}\n",
      "function demo() {\n  const a = 1;\n  const originalCompletelyUnrelatedLongLineText = false;\n  const b = 2;\n}\n",
    );
    assert.ok(changedLongestHint);
    assert.match(changedLongestHint, /Nearest match at line 3,/);

    // Multiline block at EOF with an extra trailing newline in old_string
    const eofNewlineHint = formatEditNotFoundHint(
      "first\nsecond\nthird",
      "second\nthird\n",
    );
    assert.ok(eofNewlineHint);
    assert.match(eofNewlineHint, /extra trailing newline/);

    // Large 160 KB file stays bounded by the hint time budget
    const longLine = `const payload = "${"a-b-c-".repeat(400)}";`;
    const largeText = Array.from({ length: 70 }, () => longLine).join("\n");
    const started = performance.now();
    formatEditNotFoundHint(largeText, "a-b-c-a-b-c-a-b-c-XXXX");
    const elapsedMs = performance.now() - started;
    assert.ok(elapsedMs < 300, `expected bounded hint time, got ${elapsedMs}ms`);

    // Unrelated text should not produce a bogus nearest-match hint
    const unrelatedHint = formatEditNotFoundHint("alpha\nbeta\ngamma\n", "completely_unrelated_xyz_123");
    assert.equal(unrelatedHint, undefined);
  } finally {
    removeDir(root);
  }
});

test("renameWithWindowsRetry retries transient Windows lock errors and explains persistent locks", async () => {
  // Recovers after transient EBUSY and -4094 UNKNOWN errors
  let attempts = 0;
  await renameWithWindowsRetry("a.tmp", "target.txt", {
    platform: "win32",
    retryDelaysMs: [1, 1, 1],
    renameFn: async () => {
      attempts++;
      if (attempts === 1) {
        const err = new Error("resource busy or locked");
        err.code = "EBUSY";
        throw err;
      }
      if (attempts === 2) {
        const err = new Error("unknown error, rename");
        err.code = "UNKNOWN";
        err.errno = -4094;
        throw err;
      }
    },
  });
  assert.equal(attempts, 3);

  // Persistent lock fails with a clear hint mentioning open/memory-mapped file
  let exhaustedAttempts = 0;
  await assert.rejects(
    () =>
      renameWithWindowsRetry("a.tmp", "locked.txt", {
        platform: "win32",
        retryDelaysMs: [1, 1],
        renameFn: async () => {
          exhaustedAttempts++;
          const err = new Error("operation not permitted");
          err.code = "EPERM";
          throw err;
        },
      }),
    /Failed to replace locked\.txt after 3 attempts \(EPERM: operation not permitted\)\. On Windows this usually means another process .* open or memory-mapped\./,
  );
  assert.equal(exhaustedAttempts, 3);

  // Non-lock errors (e.g. ENOENT) are not retried
  let enoentAttempts = 0;
  await assert.rejects(
    () =>
      renameWithWindowsRetry("missing.tmp", "target.txt", {
        platform: "win32",
        retryDelaysMs: [1, 1],
        renameFn: async () => {
          enoentAttempts++;
          const err = new Error("no such file");
          err.code = "ENOENT";
          throw err;
        },
      }),
    /no such file/,
  );
  assert.equal(enoentAttempts, 1);

  // Non-Windows platforms do not retry
  let posixAttempts = 0;
  await assert.rejects(
    () =>
      renameWithWindowsRetry("a.tmp", "target.txt", {
        platform: "linux",
        retryDelaysMs: [1, 1],
        renameFn: async () => {
          posixAttempts++;
          const err = new Error("permission denied");
          err.code = "EPERM";
          throw err;
        },
      }),
    /permission denied/,
  );
  assert.equal(posixAttempts, 1);

  // Concurrent modification aborts retry instead of overwriting another process's edit
  let concurrentAttempts = 0;
  await assert.rejects(
    () =>
      renameWithWindowsRetry("a.tmp", "target.txt", {
        platform: "win32",
        retryDelaysMs: [1, 1],
        renameFn: async () => {
          concurrentAttempts++;
          const err = new Error("busy");
          err.code = "EBUSY";
          throw err;
        },
        verifyUnchanged: async () => {
          throw new Error("Aborted retry for target.txt: the file was modified by another process while waiting for the lock.");
        },
      }),
    /modified by another process while waiting for the lock/,
  );
  assert.equal(concurrentAttempts, 1);

  // Cancellation during verification aborts before retrying rename
  const abortController = new AbortController();
  let renameAfterCancelAttempts = 0;
  await assert.rejects(
    () =>
      renameWithWindowsRetry("a.tmp", "target.txt", {
        platform: "win32",
        retryDelaysMs: [1, 1],
        signal: abortController.signal,
        renameFn: async () => {
          renameAfterCancelAttempts++;
          const err = new Error("busy");
          err.code = "EBUSY";
          throw err;
        },
        verifyUnchanged: async () => {
          abortController.abort();
        },
      }),
    /abort|cancel/i,
  );
  assert.equal(renameAfterCancelAttempts, 1);
});

test("formatShellEnvironmentNote and buildSystemPrompt surface Windows PowerShell guidance", async () => {
  const pwshNote = formatShellEnvironmentNote({
    executable: "pwsh.exe",
    argsPrefix: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"],
    kind: "powershell",
    label: "PowerShell 7 (pwsh)",
  });
  assert.ok(pwshNote);
  assert.match(pwshNote, /PowerShell 7 notes/);
  assert.match(pwshNote, /foreach/);
  assert.match(pwshNote, /grep/);
  assert.match(pwshNote, /GIT_EDITOR/);
  assert.match(pwshNote, /--no-edit/);
  assert.match(pwshNote, /background: true/);
  assert.match(pwshNote, /Start-Process/);

  const winPsNote = formatShellEnvironmentNote({
    executable: "powershell.exe",
    argsPrefix: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"],
    kind: "powershell",
    label: "Windows PowerShell",
  });
  assert.ok(winPsNote);
  assert.match(winPsNote, /Windows PowerShell notes/);
  assert.match(winPsNote, /no &&\/\|\|/);
  assert.match(winPsNote, /GIT_EDITOR/);
  assert.match(winPsNote, /--no-edit/);
  assert.match(winPsNote, /background: true/);
  assert.match(winPsNote, /Start-Process/);

  const posixNote = formatShellEnvironmentNote({
    executable: "/bin/bash",
    argsPrefix: ["-lc"],
    kind: "posix",
    label: "bash",
  });
  assert.equal(posixNote, undefined);

  const root = tempDir("prompt-shell-note");
  try {
    const prompt = buildSystemPrompt(new Workspace(root));
    if (process.platform === "win32") {
      assert.match(prompt, /(?:Windows PowerShell|PowerShell 7) notes:/);
    }
  } finally {
    removeDir(root);
  }
});

test("formatNodeSnippetWindowsNote and buildSystemPrompt surface Windows-only Node snippet guidance", async () => {
  const winNodeNote = formatNodeSnippetWindowsNote("win32", ["node", "powershell"]);
  assert.ok(winNodeNote);
  assert.match(winNodeNote, /Windows Node snippet notes:/);
  assert.match(winNodeNote, /path\.join\(\) from separate segments/);
  assert.match(winNodeNote, /escaped backslashes in string literals/);
  assert.match(winNodeNote, /spawn\/execFile/);
  assert.match(winNodeNote, /npm\.cmd/);
  assert.match(winNodeNote, /shell metacharacters/);

  assert.equal(formatNodeSnippetWindowsNote("linux", ["node"]), undefined);
  assert.equal(formatNodeSnippetWindowsNote("darwin", ["node"]), undefined);
  assert.equal(formatNodeSnippetWindowsNote("win32", ["powershell", "python"]), undefined);
  assert.equal(formatNodeSnippetWindowsNote("win32", []), undefined);

  const root = tempDir("prompt-node-snippet-note");
  try {
    const workspace = new Workspace(root);
    const defaultPrompt = buildSystemPrompt(workspace);
    const overridePrompt = buildSystemPrompt(workspace, { mode: "override", text: "Custom base." });
    const disabledPrompt = buildSystemPrompt(workspace, undefined, { disabledTools: ["run_snippet"] });
    if (process.platform === "win32") {
      assert.match(defaultPrompt, /Windows Node snippet notes:/);
      assert.match(overridePrompt, /Windows Node snippet notes:/);
    } else {
      assert.doesNotMatch(defaultPrompt, /Windows Node snippet notes:/);
      assert.doesNotMatch(overridePrompt, /Windows Node snippet notes:/);
    }
    assert.doesNotMatch(disabledPrompt, /Windows Node snippet notes:/);
  } finally {
    removeDir(root);
  }
});

test("read_file and edit tools refuse BOM-less legacy encodings instead of guessing", async () => {
  const root = tempDir("refuse-bomless-legacy");
  try {
    // "Größe und Prüfung, Straße, 5 €\r\nlimit = 10\r\n" in Windows-1252:
    // ö=0xF6, ß=0xDF, ü=0xFC, €=0x80
    const win1252Bytes = Buffer.from([
      0x47, 0x72, 0xf6, 0xdf, 0x65, 0x20, 0x75, 0x6e, 0x64, 0x20,
      0x50, 0x72, 0xfc, 0x66, 0x75, 0x6e, 0x67, 0x2c, 0x20,
      0x53, 0x74, 0x72, 0x61, 0xdf, 0x65, 0x2c, 0x20, 0x35, 0x20, 0x80,
      0x0d, 0x0a,
      ...Buffer.from("limit = 10\r\n", "ascii"),
    ]);
    const context = contextFor(root);

    // 1. read_file marks BOM-less Windows-1252 as unknown non-UTF-8 rather than guessing.
    fs.writeFileSync(path.join(root, "edit.ini"), win1252Bytes);
    const readRes = await executeTool("read_file", { path: "edit.ini" }, context);
    assert.equal(readRes.isError, false, readRes.output);
    assert.match(readRes.output, /contains non-UTF-8 bytes \(encoding could not be identified; editing will be refused\)/);
    assert.equal(readRes.rawOutput.encoding, "unknown");

    // 2. edit_file, edit_batch, and apply_patch refuse without modifying disk.
    const editRes = await executeTool(
      "edit_file",
      { path: "edit.ini", old_string: "limit = 10", new_string: "limit = 20" },
      context,
    );
    assert.equal(editRes.isError, true);
    assert.match(editRes.output, /not valid UTF-8/);
    assert.deepEqual(fs.readFileSync(path.join(root, "edit.ini")), win1252Bytes);

    const batchRes = await executeTool(
      "edit_batch",
      { edits: [{ path: "edit.ini", old_string: "limit = 10", new_string: "limit = 20" }] },
      context,
    );
    assert.equal(batchRes.isError, true);
    assert.match(batchRes.output, /not valid UTF-8/);
    assert.deepEqual(fs.readFileSync(path.join(root, "edit.ini")), win1252Bytes);

    const patch = [
      "--- a/edit.ini",
      "+++ b/edit.ini",
      "@@ -2 +2 @@",
      "-limit = 10",
      "+limit = 20",
      "",
    ].join("\n");
    const patchRes = await executeTool("apply_patch", { patch }, context);
    assert.equal(patchRes.isError, true);
    assert.match(patchRes.output, /not valid UTF-8/);
    assert.deepEqual(fs.readFileSync(path.join(root, "edit.ini")), win1252Bytes);

    // 3. BOM-less Shift-JIS and Windows-1251 are also refused without guessing.
    const sjisKonnichiwa = Buffer.from([
      0x82, 0xb1, 0x82, 0xf1, 0x82, 0xc9, 0x82, 0xbf, 0x82, 0xcd, 0x0a,
      ...Buffer.from("limit = 1\n", "ascii"),
    ]);
    fs.writeFileSync(path.join(root, "konnichiwa.txt"), sjisKonnichiwa);
    const editKonnichiwa = await executeTool(
      "edit_file",
      { path: "konnichiwa.txt", old_string: "limit = 1", new_string: "limit = 2" },
      context,
    );
    assert.equal(editKonnichiwa.isError, true);
    assert.match(editKonnichiwa.output, /not valid UTF-8/);
    assert.deepEqual(fs.readFileSync(path.join(root, "konnichiwa.txt")), sjisKonnichiwa);

    const win1251Bytes = Buffer.from([
      0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x20, 0xec, 0xe8, 0xf0, 0x0a,
      ...Buffer.from("limit = 1\n", "ascii"),
    ]);
    fs.writeFileSync(path.join(root, "ru.txt"), win1251Bytes);
    const editRu = await executeTool(
      "edit_file",
      { path: "ru.txt", old_string: "limit = 1", new_string: "limit = 2" },
      context,
    );
    assert.equal(editRu.isError, true);
    assert.match(editRu.output, /not valid UTF-8/);
    assert.deepEqual(fs.readFileSync(path.join(root, "ru.txt")), win1251Bytes);

    // 4. Outline mode refuses BOM-less non-UTF-8 TypeScript files cleanly.
    const win1252Ts = Buffer.concat([
      Buffer.from("// Gr", "ascii"),
      Buffer.from([0xf6, 0xdf]),
      Buffer.from("e\nexport function greet(): number { return 1; }\n", "ascii"),
    ]);
    fs.writeFileSync(path.join(root, "legacy.ts"), win1252Ts);
    const outlineRes = await executeTool("read_file", { path: "legacy.ts", outline: true }, context);
    assert.equal(outlineRes.isError, true);
    assert.match(outlineRes.output, /not valid UTF-8/);
  } finally {
    removeDir(root);
  }
});

test("read_file and edit tools convert BOM-proven UTF-16 LE/BE files to UTF-8", async () => {
  const root = tempDir("utf16-bom-encodings");
  try {
    const context = contextFor(root);

    // UTF-16 LE with BOM: read_file, edit_file, edit_batch, apply_patch, and outline
    const utf16leContent = "Grüße €\r\nvalue = 1\r\n";
    const utf16leBytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(utf16leContent, "utf16le")]);
    fs.writeFileSync(path.join(root, "utf16le.txt"), utf16leBytes);

    const readUtf16 = await executeTool("read_file", { path: "utf16le.txt" }, context);
    assert.equal(readUtf16.isError, false, readUtf16.output);
    assert.match(readUtf16.output, /decoded as utf-16le \(not UTF-8; editing will convert to UTF-8\)/);
    assert.match(readUtf16.output, /Grüße €/);
    assert.equal(readUtf16.rawOutput.encoding, "utf-16le");

    const editUtf16 = await executeTool(
      "edit_file",
      { path: "utf16le.txt", old_string: "value = 1", new_string: "value = 2" },
      context,
    );
    assert.equal(editUtf16.isError, false, editUtf16.output);
    assert.match(editUtf16.output, /converted from utf-16le to UTF-8/);
    assert.equal(editUtf16.rawOutput.convertedFrom, "utf-16le");
    assert.ok(
      editUtf16.acpContent.some(
        (item) => item.type === "content" && item.content.type === "text" && /Converted utf16le\.txt from utf-16le to UTF-8/.test(item.content.text),
      ),
    );
    assert.equal(readFile(root, "utf16le.txt"), "Grüße €\r\nvalue = 2\r\n");

    fs.writeFileSync(path.join(root, "batch-utf16le.txt"), utf16leBytes);
    const batchUtf16 = await executeTool(
      "edit_batch",
      { edits: [{ path: "batch-utf16le.txt", old_string: "value = 1", new_string: "value = 2" }] },
      context,
    );
    assert.equal(batchUtf16.isError, false, batchUtf16.output);
    assert.match(batchUtf16.output, /converted from utf-16le to UTF-8/);
    assert.equal(batchUtf16.rawOutput.files[0].convertedFrom, "utf-16le");
    assert.equal(readFile(root, "batch-utf16le.txt"), "Grüße €\r\nvalue = 2\r\n");

    fs.writeFileSync(path.join(root, "patch-utf16le.txt"), utf16leBytes);
    const patchUtf16 = await executeTool(
      "apply_patch",
      {
        patch: [
          "--- a/patch-utf16le.txt",
          "+++ b/patch-utf16le.txt",
          "@@ -1,2 +1,2 @@",
          " Grüße €",
          "-value = 1",
          "+value = 2",
          "",
        ].join("\n"),
      },
      context,
    );
    assert.equal(patchUtf16.isError, false, patchUtf16.output);
    assert.match(patchUtf16.output, /converted from utf-16le to UTF-8/);
    assert.equal(patchUtf16.rawOutput.files[0].convertedFrom, "utf-16le");
    assert.equal(readFile(root, "patch-utf16le.txt"), "Grüße €\r\nvalue = 2\r\n");

    // UTF-16 BE with BOM
    const utf16beRaw = Buffer.from("Grüße €\nvalue = 1\n", "utf16le");
    utf16beRaw.swap16();
    const utf16beBytes = Buffer.concat([Buffer.from([0xfe, 0xff]), utf16beRaw]);
    fs.writeFileSync(path.join(root, "utf16be.txt"), utf16beBytes);

    const readUtf16be = await executeTool("read_file", { path: "utf16be.txt" }, context);
    assert.equal(readUtf16be.isError, false, readUtf16be.output);
    assert.match(readUtf16be.output, /decoded as utf-16be/);
    assert.match(readUtf16be.output, /Grüße €/);

    const editUtf16be = await executeTool(
      "edit_file",
      { path: "utf16be.txt", old_string: "value = 1", new_string: "value = 2" },
      context,
    );
    assert.equal(editUtf16be.isError, false, editUtf16be.output);
    assert.match(editUtf16be.output, /converted from utf-16be to UTF-8/);
    assert.equal(readFile(root, "utf16be.txt"), "Grüße €\nvalue = 2\n");

    // Large UTF-16 file respects MAX_MODEL_OUTPUT_CHARS output budget.
    const hugeUtf16 = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from(`${"a".repeat(100_000)}\nsecond\n`, "utf16le"),
    ]);
    fs.writeFileSync(path.join(root, "huge-utf16.txt"), hugeUtf16);
    const readHugeUtf16 = await executeTool("read_file", { path: "huge-utf16.txt" }, context);
    assert.equal(readHugeUtf16.isError, false, readHugeUtf16.output);
    assert.ok(readHugeUtf16.output.length <= 48_000, `expected bounded output, got ${readHugeUtf16.output.length}`);
    assert.equal(readHugeUtf16.rawOutput.linesTruncated, true);

    // Outline mode reports BOM-proven UTF-16LE encoding note for TypeScript file.
    const utf16Ts = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from("// Grüße €\nexport function greet(): number { return 1; }\n", "utf16le"),
    ]);
    fs.writeFileSync(path.join(root, "utf16.ts"), utf16Ts);
    const outlineRes = await executeTool("read_file", { path: "utf16.ts", outline: true }, context);
    assert.equal(outlineRes.isError, false, outlineRes.output);
    assert.match(outlineRes.output, /decoded as utf-16le/);
    assert.equal(outlineRes.rawOutput.encoding, "utf-16le");
  } finally {
    removeDir(root);
  }
});

test("edit tools refuse NUL-free binaries, malformed UTF-16/UTF-32, and ambiguous non-UTF-8 bytes consistently", async () => {
  const root = tempDir("refuse-unsafe-encodings");
  try {
    const context = contextFor(root);

    // NUL-free binary containing control bytes and an ASCII match is refused as binary.
    const nulFreeBin = Buffer.from([0x01, 0x02, 0x03, 0x04, 0xfe, 0xed, 0xfa, 0xce, 0x0a, ...Buffer.from("limit = 1\n", "ascii")]);
    fs.writeFileSync(path.join(root, "nulfree.bin"), nulFreeBin);
    const editNulFree = await executeTool(
      "edit_file",
      { path: "nulfree.bin", old_string: "limit = 1", new_string: "limit = 2" },
      context,
    );
    assert.equal(editNulFree.isError, true);
    assert.match(editNulFree.output, /looks like a binary file/);
    assert.deepEqual(fs.readFileSync(path.join(root, "nulfree.bin")), nulFreeBin);

    // Mixed UTF-8/Latin-1 bytes ("c3 a9 0a e9 0a"): read_file notes unidentifiable non-UTF-8;
    // edit_file, edit_batch, apply_patch, and outline all refuse without touching disk.
    const mixedBytes = Buffer.from([0xc3, 0xa9, 0x0a, 0xe9, 0x0a, ...Buffer.from("limit = 1\n", "ascii")]);
    fs.writeFileSync(path.join(root, "mixed.ts"), mixedBytes);

    const readMixed = await executeTool("read_file", { path: "mixed.ts" }, context);
    assert.equal(readMixed.isError, false, readMixed.output);
    assert.match(readMixed.output, /contains non-UTF-8 bytes \(encoding could not be identified; editing will be refused\)/);
    assert.equal(readMixed.rawOutput.encoding, "unknown");

    const outlineMixed = await executeTool("read_file", { path: "mixed.ts", outline: true }, context);
    assert.equal(outlineMixed.isError, true);
    assert.match(outlineMixed.output, /not valid UTF-8/);
    assert.doesNotMatch(outlineMixed.output, /binary file|nothing was changed/);

    // Repeated non-ASCII byte without a BOM (e.g. "mañana..." in Windows-1252) is refused.
    const repeatedByte = Buffer.from([
      0x6d, 0x61, 0xf1, 0x61, 0x6e, 0x61, 0x20,
      0x6d, 0x61, 0xf1, 0x61, 0x6e, 0x61, 0x20,
      0x6d, 0x61, 0xf1, 0x61, 0x6e, 0x61, 0x20,
      0x6d, 0x61, 0xf1, 0x61, 0x6e, 0x61, 0x0a,
      ...Buffer.from("limit = 1\n", "ascii"),
    ]);
    fs.writeFileSync(path.join(root, "manana.txt"), repeatedByte);
    const editManana = await executeTool(
      "edit_file",
      { path: "manana.txt", old_string: "limit = 1", new_string: "limit = 2" },
      context,
    );
    assert.equal(editManana.isError, true);
    assert.match(editManana.output, /not valid UTF-8/);
    assert.deepEqual(fs.readFileSync(path.join(root, "manana.txt")), repeatedByte);

    // Short BOM-less non-UTF-8 byte sequence ("ƒe ƒX") is refused without modifying disk.
    const twoCharSjisLookalike = Buffer.from([0x83, 0x65, 0x20, 0x83, 0x58, 0x0a, ...Buffer.from("limit = 1\n", "ascii")]);
    fs.writeFileSync(path.join(root, "lookalike.txt"), twoCharSjisLookalike);
    const editLookalike = await executeTool(
      "edit_file",
      { path: "lookalike.txt", old_string: "limit = 1", new_string: "limit = 2" },
      context,
    );
    assert.equal(editLookalike.isError, true);
    assert.deepEqual(fs.readFileSync(path.join(root, "lookalike.txt")), twoCharSjisLookalike);

    const editMixed = await executeTool(
      "edit_file",
      { path: "mixed.ts", old_string: "limit = 1", new_string: "limit = 2" },
      context,
    );
    assert.equal(editMixed.isError, true);
    assert.match(editMixed.output, /not valid UTF-8/);
    assert.deepEqual(fs.readFileSync(path.join(root, "mixed.ts")), mixedBytes);

    const batchMixed = await executeTool(
      "edit_batch",
      { edits: [{ path: "mixed.ts", old_string: "limit = 1", new_string: "limit = 2" }] },
      context,
    );
    assert.equal(batchMixed.isError, true);
    assert.match(batchMixed.output, /not valid UTF-8/);
    assert.deepEqual(fs.readFileSync(path.join(root, "mixed.ts")), mixedBytes);

    const patchMixed = await executeTool(
      "apply_patch",
      { patch: ["--- a/mixed.ts", "+++ b/mixed.ts", "@@ -3 +3 @@", "-limit = 1", "+limit = 2", ""].join("\n") },
      context,
    );
    assert.equal(patchMixed.isError, true);
    assert.match(patchMixed.output, /not valid UTF-8/);
    assert.deepEqual(fs.readFileSync(path.join(root, "mixed.ts")), mixedBytes);

    // Odd-length UTF-16 LE BOM is rejected as binary and left untouched.
    const badUtf16 = Buffer.from([0xff, 0xfe, 0x41]);
    fs.writeFileSync(path.join(root, "bad-utf16.bin"), badUtf16);
    const editBadUtf16 = await executeTool(
      "edit_file",
      { path: "bad-utf16.bin", old_string: "A", new_string: "B" },
      context,
    );
    assert.equal(editBadUtf16.isError, true);
    assert.match(editBadUtf16.output, /looks like a binary file/);
    assert.deepEqual(fs.readFileSync(path.join(root, "bad-utf16.bin")), badUtf16);

    // UTF-16 LE containing embedded NUL code unit (0x00 0x00) is rejected as binary.
    const utf16WithNul = Buffer.from([0xff, 0xfe, 0x41, 0x00, 0x00, 0x00, 0x42, 0x00]);
    fs.writeFileSync(path.join(root, "utf16-nul.bin"), utf16WithNul);
    const editUtf16Nul = await executeTool(
      "edit_file",
      { path: "utf16-nul.bin", old_string: "A", new_string: "B" },
      context,
    );
    assert.equal(editUtf16Nul.isError, true);
    assert.match(editUtf16Nul.output, /looks like a binary file/);
    assert.deepEqual(fs.readFileSync(path.join(root, "utf16-nul.bin")), utf16WithNul);

    // UTF-32 LE BOM (FF FE 00 00) is rejected as binary rather than misclassified as UTF-16 LE.
    const utf32Le = Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00]);
    fs.writeFileSync(path.join(root, "utf32le.bin"), utf32Le);
    const editUtf32 = await executeTool(
      "edit_file",
      { path: "utf32le.bin", old_string: "A", new_string: "B" },
      context,
    );
    assert.equal(editUtf32.isError, true);
    assert.match(editUtf32.output, /looks like a binary file/);
    assert.deepEqual(fs.readFileSync(path.join(root, "utf32le.bin")), utf32Le);
  } finally {
    removeDir(root);
  }
});

test("deleting or replacing from a line break in a CRLF file leaves no stray CR", async () => {
  const root = tempDir("crlf-leading-break");
  try {
    const context = contextFor(root);
    const source = "const a = 1;\r\n  debugger;\r\n  return a;\r\n";
    for (const [newString, expected] of [
      ["", "const a = 1;\r\n  return a;\r\n"],
      [" // done", "const a = 1; // done\r\n  return a;\r\n"],
      ["\n  log();", "const a = 1;\r\n  log();\r\n  return a;\r\n"],
      ["\r\n  log();", "const a = 1;\r\n  log();\r\n  return a;\r\n"],
    ]) {
      const edit = { path: "f.js", old_string: "\n  debugger;", new_string: newString };
      for (const [tool, args] of [["edit_file", edit], ["edit_batch", { edits: [edit] }], ["apply_patch", { edits: [edit] }]]) {
        writeFile(root, "f.js", source);
        const result = await executeTool(tool, args, context);
        assert.equal(result.isError, false, `${tool}: ${result.output}`);
        assert.equal(readFile(root, "f.js"), expected, `${tool} with ${JSON.stringify(newString)}`);
      }
    }
  } finally {
    removeDir(root);
  }
});

test("edit_file and edit_batch preserve CRLF without doubling CR or blocking explicit CRLF-to-LF edits", async () => {
  const root = tempDir("crlf-multiline");
  try {
    const context = contextFor(root);

    writeFile(root, "win.txt", "alpha\r\nbeta\r\ngamma\r\n");
    const editRes = await executeTool(
      "edit_file",
      { path: "win.txt", old_string: "beta", new_string: "beta1\nbeta2\nbeta3" },
      context,
    );
    assert.equal(editRes.isError, false, editRes.output);
    assert.equal(readFile(root, "win.txt"), "alpha\r\nbeta1\r\nbeta2\r\nbeta3\r\ngamma\r\n");

    // Match starting with \n right after \r must not produce \r\r\n.
    writeFile(root, "boundary.txt", "alpha\r\nbeta\r\ngamma\r\n");
    const boundaryRes = await executeTool(
      "edit_file",
      { path: "boundary.txt", old_string: "\nbeta", new_string: "\nbeta\nextra" },
      context,
    );
    assert.equal(boundaryRes.isError, false, boundaryRes.output);
    assert.equal(readFile(root, "boundary.txt"), "alpha\r\nbeta\r\nextra\r\ngamma\r\n");

    // Explicit CRLF-to-LF edit must actually change the line ending instead of becoming a no-op.
    writeFile(root, "to-lf.txt", "alpha\r\nbeta\r\n");
    const toLfRes = await executeTool(
      "edit_file",
      { path: "to-lf.txt", old_string: "beta\r\n", new_string: "beta\n" },
      context,
    );
    assert.equal(toLfRes.isError, false, toLfRes.output);
    assert.equal(readFile(root, "to-lf.txt"), "alpha\r\nbeta\n");

    writeFile(root, "win-batch.txt", "one\r\ntwo\r\nthree\r\n");
    const batchRes = await executeTool(
      "edit_batch",
      {
        edits: [
          { path: "win-batch.txt", old_string: "two", new_string: "twoA\ntwoB" },
          { path: "win-batch.txt", old_string: "three", new_string: "threeA\nthreeB" },
        ],
      },
      context,
    );
    assert.equal(batchRes.isError, false, batchRes.output);
    assert.equal(readFile(root, "win-batch.txt"), "one\r\ntwoA\r\ntwoB\r\nthreeA\r\nthreeB\r\n");

    // Match ending with \r right before \n must not produce \r\n\n.
    writeFile(root, "trailing-boundary.txt", "alpha\r\nbeta\r\ngamma\r\n");
    const trailingRes = await executeTool(
      "edit_file",
      { path: "trailing-boundary.txt", old_string: "beta\r", new_string: "betaX\n" },
      context,
    );
    assert.equal(trailingRes.isError, false, trailingRes.output);
    assert.equal(readFile(root, "trailing-boundary.txt"), "alpha\r\nbetaX\r\ngamma\r\n");

    // Explicit \r\n insertion in an LF file must not drop the following \n.
    writeFile(root, "lf-explicit-crlf.txt", "hello\nworld\n");
    const lfExplicitRes = await executeTool(
      "edit_file",
      { path: "lf-explicit-crlf.txt", old_string: "hello", new_string: "HELLO\r\n" },
      context,
    );
    assert.equal(lfExplicitRes.isError, false, lfExplicitRes.output);
    assert.equal(readFile(root, "lf-explicit-crlf.txt"), "HELLO\r\n\nworld\n");

    // Batch converting CRLF to LF then inserting a multiline replacement keeps LF.
    writeFile(root, "batch-to-lf.txt", "alpha\r\nbeta\r\n");
    const batchToLfRes = await executeTool(
      "edit_batch",
      {
        edits: [
          { path: "batch-to-lf.txt", old_string: "\r\n", new_string: "\n", replace_all: true },
          { path: "batch-to-lf.txt", old_string: "beta", new_string: "beta1\nbeta2" },
        ],
      },
      context,
    );
    assert.equal(batchToLfRes.isError, false, batchToLfRes.output);
    assert.equal(readFile(root, "batch-to-lf.txt"), "alpha\nbeta1\nbeta2\n");

    // Already-mixed files are not rewritten to CRLF.
    writeFile(root, "mixed.txt", "one\r\ntwo\nthree\r\n");
    const mixedRes = await executeTool(
      "edit_file",
      { path: "mixed.txt", old_string: "two", new_string: "twoA\ntwoB" },
      context,
    );
    assert.equal(mixedRes.isError, false, mixedRes.output);
    assert.equal(readFile(root, "mixed.txt"), "one\r\ntwoA\ntwoB\nthree\r\n");
  } finally {
    removeDir(root);
  }
});

test("apply_patch rejects unsupported operations instead of silently skipping them when mixed with valid edits", async () => {
  const root = tempDir("apply-patch-unsupported");
  try {
    writeFile(root, "valid.txt", "before\n");
    writeFile(root, "old-name.txt", "unchanged\n");
    writeFile(root, "empty-del.txt", "");
    const context = contextFor(root);

    const validEdit = [
      "diff --git a/valid.txt b/valid.txt",
      "index 1111111..2222222 100644",
      "--- a/valid.txt",
      "+++ b/valid.txt",
      "@@ -1 +1 @@",
      "-before",
      "+after",
    ].join("\n");

    const cases = [
      {
        name: "pure rename before valid edit",
        patch: [
          "diff --git a/old-name.txt b/new-name.txt",
          "similarity index 100%",
          "rename from old-name.txt",
          "rename to new-name.txt",
          validEdit,
          "",
        ].join("\n"),
        expect: /renames are not supported/i,
      },
      {
        name: "pure rename after valid edit",
        patch: [
          validEdit,
          "diff --git a/old-name.txt b/new-name.txt",
          "similarity index 100%",
          "rename from old-name.txt",
          "rename to new-name.txt",
          "",
        ].join("\n"),
        expect: /renames are not supported/i,
      },
      {
        name: "new empty file mixed with valid edit",
        patch: [
          validEdit,
          "diff --git a/new-empty.txt b/new-empty.txt",
          "new file mode 100644",
          "index 0000000..e69de29",
          "",
        ].join("\n"),
        expect: /empty file new-empty\.txt/i,
      },
      {
        name: "deleted empty file mixed with valid edit",
        patch: [
          "diff --git a/empty-del.txt b/empty-del.txt",
          "deleted file mode 100644",
          "index e69de29..0000000",
          validEdit,
          "",
        ].join("\n"),
        expect: /delete empty file empty-del\.txt/i,
      },
      {
        name: "binary patch mixed with valid edit",
        patch: [
          validEdit,
          "diff --git a/img.bin b/img.bin",
          "index 1111111..2222222 100644",
          "Binary files a/img.bin and b/img.bin differ",
          "",
        ].join("\n"),
        expect: /binary patches are not supported/i,
      },
      {
        name: "mode-only change mixed with valid edit",
        patch: [
          validEdit,
          "diff --git a/run.sh b/run.sh",
          "old mode 100644",
          "new mode 100755",
          "",
        ].join("\n"),
        expect: /mode changes are not supported/i,
      },
      {
        name: "mode change with content hunk",
        patch: [
          "diff --git a/valid.txt b/valid.txt",
          "old mode 100644",
          "new mode 100755",
          "index 1111111..2222222",
          "--- a/valid.txt",
          "+++ b/valid.txt",
          "@@ -1 +1 @@",
          "-before",
          "+after",
          "",
        ].join("\n"),
        expect: /mode changes are not supported/i,
      },
      {
        name: "new symlink with content hunk",
        patch: [
          "diff --git a/link.txt b/link.txt",
          "new file mode 120000",
          "index 0000000..1111111",
          "--- /dev/null",
          "+++ b/link.txt",
          "@@ -0,0 +1 @@",
          "+valid.txt",
          "\\ No newline at end of file",
          "",
        ].join("\n"),
        expect: /symlinks are not supported/i,
      },
      {
        name: "copy section mixed with valid edit",
        patch: [
          validEdit,
          "diff --git a/valid.txt b/copied.txt",
          "similarity index 100%",
          "copy from valid.txt",
          "copy to copied.txt",
          "",
        ].join("\n"),
        expect: /copies are not supported/i,
      },
      {
        name: "GIT binary patch mixed with valid edit",
        patch: [
          validEdit,
          "diff --git a/bin.dat b/bin.dat",
          "index 1111111..2222222 100644",
          "GIT binary patch",
          "literal 0",
          "HcmV?d00001",
          "",
        ].join("\n"),
        expect: /binary patches are not supported/i,
      },
      {
        name: "new empty file metadata followed by plain edit header",
        patch: [
          "diff --git a/empty.txt b/empty.txt",
          "new file mode 100644",
          "index 0000000..e69de29",
          "--- a/valid.txt",
          "+++ b/valid.txt",
          "@@ -1 +1 @@",
          "-before",
          "+after",
          "",
        ].join("\n"),
        expect: /empty file empty\.txt/i,
      },
      {
        name: "new empty file metadata followed by /dev/null header for a different file",
        patch: [
          "diff --git a/empty.txt b/empty.txt",
          "new file mode 100644",
          "index 0000000..e69de29",
          "--- /dev/null",
          "+++ b/other.txt",
          "@@ -0,0 +1 @@",
          "+hello",
          "",
        ].join("\n"),
        expect: /empty file empty\.txt/i,
      },
      {
        name: "symlink modification via index 120000",
        patch: [
          "diff --git a/valid.txt b/valid.txt",
          "index 1111111..2222222 120000",
          "--- a/valid.txt",
          "+++ b/valid.txt",
          "@@ -1 +1 @@",
          "-before",
          "+after",
          "",
        ].join("\n"),
        expect: /symlinks are not supported/i,
      },
      {
        name: "new executable file mode 100755",
        patch: [
          "diff --git a/run.sh b/run.sh",
          "new file mode 100755",
          "index 0000000..1111111",
          "--- /dev/null",
          "+++ b/run.sh",
          "@@ -0,0 +1 @@",
          "+#!/bin/sh",
          "",
        ].join("\n"),
        expect: /mode 100755 is not supported/i,
      },
      {
        name: "mismatched diff --git vs ---/+++ headers",
        patch: [
          "diff --git a/other.txt b/other.txt",
          "index 1111111..2222222 100644",
          "--- a/valid.txt",
          "+++ b/valid.txt",
          "@@ -1 +1 @@",
          "-before",
          "+after",
          "",
        ].join("\n"),
        expect: /header mismatch/i,
      },
      {
        name: "new file mode on same path with non-/dev/null --- header",
        patch: [
          "diff --git a/valid.txt b/valid.txt",
          "new file mode 100644",
          "index 0000000..2222222",
          "--- a/valid.txt",
          "+++ b/valid.txt",
          "@@ -1 +1 @@",
          "-before",
          "+after",
          "",
        ].join("\n"),
        expect: /header mismatch/i,
      },
    ];

    for (const tc of cases) {
      const res = await executeTool("apply_patch", { patch: tc.patch }, context);
      assert.equal(res.isError, true, `${tc.name} should be rejected`);
      assert.match(res.output, tc.expect, `${tc.name} should name the reason`);
      assert.equal(readFile(root, "valid.txt"), "before\n", `${tc.name} must not apply partial edits`);
    }

    // Valid diff for a file path containing " b/" is accepted.
    writeFile(root, "foo b/bar.txt", "before\n");
    const spacePatch = [
      "diff --git a/foo b/bar.txt b/foo b/bar.txt",
      "index 1111111..2222222 100644",
      "--- a/foo b/bar.txt",
      "+++ b/foo b/bar.txt",
      "@@ -1 +1 @@",
      "-before",
      "+after",
      "",
    ].join("\n");
    const spaceRes = await executeTool("apply_patch", { patch: spacePatch }, context);
    assert.equal(spaceRes.isError, false, spaceRes.output);
    assert.equal(readFile(root, "foo b/bar.txt"), "after\n");
  } finally {
    removeDir(root);
  }
});

test("apply_patch dry_run validates patches and edits without writing or requesting permission", async () => {
  const root = tempDir("apply-patch-dry-run");
  try {
    writeFile(root, "a.txt", "alpha\nbeta\ngamma\n");
    writeFile(root, "delete.txt", "bye\n");

    let commitCallbackCalls = 0;
    const context = {
      ...contextFor(root),
      commitFileEdit: async (_paths, commit) => {
        commitCallbackCalls += 1;
        await commit();
      },
    };

    const patch = [
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1,3 +1,3 @@",
      " alpha",
      "-beta",
      "+BETA",
      " gamma",
      "--- /dev/null",
      "+++ b/created.txt",
      "@@ -0,0 +1 @@",
      "+fresh",
      "--- a/delete.txt",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-bye",
      "",
    ].join("\n");

    const descriptor = describeToolCall("apply_patch", { patch, dry_run: true }, context.workspace);
    assert.equal(descriptor.kind, "read");
    assert.equal(descriptor.requiresPermission, false);
    assert.match(descriptor.title, /Dry-run patch on 3 file\(s\)/);
    assert.equal(descriptor.rawInput.dry_run, true);

    const dryRes = await executeTool("apply_patch", { patch, dry_run: true }, context);
    assert.equal(dryRes.isError, false, dryRes.output);
    assert.match(dryRes.output, /Dry run passed \(no files written; target: working tree\)/);
    assert.match(dryRes.output, /would update a\.txt/);
    assert.match(dryRes.output, /would create created\.txt/);
    assert.match(dryRes.output, /would delete delete\.txt/);
    assert.equal(dryRes.rawOutput.dryRun, true);
    assert.equal(dryRes.rawOutput.appliesCleanly, true);
    assert.equal(dryRes.acpContent[0].type, "content");
    assert.ok(dryRes.acpContent.some((item) => item.type === "diff"));
    assert.equal(commitCallbackCalls, 0);
    assert.equal(readFile(root, "a.txt"), "alpha\nbeta\ngamma\n");
    assert.equal(fs.existsSync(path.join(root, "created.txt")), false);
    assert.equal(readFile(root, "delete.txt"), "bye\n");

    const editsDescriptor = describeToolCall(
      "apply_patch",
      { edits: [{ path: "a.txt", old_string: "beta", new_string: "BETA" }], dry_run: true },
      context.workspace,
    );
    assert.equal(editsDescriptor.kind, "read");
    assert.equal(editsDescriptor.requiresPermission, false);

    const editsDryRes = await executeTool(
      "apply_patch",
      { edits: [{ path: "a.txt", old_string: "beta", new_string: "BETA" }], dry_run: true },
      context,
    );
    assert.equal(editsDryRes.isError, false, editsDryRes.output);
    assert.match(editsDryRes.output, /Dry run passed \(no files written; target: working tree\)/);
    assert.equal(editsDryRes.rawOutput.dryRun, true);
    assert.equal(editsDryRes.rawOutput.appliesCleanly, true);
    assert.equal(commitCallbackCalls, 0);
    assert.equal(readFile(root, "a.txt"), "alpha\nbeta\ngamma\n");

    const badPatch = [
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1,2 +1,2 @@",
      " alpha",
      "-missing",
      "+BETA",
      "",
    ].join("\n");
    const badRes = await executeTool("apply_patch", { patch: badPatch, dry_run: true }, context);
    assert.equal(badRes.isError, true);
    assert.match(badRes.output, /does not match/);
    assert.equal(readFile(root, "a.txt"), "alpha\nbeta\ngamma\n");

    // Creating a file beneath an existing non-directory ancestor is rejected
    const underFilePatch = [
      "--- /dev/null",
      "+++ b/a.txt/child.txt",
      "@@ -0,0 +1 @@",
      "+nested",
      "",
    ].join("\n");
    const underFileDry = await executeTool("apply_patch", { patch: underFilePatch, dry_run: true }, context);
    assert.equal(underFileDry.isError, true);
    assert.match(underFileDry.output, /not a directory/i);

    // Mutually incompatible creations in one patch (item and item/child) are rejected
    const conflictingCreatesPatch = [
      "--- /dev/null",
      "+++ b/item",
      "@@ -0,0 +1 @@",
      "+as file",
      "--- /dev/null",
      "+++ b/item/child.txt",
      "@@ -0,0 +1 @@",
      "+as child",
      "",
    ].join("\n");
    const conflictDry = await executeTool("apply_patch", { patch: conflictingCreatesPatch, dry_run: true }, context);
    assert.equal(conflictDry.isError, true);
    assert.match(conflictDry.output, /Patch conflict/i);
    assert.equal(fs.existsSync(path.join(root, "item")), false);

    // Invalid option combinations
    const revWithoutDryRun = await executeTool("apply_patch", { patch, rev: "HEAD" }, context);
    assert.equal(revWithoutDryRun.isError, true);
    assert.match(revWithoutDryRun.output, /"rev" can only be used with "dry_run: true"/);

    const nonBoolDryRun = await executeTool("apply_patch", { patch, dry_run: "true" }, context);
    assert.equal(nonBoolDryRun.isError, true);
    assert.match(nonBoolDryRun.output, /dry_run/i);

    const nonGitRev = await executeTool("apply_patch", { patch, dry_run: true, rev: "HEAD" }, context);
    assert.equal(nonGitRev.isError, true);
  } finally {
    removeDir(root);
  }
});

test("apply_patch dry_run with rev validates against a git revision without touching working tree", async () => {
  const root = tempDir("apply-patch-dry-run-git");
  const git = (args) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  try {
    git(["init"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test User"]);
    git(["config", "commit.gpgsign", "false"]);

    writeFile(root, "tracked.txt", "one\ntwo\nthree\n");
    writeFile(root, "to-delete.txt", "remove me\n");
    fs.writeFileSync(path.join(root, "bin.dat"), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    git(["add", "."]);
    git(["commit", "-m", "initial"]);

    // Diverge working tree from HEAD: edit tracked.txt, delete to-delete.txt, add untracked.txt
    writeFile(root, "tracked.txt", "one\nLOCAL_EDIT\nthree\n");
    fs.unlinkSync(path.join(root, "to-delete.txt"));
    writeFile(root, "untracked.txt", "exists only in worktree\n");

    const context = contextFor(root);
    const headPatch = [
      "--- a/tracked.txt",
      "+++ b/tracked.txt",
      "@@ -1,3 +1,3 @@",
      " one",
      "-two",
      "+TWO",
      " three",
      "--- /dev/null",
      "+++ b/untracked.txt",
      "@@ -0,0 +1 @@",
      "+new at HEAD",
      "--- a/to-delete.txt",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-remove me",
      "",
    ].join("\n");

    const descriptor = describeToolCall("apply_patch", { patch: headPatch, dry_run: true, rev: "HEAD" }, context.workspace);
    assert.equal(descriptor.kind, "read");
    assert.equal(descriptor.requiresPermission, false);
    assert.match(descriptor.title, /@ HEAD/);
    assert.equal(descriptor.rawInput.rev, "HEAD");

    // Against working tree, this patch fails (tracked.txt was modified, untracked.txt already exists, to-delete.txt is gone)
    const wtFail = await executeTool("apply_patch", { patch: headPatch, dry_run: true }, context);
    assert.equal(wtFail.isError, true);

    // Against HEAD, this patch succeeds cleanly and leaves working tree untouched
    const headOk = await executeTool("apply_patch", { patch: headPatch, dry_run: true, rev: "HEAD" }, context);
    assert.equal(headOk.isError, false, headOk.output);
    assert.match(headOk.output, /Dry run passed \(no files written; target: HEAD\): 3 file\(s\)/);
    assert.equal(headOk.rawOutput.dryRun, true);
    assert.equal(headOk.rawOutput.appliesCleanly, true);
    assert.equal(headOk.rawOutput.rev, "HEAD");
    assert.equal(readFile(root, "tracked.txt"), "one\nLOCAL_EDIT\nthree\n");
    assert.equal(readFile(root, "untracked.txt"), "exists only in worktree\n");
    assert.equal(fs.existsSync(path.join(root, "to-delete.txt")), false);

    // Edits form against HEAD also works
    const editsHeadOk = await executeTool(
      "apply_patch",
      { edits: [{ path: "tracked.txt", old_string: "two", new_string: "TWO" }], dry_run: true, rev: "HEAD" },
      context,
    );
    assert.equal(editsHeadOk.isError, false, editsHeadOk.output);
    assert.match(editsHeadOk.output, /target: HEAD/);
    assert.equal(readFile(root, "tracked.txt"), "one\nLOCAL_EDIT\nthree\n");

    // Patch matching only the dirty working tree fails against HEAD
    const worktreeOnlyPatch = [
      "--- a/tracked.txt",
      "+++ b/tracked.txt",
      "@@ -1,3 +1,3 @@",
      " one",
      "-LOCAL_EDIT",
      "+CHANGED",
      " three",
      "",
    ].join("\n");
    const headMismatch = await executeTool(
      "apply_patch",
      { patch: worktreeOnlyPatch, dry_run: true, rev: "HEAD" },
      context,
    );
    assert.equal(headMismatch.isError, true);
    assert.match(headMismatch.output, /tracked\.txt @ HEAD does not match/);

    // Creating a file that already exists at HEAD fails
    const dupCreatePatch = [
      "--- /dev/null",
      "+++ b/tracked.txt",
      "@@ -0,0 +1 @@",
      "+collision",
      "",
    ].join("\n");
    const dupCreate = await executeTool(
      "apply_patch",
      { patch: dupCreatePatch, dry_run: true, rev: "HEAD" },
      context,
    );
    assert.equal(dupCreate.isError, true);
    assert.match(dupCreate.output, /already exists at HEAD/);

    // Unknown revision fails even for create-only patches
    const createOnlyPatch = [
      "--- /dev/null",
      "+++ b/brand-new.txt",
      "@@ -0,0 +1 @@",
      "+hello",
      "",
    ].join("\n");
    const badRev = await executeTool(
      "apply_patch",
      { patch: createOnlyPatch, dry_run: true, rev: "no-such-branch" },
      context,
    );
    assert.equal(badRev.isError, true);
    assert.match(badRev.output, /not found/i);

    // Invalid revision syntax rejected
    const flagRev = await executeTool(
      "apply_patch",
      { patch: createOnlyPatch, dry_run: true, rev: "--all" },
      context,
    );
    assert.equal(flagRev.isError, true);
    assert.match(flagRev.output, /must not start with "-"/);

    const colonRev = await executeTool(
      "apply_patch",
      { patch: createOnlyPatch, dry_run: true, rev: "HEAD:tracked.txt" },
      context,
    );
    assert.equal(colonRev.isError, true);
    assert.match(colonRev.output, /invalid characters/);

    // Binary file at HEAD is rejected
    const binPatch = [
      "--- a/bin.dat",
      "+++ b/bin.dat",
      "@@ -1 +1 @@",
      "-x",
      "+y",
      "",
    ].join("\n");
    const binRes = await executeTool("apply_patch", { patch: binPatch, dry_run: true, rev: "HEAD" }, context);
    assert.equal(binRes.isError, true);
    assert.match(binRes.output, /binary/i);

    // Creating a file beneath a tracked file ancestor at HEAD is rejected
    const underTrackedPatch = [
      "--- /dev/null",
      "+++ b/tracked.txt/child.txt",
      "@@ -0,0 +1 @@",
      "+nested",
      "",
    ].join("\n");
    const underTracked = await executeTool("apply_patch", { patch: underTrackedPatch, dry_run: true, rev: "HEAD" }, context);
    assert.equal(underTracked.isError, true);
    assert.match(underTracked.output, /ancestor tracked\.txt at HEAD is not a directory/i);

    // Working-tree symlink/junction does not redirect historical rev lookup
    writeFile(root, "dirA/item.txt", "from-a\n");
    writeFile(root, "dirB/item.txt", "from-b\n");
    git(["add", "dirA/item.txt", "dirB/item.txt"]);
    git(["commit", "-m", "add dirA and dirB"]);
    fs.rmSync(path.join(root, "dirA"), { recursive: true, force: true });
    fs.symlinkSync(
      path.join(root, "dirB"),
      path.join(root, "dirA"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const patchFromA = [
      "--- a/dirA/item.txt",
      "+++ b/dirA/item.txt",
      "@@ -1 +1 @@",
      "-from-a",
      "+FROM-A",
      "",
    ].join("\n");
    const patchFromB = [
      "--- a/dirA/item.txt",
      "+++ b/dirA/item.txt",
      "@@ -1 +1 @@",
      "-from-b",
      "+FROM-B",
      "",
    ].join("\n");
    const revAOk = await executeTool("apply_patch", { patch: patchFromA, dry_run: true, rev: "HEAD" }, context);
    assert.equal(revAOk.isError, false, revAOk.output);
    const revBWrong = await executeTool("apply_patch", { patch: patchFromB, dry_run: true, rev: "HEAD" }, context);
    assert.equal(revBWrong.isError, true);
    assert.match(revBWrong.output, /does not match/);

    const editsRevAOk = await executeTool(
      "apply_patch",
      { edits: [{ path: "dirA/item.txt", old_string: "from-a", new_string: "FROM-A" }], dry_run: true, rev: "HEAD" },
      context,
    );
    assert.equal(editsRevAOk.isError, false, editsRevAOk.output);
    const editsRevBWrong = await executeTool(
      "apply_patch",
      { edits: [{ path: "dirA/item.txt", old_string: "from-b", new_string: "FROM-B" }], dry_run: true, rev: "HEAD" },
      context,
    );
    assert.equal(editsRevBWrong.isError, true);

    // Additional workspace root in a separate git repository uses that repository's HEAD
    const secondRoot = tempDir("apply-patch-dry-run-git-second");
    try {
      const git2 = (args) =>
        execFileSync("git", args, {
          cwd: secondRoot,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
      git2(["init"]);
      git2(["config", "user.email", "test@example.com"]);
      git2(["config", "user.name", "Test User"]);
      git2(["config", "commit.gpgsign", "false"]);
      writeFile(secondRoot, "other.txt", "second-head\n");
      git2(["add", "other.txt"]);
      git2(["commit", "-m", "second initial"]);
      writeFile(secondRoot, "other.txt", "second-dirty\n");

      const multiContext = {
        workspace: new Workspace(root, [secondRoot]),
        config: { shellTimeoutMs: 5000, webSearchUrl: "" },
        signal: new AbortController().signal,
      };
      const otherPath = path.join(secondRoot, "other.txt");
      const multiEditsOk = await executeTool(
        "apply_patch",
        { edits: [{ path: otherPath, old_string: "second-head", new_string: "SECOND-HEAD" }], dry_run: true, rev: "HEAD" },
        multiContext,
      );
      assert.equal(multiEditsOk.isError, false, multiEditsOk.output);
      assert.equal(readFile(secondRoot, "other.txt"), "second-dirty\n");
    } finally {
      removeDir(secondRoot);
    }
  } finally {
    removeDir(root);
  }
});

test("apply_patch dry_run runs as read-only in the agent loop without permission prompts and works in plan mode", async () => {
  const root = tempDir("apply-patch-dry-run-agent");
  const dataDir = tempDir("apply-patch-dry-run-data");
  try {
    writeFile(root, "file.txt", "before\n");
    const patch = ["--- a/file.txt", "+++ b/file.txt", "@@ -1 +1 @@", "-before", "+after", ""].join("\n");
    const badPatch = ["--- a/file.txt", "+++ b/file.txt", "@@ -1 +1 @@", "-wrong", "+after", ""].join("\n");

    const store = new SessionStore(dataDir);
    const core = new HarnessCore({
      baseUrl: "http://127.0.0.1:1",
      apiKey: "test",
      model: "fake-model",
      reasoningEffort: "off",
      compactionModel: [],
      compactionModels: {},
      modelRoles: {},
      compactionEffort: "inherit",
      modelEfforts: {},
      autoCompact: false,
      precomputeCompaction: false,
      maxSteps: 4,
      requestTimeoutMs: 5000,
      shellTimeoutMs: 5000,
      dataDir,
      trustedExtensionDirs: [],
      fullAccess: false,
      debug: false,
    }, store);

    const session = await core.newSession(root, [], undefined, { fullAccess: false, persist: false });
    session.planMode = true;
    const planToolDefs = core.rt.context.sessionTools(session);
    const planApplyPatch = planToolDefs.find((tool) => tool.function.name === "apply_patch");
    assert.ok(planApplyPatch, "apply_patch should be offered to the model in plan mode for dry-run checks");
    assert.match(planApplyPatch.function.description, /dry_run: true/);
    assert.equal(
      toolBatchInfo(session, { id: "c1", name: "apply_patch", arguments: JSON.stringify({ patch, dry_run: true }) }).kind,
      "read",
    );
    assert.equal(
      toolBatchInfo(session, { id: "c2", name: "apply_patch", arguments: JSON.stringify({ patch }) }).kind,
      "edit",
    );

    const events = [];
    let permissionCalls = 0;
    const host = {
      emit: async (event) => {
        events.push(event);
      },
      requestPermission: async () => {
        permissionCalls += 1;
        return "deny";
      },
    };

    const signal = new AbortController().signal;
    // Dry-run succeeds in plan mode without requesting permission
    const okOut = await core.rt.toolRunner.runToolCall(
      session,
      { id: "call_ok", name: "apply_patch", arguments: JSON.stringify({ patch, dry_run: true }) },
      host,
      signal,
      [],
      [],
    );
    assert.match(okOut, /Dry run passed/);
    assert.equal(permissionCalls, 0);
    assert.equal(readFile(root, "file.txt"), "before\n");

    // Normal apply_patch is still blocked in plan mode
    const blockedOut = await core.rt.toolRunner.runToolCall(
      session,
      { id: "call_blocked", name: "apply_patch", arguments: JSON.stringify({ patch }) },
      host,
      signal,
      [],
      [],
    );
    assert.match(blockedOut, /Plan mode is read only/);
    assert.equal(permissionCalls, 0);

    // Mismatched dry-run emits normal dry-run tool_call title and fails cleanly without permission prompt
    const failOut = await core.rt.toolRunner.runToolCall(
      session,
      { id: "call_fail", name: "apply_patch", arguments: JSON.stringify({ patch: badPatch, dry_run: true }) },
      host,
      signal,
      [],
      [],
    );
    assert.match(failOut, /does not match/);
    assert.equal(permissionCalls, 0);
    const failCallEvent = events.find((e) => e.type === "tool_call" && e.toolCallId === "call_fail");
    assert.ok(failCallEvent);
    assert.match(failCallEvent.title, /Dry-run patch/);
    assert.equal(failCallEvent.kind, "read");
  } finally {
    removeDir(root);
    removeDir(dataDir);
  }
});

test("read-only files on Windows fail immediately with a read-only error instead of retrying as locked", async () => {
  const root = tempDir("readonly-win");
  const roPath = path.join(root, "locked-readonly.txt");
  const tmpPath = path.join(root, "locked-readonly.tmp");
  try {
    fs.writeFileSync(roPath, "original\n", "utf8");
    fs.writeFileSync(tmpPath, "updated\n", "utf8");
    fs.chmodSync(roPath, 0o444);

    // Cross-platform unit verification of renameWithWindowsRetry on a read-only target.
    let attempts = 0;
    const started = performance.now();
    await assert.rejects(
      () =>
        renameWithWindowsRetry(tmpPath, roPath, {
          platform: "win32",
          retryDelaysMs: [500, 500],
          renameFn: async () => {
            attempts += 1;
            const err = new Error("operation not permitted");
            err.code = "EPERM";
            throw err;
          },
        }),
      (error) => {
        const msg = error instanceof Error ? error.message : String(error);
        assert.match(msg, /read-only/i);
        assert.doesNotMatch(msg, /another process .* open or memory-mapped/i);
        return true;
      },
    );
    assert.equal(attempts, 1, "read-only file must fail on first attempt without retrying");
    assert.ok(performance.now() - started < 250, "read-only failure must not sleep through retry delays");

    // Transient lock errors from verifyUnchanged still retry, while verification EACCES on a
    // read-only file is NOT misreported as a read-only rename failure.
    let verifyBusyCalls = 0;
    let renamedAfterBusy = false;
    await renameWithWindowsRetry(tmpPath, roPath, {
      platform: "win32",
      retryDelaysMs: [1, 1],
      verifyBeforeFirstAttempt: true,
      verifyUnchanged: async () => {
        verifyBusyCalls += 1;
        if (verifyBusyCalls === 1) {
          const err = new Error("resource busy");
          err.code = "EBUSY";
          throw err;
        }
      },
      renameFn: async () => {
        renamedAfterBusy = true;
      },
    });
    assert.equal(verifyBusyCalls, 2);
    assert.equal(renamedAfterBusy, true);

    await assert.rejects(
      () =>
        renameWithWindowsRetry(tmpPath, roPath, {
          platform: "win32",
          retryDelaysMs: [1],
          verifyBeforeFirstAttempt: true,
          verifyUnchanged: async () => {
            const err = new Error("permission denied during verification");
            err.code = "EACCES";
            throw err;
          },
          renameFn: async () => {
            assert.fail("renameFn must not run when verification fails");
          },
        }),
      (error) => {
        const msg = error instanceof Error ? error.message : String(error);
        assert.doesNotMatch(msg, /read-only/i);
        assert.match(msg, /permission denied during verification/i);
        return true;
      },
    );

    if (process.platform === "win32") {
      const ctx = contextFor(root);
      const workspace = ctx.workspace;

      fs.writeFileSync(path.join(root, "source.txt"), "replacement\n", "utf8");
      for (const [toolName, args] of [
        ["write_file", { path: "locked-readonly.txt", content: "new content\n" }],
        ["edit_file", { path: "locked-readonly.txt", old_string: "original", new_string: "changed" }],
        ["edit_batch", { edits: [{ path: "locked-readonly.txt", old_string: "original", new_string: "changed" }] }],
        ["apply_patch", { patch: "--- a/locked-readonly.txt\n+++ b/locked-readonly.txt\n@@ -1 +1 @@\n-original\n+patched\n" }],
        ["copy_file", { source: "source.txt", destination: "locked-readonly.txt", overwrite: true }],
      ]) {
        const opStart = performance.now();
        const res = await executeTool(toolName, args, ctx);
        const elapsed = performance.now() - opStart;
        assert.equal(res.isError, true, `${toolName} should fail on read-only file`);
        assert.match(res.output, /read-only/i, `${toolName} should report read-only: ${res.output}`);
        assert.doesNotMatch(res.output, /another process .* open or memory-mapped/i);
        assert.ok(elapsed < 400, `${toolName} should fail immediately instead of retrying, took ${Math.round(elapsed)}ms`);
      }
      assert.equal(fs.readFileSync(roPath, "utf8"), "original\n");
      assert.deepEqual(
        fs.readdirSync(root).filter((name) => name.includes(".locked-readonly.txt.") && (name.endsWith(".tmp") || name.endsWith(".bak"))),
        [],
      );
    }
  } finally {
    try { fs.chmodSync(roPath, 0o666); } catch {}
    removeDir(root);
  }
});

test("write, edit, batch edit, patch, and read tools consistently reject Windows alternate data streams", async () => {
  assert.equal(hasWindowsAlternateDataStream("C:\\work\\note.txt", "win32"), false);
  assert.equal(hasWindowsAlternateDataStream("\\\\?\\C:\\work\\note.txt", "win32"), false);
  assert.equal(hasWindowsAlternateDataStream("\\\\server\\share\\note.txt", "win32"), false);
  assert.equal(hasWindowsAlternateDataStream("C:\\work\\note.txt:hidden", "win32"), true);
  assert.equal(hasWindowsAlternateDataStream("C:\\work\\note.txt:$DATA", "win32"), true);
  assert.equal(hasWindowsAlternateDataStream("\\\\?\\C:\\work\\note.txt:secret", "win32"), true);
  assert.equal(hasWindowsAlternateDataStream("\\\\server\\share\\note.txt:secret", "win32"), true);
  assert.equal(hasWindowsAlternateDataStream("/tmp/a:b.txt", "linux"), false);

  if (process.platform === "win32") {
    const root = tempDir("ads-reject");
    try {
      fs.writeFileSync(path.join(root, "note.txt"), "hello\n", "utf8");
      const ctx = contextFor(root);
      const workspace = ctx.workspace;

      assert.throws(() => describeToolCall("write_file", { path: "note.txt:hidden", content: "secret" }, workspace), /Alternate data streams/i);
      assert.throws(() => describeToolCall("edit_file", { path: "note.txt:hidden", old_string: "a", new_string: "b" }, workspace), /Alternate data streams/i);
      assert.throws(() => describeToolCall("read_file", { path: "note.txt:hidden" }, workspace), /Alternate data streams/i);

      for (const [toolName, args] of [
        ["write_file", { path: "note.txt:hidden", content: "secret" }],
        ["write_file", { path: "note.txt:$DATA", content: "secret" }],
        ["edit_file", { path: "note.txt:hidden", old_string: "hello", new_string: "world" }],
        ["edit_batch", { edits: [{ path: "note.txt:hidden", old_string: "hello", new_string: "world" }] }],
        ["apply_patch", { patch: "--- /dev/null\n+++ b/note.txt:hidden\n@@ -0,0 +1 @@\n+secret\n" }],
        ["apply_patch", { patch: "--- a/note.txt:hidden\n+++ b/note.txt:hidden\n@@ -1 +1 @@\n-hello\n+secret\n" }],
        ["read_file", { path: "note.txt:hidden" }],
      ]) {
        const res = await executeTool(toolName, args, ctx);
        assert.equal(res.isError, true, `${toolName} must reject Windows alternate data streams`);
        assert.match(res.output, /Alternate data streams/i, `${toolName}: ${res.output}`);
      }
      assert.equal(fs.existsSync(path.join(root, "note.txt:hidden")), false);
      assert.equal(fs.readFileSync(path.join(root, "note.txt"), "utf8"), "hello\n");
    } finally {
      removeDir(root);
    }
  }
});

test("write_file overwriting a file above the snapshot size limit does not open it for reading", async () => {
  const root = tempDir("write-large-unreadable");
  const targetPath = path.join(root, "large.bin");
  const origStat = fs.promises.stat;
  const origOpen = fs.promises.open;
  try {
    fs.writeFileSync(targetPath, "placeholder", "utf8");
    const realStat = fs.statSync(targetPath);
    const fakeLargeStat = Object.assign(Object.create(Object.getPrototypeOf(realStat)), realStat, {
      size: 20_000_001,
    });
    fs.promises.stat = async (p, ...rest) => {
      if (path.resolve(String(p)) === path.resolve(targetPath)) return fakeLargeStat;
      return origStat.call(fs.promises, p, ...rest);
    };
    fs.promises.open = async (p, ...rest) => {
      if (path.resolve(String(p)) === path.resolve(targetPath)) {
        const err = new Error("permission denied");
        err.code = "EACCES";
        throw err;
      }
      return origOpen.call(fs.promises, p, ...rest);
    };

    const res = await executeTool("write_file", { path: "large.bin", content: "replaced\n" }, contextFor(root));
    assert.equal(res.isError, false, res.output);
    assert.equal(fs.readFileSync(targetPath, "utf8"), "replaced\n");
  } finally {
    fs.promises.stat = origStat;
    fs.promises.open = origOpen;
    removeDir(root);
  }
});

test("commitPendingWrites rejects a concurrently grown file before reading it into memory and preserves Windows rollback metadata", async () => {
  const root = tempDir("commit-rollback-meta");
  const grownPath = path.join(root, "grown.txt");
  const origOpen = fs.promises.open;
  try {
    fs.writeFileSync(grownPath, "small\n", "utf8");
    const realStat = fs.statSync(grownPath);
    const hugeStat = Object.assign(Object.create(Object.getPrototypeOf(realStat)), realStat, {
      size: 1024 * 1024 * 1024,
    });
    let readFileCalled = false;
    fs.promises.open = async (p, ...rest) => {
      if (path.resolve(String(p)) === path.resolve(grownPath)) {
        return {
          stat: async () => hugeStat,
          readFile: async () => {
            readFileCalled = true;
            return Buffer.alloc(0);
          },
          close: async () => {},
        };
      }
      return origOpen.call(fs.promises, p, ...rest);
    };

    await assert.rejects(
      () =>
        commitPendingWrites([
          {
            filePath: grownPath,
            original: "small\n",
            existed: true,
            text: "edited\n",
            deleted: false,
            replacements: 1,
          },
        ]),
      /modified by another process/i,
    );
    assert.equal(readFileCalled, false, "backup staging must reject size mismatch before calling readFile()");

    // Also verify bounded read when the file grows after handle.stat() matches expected length.
    const racingPayload = Buffer.alloc(128 * 1024, 0x61);
    let totalBytesRead = 0;
    const matchingStat = Object.assign(Object.create(Object.getPrototypeOf(realStat)), realStat, {
      size: 5,
    });
    fs.promises.open = async (p, ...rest) => {
      if (path.resolve(String(p)) === path.resolve(grownPath)) {
        return {
          stat: async () => matchingStat,
          read: async (buffer, offset, length, position) => {
            const pos = position ?? 0;
            const toCopy = Math.min(length, Math.max(0, racingPayload.length - pos));
            racingPayload.copy(buffer, offset, pos, pos + toCopy);
            totalBytesRead += toCopy;
            return { bytesRead: toCopy, buffer };
          },
          readFile: async () => {
            assert.fail("verification must use bounded reads instead of unbounded readFile()");
          },
          close: async () => {},
        };
      }
      return origOpen.call(fs.promises, p, ...rest);
    };

    await assert.rejects(
      () =>
        commitPendingWrites([
          {
            filePath: grownPath,
            original: "small",
            existed: true,
            text: "edited",
            deleted: false,
            replacements: 1,
          },
        ]),
      /modified by another process/i,
    );
    assert.ok(totalBytesRead <= 6, `expected bounded read of at most 6 bytes, read ${totalBytesRead}`);
  } finally {
    fs.promises.open = origOpen;
  }

  if (process.platform === "win32") {
    const firstPath = path.join(root, "first.txt");
    const secondPath = path.join(root, "second.txt");
    try {
      fs.writeFileSync(firstPath, "keep-me\n", "utf8");
      fs.writeFileSync(`${firstPath}:meta`, "ntfs-metadata", "utf8");
      fs.chmodSync(firstPath, 0o444);
      fs.writeFileSync(secondPath, "blocked\n", "utf8");
      fs.chmodSync(secondPath, 0o444);

      const patch = [
        "--- a/first.txt",
        "+++ /dev/null",
        "@@ -1 +0,0 @@",
        "-keep-me",
        "--- a/second.txt",
        "+++ b/second.txt",
        "@@ -1 +1 @@",
        "-blocked",
        "+changed",
        "",
      ].join("\n");
      const res = await executeTool("apply_patch", { patch }, contextFor(root));
      assert.equal(res.isError, true);
      assert.match(res.output, /read-only/i);
      assert.equal(fs.readFileSync(firstPath, "utf8"), "keep-me\n");
      assert.equal(fs.statSync(firstPath).mode & 0o222, 0, "rolled-back file must stay read-only");
      assert.equal(fs.readFileSync(`${firstPath}:meta`, "utf8"), "ntfs-metadata");
    } finally {
      try { fs.chmodSync(firstPath, 0o666); } catch {}
      try { fs.chmodSync(secondPath, 0o666); } catch {}
    }
  }
  removeDir(root);
});

test("cancelled or conflicted write, copy, move, and batch edits do not leave empty directories behind", async () => {
  const root = tempDir("no-empty-dirs");
  try {
    const existingDir = path.join(root, "existing");
    fs.mkdirSync(existingDir, { recursive: true });
    fs.writeFileSync(path.join(root, "src.txt"), "payload\n", "utf8");

    // 1. Aborted write_file and writeTextFileAtomic into nested new folders leave no empty folders.
    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(
      () =>
        executeTool(
          "write_file",
          { path: "a/b/c/new.txt", content: "hello\n" },
          { ...contextFor(root), signal: aborted.signal },
        ),
      /Aborted/i,
    );
    assert.equal(fs.existsSync(path.join(root, "a")), false);

    await assert.rejects(
      () => writeTextFileAtomic(path.join(root, "a2/b2/new.txt"), "hello\n", false, aborted.signal, null),
      /Aborted/i,
    );
    assert.equal(fs.existsSync(path.join(root, "a2")), false);

    // 2. write_file that fails after creating a subfolder cleans up only the newly created subfolder.
    const origRename = fs.promises.rename;
    fs.promises.rename = async () => {
      const err = new Error("simulated rename failure");
      err.code = "EIO";
      throw err;
    };
    try {
      const failedWrite = await executeTool(
        "write_file",
        { path: "existing/new-sub/nested/file.txt", content: "hello\n" },
        contextFor(root),
      );
      assert.equal(failedWrite.isError, true);
      assert.equal(fs.existsSync(existingDir), true, "pre-existing parent directory must remain");
      assert.equal(fs.existsSync(path.join(existingDir, "new-sub")), false, "newly created subfolders must be cleaned up");
    } finally {
      fs.promises.rename = origRename;
    }

    // 3. copy_file and move_file failing during publish clean up newly created destination folders.
    const origLink = fs.promises.link;
    fs.promises.link = async () => {
      const err = new Error("simulated link failure");
      err.code = "EIO";
      throw err;
    };
    try {
      const failedCopy = await executeTool(
        "copy_file",
        { source: "src.txt", destination: "copy-dir/sub/dest.txt" },
        contextFor(root),
      );
      assert.equal(failedCopy.isError, true);
      assert.equal(fs.existsSync(path.join(root, "copy-dir")), false);

      const failedMove = await executeTool(
        "move_file",
        { source: "src.txt", destination: "move-dir/sub/dest.txt" },
        contextFor(root),
      );
      assert.equal(failedMove.isError, true);
      assert.equal(fs.existsSync(path.join(root, "move-dir")), false);
      assert.equal(fs.readFileSync(path.join(root, "src.txt"), "utf8"), "payload\n");
    } finally {
      fs.promises.link = origLink;
    }

    // 4. Batch commit failing on a second file (conflict before staging, and failure during commit) cleans up new folders.
    const conflictTarget = path.join(root, "conflict.txt");
    fs.writeFileSync(conflictTarget, "actual-on-disk\n", "utf8");
    await assert.rejects(
      () =>
        commitPendingWrites([
          {
            filePath: path.join(root, "batch-pre/nested/one.txt"),
            original: "",
            existed: false,
            text: "one\n",
            deleted: false,
            replacements: 1,
          },
          {
            filePath: conflictTarget,
            original: "stale-preview\n",
            existed: true,
            text: "two\n",
            deleted: false,
            replacements: 1,
          },
        ]),
      /modified by another process/i,
    );
    assert.equal(fs.existsSync(path.join(root, "batch-pre")), false);

    // Trigger failure on second commit after first new file was created in a new folder.
    let renameCount = 0;
    const origRename2 = fs.promises.rename;
    fs.promises.rename = async (from, to) => {
      renameCount += 1;
      if (renameCount === 2) {
        const err = new Error("simulated second-file commit failure");
        err.code = "EIO";
        throw err;
      }
      return origRename2.call(fs.promises, from, to);
    };
    try {
      await assert.rejects(
        () =>
          commitPendingWrites([
            {
              filePath: path.join(root, "batch-rollback/deep/one.txt"),
              original: "",
              existed: false,
              text: "one\n",
              deleted: false,
              replacements: 1,
            },
            {
              filePath: conflictTarget,
              original: "actual-on-disk\n",
              existed: true,
              text: "two\n",
              deleted: false,
              replacements: 1,
            },
          ]),
        /simulated second-file commit failure/i,
      );
      assert.equal(fs.existsSync(path.join(root, "batch-rollback")), false);
      assert.equal(fs.readFileSync(conflictTarget, "utf8"), "actual-on-disk\n");
    } finally {
      fs.promises.rename = origRename2;
    }
  } finally {
    removeDir(root);
  }
});

test("failed batch rollback does not fall back to non-atomic in-place overwrite and preserves backup", async () => {
  const root = tempDir("no-nonatomic-rollback");
  const fileA = path.join(root, "a.txt");
  const fileB = path.join(root, "b.txt");
  const origRename = fs.promises.rename;
  const origCopyFile = fs.promises.copyFile;
  try {
    fs.writeFileSync(fileA, "original-a\n", "utf8");
    fs.writeFileSync(fileB, "original-b\n", "utf8");

    let renameCalls = 0;
    const copyFileTargets = [];
    fs.promises.copyFile = async (src, dst, ...rest) => {
      copyFileTargets.push(path.resolve(String(dst)));
      return origCopyFile.call(fs.promises, src, dst, ...rest);
    };
    fs.promises.rename = async (from, to) => {
      renameCalls += 1;
      // 1st rename commits fileA; 2nd rename fails committing fileB; 3rd rename fails rolling back fileA.
      if (renameCalls >= 2) {
        const err = new Error(`simulated rename failure #${renameCalls}`);
        err.code = "EIO";
        throw err;
      }
      return origRename.call(fs.promises, from, to);
    };

    let caught;
    try {
      await commitPendingWrites([
        {
          filePath: fileA,
          original: "original-a\n",
          existed: true,
          text: "new-a\n",
          deleted: false,
          replacements: 1,
        },
        {
          filePath: fileB,
          original: "original-b\n",
          existed: true,
          text: "new-b\n",
          deleted: false,
          replacements: 1,
        },
      ]);
      assert.fail("commitPendingWrites must fail when second file and rollback rename fail");
    } catch (error) {
      caught = error;
    }

    assert.ok(caught instanceof PartialRollbackError, `expected PartialRollbackError, got ${caught}`);
    assert.match(caught.message, /rollback failed; backup preserved at/i);
    assert.equal(
      copyFileTargets.includes(path.resolve(fileA)),
      false,
      "rollback must never overwrite fileA in place with copyFile",
    );
    assert.equal(fs.readFileSync(fileA, "utf8"), "new-a\n", "fileA remains intact instead of being overwritten non-atomically");
    const backups = fs.readdirSync(root).filter((name) => name.includes(".a.txt.") && name.endsWith(".bak"));
    assert.equal(backups.length, 1, "original backup must be preserved on disk");
    assert.equal(fs.readFileSync(path.join(root, backups[0]), "utf8"), "original-a\n");
  } finally {
    fs.promises.rename = origRename;
    fs.promises.copyFile = origCopyFile;
    removeDir(root);
  }
});

test("empty-directory cleanup checks directory identity, retries transient EBUSY, and writeTextFileAtomic retries verification EBUSY", async () => {
  const root = tempDir("dir-identity-retry");
  const origRmdir = fs.promises.rmdir;
  const origLstat = fs.promises.lstat;
  const origOpen = fs.promises.open;
  try {
    // 1. Directory replaced by another operation is preserved by removeEmptyDirectories.
    const replacedParent = path.join(root, "replaced");
    const replacedLeaf = path.join(replacedParent, "leaf");
    const trackedReplaced = await createDirectoriesTracking(replacedLeaf);
    const movedAside = path.join(root, "moved-aside");
    fs.renameSync(replacedLeaf, movedAside);
    fs.mkdirSync(replacedLeaf);
    await removeEmptyDirectories(trackedReplaced);
    assert.equal(fs.existsSync(replacedLeaf), true, "replacement directory with different identity must not be deleted");
    assert.equal(fs.existsSync(replacedParent), true);
    fs.rmdirSync(replacedLeaf);
    fs.rmdirSync(replacedParent);
    fs.rmdirSync(movedAside);

    // 2. Transient EBUSY on lstat right after mkdir and on rmdir are retried so the empty tree is still cleaned up.
    const retryParent = path.join(root, "retry-parent");
    const retryLeaf = path.join(retryParent, "retry-leaf");
    let lstatBusyOnce = false;
    fs.promises.lstat = async (p, ...rest) => {
      if (!lstatBusyOnce && path.resolve(String(p)) === path.resolve(retryLeaf)) {
        lstatBusyOnce = true;
        const err = new Error("lstat busy");
        err.code = "EBUSY";
        throw err;
      }
      return origLstat.call(fs.promises, p, ...rest);
    };
    const trackedRetry = await createDirectoriesTracking(retryLeaf);
    fs.promises.lstat = origLstat;
    assert.equal(lstatBusyOnce, true);

    let busyOnce = false;
    fs.promises.rmdir = async (p) => {
      if (!busyOnce && path.resolve(String(p)) === path.resolve(retryLeaf)) {
        busyOnce = true;
        const err = new Error("directory busy");
        err.code = "EBUSY";
        throw err;
      }
      return origRmdir.call(fs.promises, p);
    };
    await removeEmptyDirectories(trackedRetry);
    fs.promises.rmdir = origRmdir;
    assert.equal(busyOnce, true);
    assert.equal(fs.existsSync(retryParent), false, "transient EBUSY must be retried so empty tree is cleaned up");

    // 2b. Transient EBUSY on copy_file staging directory cleanup retries and removes the destination parent too.
    fs.writeFileSync(path.join(root, "copy-src.txt"), "data\n", "utf8");
    const origLink = fs.promises.link;
    let stagingBusyOnce = false;
    fs.promises.link = async () => {
      const err = new Error("link failed");
      err.code = "EIO";
      throw err;
    };
    fs.promises.rmdir = async (p) => {
      if (!stagingBusyOnce && path.basename(String(p)).startsWith(".pocket-harness-")) {
        stagingBusyOnce = true;
        const err = new Error("staging dir busy");
        err.code = "EBUSY";
        throw err;
      }
      return origRmdir.call(fs.promises, p);
    };
    try {
      const failedCopy = await executeTool(
        "copy_file",
        { source: "copy-src.txt", destination: "copy-retry-dir/sub/out.txt" },
        contextFor(root),
      );
      assert.equal(failedCopy.isError, true);
      assert.equal(stagingBusyOnce, true);
      assert.equal(fs.existsSync(path.join(root, "copy-retry-dir")), false);
    } finally {
      fs.promises.link = origLink;
      fs.promises.rmdir = origRmdir;
    }

    // 2c. Transient EBUSY on single-write temp unlink still retries so the newly created parent dir is cleaned up.
    const origRename3 = fs.promises.rename;
    const origUnlink = fs.promises.unlink;
    let unlinkBusyOnce = false;
    fs.promises.rename = async () => {
      const err = new Error("rename failed");
      err.code = "EIO";
      throw err;
    };
    fs.promises.unlink = async (p) => {
      if (!unlinkBusyOnce && String(p).endsWith(".tmp")) {
        unlinkBusyOnce = true;
        const err = new Error("temp unlink busy");
        err.code = "EBUSY";
        throw err;
      }
      return origUnlink.call(fs.promises, p);
    };
    try {
      await assert.rejects(
        () => writeTextFileAtomic(path.join(root, "unlink-retry-dir/sub/out.txt"), "data\n", false, undefined, null),
        /rename failed/i,
      );
      assert.equal(unlinkBusyOnce, true);
      assert.equal(fs.existsSync(path.join(root, "unlink-retry-dir")), false);
    } finally {
      fs.promises.rename = origRename3;
      fs.promises.unlink = origUnlink;
    }

    // 3. writeTextFileAtomic on an existing file retries transient EBUSY during verification on Windows.
    if (process.platform === "win32") {
      const target = path.join(root, "retry-verify.txt");
      fs.writeFileSync(target, "before\n", "utf8");
      let openAttempts = 0;
      fs.promises.open = async (p, ...rest) => {
        if (path.resolve(String(p)) === path.resolve(target)) {
          openAttempts += 1;
          if (openAttempts === 1) {
            const err = new Error("resource busy");
            err.code = "EBUSY";
            throw err;
          }
        }
        return origOpen.call(fs.promises, p, ...rest);
      };
      await writeTextFileAtomic(target, "after\n", true, undefined, "before\n");
      assert.equal(openAttempts >= 2, true, "verification must retry transient EBUSY on Windows");
      assert.equal(fs.readFileSync(target, "utf8"), "after\n");
    }
  } finally {
    fs.promises.rmdir = origRmdir;
    fs.promises.lstat = origLstat;
    fs.promises.open = origOpen;
    removeDir(root);
  }
});
