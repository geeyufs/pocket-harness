import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { TurnFileRecorder, parseTurnFileCheckpoint } from "../dist/turnFiles.js";
import { prepareTurnFileTool } from "../dist/tools.js";
import { Workspace } from "../dist/workspace.js";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pocket-turn-files-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workspace = new Workspace(root);
  const file = path.join(workspace.cwd, "example.txt");
  await fs.writeFile(file, "before");
  return { workspace, file, signal: new AbortController().signal };
}

test("a failed file tool does not mark a concurrent edit as restorable", async (t) => {
  const { workspace, file, signal } = await fixture(t);
  let stored;
  const recorder = new TurnFileRecorder(workspace, async (_id, content) => { stored = content; });
  const failure = new Error("Stale target");
  await assert.rejects(recorder.record([file], signal, async () => {
    await fs.writeFile(file, "concurrent edit");
    throw failure;
  }, assert.fail), (error) => error === failure);
  const checkpoint = parseTurnFileCheckpoint(stored, recorder.id);
  assert.match(checkpoint.files[0].issue, /cannot attribute/);
  await assert.rejects(
    prepareTurnFileTool("restore_turn", {}, { workspace, signal }, async () => checkpoint),
    /incomplete/,
  );
  assert.equal(await fs.readFile(file, "utf8"), "concurrent edit");
});

test("a partial folder deletion retains checkpoint issues for entries it removed", async (t) => {
  const { workspace, signal } = await fixture(t);
  const removed = path.join(workspace.cwd, "removed");
  const remaining = path.join(workspace.cwd, "remaining");
  await fs.mkdir(removed);
  await fs.mkdir(remaining);
  let stored;
  const recorder = new TurnFileRecorder(workspace, async (_id, content) => { stored = content; });
  const failure = new Error("Could not remove remaining folder");

  await assert.rejects(recorder.record([], signal, async () => {
    await fs.rmdir(removed);
    throw failure;
  }, assert.fail, [removed, remaining]), (error) => error === failure);
  const checkpoint = parseTurnFileCheckpoint(stored, recorder.id);
  assert.deepEqual(checkpoint.files.map((entry) => entry.path), [removed]);
  assert.match(checkpoint.files[0].issue, /cannot restore/);
  assert.equal((await fs.stat(remaining)).isDirectory(), true);
});

test("checkpoint save failures preserve whether the file operation ran and its original error", async (t) => {
  const { workspace, file, signal } = await fixture(t);
  const diskError = new Error("Disk full");
  const blocked = new TurnFileRecorder(workspace, async () => { throw diskError; });
  await assert.rejects(blocked.record([file], signal, () => fs.writeFile(file, "changed"), assert.fail), /did not run/);
  assert.equal(await fs.readFile(file, "utf8"), "before");

  for (const failMutation of [false, true]) {
    let saves = 0;
    let stored;
    const warnings = [];
    const recorder = new TurnFileRecorder(workspace, async (_id, content) => {
      if (++saves > 1) throw diskError;
      stored = content;
    });
    const failure = new Error("File operation failed after a partial change");
    const content = failMutation ? "partial result" : "successful result";
    const mutation = recorder.record([file], signal, async () => {
      await fs.writeFile(file, content);
      if (failMutation) throw failure;
    }, (message) => warnings.push(message));
    if (failMutation) await assert.rejects(mutation, (error) => error === failure);
    else await mutation;
    assert.equal(await fs.readFile(file, "utf8"), content);
    assert.match(warnings[0], /Could not finish saving/);
    assert.equal(parseTurnFileCheckpoint(stored, recorder.id).files[0].after, undefined);
  }
});

test("diff_turn text can page to a second edit in the middle of a large file", async (t) => {
  const { workspace, file, signal } = await fixture(t);
  const long = "x".repeat(5_000);
  await fs.writeFile(file, `before\n${long}\nold midpoint\n${long}`);
  let stored;
  const recorder = new TurnFileRecorder(workspace, async (_id, content) => { stored = content; });
  await recorder.record([file], signal, () =>
    fs.writeFile(file, `after!\n${long}\nnew midpoint\n${long}`), assert.fail);
  const load = async () => parseTurnFileCheckpoint(stored, recorder.id);
  const args = { path: "example.txt" };
  const first = await prepareTurnFileTool("diff_turn", args, { workspace, signal }, load);
  assert.doesNotMatch(first.result.output, /new midpoint/);
  const offset = Number(/next_offset: (\d+)/u.exec(first.result.output)[1]);
  const second = await prepareTurnFileTool("diff_turn", { ...args, offset }, { workspace, signal }, load);
  assert.match(second.result.output, /old midpoint/);
  assert.match(second.result.output, /new midpoint/);
});
