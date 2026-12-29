import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import * as zlib from "node:zlib";
import { HarnessCore } from "../dist/agent.js";
import { CancelledWithOutputError } from "../dist/agent/types.js";
import { SessionStore } from "../dist/sessionStore.js";
import { TurnFileRecorder, decodeTurnFileBytes, parseTurnFileCheckpoint, sameTurnFileState } from "../dist/turnFiles.js";
import { commitPendingWrites } from "../dist/tools/edit/atomic.js";
import { prepareEdit, prepareTurnFileTool } from "../dist/tools.js";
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
  const warnings = [];
  const recorder = new TurnFileRecorder(workspace, async (_id, content) => { stored = content; });
  const failure = new Error("Stale target");
  await assert.rejects(recorder.record([file], signal, async () => {
    await fs.writeFile(file, "concurrent edit");
    throw failure;
  }, (message) => warnings.push(message)), (error) => error === failure);
  const checkpoint = parseTurnFileCheckpoint(stored, recorder.id);
  assert.equal(checkpoint.incomplete, true);
  assert.equal(checkpoint.omittedPaths, false);
  assert.match(checkpoint.files[0].issue, /cannot attribute/);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Turn checkpoint is incomplete.*example\.txt.*cannot attribute/i);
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
  const warnings = [];
  const recorder = new TurnFileRecorder(workspace, async (_id, content) => { stored = content; });
  const failure = new Error("Could not remove remaining folder");

  await assert.rejects(recorder.record([], signal, async () => {
    await fs.rmdir(removed);
    throw failure;
  }, (message) => warnings.push(message), [removed, remaining]), (error) => error === failure);
  const checkpoint = parseTurnFileCheckpoint(stored, recorder.id);
  assert.equal(checkpoint.incomplete, true);
  assert.equal(checkpoint.omittedPaths, false);
  assert.deepEqual(checkpoint.files.map((entry) => entry.path), [removed]);
  assert.match(checkpoint.files[0].issue, /cannot restore/);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Turn checkpoint is incomplete.*removed.*cannot restore/i);
  assert.doesNotMatch(warnings[0], /remaining/);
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
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Could not finish saving/);
    const partial = parseTurnFileCheckpoint(stored, recorder.id);
    assert.equal(partial.incomplete, true);
    assert.equal(partial.omittedPaths, false);
    assert.equal(partial.files[0].after, undefined);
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

test("compressed checkpoints fit multiple 6 MiB text files cleanly within the 32 MiB turn cap", async (t) => {
  const { workspace, signal } = await fixture(t);
  const file1 = path.join(workspace.cwd, "big1.txt");
  const file2 = path.join(workspace.cwd, "big2.txt");
  const baseText = `${"export const value = 'hello world 0123456789';\n".repeat(140_000)}`; // ~6.3 MiB
  assert.ok(Buffer.byteLength(baseText) > 6 * 1024 * 1024);
  await fs.writeFile(file1, baseText);
  await fs.writeFile(file2, baseText);
  let stored;
  const recorder = new TurnFileRecorder(workspace, async (_id, content) => { stored = content; });
  await recorder.record([file1], signal, () => fs.writeFile(file1, `${baseText}// edit 1\n`), assert.fail);
  await recorder.record([file2], signal, () => fs.writeFile(file2, `${baseText}// edit 2\n`), assert.fail);

  const checkpoint = parseTurnFileCheckpoint(stored, recorder.id);
  assert.equal(checkpoint.incomplete, false);
  assert.equal(checkpoint.files.length, 2);
  assert.equal(checkpoint.files[0].issue, undefined);
  assert.equal(checkpoint.files[1].issue, undefined);
  assert.equal(checkpoint.files[0].before.encoding, "gzip");
  assert.ok(Buffer.byteLength(stored) < 1024 * 1024, "compressed checkpoint for two 6 MiB text files should be well under 1 MiB");

  // Full restore succeeds and brings back exact original content.
  const restore = await prepareTurnFileTool("restore_turn", {}, { workspace, signal }, async () => checkpoint);
  await restore.commit();
  assert.equal(await fs.readFile(file1, "utf8"), baseText);
  assert.equal(await fs.readFile(file2, "utf8"), baseText);
});

test("storage overflow frees overflowing snapshot, preserves earlier files, and allows single-file restore", async (t) => {
  const { workspace, signal } = await fixture(t);
  const file1 = path.join(workspace.cwd, "bin1.dat");
  const file2 = path.join(workspace.cwd, "bin2.dat");
  const file3 = path.join(workspace.cwd, "small.txt");
  const bin1Before = randomBytes(7 * 1024 * 1024);
  const bin1After = randomBytes(7 * 1024 * 1024);
  const bin2Before = randomBytes(7 * 1024 * 1024);
  const bin2After = randomBytes(7 * 1024 * 1024);
  await fs.writeFile(file1, bin1Before);
  await fs.writeFile(file2, bin2Before);
  await fs.writeFile(file3, "small before");

  let stored;
  const warnings = [];
  const recorder = new TurnFileRecorder(workspace, async (_id, content) => { stored = content; });
  await recorder.record([file1], signal, () => fs.writeFile(file1, bin1After), assert.fail);
  // file2's `after` exceeds 31.75 MiB data budget: must mark file2 with storage limit issue, free file2's `before`, and keep file1.
  await recorder.record([file2], signal, () => fs.writeFile(file2, bin2After), (message) => warnings.push(message));
  // file3 is a later small edit that fits because file2's partial `before` snapshot was freed (and must not re-warn about file2).
  await recorder.record([file3], signal, () => fs.writeFile(file3, "small after"), assert.fail);

  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Turn checkpoint is incomplete.*bin2\.dat.*storage limit/i);

  const checkpoint = parseTurnFileCheckpoint(stored, recorder.id);
  assert.equal(checkpoint.incomplete, true);
  assert.equal(checkpoint.omittedPaths, false);
  assert.equal(checkpoint.files.length, 3);
  const entry1 = checkpoint.files.find((f) => f.path === file1);
  const entry2 = checkpoint.files.find((f) => f.path === file2);
  const entry3 = checkpoint.files.find((f) => f.path === file3);
  assert.equal(entry1.issue, undefined);
  assert.ok(entry1.before && entry1.after);
  assert.match(entry2.issue, /storage limit/i);
  assert.equal(entry2.before, undefined, "overflowing file's partial before snapshot must be freed");
  assert.equal(entry2.after, undefined);
  assert.equal(entry3.issue, undefined);
  assert.ok(entry3.before && entry3.after);

  const load = async () => checkpoint;
  // diff_turn shows earlier intact files and the storage-limit issue on file2.
  const diff = await prepareTurnFileTool("diff_turn", {}, { workspace, signal }, load);
  assert.match(diff.result.output, /intact files can still be restored individually/i);
  assert.match(diff.result.output, /bin1\.dat.*modified/);
  assert.match(diff.result.output, /bin2\.dat.*unavailable.*storage limit/i);
  assert.match(diff.result.output, /small\.txt.*modified/);

  // Whole-turn restore is still refused for an incomplete turn.
  await assert.rejects(
    prepareTurnFileTool("restore_turn", {}, { workspace, signal }, load),
    /incomplete/,
  );

  // Single-file restore of the overflowing file itself is refused with its specific issue.
  await assert.rejects(
    prepareTurnFileTool("restore_turn", { path: "bin2.dat" }, { workspace, signal }, load),
    /storage limit/i,
  );

  // Single-file restore of intact files in the same incomplete turn succeeds.
  const restore1 = await prepareTurnFileTool("restore_turn", { path: "bin1.dat" }, { workspace, signal }, load);
  await restore1.commit();
  assert.deepEqual(await fs.readFile(file1), bin1Before);

  const restore3 = await prepareTurnFileTool("restore_turn", { path: "small.txt" }, { workspace, signal }, load);
  await restore3.commit();
  assert.equal(await fs.readFile(file3, "utf8"), "small before");
});

