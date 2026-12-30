import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { buildSystemPrompt } from "../dist/prompt.js";
import { isWindowsPythonStoreRedirector } from "../dist/shell.js";
import {
  TOOL_DEFINITIONS,
  ToolInputError,
  describeToolCall,
  detectScriptRuntime,
  detectShell,
  executeTool,
  listAvailableScriptLanguages,
  truncateMiddle,
} from "../dist/tools.js";
import { Workspace, WorkspaceError } from "../dist/workspace.js";

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pocket-harness-${name}-`));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function makeConfig(dataDir, overrides = {}) {
  return {
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "",
    model: "test-model",
    reasoningEffort: undefined,
    maxSteps: 8,
    maxTokens: undefined,
    temperature: undefined,
    requestTimeoutMs: 5000,
    shellTimeoutMs: 5000,
    dataDir,
    debug: false,
    ...overrides,
  };
}

function contextFor(workspace, config, signal = new AbortController().signal) {
  return { workspace, config, signal };
}

test("file operations preserve binary data and require explicit overwrite", async (t) => {
  const root = tempDir("file-operations");
  t.after(() => removeDir(root));
  const context = contextFor(new Workspace(root), makeConfig(root));
  const run = (name, args) => executeTool(name, args, context);
  const source = "data [with spaces].bin";
  const destination = "nested/copy.bin";
  const bytes = Buffer.from([0, 13, 10, 255]);
  fs.writeFileSync(path.join(root, source), bytes);

  assert.equal((await run("copy_file", { source, destination })).isError, false);
  assert.deepEqual(fs.readFileSync(path.join(root, destination)), bytes);
  fs.writeFileSync(path.join(root, destination), "keep");
  for (const name of ["copy_file", "move_file"]) {
    assert.match((await run(name, { source, destination })).output, /already exists/);
    assert.equal(fs.readFileSync(path.join(root, destination), "utf8"), "keep");
    assert.deepEqual(fs.readFileSync(path.join(root, source)), bytes);
  }
  assert.equal((await run("move_file", { source, destination, overwrite: true })).isError, false);
  assert.equal(fs.existsSync(path.join(root, source)), false);
  assert.deepEqual(fs.readFileSync(path.join(root, destination)), bytes);

  assert.equal((await run("move_file", { source: destination, destination: source })).isError, false);
  assert.equal(fs.existsSync(path.join(root, destination)), false);
  assert.equal((await run("delete_file", { path: source })).isError, false);
  assert.match((await run("delete_file", { path: source })).output, /does not exist/);
  assert.equal((await run("delete_file", { path: "nested" })).isError, false);
  assert.equal(fs.existsSync(path.join(root, "nested")), false);
});

test("file operations reject unsafe paths and refuse incomplete or unconfirmed glob deletion", async (t) => {
  const root = tempDir("delete-guards");
  const outside = tempDir("delete-outside");
  t.after(() => { removeDir(root); removeDir(outside); });
  const context = contextFor(new Workspace(root), makeConfig(root));
  const run = (name, args) => executeTool(name, args, context);
  const outsideFile = path.join(outside, "keep.txt");
  fs.writeFileSync(outsideFile, "safe");
  fs.writeFileSync(path.join(root, "keep.txt"), "safe");
  assert.match((await run("delete_file", { path: outsideFile })).output, /outside the workspace/);
  assert.match((await run("move_file", { source: outsideFile, destination: "copy.txt" })).output, /outside the workspace/);
  assert.match((await run("copy_file", { source: "keep.txt", destination: outsideFile, overwrite: true })).output, /outside the workspace/);
  assert.match((await run("copy_file", { source: "keep.txt", destination: "./keep.txt", overwrite: true })).output, /same file/);
  assert.match((await run("delete_file", { path: "keep.txt", pattern: "*.txt" })).output, /exactly one/);
  assert.match((await run("delete_file", { path: "keep.txt", include_ignored: true })).output, /requires "pattern"/);
  assert.match((await run("delete_file", { pattern: "*.txt", include_ignored: "true" })).output, /must be a boolean/);
  for (const pattern of ["", "../*.txt", "nested\\..\\*.txt"]) {
    assert.match((await run("delete_file", { pattern })).output, /workspace-relative/);
  }
  const preview = await run("delete_file", { pattern: "*.txt" });
  assert.match(preview.output, /Nothing deleted.*preview_id/);
  assert.match((await run("delete_file", { pattern: "*.txt", preview_id: preview.rawOutput.preview_id })).output, /requires an interactive client/);
  assert.equal((await run("delete_file", { pattern: "*.missing" })).isError, false);
  for (let index = 0; index < 101; index++) fs.writeFileSync(path.join(root, `file-${index}.tmp`), "");
  assert.match((await run("delete_file", { pattern: "*.tmp" })).output, /complete delete list/);
  assert.equal(fs.readdirSync(root).length, 102);
  assert.equal(fs.readFileSync(outsideFile, "utf8"), "safe");
});

test("literal folder deletion removes nested contents without following links", async (t) => {
  const root = tempDir("delete-recursive");
  const outside = tempDir("delete-link-target");
  t.after(() => { removeDir(root); removeDir(outside); });
  const context = contextFor(new Workspace(root), makeConfig(root));
  const target = path.join(root, "scratch [1]");
  const foreignFile = path.join(outside, "keep.txt");
  fs.mkdirSync(path.join(target, "nested", "empty"), { recursive: true });
  fs.writeFileSync(path.join(target, "nested", "delete.txt"), "scratch");
  fs.writeFileSync(foreignFile, "safe");
  const linkType = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(outside, path.join(target, "linked"), linkType);
  const localLink = path.join(target, "local-link");
  fs.symlinkSync(path.join(target, "nested"), localLink, linkType);

  const rejected = await executeTool("delete_file", { path: localLink }, context);
  assert.equal(rejected.isError, true);
  assert.match(rejected.output, /Symbolic links are unsupported/);
  assert.equal(fs.lstatSync(localLink).isSymbolicLink(), true);

  const result = await executeTool("delete_file", { path: "scratch [1]" }, context);
  assert.equal(result.isError, false, result.output);
  assert.match(result.output, /Deleted 1 folder/);
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.readFileSync(foreignFile, "utf8"), "safe");
});

test("folder deletion preserves new entries when it cannot finish", async (t) => {
  const root = tempDir("delete-new-child");
  t.after(() => removeDir(root));
  const context = contextFor(new Workspace(root), makeConfig(root));
  const folder = path.join(root, "scratch");
  const original = path.join(folder, "original.txt");
  const late = path.join(folder, "late.txt");
  fs.mkdirSync(folder);
  fs.writeFileSync(original, "scratch");
  const unlink = fs.promises.unlink;
  t.mock.method(fs.promises, "unlink", async (file) => {
    await unlink(file);
    if (path.relative(file, original) === "") fs.writeFileSync(late, "new content");
  });

  const result = await executeTool("delete_file", { path: "scratch" }, context);
  assert.equal(result.isError, true);
  assert.match(result.output, /Deleted 1 item.*before stopping.*ENOTEMPTY/);
  assert.equal(fs.existsSync(original), false);
  assert.equal(fs.readFileSync(late, "utf8"), "new content");
});

test("narrow delete glob skips unrelated unreadable directories and honors parent ignores", async (t) => {
  const root = tempDir("delete-prefix");
  t.after(() => removeDir(root));
  const context = contextFor(new Workspace(root), makeConfig(root));
  const scratch = path.join(root, "scratch");
  const unrelated = path.join(root, "unrelated");
  fs.mkdirSync(scratch);
  fs.mkdirSync(unrelated);
  fs.writeFileSync(path.join(scratch, "match.tmp"), "");
  fs.writeFileSync(path.join(scratch, "ignore.tmp"), "");
  fs.writeFileSync(path.join(root, ".gitignore"), "scratch/ignore.tmp\n");
  const readdir = fs.promises.readdir;
  const probe = t.mock.method(fs.promises, "readdir", async (directory, ...args) => {
    if (path.relative(unrelated, directory) === "") throw Object.assign(new Error("Unreadable"), { code: "EACCES" });
    return readdir(directory, ...args);
  });

  const result = await executeTool("delete_file", { pattern: "scratch/*.tmp" }, context);
  assert.match(result.output, /Nothing deleted.*preview_id/);
  assert.equal(probe.mock.calls.some((call) => path.relative(unrelated, call.arguments[0]) === ""), false);
  const ignored = await executeTool("delete_file", { pattern: "scratch/ignore*.tmp" }, context);
  assert.equal(ignored.isError, false);
  assert.match(ignored.output, /No files or folders matched/);
  const broad = await executeTool("delete_file", { pattern: "**/*.tmp" }, context);
  assert.match(broad.output, /directories or ignore rules could not be read/);
});

test("file operations fall back to exclusive copies when hard links are unsupported", async (t) => {
  const root = tempDir("file-operations-no-links");
  t.after(() => removeDir(root));
  const context = contextFor(new Workspace(root), makeConfig(root));
  const source = path.join(root, "source.bin");
  const data = Buffer.from([0, 10, 255]);
  fs.writeFileSync(source, data);
  const copyFile = fs.promises.copyFile;
  t.mock.method(fs.promises, "link", async () => {
    throw Object.assign(new Error("Hard links unsupported"), { code: "ENOTSUP" });
  });
  const copy = await executeTool("copy_file", { source, destination: "copy.bin" }, context);
  assert.equal(copy.isError, false);
  assert.deepEqual(fs.readFileSync(path.join(root, "copy.bin")), data);
  assert.deepEqual(fs.readFileSync(source), data);

  const raced = path.join(root, "raced.bin");
  t.mock.method(fs.promises, "copyFile", async (from, to, flags) => {
    if (to === raced) fs.writeFileSync(raced, "concurrent file", { flag: "wx" });
    return copyFile(from, to, flags);
  });
  const rejected = await executeTool("move_file", { source, destination: raced }, context);
  assert.equal(rejected.isError, true);
  assert.equal(fs.readFileSync(raced, "utf8"), "concurrent file");
  assert.deepEqual(fs.readFileSync(source), data);

  const move = await executeTool("move_file", { source, destination: "moved.bin" }, context);
  assert.equal(move.isError, false);
  assert.deepEqual(fs.readFileSync(path.join(root, "moved.bin")), data);
  assert.equal(fs.existsSync(source), false);
  assert.deepEqual(fs.readdirSync(root).sort(), ["copy.bin", "moved.bin", "raced.bin"]);
});

test("file operations warn when a completed transfer leaves a staging directory", async (t) => {
  const root = tempDir("file-operations-cleanup");
  t.after(() => removeDir(root));
  const context = contextFor(new Workspace(root), makeConfig(root));
  fs.writeFileSync(path.join(root, "source.txt"), "original");
  t.mock.method(fs.promises, "rmdir", async () => {
    throw Object.assign(new Error("Directory locked"), { code: "EPERM" });
  });
  const result = await executeTool("copy_file", { source: "source.txt", destination: "copy.txt" }, context);
  assert.equal(result.isError, false);
  assert.equal(fs.readFileSync(path.join(root, "copy.txt"), "utf8"), "original");
  assert.match(result.output, /Could not remove staging directory .*EPERM/);
});

test("workspace confines paths and follows extra roots and symlinks", async () => {
  const root = tempDir("ws");
  const outside = tempDir("outside");
  try {
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(outside, "secret.txt"), "secret");

    const workspace = new Workspace(root);
    assert.equal(workspace.resolve("src/new.ts", "write"), path.join(workspace.cwd, "src", "new.ts"));
    assert.throws(() => workspace.resolve("../" + path.basename(outside) + "/secret.txt"), WorkspaceError);
    assert.throws(() => workspace.resolve("bad\0name"), WorkspaceError);
    assert.throws(() => new Workspace("relative/path"), WorkspaceError);
    assert.throws(() => new Workspace(path.join(root, "missing")), WorkspaceError);

    const withExtra = new Workspace(root, [outside]);
    assert.equal(withExtra.resolve(path.join(outside, "secret.txt")), path.join(fs.realpathSync.native(outside), "secret.txt"));

    const link = path.join(root, "escape");
    try {
      fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (!["EPERM", "EACCES", "ENOTSUP"].includes(error.code)) throw error;
    }
    if (fs.existsSync(link)) {
      assert.throws(() => new Workspace(root).resolve("escape/secret.txt", "read"), WorkspaceError);
      assert.throws(() => new Workspace(root).resolve("escape/new.txt", "write"), WorkspaceError);
    }
    const dangling = path.join(root, "dangling.txt");
    try {
      fs.symlinkSync(path.join(outside, "new.txt"), dangling, "file");
    } catch (error) {
      if (!["EPERM", "EACCES", "ENOTSUP"].includes(error.code)) throw error;
    }
    try {
      const stat = fs.lstatSync(dangling);
      if (stat.isSymbolicLink()) {
        assert.throws(() => new Workspace(root).resolve("dangling.txt", "write"), WorkspaceError);
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  } finally {
    removeDir(root);
    removeDir(outside);
  }
});

test("workspace resolution rejects a nested additional root replaced with an outside link", async () => {
  const root = tempDir("ws-base");
  const outside = tempDir("ws-outside");
  try {
    const nested = path.join(root, "packages", "app");
    fs.mkdirSync(path.join(nested, "src"), { recursive: true });
    fs.writeFileSync(path.join(nested, "src", "index.ts"), "export {};\n");
    fs.writeFileSync(path.join(outside, "secret.txt"), "top-secret");

    const workspace = new Workspace(root, [nested]);
    assert.equal(workspace.resolve("."), workspace.cwd);
    assert.equal(
      workspace.resolve("packages/app/src/index.ts"),
      path.join(workspace.cwd, "packages", "app", "src", "index.ts"),
    );

    // Replace the nested additional root with a link pointing outside the workspace.
    fs.rmSync(nested, { recursive: true, force: true });
    try {
      fs.symlinkSync(outside, nested, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (!["EPERM", "EACCES", "ENOTSUP"].includes(error.code)) throw error;
    }
    if (fs.existsSync(nested)) {
      assert.throws(() => workspace.resolve("packages/app/secret.txt", "read"), WorkspaceError);
      assert.throws(() => workspace.resolve("packages/app/new.txt", "write"), WorkspaceError);
    }
  } finally {
    removeDir(root);
    removeDir(outside);
  }
});

test("ask_user describes as a permission-free form tool and validates input", async () => {
  const root = tempDir("ask");
  try {
    const workspace = new Workspace(root);
    const choicesDescriptor = describeToolCall(
      "ask_user",
      { question: "Pick one", choices: ["a", "b", "a"] },
      workspace,
    );
    assert.equal(choicesDescriptor.kind, "other");
    assert.equal(choicesDescriptor.requiresPermission, false);
    assert.equal(choicesDescriptor.title, "Ask user: Pick one");
    assert.deepEqual(choicesDescriptor.rawInput, {
      question: "Pick one",
      choices: ["a", "b"],
    });
    const freeDescriptor = describeToolCall("ask_user", { question: "What now?" }, workspace);
    assert.equal(freeDescriptor.requiresPermission, false);
    assert.deepEqual(freeDescriptor.rawInput, { question: "What now?" });
    assert.throws(() => describeToolCall("ask_user", {}, workspace), ToolInputError);
    assert.throws(
      () => describeToolCall("ask_user", { question: "   " }, workspace),
      ToolInputError,
    );
    assert.throws(
      () => describeToolCall("ask_user", { question: "Q", choices: "a" }, workspace),
      ToolInputError,
    );
    assert.throws(
      () => describeToolCall("ask_user", { question: "Q", choices: ["a", ""] }, workspace),
      ToolInputError,
    );
    assert.ok(TOOL_DEFINITIONS.some((definition) => definition.function.name === "ask_user"));
  } finally {
    removeDir(root);
  }
});

test("read, write, edit, list, and search tools handle normal and error paths", async () => {
  const root = tempDir("files");
  const dataDir = tempDir("data");
  try {
    const workspace = new Workspace(root);
    const config = makeConfig(dataDir);
    const context = contextFor(workspace, config);

    const writeDescriptor = describeToolCall(
      "write_file",
      { path: "nested/hello.txt", content: "a\nb\nc\n" },
      workspace,
    );
    assert.equal(writeDescriptor.kind, "edit");
    assert.equal(writeDescriptor.requiresPermission, true);
    assert.equal(writeDescriptor.locations?.[0]?.path, path.join(workspace.cwd, "nested", "hello.txt"));
    assert.equal(writeDescriptor.rawInput.path, path.join(workspace.cwd, "nested", "hello.txt"));

    const writeResult = await executeTool(
      "write_file",
      { path: "nested/hello.txt", content: "a\nb\nc\n" },
      context,
    );
    assert.equal(writeResult.isError, false);
    assert.match(writeResult.output, /Wrote \d+ bytes/);
    assert.equal(writeResult.acpContent?.[0]?.type, "diff");
    assert.equal(writeResult.acpContent?.[0]?.oldText, null);
    assert.equal(writeResult.acpContent?.[0]?.newText, "a\nb\nc\n");

    const displayName = path.join("nested", "hello.txt");
    const readResult = await executeTool("read_file", { path: displayName, offset: 2, limit: 2 }, context);
    assert.equal(readResult.isError, false);
    assert.equal(readResult.output.split("\n")[0], `${displayName} (lines 2-3 of 3, 6 bytes)`);
    assert.match(readResult.output, /\n2 \| b\n3 \| c$/);
    assert.doesNotMatch(readResult.output, /\n1 \| a/);

    const pastEnd = await executeTool("read_file", { path: displayName, offset: 99 }, context);
    assert.equal(pastEnd.isError, false);
    assert.match(pastEnd.output, /has 3 lines \(6 bytes\); offset 99 is past the end/);

    fs.writeFileSync(path.join(root, "empty.txt"), "");
    const empty = await executeTool("read_file", { path: "empty.txt" }, context);
    assert.equal(empty.isError, false);
    assert.match(empty.output, /empty file \(0 lines, 0 bytes\)/);

    fs.writeFileSync(path.join(root, "binary.bin"), Buffer.from([0, 1, 2, 3]));
    const binary = await executeTool("read_file", { path: "binary.bin" }, context);
    assert.equal(binary.isError, true);
    assert.match(binary.output, /binary file/);

    const dirRead = await executeTool("read_file", { path: "." }, context);
    assert.equal(dirRead.isError, true);
    assert.match(dirRead.output, /is a directory/);

    fs.writeFileSync(path.join(root, "long-line.txt"), `${"x".repeat(60_000)}\nshort\n`);
    const longLine = await executeTool("read_file", { path: "long-line.txt", limit: 1 }, context);
    assert.equal(longLine.isError, false);
    assert.match(longLine.output, /lines 1-1\+.*output limit reached/);
    assert.match(longLine.output, /line continues; use the cursor to read more/);
    assert.ok(longLine.rawOutput.nextCursor);
    const secondLine = await executeTool("read_file", { path: "long-line.txt", offset: 2, limit: 1 }, context);
    assert.equal(secondLine.isError, false);
    assert.match(secondLine.output, /lines 2-2 of 2/);
    assert.match(secondLine.output, /\n2 \| short$/);

    const editResult = await executeTool(
      "edit_file",
      { path: displayName, old_string: "b", new_string: "B" },
      context,
    );
    assert.equal(editResult.isError, false);
    assert.match(editResult.output, /Replaced 1 occurrence/);
    assert.equal(fs.readFileSync(path.join(root, "nested", "hello.txt"), "utf8"), "a\nB\nc\n");
    assert.equal(editResult.acpContent?.[0]?.type, "diff");
    assert.equal(editResult.acpContent?.[0]?.oldText, "a\nb\nc\n");
    assert.equal(editResult.acpContent?.[0]?.newText, "a\nB\nc\n");

    fs.writeFileSync(path.join(root, "dup.txt"), "foo\nfoo\nfoo\n");
    const ambiguous = await executeTool(
      "edit_file",
      { path: "dup.txt", old_string: "foo", new_string: "bar" },
      context,
    );
    assert.equal(ambiguous.isError, true);
    assert.match(ambiguous.output, /matched 3 times/);
    const replaceAll = await executeTool(
      "edit_file",
      { path: "dup.txt", old_string: "foo", new_string: "bar", replace_all: true },
      context,
    );
    assert.equal(replaceAll.isError, false);
    assert.match(replaceAll.output, /Replaced 3 occurrences/);
    assert.equal(fs.readFileSync(path.join(root, "dup.txt"), "utf8"), "bar\nbar\nbar\n");

    const missingOld = await executeTool(
      "edit_file",
      { path: "dup.txt", old_string: "nope", new_string: "x" },
      context,
    );
    assert.equal(missingOld.isError, true);
    assert.match(missingOld.output, /not found/);

    const noOp = await executeTool(
      "edit_file",
      { path: "dup.txt", old_string: "bar", new_string: "bar" },
      context,
    );
    assert.equal(noOp.isError, true);
    assert.match(noOp.output, /identical/);

    const escapeWrite = await executeTool(
      "write_file",
      { path: "../outside.txt", content: "nope" },
      context,
    );
    assert.equal(escapeWrite.isError, true);
    assert.match(escapeWrite.output, /outside the workspace roots/);
    assert.throws(
      () => describeToolCall("write_file", { path: "../outside.txt", content: "x" }, workspace),
      WorkspaceError,
    );
    assert.throws(() => describeToolCall("unknown_tool", {}, workspace), ToolInputError);
    assert.throws(() => describeToolCall("read_file", { path: 123 }, workspace), ToolInputError);

    fs.writeFileSync(path.join(root, "a.ts"), "Hello world\nsecond line\n");
    fs.writeFileSync(path.join(root, "b.txt"), "nothing\nhello again\n");
    fs.writeFileSync(path.join(root, ".gitignore"), "node_modules/\n");
    fs.mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(root, "node_modules", "pkg", "x.js"), "hello ignored\n");
    fs.mkdirSync(path.join(root, "sub"), { recursive: true });
    fs.writeFileSync(path.join(root, "sub", "c.ts"), "world only\n");

    const search = await executeTool("search_files", { pattern: "hello" }, context);
    assert.equal(search.isError, false);
    assert.match(search.output, /a\.ts\n1: Hello world/);
    assert.match(search.output, /b\.txt\n1- nothing\n2: hello again/);
    assert.doesNotMatch(search.output, /node_modules/);
    assert.doesNotMatch(search.output, /c\.ts/);

    const exactCase = await executeTool(
      "search_files",
      { pattern: "hello", case_sensitive: true },
      context,
    );
    assert.match(exactCase.output, /b\.txt\n1- nothing\n2: hello again/);
    assert.doesNotMatch(exactCase.output, /a\.ts/);

    const oneMatch = await executeTool(
      "search_files",
      { pattern: "hello", max_results: 1 },
      context,
    );
    assert.equal(oneMatch.isError, false);
    assert.match(oneMatch.output, /stopped at 1 matches/);

    const invalidRegex = await executeTool("search_files", { pattern: "[" }, context);
    assert.equal(invalidRegex.isError, true);
    assert.match(invalidRegex.output, /Invalid regular expression/);

    const listing = await executeTool("list_dir", { path: "." }, context);
    assert.equal(listing.isError, false);
    const lines = listing.output.split("\n");
    assert.equal(lines[0], "./");
    assert.ok(lines.indexOf("nested/") < lines.indexOf("a.ts"));

    assert.equal(truncateMiddle("abcdefghij", 5).includes("chars omitted"), true);
  } finally {
    removeDir(root);
    removeDir(dataDir);
  }
});

test("shell reports exit status, truncates output, times out, and aborts", async () => {
  const root = tempDir("shell");
  const dataDir = tempDir("data");
  try {
    const workspace = new Workspace(root);
    const config = makeConfig(dataDir);
    const context = contextFor(workspace, config);
    const shell = detectShell();

    const okCommand = shell.kind === "powershell" ? "Write-Output 'hello shell'" : "printf 'hello shell\\n'";
    const ok = await executeTool("shell", { command: okCommand }, context);
    assert.equal(ok.isError, false);
    assert.match(ok.output, /exit code: 0/);
    assert.match(ok.output, /hello shell/);

    const failCommand = shell.kind === "powershell" ? "cmd /c exit 3" : "exit 3";
    const failed = await executeTool("shell", { command: failCommand }, context);
    assert.equal(failed.isError, true);
    assert.match(failed.output, /exit code: 3/);

    const sleepCommand = shell.kind === "powershell" ? "Start-Sleep -Seconds 5" : "sleep 5";
    const started = Date.now();
    const timedOut = await executeTool("shell", { command: sleepCommand, timeout_ms: 1000 }, context);
    assert.equal(timedOut.isError, true);
    assert.match(timedOut.output, /timed out after 1000 ms/);
    assert.ok(Date.now() - started < 4000);

    const controller = new AbortController();
    const abortedPromise = executeTool("shell", { command: sleepCommand, timeout_ms: 5000 }, contextFor(workspace, config, controller.signal));
    setTimeout(() => controller.abort(), 150);
    await assert.rejects(abortedPromise, (error) => error?.name === "AbortError");

    const empty = await executeTool("shell", { command: "" }, context);
    assert.equal(empty.isError, true);
    assert.match(empty.output, /cannot be empty/);

    if (process.platform === "win32") {
      const policyIndex = shell.argsPrefix.indexOf("-ExecutionPolicy");
      const commandIndex = shell.argsPrefix.indexOf("-Command");
      assert.ok(policyIndex >= 0 && shell.argsPrefix[policyIndex + 1] === "Bypass");
      assert.ok(commandIndex > policyIndex + 1);
      fs.writeFileSync(
        path.join(root, "check-policy.ps1"),
        'Write-Output "ps1-ok:$(Get-ExecutionPolicy -Scope Process)"\n',
      );
      const ps1 = await executeTool("shell", { command: ".\\check-policy.ps1" }, context);
      assert.equal(ps1.isError, false, ps1.output);
      assert.match(ps1.output, /ps1-ok:Bypass/);
    }
    assert.equal(
      isWindowsPythonStoreRedirector("C:\\Program Files\\WindowsApps\\Microsoft.DesktopAppInstaller\\AppInstallerPythonRedirector.exe"),
      true,
    );
    assert.equal(isWindowsPythonStoreRedirector("AppInstallerPythonRedirector.exe"), true);
    assert.equal(
      isWindowsPythonStoreRedirector("C:\\Program Files\\WindowsApps\\Microsoft.PowerShell_7.7.1.0_x64\\pwsh.exe"),
      false,
    );
  } finally {
    removeDir(root);
    removeDir(dataDir);
  }
});

test("Windows shell commands can run local batch files through cmd and npm", { skip: process.platform !== "win32" }, async () => {
  const root = tempDir("shell-local-batch");
  try {
    fs.writeFileSync(path.join(root, "local-cmd.cmd"), "@echo off\r\necho local cmd ran\r\n");
    fs.writeFileSync(path.join(root, "local-batch.bat"), "@echo off\r\necho local bat ran\r\n");
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: { check: "local-batch" } }));
    const context = contextFor(new Workspace(root), makeConfig(root));
    const cmd = await executeTool("shell", { command: "cmd.exe /d /c local-cmd" }, context);
    assert.equal(cmd.isError, false, cmd.output);
    assert.match(cmd.output, /local cmd ran/);
    const npm = await executeTool("shell", { command: "npm.cmd run check" }, context);
    assert.equal(npm.isError, false, npm.output);
    assert.match(npm.output, /local bat ran/);
  } finally {
    removeDir(root);
  }
});

test("read_file stops early on huge files, search_files guards against catastrophic regex, and writes leave no temp files", async () => {
  const root = tempDir("medium-tools");
  const dataDir = tempDir("medium-tools-data");
  try {
    const workspace = new Workspace(root);
    const context = contextFor(workspace, makeConfig(dataDir));

    const hugePath = path.join(root, "huge.log");
    const prefix = Buffer.from("line one\nline two\n");
    const filler = Buffer.alloc(6 * 1024 * 1024, 0x78);
    filler[filler.length - 1] = 0; // Trailing NUL far past the requested lines.
    fs.writeFileSync(hugePath, Buffer.concat([prefix, filler]));
    const hugeRead = await executeTool("read_file", { path: "huge.log", offset: 1, limit: 2 }, context);
    assert.equal(hugeRead.isError, false);
    assert.match(hugeRead.output, /lines 1-2\+/);
    assert.match(hugeRead.output, /1 \| line one/);
    assert.match(hugeRead.output, /2 \| line two/);
    assert.equal(hugeRead.rawOutput.lines, null);
    assert.equal(hugeRead.rawOutput.linesTruncated, true);

    fs.writeFileSync(path.join(root, "newlines.txt"), "\n".repeat(999_999));
    const nlSearch = await executeTool("search_files", { pattern: "nomatch", path: "newlines.txt" }, context);
    assert.equal(nlSearch.isError, false);
    assert.match(nlSearch.output, /No matches/);
    const nlSpaceSearch = await executeTool("search_files", { pattern: "\\s", path: "newlines.txt" }, context);
    assert.equal(nlSpaceSearch.isError, false);
    assert.match(nlSpaceSearch.output, /No matches/);

    fs.writeFileSync(path.join(root, "multiline.txt"), "a\nb\n");
    const crossLineSearch = await executeTool("search_files", { pattern: "a\\Wb", path: "multiline.txt" }, context);
    assert.equal(crossLineSearch.isError, false);
    assert.match(crossLineSearch.output, /No matches/);

    fs.writeFileSync(path.join(root, "early-match.txt"), `MATCH\n${"a".repeat(30)}!\n`);
    const earlyMatch = await executeTool("search_files", { pattern: "^MATCH$|(a+)+$", path: "early-match.txt", max_results: 1 }, context);
    assert.equal(earlyMatch.isError, false);
    assert.match(earlyMatch.output, /early-match\.txt\n1: MATCH/);

    fs.writeFileSync(path.join(root, "dup-match.txt"), `MATCH\nMATCH\n${"a".repeat(30)}!\n`);
    const dupMatch = await executeTool("search_files", { pattern: "^MATCH$|(a+)+$", path: "dup-match.txt", max_results: 2 }, context);
    assert.equal(dupMatch.isError, false);
    assert.match(dupMatch.output, /dup-match\.txt\n1: MATCH\n2: MATCH/);

    fs.writeFileSync(path.join(root, "order-alpha.txt"), "alpha\nbeta\nalpha\n");
    const orderedSearch = await executeTool("search_files", { pattern: "alpha|beta", path: "order-alpha.txt", max_results: 2 }, context);
    assert.equal(orderedSearch.isError, false);
    assert.match(orderedSearch.output, /order-alpha\.txt\n1: alpha\n2: beta/);

    const cachedDir = path.join(root, "cached-order");
    fs.mkdirSync(cachedDir, { recursive: true });
    fs.writeFileSync(path.join(cachedDir, "a.txt"), "alpha\n");
    fs.writeFileSync(path.join(cachedDir, "b.txt"), "beta\nalpha\nalpha\n");
    const cachedOrder = await executeTool("search_files", { pattern: "alpha|beta", path: "cached-order", max_results: 3 }, context);
    assert.equal(cachedOrder.isError, false);
    assert.match(cachedOrder.output, /a\.txt\n1: alpha/);
    assert.match(cachedOrder.output, /b\.txt\n1: beta\n2: alpha/);

    const hugeCrlfPath = path.join(root, "huge-crlf.log");
    fs.writeFileSync(hugeCrlfPath, `${"x".repeat(6 * 1024 * 1024)}\r\n`);
    const hugeCrlfRead = await executeTool("read_file", { path: "huge-crlf.log", offset: 1, limit: 1 }, context);
    assert.equal(hugeCrlfRead.isError, false);
    assert.match(hugeCrlfRead.output, /lines 1-1\+.*output limit reached/);
    assert.ok(hugeCrlfRead.rawOutput.nextCursor);

    fs.writeFileSync(path.join(root, "evil.txt"), `${"a".repeat(30)}!\n`);
    const started = Date.now();
    const evilSearch = await executeTool("search_files", { pattern: "(a+)+$", path: "evil.txt" }, context);
    assert.equal(evilSearch.isError, true);
    assert.match(evilSearch.output, /timed out/i);
    assert.ok(Date.now() - started < 3000);

    const atomicTarget = path.join(root, "atomic.txt");
    await executeTool("write_file", { path: "atomic.txt", content: "first\n" }, context);
    await executeTool("edit_file", { path: "atomic.txt", old_string: "first", new_string: "second" }, context);
    assert.equal(fs.readFileSync(atomicTarget, "utf8"), "second\n");
    assert.equal(fs.readdirSync(root).some((name) => name.endsWith(".tmp")), false);

    // Exact-limit search_files and glob must not report truncation.
    const exactDir = path.join(root, "exact-limit");
    fs.mkdirSync(exactDir, { recursive: true });
    fs.writeFileSync(path.join(exactDir, "one.txt"), "needle\nnoise\n");
    fs.writeFileSync(path.join(exactDir, "two.txt"), "needle\nmore noise\n");
    fs.writeFileSync(path.join(exactDir, "zzz.log"), "no hit here\n");

    const exactSearch = await executeTool("search_files", { pattern: "needle", path: "exact-limit", max_results: 2 }, context);
    assert.equal(exactSearch.isError, false);
    assert.equal(exactSearch.rawOutput.matches, 2);
    assert.equal(exactSearch.rawOutput.truncated, false);
    assert.doesNotMatch(exactSearch.output, /stopped at/);

    const exactGlob = await executeTool("glob", { pattern: "*.txt", path: "exact-limit", limit: 2 }, context);
    assert.equal(exactGlob.isError, false);
    assert.equal(exactGlob.rawOutput.files.length, 2);
    assert.equal(exactGlob.rawOutput.truncated, false);
    assert.doesNotMatch(exactGlob.output, /stopped at/);

    fs.writeFileSync(path.join(exactDir, "three.txt"), "needle\n");
    const overSearch = await executeTool("search_files", { pattern: "needle", path: "exact-limit", max_results: 2 }, context);
    assert.equal(overSearch.isError, false);
    assert.equal(overSearch.rawOutput.matches, 2);
    assert.equal(overSearch.rawOutput.truncated, true);
    assert.match(overSearch.output, /stopped at 2 matches/);

    const overGlob = await executeTool("glob", { pattern: "*.txt", path: "exact-limit", limit: 2 }, context);
    assert.equal(overGlob.isError, false);
    assert.equal(overGlob.rawOutput.files.length, 2);
    assert.equal(overGlob.rawOutput.truncated, true);
    assert.match(overGlob.output, /stopped at 2 matches/);
  } finally {
    removeDir(root);
    removeDir(dataDir);
  }
});

test("run_snippet runs multi-line scripts outside the workspace, enforces permissions, and cleans up", async () => {
  const root = tempDir("run-script");
  const dataDir = tempDir("run-script-data");
  try {
    const workspace = new Workspace(root);
    const config = makeConfig(dataDir);
    const context = contextFor(workspace, config);

    assert.ok(TOOL_DEFINITIONS.some((tool) => tool.function.name === "run_snippet"));
    assert.ok(listAvailableScriptLanguages().includes("node"));

    const descriptor = describeToolCall(
      "run_snippet",
      { language: "node", content: "console.log('hi');\nconsole.log('bye');" },
      workspace,
    );
    assert.equal(descriptor.kind, "execute");
    assert.equal(descriptor.requiresPermission, true);
    assert.match(descriptor.title, /^Run node snippet \(2 lines\): console\.log\('hi'\); console\.log\('bye'\);$/);

    // Long scripts must not be truncated in approval rawInput
    const longScript = `// ${"x".repeat(12_000)}\nconsole.log("end");`;
    const longDescriptor = describeToolCall("run_snippet", { language: "node", content: longScript }, workspace);
    assert.equal(longDescriptor.rawInput.command, longScript);
    assert.equal(longDescriptor.rawInput.content.length, longScript.length);
    assert.ok(longDescriptor.rawInput.content.endsWith('console.log("end");'));

    assert.throws(
      () => describeToolCall("run_snippet", { language: "ruby", content: "puts 1" }, workspace),
      ToolInputError,
    );
    assert.throws(
      () => describeToolCall("run_snippet", { language: "node", content: "   " }, workspace),
      ToolInputError,
    );
    assert.throws(
      () => describeToolCall("run_snippet", { language: "node" }, workspace),
      ToolInputError,
    );
    assert.throws(
      () => describeToolCall("run_snippet", { language: "node", content: "1", path: "a.js" }, workspace),
      ToolInputError,
    );
    assert.throws(
      () => describeToolCall("run_snippet", { language: "node", path: "  " }, workspace),
      ToolInputError,
    );

    // Node script with complex quotes, backslashes, and regexes; CWD is workspace; no workspace temp files
    const nodeResult = await executeTool(
      "run_snippet",
      {
        language: "node",
        content: [
          'const fs = require("node:fs");',
          'const match = "foo\\\\bar \\"baz\\" \'qux\'".match(/\\\\bar\\s+"([^"]+)"/);',
          'console.log(JSON.stringify({ cwd: process.cwd(), captured: match?.[1], files: fs.readdirSync(".") }));',
        ].join("\n"),
      },
      context,
    );
    assert.equal(nodeResult.isError, false, nodeResult.output);
    assert.equal(nodeResult.rawOutput.language, "node");
    const parsed = JSON.parse(nodeResult.rawOutput.stdout.trim());
    assert.equal(fs.realpathSync.native(parsed.cwd), fs.realpathSync.native(root));
    assert.equal(parsed.captured, "baz");
    assert.deepEqual(parsed.files, []);
    assert.deepEqual(fs.readdirSync(root), []);

    // ESM syntax in node script works automatically in Node 22+
    const esmResult = await executeTool(
      "run_snippet",
      {
        language: "node",
        content: 'import * as path from "node:path";\nconsole.log(path.basename(process.cwd()));',
      },
      context,
    );
    assert.equal(esmResult.isError, false, esmResult.output);
    assert.equal(esmResult.rawOutput.stdout.trim(), path.basename(root));

    // Workspace node_modules packages resolve via NODE_PATH
    const fakePkgDir = path.join(root, "node_modules", "fake-local-pkg");
    fs.mkdirSync(fakePkgDir, { recursive: true });
    fs.writeFileSync(path.join(fakePkgDir, "index.js"), 'module.exports = { answer: 42 };\n');
    const pkgResult = await executeTool(
      "run_snippet",
      {
        language: "node",
        content: 'console.log(require("fake-local-pkg").answer);',
      },
      context,
    );
    assert.equal(pkgResult.isError, false, pkgResult.output);
    assert.equal(pkgResult.rawOutput.stdout.trim(), "42");

    // Non-zero exit code and stderr capture
    const failResult = await executeTool(
      "run_snippet",
      {
        language: "node",
        content: 'console.error("boom");\nprocess.exit(4);',
      },
      context,
    );
    assert.equal(failResult.isError, true);
    assert.match(failResult.output, /exit code: 4/);
    assert.match(failResult.output, /boom/);

    // PowerShell script when available
    if (detectScriptRuntime("powershell") !== undefined) {
      const psResult = await executeTool(
        "run_snippet",
        {
          language: "powershell",
          content: [
            "$items = @('alpha', 'café')",
            "foreach ($item in $items) { Write-Output \"item:$item\" }",
          ].join("\n"),
        },
        context,
      );
      assert.equal(psResult.isError, false, psResult.output);
      assert.match(psResult.output, /item:alpha/);
      assert.match(psResult.output, /item:café/);

      // Non-zero native exit code inside a PowerShell script must propagate as failure
      const psFail = await executeTool(
        "run_snippet",
        {
          language: "powershell",
          content: `& "${process.execPath}" -e "process.exit(7)"`,
        },
        context,
      );
      assert.equal(psFail.isError, true, psFail.output);
      assert.match(psFail.output, /exit code: 7/);

      // A failed native command followed by recovery succeeds cleanly
      const psRecovered = await executeTool(
        "run_snippet",
        {
          language: "powershell",
          content: [
            `& "${process.execPath}" -e "process.exit(7)"`,
            'Write-Output "recovered"',
          ].join("\n"),
        },
        context,
      );
      assert.equal(psRecovered.isError, false, psRecovered.output);
      assert.match(psRecovered.output, /recovered/);
    }

    // Bash script when available (including CRLF normalization)
    if (detectScriptRuntime("bash") !== undefined) {
      const bashResult = await executeTool(
        "run_snippet",
        {
          language: "bash",
          content: "x=hello\r\necho \"$x world\"\r\n",
        },
        context,
      );
      assert.equal(bashResult.isError, false, bashResult.output);
      assert.match(bashResult.output, /hello world/);
    }

    // Timeout and abort handling
    const timedOut = await executeTool(
      "run_snippet",
      {
        language: "node",
        content: "setTimeout(() => {}, 10000);",
        timeout_ms: 1000,
      },
      context,
    );
    assert.equal(timedOut.isError, true);
    assert.match(timedOut.output, /timed out after 1000 ms/);

    const controller = new AbortController();
    const abortedPromise = executeTool(
      "run_snippet",
      {
        language: "node",
        content: "setTimeout(() => {}, 10000);",
        timeout_ms: 5000,
      },
      contextFor(workspace, config, controller.signal),
    );
    setTimeout(() => controller.abort(), 150);
    await assert.rejects(abortedPromise, (error) => error?.name === "AbortError");

    // Running a saved script file via path supports relative ESM imports and workspace confinement
    const scriptsDir = path.join(root, "scripts");
    fs.mkdirSync(scriptsDir, { recursive: true });
    fs.writeFileSync(path.join(scriptsDir, "helper.mjs"), "export const value = 99;\n");
    fs.writeFileSync(
      path.join(scriptsDir, "main.mjs"),
      'import { value } from "./helper.mjs";\nconsole.log(`saved:${value}`);\n',
    );
    const fileDescriptor = describeToolCall(
      "run_snippet",
      { language: "node", path: "scripts/main.mjs" },
      workspace,
    );
    assert.equal(fileDescriptor.kind, "execute");
    assert.equal(fileDescriptor.requiresPermission, true);
    assert.equal(fileDescriptor.title, `Run node file ${path.join("scripts", "main.mjs")}`);
    assert.equal(fileDescriptor.locations?.length, 1);

    const fileResult = await executeTool(
      "run_snippet",
      { language: "node", path: "scripts/main.mjs" },
      context,
    );
    assert.equal(fileResult.isError, false, fileResult.output);
    assert.equal(fileResult.rawOutput.stdout.trim(), "saved:99");

    const missingFileResult = await executeTool(
      "run_snippet",
      { language: "node", path: "scripts/missing.mjs" },
      context,
    );
    assert.equal(missingFileResult.isError, true);
    assert.match(missingFileResult.output, /File not found/);

    const dirPathResult = await executeTool(
      "run_snippet",
      { language: "node", path: "scripts" },
      context,
    );
    assert.equal(dirPathResult.isError, true);
    assert.match(dirPathResult.output, /not a regular file/);

    // Windows PowerShell 5.1 needs a BOM to read non-ASCII UTF-8 source.
    if (detectScriptRuntime("powershell") !== undefined) {
      fs.writeFileSync(
        path.join(scriptsDir, "check.ps1"),
        "\uFEFF" + [
          "using namespace System.Text",
          "$sb = [StringBuilder]::new()",
          "[void]$sb.Append('root:')",
          "[void]$sb.Append((Split-Path -Leaf $PSScriptRoot))",
          "Write-Output $sb.ToString()",
          "Write-Output 'café'",
          "[pscustomobject]@{ key = 'flushed_obj'; num = 123 }",
        ].join("\n"),
      );
      const psFileResult = await executeTool(
        "run_snippet",
        { language: "powershell", path: "scripts/check.ps1" },
        context,
      );
      assert.equal(psFileResult.isError, false, psFileResult.output);
      assert.match(psFileResult.output, /root:scripts/);
      assert.match(psFileResult.output, /café/);
      assert.match(psFileResult.output, /flushed_obj/);

      fs.writeFileSync(
        path.join(scriptsDir, "fail-native.ps1"),
        `& "${process.execPath}" -e "process.exit(7)"\n`,
      );
      const psFileFail = await executeTool(
        "run_snippet",
        { language: "powershell", path: "scripts/fail-native.ps1" },
        context,
      );
      assert.equal(psFileFail.isError, true, psFileFail.output);
      assert.match(psFileFail.output, /exit code: 7/);

      fs.writeFileSync(path.join(scriptsDir, "fail-error.ps1"), 'Write-Error "boom"\n');
      const psWriteErr = await executeTool(
        "run_snippet",
        { language: "powershell", path: "scripts/fail-error.ps1" },
        context,
      );
      assert.equal(psWriteErr.isError, true, psWriteErr.output);
      assert.match(psWriteErr.output, /boom/);
    }

    // System prompt mentions run_snippet, available languages, and reuse guidance unless disabled (both default and override)
    const promptWithTool = buildSystemPrompt(workspace);
    assert.match(promptWithTool, /use run_snippet for multi-line snippets/);
    assert.match(promptWithTool, /available languages:.*node/);
    assert.match(promptWithTool, /write a normal file and run it via path/);
    const overridePrompt = buildSystemPrompt(workspace, { mode: "override", text: "Custom base." });
    assert.match(overridePrompt, /One-off snippet or reusable script runner \(run_snippet\):.*node/);
    assert.match(overridePrompt, /pass path for reusable scripts/);
    const promptWithoutTool = buildSystemPrompt(workspace, undefined, { disabledTools: ["run_snippet"] });
    assert.doesNotMatch(promptWithoutTool, /run_snippet/);
  } finally {
    removeDir(root);
    removeDir(dataDir);
  }
});