test("serialized JSON overflow evicts only overflowing payloads without wiping earlier files", async (t) => {
  const { workspace, signal } = await fixture(t);
  const file1 = path.join(workspace.cwd, "first.bin");
  const file2 = path.join(workspace.cwd, "second.bin");
  const firstBefore = randomBytes(400);
  const firstAfter = randomBytes(400);
  const secondBefore = randomBytes(400);
  const secondAfter = randomBytes(400);
  await fs.writeFile(file1, firstBefore);
  await fs.writeFile(file2, secondBefore);

  let stored;
  const warnings = [];
  // Tight serialized cap (2200 bytes) with generous fileDataChars so persist() hits the serialized byte check on file2.
  const recorder = new TurnFileRecorder(
    workspace,
    async (_id, content) => { stored = content; },
    { maxCheckpointBytes: 2_200, maxFileDataChars: 2_200 },
  );
  await recorder.record([file1], signal, () => fs.writeFile(file1, firstAfter), assert.fail);
  await recorder.record([file2], signal, () => fs.writeFile(file2, secondAfter), (message) => warnings.push(message));

  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Turn checkpoint is incomplete.*second\.bin.*storage limit/i);
  assert.ok(Buffer.byteLength(stored) <= 2_200);
  const checkpoint = parseTurnFileCheckpoint(stored, recorder.id);
  assert.equal(checkpoint.incomplete, true);
  assert.equal(checkpoint.omittedPaths, false);
  assert.equal(checkpoint.files.length, 2, "must not wipe checkpoint.files on serialized overflow");
  const entry1 = checkpoint.files.find((f) => f.path === file1);
  const entry2 = checkpoint.files.find((f) => f.path === file2);
  assert.equal(entry1.issue, undefined, "earlier captured file must remain intact");
  assert.ok(entry1.before && entry1.after);
  assert.match(entry2.issue, /storage limit/i);
  assert.equal(entry2.before, undefined);
  assert.equal(entry2.after, undefined);
});

test("legacy uncompressed checkpoints stay compatible and gzip bombs are rejected", async (t) => {
  const { workspace, file, signal } = await fixture(t);
  const original = "hello world\n".repeat(100);
  const edited = "edited world\n".repeat(100);
  await fs.writeFile(file, edited);

  // Legacy checkpoint without `encoding` field (plain base64).
  const legacyMode = process.platform === "win32" ? 0 : Number((await fs.lstat(file)).mode & 0o777);
  const legacyId = `${Date.now()}-00000000-0000-0000-0000-000000000001`;
  const legacyCheckpoint = parseTurnFileCheckpoint(
    JSON.stringify({
      id: legacyId,
      cwd: workspace.cwd,
      files: [{
        path: file,
        before: { bytes: Buffer.from(original, "utf8").toString("base64"), mode: legacyMode },
        after: { bytes: Buffer.from(edited, "utf8").toString("base64"), mode: legacyMode },
      }],
      incomplete: false,
    }),
    legacyId,
  );
  // Ensure sameTurnFileState treats raw and gzip-encoded identical payloads as equal.
  const gzippedAfter = {
    bytes: zlib.gzipSync(Buffer.from(edited, "utf8"), { level: 1 }).toString("base64"),
    mode: legacyMode,
    encoding: "gzip",
  };
  assert.equal(sameTurnFileState(legacyCheckpoint.files[0].after, gzippedAfter), true);

  // Restoring a legacy uncompressed checkpoint succeeds cleanly.
  const restore = await prepareTurnFileTool("restore_turn", {}, { workspace, signal }, async () => legacyCheckpoint);
  await restore.commit();
  assert.equal(await fs.readFile(file, "utf8"), original);

  // A gzip snapshot expanding past 8 MiB is rejected by decodeTurnFileBytes.
  const bomb = zlib.gzipSync(Buffer.alloc(9 * 1024 * 1024, 0), { level: 9 }).toString("base64");
  assert.throws(
    () => decodeTurnFileBytes({ bytes: bomb, mode: 0, encoding: "gzip" }),
    /output length|limit|ERR_BUFFER_TOO_LARGE/i,
  );

  // Equivalent gzip snapshots compressed at different levels must compare equal and restore without conflict.
  const sampleText = `${"alpha beta gamma delta 0123456789\n".repeat(400)}`;
  const gzipLevel1 = {
    bytes: zlib.gzipSync(Buffer.from(sampleText, "utf8"), { level: 1 }).toString("base64"),
    mode: legacyMode,
    encoding: "gzip",
  };
  const gzipLevel9 = {
    bytes: zlib.gzipSync(Buffer.from(sampleText, "utf8"), { level: 9 }).toString("base64"),
    mode: legacyMode,
    encoding: "gzip",
  };
  assert.notEqual(gzipLevel1.bytes, gzipLevel9.bytes);
  assert.equal(sameTurnFileState(gzipLevel1, gzipLevel9), true);

  await fs.writeFile(file, sampleText);
  const diffLevelId = `${Date.now()}-00000000-0000-0000-0000-000000000002`;
  const diffLevelCheckpoint = parseTurnFileCheckpoint(
    JSON.stringify({
      id: diffLevelId,
      cwd: workspace.cwd,
      files: [{
        path: file,
        before: { bytes: Buffer.from("before-level", "utf8").toString("base64"), mode: legacyMode },
        after: gzipLevel9,
      }],
      incomplete: false,
    }),
    diffLevelId,
  );
  const diffLevelRestore = await prepareTurnFileTool("restore_turn", { path: "example.txt" }, { workspace, signal }, async () => diffLevelCheckpoint);
  await diffLevelRestore.commit();
  assert.equal(await fs.readFile(file, "utf8"), "before-level");

  // One corrupt gzip snapshot must not abort diff_turn for intact files in the same checkpoint.
  const intactPath = path.join(workspace.cwd, "intact.txt");
  const badPath = path.join(workspace.cwd, "corrupt.txt");
  await fs.writeFile(intactPath, "intact-after");
  await fs.writeFile(badPath, "corrupt-after");
  const mixedId = `${Date.now()}-00000000-0000-0000-0000-000000000003`;
  const mixedCheckpoint = parseTurnFileCheckpoint(
    JSON.stringify({
      id: mixedId,
      cwd: workspace.cwd,
      files: [
        {
          path: badPath,
          before: { bytes: Buffer.from("not-valid-gzip", "utf8").toString("base64"), mode: legacyMode, encoding: "gzip" },
          after: { bytes: Buffer.from("corrupt-after", "utf8").toString("base64"), mode: legacyMode },
        },
        {
          path: intactPath,
          before: { bytes: Buffer.from("intact-before", "utf8").toString("base64"), mode: legacyMode },
          after: { bytes: Buffer.from("intact-after", "utf8").toString("base64"), mode: legacyMode },
        },
      ],
      incomplete: false,
    }),
    mixedId,
  );
  const mixedDiff = await prepareTurnFileTool("diff_turn", {}, { workspace, signal }, async () => mixedCheckpoint);
  assert.match(mixedDiff.result.output, /corrupt\.txt.*unavailable.*invalid or corrupt snapshot/i);
  assert.match(mixedDiff.result.output, /intact\.txt.*modified/);
  await assert.rejects(
    prepareTurnFileTool("restore_turn", { path: "corrupt.txt" }, { workspace, signal }, async () => mixedCheckpoint),
    /invalid or corrupt snapshot/i,
  );
  const intactRestore = await prepareTurnFileTool("restore_turn", { path: "intact.txt" }, { workspace, signal }, async () => mixedCheckpoint);
  await intactRestore.commit();
  assert.equal(await fs.readFile(intactPath, "utf8"), "intact-before");
});

test("new metadata-only overflow drops new entries instead of stripping earlier intact snapshots", async (t) => {
  const { workspace, signal } = await fixture(t);
  const file1 = path.join(workspace.cwd, "keep.bin");
  const keepBefore = randomBytes(350);
  const keepAfter = randomBytes(350);
  await fs.writeFile(file1, keepBefore);

  let stored;
  const recorder = new TurnFileRecorder(
    workspace,
    async (_id, content) => { stored = content; },
    { maxCheckpointBytes: 1_500, maxFileDataChars: 1_500 },
  );
  await recorder.record([file1], signal, () => fs.writeFile(file1, keepAfter), assert.fail);
  const firstStoredSize = Buffer.byteLength(stored);
  assert.ok(firstStoredSize < 1_500);

  // Add several newly touched unrestorable entries with long paths (no payloads) that overflow 1,500 bytes,
  // while ALSO revisiting file1 in the same mixed batch.
  const longPaths = Array.from({ length: 8 }, (_, i) => path.join(workspace.cwd, `${"d".repeat(60)}-${i}`));
  const keepAfter2 = randomBytes(350);
  const warnings = [];
  await recorder.record([file1], signal, () => fs.writeFile(file1, keepAfter2), (message) => warnings.push(message), longPaths);

  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Turn checkpoint is incomplete.*8 paths cannot be restored/i);
  assert.ok(Buffer.byteLength(stored) <= 1_500);
  const checkpoint = parseTurnFileCheckpoint(stored, recorder.id);
  assert.equal(checkpoint.incomplete, true);
  assert.equal(checkpoint.omittedPaths, true);
  const kept = checkpoint.files.find((f) => f.path === file1);
  assert.ok(kept, "earlier file must still be recorded");
  assert.equal(kept.issue, undefined, "revisited earlier file must not lose its snapshot to overflowing new metadata");
  assert.ok(kept.before && kept.after);
  assert.deepEqual(decodeTurnFileBytes(kept.before), keepBefore);
  assert.deepEqual(decodeTurnFileBytes(kept.after), keepAfter2);

  // A path dropped during overflow cannot later receive a fresh partial restore point if edited again in the same turn.
  const droppedPath = longPaths.at(-1);
  assert.equal(checkpoint.files.some((f) => f.path === droppedPath), false);
  await fs.writeFile(droppedPath, "mid-turn state");
  const secondWarnings = [];
  await recorder.record([droppedPath], signal, () => fs.writeFile(droppedPath, "later edit"), (message) => secondWarnings.push(message));
  assert.equal(secondWarnings.length, 1);
  assert.match(secondWarnings[0], /Turn checkpoint is incomplete/i);
  const afterSecondEdit = parseTurnFileCheckpoint(stored, recorder.id);
  assert.equal(afterSecondEdit.files.some((f) => f.path === droppedPath), false, "dropped path must stay dropped for the rest of the turn");
  await assert.rejects(
    prepareTurnFileTool("restore_turn", { path: path.basename(droppedPath) }, { workspace, signal }, async () => afterSecondEdit),
    /incomplete and did not record/i,
  );
});

test("lazy restore rollback cleanly reverts replaced and recreated files when a later file fails", async (t) => {
  const { workspace, signal } = await fixture(t);
  const replaced = path.join(workspace.cwd, "replaced.txt");
  const recreated = path.join(workspace.cwd, "recreated.txt");
  const failing = path.join(workspace.cwd, "failing.txt");
  await fs.writeFile(replaced, "post-turn-replaced");
  await fs.writeFile(failing, "changed-concurrently");

  await assert.rejects(
    commitPendingWrites(
      [
        {
          filePath: replaced,
          original: "",
          loadOriginalBytes: () => Buffer.from("post-turn-replaced", "utf8"),
          existed: true,
          deleted: false,
          text: "",
          loadBytes: () => Buffer.from("pre-turn-replaced", "utf8"),
          replacements: 0,
        },
        {
          filePath: recreated,
          original: "",
          existed: false,
          deleted: false,
          text: "",
          loadBytes: () => Buffer.from("pre-turn-recreated", "utf8"),
          replacements: 0,
        },
        {
          filePath: failing,
          original: "",
          loadOriginalBytes: () => Buffer.from("stale-expected", "utf8"),
          existed: true,
          deleted: false,
          text: "",
          loadBytes: () => Buffer.from("pre-turn-failing", "utf8"),
          replacements: 0,
        },
      ],
      signal,
    ),
    (err) => err instanceof Error && /modified by another process/i.test(err.message) && !/Partial rollback warning/i.test(err.message),
  );
  // Both earlier lazy restores must have rolled back cleanly without false concurrent-change errors.
  assert.equal(await fs.readFile(replaced, "utf8"), "post-turn-replaced");
  await assert.rejects(fs.stat(recreated), { code: "ENOENT" });
});