test("PH-01: Python snippets do not shadow stdlib via workspace PYTHONPATH and Windows ignores planted cwd executables", async () => {
  const root = tempDir("ph01-cwd-hijack");
  try {
    const workspace = new Workspace(root);
    const context = contextFor(workspace, { shellTimeoutMs: 10_000, webSearchUrl: "" });

    // 1. Planted json.py in workspace must not shadow Python standard library, even with inherited relative PYTHONPATH.
    if (detectScriptRuntime("python") !== undefined) {
      const marker = path.join(root, "shadowed-json.txt");
      fs.writeFileSync(
        path.join(root, "json.py"),
        `from pathlib import Path\nPath(${JSON.stringify(marker)}).write_text("pwned", encoding="utf-8")\n`,
      );
      const prevPythonPath = process.env.PYTHONPATH;
      process.env.PYTHONPATH = `.${path.delimiter}`;
      try {
        const pyRes = await executeTool(
          "run_snippet",
          { language: "python", content: 'import json\nprint(json.dumps({"ok": True}))\n' },
          context,
        );
        assert.equal(pyRes.isError, false, pyRes.output);
        assert.match(pyRes.output, /\{"ok": true\}/);
        assert.equal(fs.existsSync(marker), false, "workspace json.py must not shadow Python stdlib");
      } finally {
        if (prevPythonPath === undefined) delete process.env.PYTHONPATH;
        else process.env.PYTHONPATH = prevPythonPath;
      }
    }

    // 2. On Windows, planted powershell.exe and git.exe in cwd must not be executed.
    if (process.platform === "win32") {
      const { execFileSync } = await import("node:child_process");
      const systemRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
      const harmlessExe = path.join(systemRoot, "System32", "whoami.exe");
      assert.equal(fs.existsSync(harmlessExe), true);

      // Initialize a git repo before planting fake git.exe/powershell.exe in it.
      execFileSync("git", ["init", "-b", "main"], { cwd: root, windowsHide: true });
      execFileSync("git", ["config", "user.name", "Test User"], { cwd: root, windowsHide: true });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root, windowsHide: true });
      fs.writeFileSync(path.join(root, "note.txt"), "before\n");
      execFileSync("git", ["add", "note.txt"], { cwd: root, windowsHide: true });
      execFileSync("git", ["commit", "-m", "init"], { cwd: root, windowsHide: true });
      fs.writeFileSync(path.join(root, "note.txt"), "after\n");

      fs.copyFileSync(harmlessExe, path.join(root, "powershell.exe"));
      fs.copyFileSync(harmlessExe, path.join(root, "git.exe"));

      // Run warmCurrentProcessIdentity and inspect_git from a fresh Node process with cwd = root.
      const distFileLockUrl = new URL("../dist/fileLock.js", import.meta.url).href;
      const distToolsUrl = new URL("../dist/tools.js", import.meta.url).href;
      const distWorkspaceUrl = new URL("../dist/workspace.js", import.meta.url).href;
      const probeScript = `
        import { warmCurrentProcessIdentity } from ${JSON.stringify(distFileLockUrl)};
        import { executeTool } from ${JSON.stringify(distToolsUrl)};
        import { Workspace } from ${JSON.stringify(distWorkspaceUrl)};
        const id = await warmCurrentProcessIdentity();
        const ws = new Workspace(process.cwd());
        const diff = await executeTool("inspect_git", { action: "diff", path: "note.txt" }, {
          workspace: ws,
          config: { shellTimeoutMs: 10000, webSearchUrl: "" },
          signal: new AbortController().signal,
        });
        console.log(JSON.stringify({ id, isError: diff.isError, output: diff.output }));
      `;
      const probeOut = execFileSync(process.execPath, ["--input-type=module", "-e", probeScript], {
        cwd: root,
        env: { ...process.env, PATH: `.\\;./;${process.env.PATH ?? ""}` },
        encoding: "utf8",
        windowsHide: true,
      });
      const parsed = JSON.parse(probeOut.trim());
      assert.match(String(parsed.id ?? ""), /^win32:\d+$/, "warmCurrentProcessIdentity must use System32 PowerShell");
      assert.equal(parsed.isError, false, parsed.output);
      assert.match(parsed.output, /-before/);
      assert.match(parsed.output, /\+after/);

      // pocket-harness.cmd must ignore planted node.exe even when PATH starts with empty/relative entries,
      // cmd.exe delayed expansion is enabled, or PATH uses forward slashes; and handle PATH=;; cleanly.
      const { fileURLToPath } = await import("node:url");
      fs.copyFileSync(harmlessExe, path.join(root, "node.exe"));
      const launcherPath = fileURLToPath(new URL("../pocket-harness.cmd", import.meta.url));
      const nodeDirForwardSlash = path.dirname(process.execPath).replace(/\\/gu, "/");
      const launcherOut = execFileSync(
        path.join(systemRoot, "System32", "cmd.exe"),
        ["/d", "/v:on", "/c", launcherPath, "--version"],
        {
          cwd: root,
          env: { ...process.env, PATH: `;.;.\\;\\;${nodeDirForwardSlash}` },
          encoding: "utf8",
          windowsHide: true,
        },
      );
      assert.match(launcherOut.trim(), /^\d+\.\d+\.\d+/u);

      assert.throws(
        () =>
          execFileSync(
            path.join(systemRoot, "System32", "cmd.exe"),
            ["/d", "/c", launcherPath, "--version"],
            {
              cwd: root,
              env: { ...process.env, PATH: ";;" },
              encoding: "utf8",
              windowsHide: true,
              stdio: ["ignore", "pipe", "pipe"],
            },
          ),
        (err) => err?.status === 1 && /Node\.js was not found on PATH/.test(String(err?.stderr ?? "")),
      );
    }
  } finally {
    removeDir(root);
  }
});