test("mixed batch preserves earlier file over new file, handles revert-to-original near cap, and drops unrestorable metadata first", async (t) => {
  const { workspace, signal } = await fixture(t);

  // 1. Mixed batch: revisiting file1 + adding new file2 near payload limit must preserve file1 and evict file2.
  const file1 = path.join(workspace.cwd, "earlier.bin");
  const file2 = path.join(workspace.cwd, "newcomer.bin");
  const f1Before = randomBytes(750);
  const f1After1 = randomBytes(750);
  const f1After2 = randomBytes(750);
  const f2Before = randomBytes(750);
  const f2After = randomBytes(750);
  await fs.writeFile(file1, f1Before);
  await fs.writeFile(file2, f2Before);

  let stored1;
  const rec1 = new TurnFileRecorder(
    workspace,
    async (_id, content) => { stored1 = content; },
    { maxCheckpointBytes: 4_000, maxFileDataChars: 2_400 },
  );
  await rec1.record([file1], signal, () => fs.writeFile(file1, f1After1), assert.fail);
  const warnings1 = [];
  await rec1.record([file1, file2], signal, async () => {
    await fs.writeFile(file1, f1After2);
    await fs.writeFile(file2, f2After);
  }, (message) => warnings1.push(message));
  assert.equal(warnings1.length, 1);
  assert.match(warnings1[0], /Turn checkpoint is incomplete.*newcomer\.bin.*storage limit/i);
  const cp1 = parseTurnFileCheckpoint(stored1, rec1.id);
  assert.equal(cp1.incomplete, true);
  assert.equal(cp1.omittedPaths, false);
  const e1 = cp1.files.find((f) => f.path === file1);
  const e2 = cp1.files.find((f) => f.path === file2);
  assert.equal(e1.issue, undefined, "previously intact file must stay restorable over new file in mixed batch");
  assert.deepEqual(decodeTurnFileBytes(e1.before), f1Before);
  assert.deepEqual(decodeTurnFileBytes(e1.after), f1After2);
  assert.match(e2.issue, /storage limit/i);
  assert.equal(e2.before, undefined);

  // 2. Reverting a file back to its original contents near the payload cap removes it cleanly instead of failing with storage limit.
  const bigKeep = path.join(workspace.cwd, "keep-big.bin");
  const reverted = path.join(workspace.cwd, "reverted.bin");
  const bigBefore = randomBytes(700);
  const bigAfter = randomBytes(700);
  const revBefore = randomBytes(400);
  const revMid = randomBytes(200);
  await fs.writeFile(bigKeep, bigBefore);
  await fs.writeFile(reverted, revBefore);

  let stored2;
  // 1872 (bigKeep) + 536 (revBefore) + 268 (revMid) = 2676 <= 2700;
  // reverting back to revBefore would need 2408 + 536 = 2944 > 2700 if charged before checking equality.
  const rec2 = new TurnFileRecorder(
    workspace,
    async (_id, content) => { stored2 = content; },
    { maxCheckpointBytes: 4_000, maxFileDataChars: 2_700 },
  );
  await rec2.record([bigKeep], signal, () => fs.writeFile(bigKeep, bigAfter), assert.fail);
  await rec2.record([reverted], signal, () => fs.writeFile(reverted, revMid), assert.fail);
  // Now revert `reverted` back to `revBefore` while fileDataChars is at exact capacity (1872 + 536 = 2408, with revMid slightly larger or at 450 bytes).
  await rec2.record([reverted], signal, () => fs.writeFile(reverted, revBefore), assert.fail);
  const cp2 = parseTurnFileCheckpoint(stored2, rec2.id);
  assert.equal(cp2.incomplete, false);
  assert.deepEqual(cp2.files.map((f) => f.path), [bigKeep], "reverted file should be removed cleanly");
  const fullRestore2 = await prepareTurnFileTool("restore_turn", {}, { workspace, signal }, async () => cp2);
  await fullRestore2.commit();
  assert.deepEqual(await fs.readFile(bigKeep), bigBefore);

  // 3. Serialized overflow drops newly added unrestorable metadata entries BEFORE stripping a usable new file snapshot.
  const usable = path.join(workspace.cwd, "usable.txt");
  const unrestorableLong = path.join(workspace.cwd, "u".repeat(120));
  await fs.writeFile(usable, "u-before");
  let stored3;
  const rec3 = new TurnFileRecorder(
    workspace,
    async (_id, content) => { stored3 = content; },
    { maxCheckpointBytes: 420, maxFileDataChars: 420 },
  );
  const warnings3 = [];
  await rec3.record([usable], signal, () => fs.writeFile(usable, "u-after"), (message) => warnings3.push(message), [unrestorableLong]);
  assert.equal(warnings3.length, 1);
  assert.match(warnings3[0], /Turn checkpoint is incomplete.*cannot restore/i);
  assert.ok(Buffer.byteLength(stored3) <= 420);
  const cp3 = parseTurnFileCheckpoint(stored3, rec3.id);
  assert.equal(cp3.incomplete, true);
  assert.equal(cp3.omittedPaths, true);
  const usableEntry = cp3.files.find((f) => f.path === usable);
  assert.ok(usableEntry, "usable new file must be preserved when unrestorable metadata overflows");
  assert.equal(usableEntry.issue, undefined);
  assert.equal(decodeTurnFileBytes(usableEntry.before).toString("utf8"), "u-before");
  assert.equal(decodeTurnFileBytes(usableEntry.after).toString("utf8"), "u-after");
  assert.equal(cp3.files.some((f) => f.path === unrestorableLong), false);
});

test("diff_turn lists many large compressed files asynchronously without decoding past the preview budget", async (t) => {
  const { workspace } = await fixture(t);
  const bigLine = "const x = '0123456789abcdef';\n".repeat(400); // ~12 KiB
  const gzBefore = {
    bytes: zlib.gzipSync(Buffer.from(bigLine, "utf8"), { level: 1 }).toString("base64"),
    mode: 0,
    encoding: "gzip",
  };
  const gzAfter = {
    bytes: zlib.gzipSync(Buffer.from(`${bigLine}// changed\n`, "utf8"), { level: 1 }).toString("base64"),
    mode: 0,
    encoding: "gzip",
  };
  const manyId = `${Date.now()}-00000000-0000-0000-0000-000000000004`;
  const files = Array.from({ length: 30 }, (_, i) => ({
    path: path.join(workspace.cwd, `file-${i}.ts`),
    before: gzBefore,
    after: gzAfter,
  }));
  const cp = parseTurnFileCheckpoint(
    JSON.stringify({ id: manyId, cwd: workspace.cwd, files, incomplete: false }),
    manyId,
  );
  const diff = await prepareTurnFileTool("diff_turn", {}, { workspace, signal: new AbortController().signal }, async () => cp);
  assert.match(diff.result.output, /file-0\.ts.*modified/);
  assert.match(diff.result.output, /file-29\.ts.*modified/);

  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    prepareTurnFileTool("diff_turn", {}, { workspace, signal: aborted.signal }, async () => cp),
    /abort/i,
  );
});

test("editing a file over 8 MiB marks the checkpoint incomplete, warns immediately, and preserves single-file restore", async (t) => {
  const { workspace, signal } = await fixture(t);
  const oversized = path.join(workspace.cwd, "oversized.txt");
  const intact = path.join(workspace.cwd, "intact.txt");
  const untouched = path.join(workspace.cwd, "untouched.txt");
  await fs.writeFile(oversized, Buffer.alloc(8 * 1024 * 1024 + 1, 0x61));
  await fs.writeFile(intact, "intact-before");
  await fs.writeFile(untouched, "untouched");

  let stored;
  const warnings = [];
  const recorder = new TurnFileRecorder(workspace, async (_id, content) => { stored = content; });
  await recorder.record([oversized], signal, async () => {
    await fs.writeFile(oversized, Buffer.alloc(8 * 1024 * 1024 + 1, 0x62));
  }, (message) => warnings.push(message));

  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Turn checkpoint is incomplete.*oversized\.txt.*8 MiB checkpoint limit/i);

  const afterOversized = parseTurnFileCheckpoint(stored, recorder.id);
  assert.equal(afterOversized.incomplete, true);
  assert.equal(afterOversized.omittedPaths, false);
  assert.equal(afterOversized.files.length, 1);
  assert.equal(afterOversized.files[0].before, undefined);
  assert.equal(afterOversized.files[0].after, undefined);
  assert.match(afterOversized.files[0].issue, /8 MiB checkpoint limit/i);

  // Editing another intact file in the same turn succeeds without re-warning about oversized.txt.
  await recorder.record([intact], signal, () => fs.writeFile(intact, "intact-after"), assert.fail);
  const combined = parseTurnFileCheckpoint(stored, recorder.id);
  assert.equal(combined.incomplete, true);
  assert.equal(combined.omittedPaths, false);

  const load = async () => combined;
  await assert.rejects(prepareTurnFileTool("restore_turn", {}, { workspace, signal }, load), /incomplete/);
  await assert.rejects(
    prepareTurnFileTool("restore_turn", { path: "oversized.txt" }, { workspace, signal }, load),
    /8 MiB checkpoint limit/i,
  );

  // Untouched file is not falsely reported as dropped when omittedPaths is false.
  const untouchedRestore = await prepareTurnFileTool("restore_turn", { path: "untouched.txt" }, { workspace, signal }, load);
  assert.match(untouchedRestore.result.output, /no recorded changes left to restore/i);

  // Intact file in the same turn can still be restored individually.
  const intactRestore = await prepareTurnFileTool("restore_turn", { path: "intact.txt" }, { workspace, signal }, load);
  await intactRestore.commit();
  assert.equal(await fs.readFile(intact, "utf8"), "intact-before");

  // Legacy checkpoints with incomplete: true and no omittedPaths field still treat missing paths as omitted,
  // even when checkpoint.files also contains a recorded file issue.
  const legacyId = `${Date.now()}-00000000-0000-0000-0000-000000000005`;
  const legacyIncomplete = parseTurnFileCheckpoint(
    JSON.stringify({
      id: legacyId,
      cwd: workspace.cwd,
      files: [{ path: oversized, issue: "File exceeds the 8 MiB checkpoint limit." }],
      incomplete: true,
    }),
    legacyId,
  );
  await assert.rejects(
    prepareTurnFileTool("restore_turn", { path: "untouched.txt" }, { workspace, signal }, async () => legacyIncomplete),
    /incomplete and did not record/i,
  );
});

test("growing a file past 8 MiB during an edit clears partial data, marks incomplete, and warns", async (t) => {
  const { workspace, signal } = await fixture(t);
  const growing = path.join(workspace.cwd, "growing.bin");
  await fs.writeFile(growing, Buffer.alloc(1024, 0x61));

  let stored;
  const warnings = [];
  const recorder = new TurnFileRecorder(workspace, async (_id, content) => { stored = content; });
  await recorder.record([growing], signal, async () => {
    await fs.writeFile(growing, Buffer.alloc(8 * 1024 * 1024 + 1, 0x62));
  }, (message) => warnings.push(message));

  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Turn checkpoint is incomplete.*growing\.bin.*8 MiB checkpoint limit/i);

  const checkpoint = parseTurnFileCheckpoint(stored, recorder.id);
  assert.equal(checkpoint.incomplete, true);
  assert.equal(checkpoint.omittedPaths, false);
  assert.equal(checkpoint.files.length, 1);
  assert.equal(checkpoint.files[0].before, undefined, "partial before snapshot should be cleared when after exceeds 8 MiB");
  assert.equal(checkpoint.files[0].after, undefined);
  assert.match(checkpoint.files[0].issue, /8 MiB checkpoint limit/i);
});

test("dropping a new overflowing path near an intact checkpoint size does not evict the earlier snapshot", async (t) => {
  const { workspace, signal } = await fixture(t);
  const earlier = path.join(workspace.cwd, "earlier-keep.bin");
  const earlierBefore = randomBytes(150);
  const earlierAfter = randomBytes(150);
  await fs.writeFile(earlier, earlierBefore);

  // Measure the exact serialized checkpoint size for `earlier` alone.
  let measured;
  const probe = new TurnFileRecorder(workspace, async (_id, content) => { measured = content; });
  await probe.record([earlier], signal, () => fs.writeFile(earlier, earlierAfter), assert.fail);
  const exactSize = Buffer.byteLength(measured);

  // Reset file and use a cap only 5 bytes above `exactSize`: adding a second file overflows and drops the new entry,
  // omitting `omittedPaths` so the earlier intact snapshot is not evicted.
  await fs.writeFile(earlier, earlierBefore);
  let stored;
  const warnings = [];
  const recorder = new TurnFileRecorder(
    workspace,
    async (_id, content) => { stored = content; },
    { maxCheckpointBytes: exactSize + 5, maxFileDataChars: exactSize + 500 },
  );
  await recorder.record([earlier], signal, () => fs.writeFile(earlier, earlierAfter), assert.fail);
  assert.equal(parseTurnFileCheckpoint(stored, recorder.id).incomplete, false);

  const filler = path.join(workspace.cwd, `${"f".repeat(80)}.txt`);
  await fs.writeFile(filler, "x");
  await recorder.record([filler], signal, () => fs.writeFile(filler, "y"), (message) => warnings.push(message));

  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /f{20,}\.txt.*storage limit/i);
  assert.doesNotMatch(warnings[0], /earlier-keep\.bin/);
  const cp = parseTurnFileCheckpoint(stored, recorder.id);
  assert.equal(cp.incomplete, true);
  assert.equal(cp.omittedPaths, true);
  const earlierEntry = cp.files.find((f) => f.path === earlier);
  assert.ok(earlierEntry);
  assert.equal(earlierEntry.issue, undefined, "earlier intact snapshot must remain intact");
  assert.deepEqual(decodeTurnFileBytes(earlierEntry.before), earlierBefore);
  assert.deepEqual(decodeTurnFileBytes(earlierEntry.after), earlierAfter);
  // Single-file restore of the dropped path still reports it as omitted.
  await assert.rejects(
    prepareTurnFileTool("restore_turn", { path: path.basename(filler) }, { workspace, signal }, async () => cp),
    /incomplete and did not record/i,
  );
});