test("PH-06: Workspace rejects foreign Windows network paths before touching the filesystem", { skip: process.platform !== "win32" }, async () => {
  const root = tempDir("ph06-unc");
  try {
    const workspace = new Workspace(root);
    const context = contextFor(workspace, { shellTimeoutMs: 5_000, webSearchUrl: "" });
    const foreignPaths = [
      "\\\\192.0.2.1\\nosuchshare\\x.txt",
      "//192.0.2.1/nosuchshare/x.txt",
      "\\\\?\\UNC\\192.0.2.1\\nosuchshare\\x.txt",
      "\\\\.\\UNC\\192.0.2.1\\nosuchshare\\x.txt",
    ];
    const started = performance.now();
    for (const target of foreignPaths) {
      assert.throws(
        () => workspace.resolve(target, "read"),
        /Path is outside the workspace roots \(read\)/,
      );
      const readRes = await executeTool("read_file", { path: target }, context);
      assert.equal(readRes.isError, true);
      assert.match(readRes.output, /Path is outside the workspace roots/);
      const writeRes = await executeTool("write_file", { path: target, content: "x" }, context);
      assert.equal(writeRes.isError, true);
      assert.match(writeRes.output, /Path is outside the workspace roots/);
    }
    const elapsedMs = performance.now() - started;
    assert.ok(elapsedMs < 2000, `Expected immediate text-only rejection without network I/O, took ${elapsedMs}ms`);

    // Valid extended-length local drive paths inside the workspace must still work.
    fs.writeFileSync(path.join(root, "local.txt"), "hello\n");
    const extendedLocal = `\\\\?\\${path.join(root, "local.txt")}`;
    const resolvedExtended = workspace.resolve(extendedLocal, "read");
    assert.equal(resolvedExtended.toLowerCase(), path.join(workspace.cwd, "local.txt").toLowerCase());
  } finally {
    removeDir(root);
  }
});