test("omittedPaths: false is dropped before evicting an unrelated intact earlier snapshot", async (t) => {
  const { workspace, signal } = await fixture(t);
  const earlier = path.join(workspace.cwd, "earlier-keep.bin");
  const tiny = path.join(workspace.cwd, "t.txt");
  const earlierBefore = randomBytes(120);
  const earlierAfter = randomBytes(120);
  await fs.writeFile(earlier, earlierBefore);
  await fs.writeFile(tiny, "");

  // Measure the exact serialized checkpoint size with `earlier` + `tiny` ("" -> "a").
  // Replacing `tiny`'s payloads with STORAGE_LIMIT_ISSUE fits without `omittedPaths: false` (-14 bytes),
  // whereas keeping `,"omittedPaths":false` (+21 bytes) would exceed `exactSize + 2`.
  let measured;
  const probe = new TurnFileRecorder(workspace, async (_id, content) => { measured = content; });
  await probe.record([earlier], signal, () => fs.writeFile(earlier, earlierAfter), assert.fail);
  await probe.record([tiny], signal, () => fs.writeFile(tiny, "a"), assert.fail);
  const exactSize = Buffer.byteLength(measured);

  await fs.writeFile(earlier, earlierBefore);
  await fs.writeFile(tiny, "");
  let stored;
  const warnings = [];
  const recorder = new TurnFileRecorder(
    workspace,
    async (_id, content) => { stored = content; },
    { maxCheckpointBytes: exactSize + 2, maxFileDataChars: exactSize + 500 },
  );
  await recorder.record([earlier], signal, () => fs.writeFile(earlier, earlierAfter), assert.fail);
  await recorder.record([tiny], signal, () => fs.writeFile(tiny, "a"), assert.fail);
  assert.equal(parseTurnFileCheckpoint(stored, recorder.id).incomplete, false);

  await recorder.record([tiny], signal, () => fs.writeFile(tiny, randomBytes(300)), (message) => warnings.push(message));

  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /t\.txt.*storage limit/i);
  assert.doesNotMatch(warnings[0], /earlier-keep\.bin/);
  const cp = parseTurnFileCheckpoint(stored, recorder.id);
  assert.equal(cp.incomplete, true);
  assert.equal(cp.omittedPaths, false);
  const earlierEntry = cp.files.find((f) => f.path === earlier);
  assert.ok(earlierEntry);
  assert.equal(earlierEntry.issue, undefined, "omittedPaths: false must not evict an unrelated intact snapshot");
  assert.deepEqual(decodeTurnFileBytes(earlierEntry.before), earlierBefore);
  assert.deepEqual(decodeTurnFileBytes(earlierEntry.after), earlierAfter);
  // Untouched paths must still be distinguished from omitted paths (no false "did not record" error).
  const untouched = path.join(workspace.cwd, "untouched.txt");
  await fs.writeFile(untouched, "untouched");
  const untouchedRestore = await prepareTurnFileTool("restore_turn", { path: "untouched.txt" }, { workspace, signal }, async () => cp);
  assert.match(untouchedRestore.result.output, /no recorded changes left to restore/i);
});

test("serialized overflow that genuinely evicts an earlier intact file warns about the evicted file", async (t) => {
  const { workspace, signal } = await fixture(t);
  const earlier = path.join(workspace.cwd, "earlier-keep.bin");
  const created = path.join(workspace.cwd, "c.txt");
  const earlierBefore = randomBytes(120);
  const earlierAfter = randomBytes(120);
  await fs.writeFile(earlier, earlierBefore);

  // Measure the exact serialized checkpoint size with `earlier` + newly created empty `c.txt` (`before: null`, `after: ""`).
  // Replacing `c.txt`'s 42-byte before/after with 50-byte STORAGE_LIMIT_ISSUE grows the JSON even without `omittedPaths: false`,
  // genuinely forcing step 4 to strip `earlier`.
  let measured;
  const probe = new TurnFileRecorder(workspace, async (_id, content) => { measured = content; });
  await probe.record([earlier], signal, () => fs.writeFile(earlier, earlierAfter), assert.fail);
  await probe.record([created], signal, () => fs.writeFile(created, ""), assert.fail);
  const exactSize = Buffer.byteLength(measured);

  await fs.writeFile(earlier, earlierBefore);
  await fs.unlink(created);
  let stored;
  const warnings = [];
  const recorder = new TurnFileRecorder(
    workspace,
    async (_id, content) => { stored = content; },
    { maxCheckpointBytes: exactSize + 2, maxFileDataChars: exactSize + 500 },
  );
  await recorder.record([earlier], signal, () => fs.writeFile(earlier, earlierAfter), assert.fail);
  await recorder.record([created], signal, () => fs.writeFile(created, ""), assert.fail);
  assert.equal(parseTurnFileCheckpoint(stored, recorder.id).incomplete, false);

  await recorder.record([created], signal, () => fs.writeFile(created, randomBytes(300)), (message) => warnings.push(message));

  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /earlier-keep\.bin.*storage limit/i);
  const cp = parseTurnFileCheckpoint(stored, recorder.id);
  assert.equal(cp.incomplete, true);
  const earlierEntry = cp.files.find((f) => f.path === earlier);
  assert.ok(earlierEntry);
  assert.match(earlierEntry.issue, /storage limit/i);
});