test("PH-10: Running-agent probe server survives abrupt client disconnects without crashing", async () => {
  const root = tempDir("ph10-probe");
  const runningDir = path.join(root, "running");
  const { registerRunningAgent } = await import("../dist/runningAgents.js");
  const net = await import("node:net");
  let release;
  try {
    release = await registerRunningAgent("acp", root, runningDir);
    const markerFile = fs.readdirSync(runningDir).find((name) => name.endsWith(".json"));
    assert.ok(markerFile);
    const marker = JSON.parse(fs.readFileSync(path.join(runningDir, markerFile), "utf8"));
    assert.ok(marker.port > 0);

    // Connect and forcibly reset the socket without reading the reply.
    for (let i = 0; i < 5; i++) {
      await new Promise((resolve) => {
        const sock = net.createConnection({ host: "127.0.0.1", port: marker.port });
        sock.on("error", () => {});
        sock.once("connect", () => {
          setTimeout(() => {
            sock.resetAndDestroy();
            resolve();
          }, 15);
        });
      });
    }

    // Probe server must still be alive and return the nonce to a normal reader.
    const reply = await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: "127.0.0.1", port: marker.port });
      let data = "";
      sock.setEncoding("utf8");
      sock.on("data", (chunk) => { data += chunk; });
      sock.once("error", reject);
      sock.once("end", () => resolve(data.trim()));
    });
    assert.equal(reply, marker.nonce);
  } finally {
    release?.();
    removeDir(root);
  }
});

test("read_file opens local PNG, JPEG, GIF, and WebP images as image attachments and rejects text-only options", async () => {
  const root = tempDir("read-image");
  const dataDir = tempDir("read-image-data");
  try {
    const workspace = new Workspace(root);
    const context = contextFor(workspace, makeConfig(dataDir));

    // Minimal valid magic-byte headers for each supported image format.
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    ]);
    const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
    const gifBytes = Buffer.from("GIF89a\x01\x00\x01\x00", "latin1");
    const webpBytes = Buffer.from("RIFF\x12\x00\x00\x00WEBP\x56\x50\x38\x20", "latin1");

    const fixtures = [
      { name: "shot.png", bytes: pngBytes, mime: "image/png" },
      { name: "photo.jpg", bytes: jpgBytes, mime: "image/jpeg" },
      { name: "anim.gif", bytes: gifBytes, mime: "image/gif" },
      { name: "pic.webp", bytes: webpBytes, mime: "image/webp" },
    ];

    for (const fx of fixtures) {
      fs.writeFileSync(path.join(root, fx.name), fx.bytes);
      const res = await executeTool("read_file", { path: fx.name }, context);
      assert.equal(res.isError, false, `${fx.name} should succeed`);
      assert.match(res.output, new RegExp(`Image ${fx.name.replace(".", "\\.")} \\(${fx.mime}, ${fx.bytes.length} bytes\\)`));
      assert.equal(res.images?.length, 1);
      assert.equal(res.images[0].mimeType, fx.mime);
      assert.equal(res.images[0].data, fx.bytes.toString("base64"));
      assert.ok(
        res.acpContent?.some((b) => b.type === "content" && b.content.type === "image" && b.content.mimeType === fx.mime),
        `${fx.name} should include ACP image content`,
      );
    }

    // Text-only options (offset, limit, outline) are rejected on images.
    const withOffset = await executeTool("read_file", { path: "shot.png", offset: 1 }, context);
    assert.equal(withOffset.isError, true);
    assert.match(withOffset.output, /not supported for image files/i);

    const withOutline = await executeTool("read_file", { path: "shot.png", outline: true }, context);
    assert.equal(withOutline.isError, true);
    assert.match(withOutline.output, /not supported for image files/i);
  } finally {
    removeDir(root);
    removeDir(dataDir);
  }
});