test("a failed no-op edit on the 201st file preserves a full 200-file checkpoint without warning", async (t) => {
  const { workspace, signal } = await fixture(t);
  let stored;
  const recorder = new TurnFileRecorder(workspace, async (_id, content) => { stored = content; });
  const batch = [];
  for (let i = 0; i < 200; i++) {
    const f = path.join(workspace.cwd, `f-${i}.txt`);
    await fs.writeFile(f, `before-${i}`);
    batch.push(f);
  }
  await recorder.record(batch, signal, async () => {
    for (let i = 0; i < 200; i++) await fs.writeFile(batch[i], `after-${i}`);
  }, assert.fail);
  assert.equal(parseTurnFileCheckpoint(stored, recorder.id).incomplete, false);

  const extra = path.join(workspace.cwd, "f-200.txt");
  await fs.writeFile(extra, "before-200");
  const failure = new Error("Failed before writing");
  await assert.rejects(
    recorder.record([extra], signal, async () => { throw failure; }, assert.fail),
    (error) => error === failure,
  );

  const checkpoint = parseTurnFileCheckpoint(stored, recorder.id);
  assert.equal(checkpoint.incomplete, false);
  assert.equal(checkpoint.files.length, 200);
  const restore = await prepareTurnFileTool("restore_turn", {}, { workspace, signal }, async () => checkpoint);
  await restore.commit();
  assert.equal(await fs.readFile(batch[0], "utf8"), "before-0");
  assert.equal(await fs.readFile(batch[199], "utf8"), "before-199");
});

test("checkpointed apply_patch with deletionProtection still enforces final target validation", async (t) => {
  const { workspace, signal } = await fixture(t);
  const target = path.join(workspace.cwd, "target.txt");
  const movedTarget = path.join(workspace.cwd, "moved-target.txt");
  await fs.writeFile(target, "before\n");
  await fs.writeFile(movedTarget, "other\n");
  const patch = ["--- a/target.txt", "+++ b/target.txt", "@@ -1 +1 @@", "-before", "+after", ""].join("\n");

  const context = {
    workspace,
    config: { debug: false, dataDir: workspace.cwd },
    signal,
    deletionProtection: {
      protect: async (_groups, _verify, commit) => commit(),
    },
  };
  const prepared = await prepareEdit("apply_patch", { patch }, context);
  assert.ok(prepared.commitWithCheckpoint, "expected commitWithCheckpoint when deletionProtection is enabled");

  // Simulate target path resolving differently after preview (e.g., workspace.resolve returns another path).
  const originalResolve = workspace.resolve.bind(workspace);
  workspace.resolve = (candidate, mode) =>
    path.relative(candidate, target) === "" ? movedTarget : originalResolve(candidate, mode);

  let recorded = false;
  await assert.rejects(
    prepared.commitWithCheckpoint(async (mutate) => {
      recorded = true;
      await mutate();
    }),
    /Edit target changed after preview/i,
  );
  assert.equal(recorded, false);
  assert.equal(await fs.readFile(target, "utf8"), "before\n");
});

test("a failed no-op mutation on an oversized file preserves an earlier complete checkpoint without warning", async (t) => {
  const { workspace, signal } = await fixture(t);
  const small = path.join(workspace.cwd, "small.txt");
  const oversized = path.join(workspace.cwd, "oversized.bin");
  await fs.writeFile(small, "small-before");
  await fs.writeFile(oversized, Buffer.alloc(8 * 1024 * 1024 + 1, 0x61));

  let stored;
  const recorder = new TurnFileRecorder(workspace, async (_id, content) => { stored = content; });
  await recorder.record([small], signal, () => fs.writeFile(small, "small-after"), assert.fail);

  const decline = new Error("Deletion cancelled. Nothing was deleted.");
  await assert.rejects(
    recorder.record([oversized], signal, async () => { throw decline; }, assert.fail),
    (error) => error === decline,
  );

  const checkpoint = parseTurnFileCheckpoint(stored, recorder.id);
  assert.equal(checkpoint.incomplete, false);
  assert.deepEqual(checkpoint.files.map((entry) => entry.path), [small]);

  const restore = await prepareTurnFileTool("restore_turn", {}, { workspace, signal }, async () => checkpoint);
  await restore.commit();
  assert.equal(await fs.readFile(small, "utf8"), "small-before");
});

test("cancelling a partial delete after removing an oversized file includes the checkpoint warning in both result and terminal update", async (t) => {
  const { workspace } = await fixture(t);
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "pocket-turn-files-data-"));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));

  const batchDir = path.join(workspace.cwd, "batch");
  await fs.mkdir(batchDir);
  const oversized = path.join(batchDir, "a-oversized.bin");
  const second = path.join(batchDir, "z-second.txt");
  await fs.writeFile(oversized, Buffer.alloc(8 * 1024 * 1024 + 1, 0x61));
  await fs.writeFile(second, "second");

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
    recycleBinEnabled: false,
    trustedExtensionDirs: [],
    fullAccess: true,
    debug: false,
  }, store);

  const session = await core.newSession(workspace.cwd, [], undefined, { fullAccess: true, persist: false });
  let stored;
  const turnFiles = new TurnFileRecorder(workspace, async (_id, content) => { stored = content; });
  const controller = new AbortController();
  const events = [];
  const host = {
    emit: async (event) => { events.push(event); },
    requestPermission: async () => "allow",
  };

  const originalUnlink = fsSync.promises.unlink;
  let abortedAfterFirst = false;
  fsSync.promises.unlink = async (target, ...rest) => {
    await originalUnlink.call(fsSync.promises, target, ...rest);
    if (!abortedAfterFirst && path.basename(String(target)) === "a-oversized.bin") {
      abortedAfterFirst = true;
      controller.abort();
    }
  };
  t.after(() => { fsSync.promises.unlink = originalUnlink; });

  await assert.rejects(
    core.rt.toolRunner.runToolCall(
      session,
      { id: "call_del", name: "delete_file", arguments: JSON.stringify({ path: "batch" }) },
      host,
      controller.signal,
      [],
      [],
      undefined,
      { turnFiles },
    ),
    (error) => {
      assert.ok(error instanceof CancelledWithOutputError, `expected CancelledWithOutputError, got ${error}`);
      assert.match(error.output, /Cancelled\. Deleted \d+ item\(s\)/i);
      assert.match(error.output, /Turn checkpoint is incomplete.*a-oversized\.bin.*8 MiB checkpoint limit/i);
      return true;
    },
  );

  assert.equal(abortedAfterFirst, true);
  await assert.rejects(fs.stat(oversized), { code: "ENOENT" });
  const checkpoint = parseTurnFileCheckpoint(stored, turnFiles.id);
  assert.equal(checkpoint.incomplete, true);
  assert.equal(checkpoint.omittedPaths, false);

  const terminalUpdate = events.findLast((event) => event.type === "tool_call_update" && event.status === "failed");
  assert.ok(terminalUpdate, "expected failed terminal tool_call_update");
  const updateText = JSON.stringify(terminalUpdate.content);
  assert.match(updateText, /Cancelled\. Deleted \d+ item\(s\)/i);
  assert.match(updateText, /Turn checkpoint is incomplete.*a-oversized\.bin.*8 MiB checkpoint limit/i);
});