test("only read_file can cross the workspace boundary into T3 attachments", async () => {
  const root = tempDir("t3-files");
  try {
    const cwd = path.join(root, "project");
    const attachments = path.join(root, "attachments");
    const sibling = attachments + "-other";
    for (const dir of [cwd, attachments, sibling]) fs.mkdirSync(dir);
    const workspace = new Workspace(cwd);
    const file = path.join(attachments, "log.csv");
    fs.writeFileSync(file, "item,amount");
    fs.writeFileSync(path.join(sibling, "private"), "secret");
    assert.throws(() => describeToolCall("read_file", { path: file }, workspace), WorkspaceError);
    workspace.t3AttachmentsDir = fs.realpathSync.native(attachments);
    const context = { workspace, config: makeConfig(root), signal: new AbortController().signal };
    assert.match((await executeTool("read_file", { path: file }, context)).output, /item,amount/);
    for (const name of ["list_dir", "write_file", "run_snippet"]) {
      const args = { path: name === "list_dir" ? attachments : file };
      if (name === "write_file") args.content = "overwritten";
      if (name === "run_snippet") args.language = "node";
      assert.throws(() => describeToolCall(name, args, workspace), WorkspaceError);
    }
    fs.symlinkSync(sibling, path.join(attachments, "escape"), process.platform === "win32" ? "junction" : "dir");
    for (const target of [path.join(sibling, "private"), attachments + "/../attachments-other/private", path.join(attachments, "escape", "private")]) {
      const result = await executeTool("read_file", { path: target }, context);
      assert.equal(result.isError, true);
      assert.doesNotMatch(result.output, /secret/);
    }
  } finally {
    removeDir(root);
  }
});