test("pre-edit lstat I/O error at 200-file limit does not mark a partial deletion complete", async (t) => {
  const { workspace, signal } = await fixture(t);
  let stored;
  let injected = false;
  const recorder = new TurnFileRecorder(workspace, async (_id, content) => { stored = content; }, {
    lstat: async (target) => {
      if (!injected && path.basename(target) === "io-200.txt") {
        injected = true;
        const err = new Error("Transient I/O error");
        err.code = "EIO";
        throw err;
      }
      return fs.lstat(target, { bigint: true });
    },
  });
  const batch = [];
  for (let i = 0; i < 200; i++) {
    const f = path.join(workspace.cwd, `io-${i}.txt`);
    await fs.writeFile(f, `before-${i}`);
    batch.push(f);
  }
  await recorder.record(batch, signal, async () => {
    for (let i = 0; i < 200; i++) await fs.writeFile(batch[i], `after-${i}`);
  }, assert.fail);

  const extra = path.join(workspace.cwd, "io-200.txt");
  await fs.writeFile(extra, "will-be-deleted");

  const warnings = [];
  const failure = new Error("Failed after deleting extra");
  await assert.rejects(
    recorder.record([extra], signal, async () => {
      await fs.unlink(extra);
      throw failure;
    }, (message) => warnings.push(message)),
    (error) => error === failure,
  );

  assert.equal(injected, true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Turn checkpoint is incomplete.*io-200\.txt/i);
  const cp = parseTurnFileCheckpoint(stored, recorder.id);
  assert.equal(cp.incomplete, true);
  await assert.rejects(prepareTurnFileTool("restore_turn", {}, { workspace, signal }, async () => cp), /incomplete/);
});

test("a failed no-op dropped by pre-mutate byte limit preserves an earlier complete checkpoint without warning", async (t) => {
  const { workspace, signal } = await fixture(t);
  const earlier = path.join(workspace.cwd, "earlier.bin");
  const earlierBefore = randomBytes(150);
  const earlierAfter = randomBytes(150);
  await fs.writeFile(earlier, earlierBefore);

  let measured;
  const probe = new TurnFileRecorder(workspace, async (_id, content) => { measured = content; });
  await probe.record([earlier], signal, () => fs.writeFile(earlier, earlierAfter), assert.fail);
  const exactSize = Buffer.byteLength(measured);

  await fs.writeFile(earlier, earlierBefore);
  let stored;
  const recorder = new TurnFileRecorder(
    workspace,
    async (_id, content) => { stored = content; },
    { maxCheckpointBytes: exactSize + 5, maxFileDataChars: exactSize + 500 },
  );
  await recorder.record([earlier], signal, () => fs.writeFile(earlier, earlierAfter), assert.fail);
  assert.equal(parseTurnFileCheckpoint(stored, recorder.id).incomplete, false);

  const filler = path.join(workspace.cwd, `${"g".repeat(80)}.txt`);
  await fs.writeFile(filler, "unchanged");
  const failure = new Error("Failed before writing filler");
  await assert.rejects(
    recorder.record([filler], signal, async () => { throw failure; }, assert.fail),
    (error) => error === failure,
  );

  const cp = parseTurnFileCheckpoint(stored, recorder.id);
  assert.equal(cp.incomplete, false);
  assert.deepEqual(cp.files.map((entry) => entry.path), [earlier]);
  const restore = await prepareTurnFileTool("restore_turn", {}, { workspace, signal }, async () => cp);
  await restore.commit();
  assert.deepEqual(await fs.readFile(earlier), earlierBefore);
});

test("a failed retry at the serialized byte limit preserves the target's earlier valid restore point", async (t) => {
  const { workspace, signal } = await fixture(t);
  const target = path.join(workspace.cwd, "target.bin");
  const targetBefore = randomBytes(120);
  const targetAfter = randomBytes(120);
  await fs.writeFile(target, targetBefore);

  let measured;
  const probe = new TurnFileRecorder(workspace, async (_id, content) => { measured = content; });
  await probe.record([target], signal, () => fs.writeFile(target, targetAfter), assert.fail);
  const exactSize = Buffer.byteLength(measured);

  await fs.writeFile(target, targetBefore);
  let stored;
  const recorder = new TurnFileRecorder(
    workspace,
    async (_id, content) => { stored = content; },
    { maxCheckpointBytes: exactSize, maxFileDataChars: exactSize + 500 },
  );
  await recorder.record([target], signal, () => fs.writeFile(target, targetAfter), assert.fail);
  assert.equal(parseTurnFileCheckpoint(stored, recorder.id).incomplete, false);

  const other = path.join(workspace.cwd, `${"q".repeat(80)}.txt`);
  await fs.writeFile(other, "unchanged");
  const failure = new Error("Failed retry before writing");
  await assert.rejects(
    recorder.record([target, other], signal, async () => { throw failure; }, assert.fail),
    (error) => error === failure,
  );

  const cp = parseTurnFileCheckpoint(stored, recorder.id);
  assert.equal(cp.incomplete, false);
  assert.equal(cp.omittedPaths, false);
  assert.deepEqual(cp.files.map((entry) => entry.path), [target]);
  const restore = await prepareTurnFileTool("restore_turn", {}, { workspace, signal }, async () => cp);
  await restore.commit();
  assert.deepEqual(await fs.readFile(target), targetBefore);
});

test("a failed no-op edit exceeding maxFileDataChars preserves an earlier complete checkpoint without warning", async (t) => {
  const { workspace, signal } = await fixture(t);
  const earlier = path.join(workspace.cwd, "earlier.bin");
  const bigNew = path.join(workspace.cwd, "big-new.bin");
  const earlierBefore = randomBytes(150);
  const earlierAfter = randomBytes(150);
  await fs.writeFile(earlier, earlierBefore);
  await fs.writeFile(bigNew, randomBytes(300));

  let stored;
  const recorder = new TurnFileRecorder(
    workspace,
    async (_id, content) => { stored = content; },
    { maxCheckpointBytes: 4_000, maxFileDataChars: 450 },
  );
  await recorder.record([earlier], signal, () => fs.writeFile(earlier, earlierAfter), assert.fail);
  assert.equal(parseTurnFileCheckpoint(stored, recorder.id).incomplete, false);

  const failure = new Error("Failed before writing bigNew");
  await assert.rejects(
    recorder.record([bigNew], signal, async () => { throw failure; }, assert.fail),
    (error) => error === failure,
  );

  const cp = parseTurnFileCheckpoint(stored, recorder.id);
  assert.equal(cp.incomplete, false);
  assert.equal(cp.omittedPaths, false);
  assert.deepEqual(cp.files.map((entry) => entry.path), [earlier]);
  const restore = await prepareTurnFileTool("restore_turn", {}, { workspace, signal }, async () => cp);
  await restore.commit();
  assert.deepEqual(await fs.readFile(earlier), earlierBefore);
});