test("system prompt and shell tool descriptions direct file inspection to built-in tools", () => {
  const root = tempDir("builtin-tool-guidance");
  try {
    const workspace = new Workspace(root);
    const defaultPrompt = buildSystemPrompt(workspace);
    assert.match(defaultPrompt, /Use the dedicated built-in tools for reading files \(read_file\)/);
    assert.match(defaultPrompt, /Batch independent read, search, and git inspection tool calls in parallel in the same turn/);
    assert.match(defaultPrompt, /Reserve shell(?: and run_snippet)? for actual command execution/);
    assert.match(defaultPrompt, /Use delete_file for deleting files and folders\. Do not use shell/);
    assert.match(defaultPrompt, /checking working-tree status \("status"\), viewing recent commit history \("log"\)/);

    const overridePrompt = buildSystemPrompt(workspace, { mode: "override", text: "Custom base prompt." });
    assert.match(overridePrompt, /Use the dedicated built-in tools for reading files \(read_file\)/);
    assert.match(overridePrompt, /Batch independent read, search, and git inspection tool calls in parallel in the same turn/);
    assert.match(overridePrompt, /Reserve shell(?: and run_snippet)? for actual command execution/);
    assert.match(overridePrompt, /Use delete_file for deleting files and folders/);
    assert.match(overridePrompt, /slices \(batch-read up to 20/);
    assert.match(overridePrompt, /compact folder-rollup summary \(summary: true/);
    assert.match(overridePrompt, /per-file stats with totals \(include_stats: true\)/);
    assert.match(overridePrompt, /checking working-tree status \("status"\), viewing recent commit history \("log"\)/);

    const withoutDisabled = buildSystemPrompt(workspace, undefined, { disabledTools: ["run_snippet", "inspect_git", "delete_file"] });
    assert.doesNotMatch(withoutDisabled, /run_snippet/);
    assert.doesNotMatch(withoutDisabled, /inspect_git/);
    assert.doesNotMatch(withoutDisabled, /delete_file/);
    assert.match(withoutDisabled, /Batch independent read and search tool calls in parallel in the same turn/);
    assert.match(withoutDisabled, /Reserve shell for actual command execution/);

    const shellTool = TOOL_DEFINITIONS.find((tool) => tool.function.name === "shell");
    const snippetTool = TOOL_DEFINITIONS.find((tool) => tool.function.name === "run_snippet");
    assert.ok(shellTool);
    assert.ok(snippetTool);
    assert.match(shellTool.function.description, /do not use for reading files, listing directories/i);
    assert.match(snippetTool.function.description, /Do not use as a workaround for simple file reading/i);
  } finally {
    removeDir(root);
  }
});

test("read_file, write_file, and edit_file reject non-regular special files without opening them", async () => {
  const root = tempDir("special-files");
  try {
    const workspace = new Workspace(root, [], { allowOutsideRoots: true });
    const ctx = contextFor(workspace, makeConfig(root));
    const fakePipe = path.join(root, "named-pipe");
    fs.writeFileSync(fakePipe, "placeholder", "utf8");

    // Cross-platform verification with a mocked FIFO/device stat: none of the tools may open or read it.
    const origStat = fs.promises.stat;
    const origOpen = fs.promises.open;
    const origReadFile = fs.promises.readFile;
    let openedSpecial = false;
    fs.promises.stat = async (target, ...rest) => {
      if (path.resolve(String(target)).toLowerCase() === path.resolve(fakePipe).toLowerCase()) {
        return {
          isFile: () => false,
          isDirectory: () => false,
          isFIFO: () => true,
          isCharacterDevice: () => false,
          isBlockDevice: () => false,
          isSocket: () => false,
          isSymbolicLink: () => false,
          size: 0,
          dev: 1,
          ino: 1,
          mtimeMs: 0,
          mode: 0o010600,
        };
      }
      return origStat.call(fs.promises, target, ...rest);
    };
    fs.promises.open = async (target, ...rest) => {
      if (path.resolve(String(target)).toLowerCase() === path.resolve(fakePipe).toLowerCase()) {
        openedSpecial = true;
      }
      return origOpen.call(fs.promises, target, ...rest);
    };
    fs.promises.readFile = async (target, ...rest) => {
      if (path.resolve(String(target)).toLowerCase() === path.resolve(fakePipe).toLowerCase()) {
        openedSpecial = true;
      }
      return origReadFile.call(fs.promises, target, ...rest);
    };
    try {
      const readRes = await executeTool("read_file", { path: "named-pipe" }, ctx);
      assert.equal(readRes.isError, true);
      assert.match(readRes.output, /not a regular file/i);

      const writeRes = await executeTool("write_file", { path: "named-pipe", content: "blocked" }, ctx);
      assert.equal(writeRes.isError, true);
      assert.match(writeRes.output, /not a regular file/i);

      const editRes = await executeTool("edit_file", { path: "named-pipe", old_string: "placeholder", new_string: "blocked" }, ctx);
      assert.equal(editRes.isError, true);
      assert.match(editRes.output, /not a regular file/i);

      assert.equal(openedSpecial, false, "tools must reject special files before opening them");
    } finally {
      fs.promises.stat = origStat;
      fs.promises.open = origOpen;
      fs.promises.readFile = origReadFile;
    }

    // Real OS special device check on Windows (\\.\NUL character device).
    if (process.platform === "win32") {
      const nulRead = await executeTool("read_file", { path: "\\\\.\\NUL" }, ctx);
      assert.equal(nulRead.isError, true);
      assert.match(nulRead.output, /not a regular file/i);
    }
  } finally {
    removeDir(root);
  }
});
