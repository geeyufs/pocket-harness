import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

process.env.POCKET_HARNESS_NO_CONFIG = "1";

import { HarnessCore } from "../dist/agent.js";
import { createAcpAppContext } from "../dist/acp/appContext.js";
import { registerLifecycleHandlers } from "../dist/acp/lifecycleHandlers.js";
import { SessionStore } from "../dist/sessionStore.js";
import {
  SHELL_OUTPUT_COMPLETE_FILE,
  readShellOutput,
} from "../dist/shellOutput.js";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

function makeConfig(baseUrl, dataDir) {
  return {
    baseUrl,
    apiKey: "test-key",
    apiStyle: "chat",
    model: "vision-model",
    reasoningEffort: "off",
    compactionModel: [],
    compactionModels: {},
    modelRoles: {},
    compactionEffort: "inherit",
    modelEfforts: {},
    contextWindow: 128_000,
    autoCompact: false,
    precomputeCompaction: false,
    maxSteps: 8,
    requestRetries: 0,
    requestTimeoutMs: 5_000,
    shellTimeoutMs: 5_000,
    dataDir,
    debug: false,
    noConfig: true,
    automaticSessionTitles: false,
    gitBackup: false,
    modelCatalog: {
      "vision-model": {
        id: "vision-model",
        contextWindow: 128_000,
        inputModalities: ["text", "image"],
      },
    },
  };
}

function startOkModelServer() {
  const sockets = new Set();
  let turn = 0;
  const server = http.createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      turn += 1;
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `reply ${turn}` } }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } })}\n\n`);
      response.end("data: [DONE]\n\n");
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        async close() {
          for (const socket of sockets) socket.destroy();
          await new Promise((done) => server.close(done));
        },
      });
    });
  });
}

function svgImage(label) {
  return {
    mimeType: "image/svg+xml",
    data: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><text>${label}</text></svg>`, "utf8").toString("base64"),
  };
}

function writeCompletedShellOutput(store, sessionId, outputId, stdoutText) {
  const dir = path.join(store.shellOutputDirectory(sessionId), outputId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "stdout.log"), stdoutText, "utf8");
  fs.writeFileSync(path.join(dir, SHELL_OUTPUT_COMPLETE_FILE), "", "utf8");
  return dir;
}

test("fallback image files and in-memory turn state roll back when saving fails", async () => {
  const workspace = makeTempDir("ph-save-fail-ws");
  const dataDir = makeTempDir("ph-save-fail-data");
  const server = await startOkModelServer();
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(server.baseUrl, dataDir), store);
    const session = await core.newSession(workspace);
    const host = { emit: async () => {}, requestPermission: async () => "allow" };

    // First turn with a fallback image succeeds and commits its temp file.
    assert.equal(
      await core.prompt(session, { text: "Keep first image", images: [svgImage("first")] }, host, new AbortController().signal),
      "end_turn",
    );
    const tempDir = store.tempImageDirectory(session.id);
    const committedFiles = fs.readdirSync(tempDir);
    assert.equal(committedFiles.length, 1);
    const priorMessages = session.messages.length;
    const priorTranscript = session.transcript.length;
    const priorUndoLength = session.undoStack?.length ?? 0;

    // Second turn fails during saveAsync (without cursors): new temp file and in-memory turn must roll back,
    // while the earlier committed temp file remains intact.
    const originalSave = store.saveAsync.bind(store);
    store.saveAsync = async () => {
      throw new Error("Simulated disk full");
    };
    await assert.rejects(
      core.prompt(session, { text: "Fail second image", images: [svgImage("second")] }, host, new AbortController().signal),
      /Simulated disk full/,
    );
    store.saveAsync = originalSave;

    assert.deepEqual(fs.readdirSync(tempDir), committedFiles, "only the already-committed temp image should remain");
    assert.equal(session.messages.length, priorMessages);
    assert.equal(session.transcript.length, priorTranscript);
    assert.equal(session.undoStack?.length ?? 0, priorUndoLength);

    // Fresh session with cursor tracking: saveCursorAsync succeeds, then saveAsync fails ->
    // new temp image file, empty temp-images dir, cursor file, and in-memory state are all rolled back.
    const cursorSession = await core.newSession(workspace);
    const createdCursors = [];
    const cursorHost = {
      emit: async () => {},
      requestPermission: async () => "allow",
      cursorCreated: async (cursor) => { createdCursors.push(cursor.id); },
    };
    store.saveAsync = async () => {
      throw new Error("Simulated save failure after cursor");
    };
    await assert.rejects(
      core.prompt(cursorSession, { text: "Fail with cursor", images: [svgImage("cursor-fail")] }, cursorHost, new AbortController().signal),
      /Simulated save failure after cursor/,
    );
    store.saveAsync = originalSave;

    assert.equal(createdCursors.length, 0);
    assert.equal(cursorSession.messages.length, 0);
    assert.equal(cursorSession.transcript.length, 0);
    assert.equal(cursorSession.cursors?.length ?? 0, 0);
    assert.equal(cursorSession.title, undefined);
    assert.equal(fs.existsSync(store.tempImageDirectory(cursorSession.id)), false, "empty temp-images dir should be removed");
    const cursorDir = path.join(dataDir, "sessions", `${cursorSession.id}.cursors`);
    const remainingCursors = fs.existsSync(cursorDir) ? fs.readdirSync(cursorDir).filter((n) => n.endsWith(".json")) : [];
    assert.equal(remainingCursors.length, 0, "unsaved cursor file should be deleted on save failure");

    await store.deleteAsync(session.id);
    await store.deleteAsync(cursorSession.id);
  } finally {
    await server.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("permanent rewind prunes unused fallback images while /undo preserves them for /redo", async () => {
  const workspace = makeTempDir("ph-rewind-temp-ws");
  const dataDir = makeTempDir("ph-rewind-temp-data");
  const server = await startOkModelServer();
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(server.baseUrl, dataDir), store);
    const session = await core.newSession(workspace);
    const cursors = [];
    const host = {
      emit: async () => {},
      requestPermission: async () => "allow",
      cursorCreated: async (cursor) => { cursors.push(cursor); },
    };

    assert.equal(
      await core.prompt(session, { text: "Turn 1 SVG", images: [svgImage("turn-1")] }, host, new AbortController().signal),
      "end_turn",
    );
    const tempDir = store.tempImageDirectory(session.id);
    const [file1] = fs.readdirSync(tempDir);
    assert.ok(file1);

    assert.equal(
      await core.prompt(session, { text: "Turn 2 SVG", images: [svgImage("turn-2")] }, host, new AbortController().signal),
      "end_turn",
    );
    const filesAfterTurn2 = fs.readdirSync(tempDir);
    assert.equal(filesAfterTurn2.length, 2);
    const file2 = filesAfterTurn2.find((name) => name !== file1);
    assert.ok(file2);
    assert.equal(cursors.length, 2);

    // /undo followed by /redo must keep file2 alive on disk.
    assert.equal(await core.undoSession(session), "Undid the previous turn.");
    assert.equal(fs.existsSync(path.join(tempDir, file2)), true, "/undo must not delete fallback images needed by /redo");
    assert.equal(await core.redoSession(session), "Redid the undone turn.");
    assert.equal(fs.existsSync(path.join(tempDir, file2)), true);

    // Recreate cursor2 by doing a fresh rewindable turn? Note: /undo pruned cursor2 above, so test rewind
    // on a clean 2-turn session where both cursors are intact.
    const rewindSession = await core.newSession(workspace);
    const rewindCursors = [];
    const rewindHost = {
      emit: async () => {},
      requestPermission: async () => "allow",
      cursorCreated: async (cursor) => { rewindCursors.push(cursor); },
    };
    await core.prompt(rewindSession, { text: "First SVG", images: [svgImage("r1")] }, rewindHost, new AbortController().signal);
    const rewindTempDir = store.tempImageDirectory(rewindSession.id);
    const [rFile1] = fs.readdirSync(rewindTempDir);
    await core.prompt(rewindSession, { text: "Second SVG", images: [svgImage("r2")] }, rewindHost, new AbortController().signal);
    const rFile2 = fs.readdirSync(rewindTempDir).find((name) => name !== rFile1);
    assert.ok(rFile1 && rFile2);
    assert.equal(rewindCursors.length, 2);

    // Rewind to cursor 2 (before Turn 2): removes rFile2, keeps rFile1.
    await core.rewindToCursor(rewindSession, rewindCursors[1].id);
    assert.deepEqual(fs.readdirSync(rewindTempDir), [rFile1]);

    // Rewind to cursor 1 (before Turn 1): removes rFile1 and removes empty temp-images dir.
    await core.rewindToCursor(rewindSession, rewindCursors[0].id);
    assert.equal(fs.existsSync(rewindTempDir), false);

    // Boundary check: filename prefix collision (a.svg vs a.svg.bak) must not keep unreferenced a.svg.
    const boundarySession = await core.newSession(workspace);
    const boundaryDir = store.tempImageDirectory(boundarySession.id);
    fs.mkdirSync(boundaryDir, { recursive: true });
    fs.writeFileSync(path.join(boundaryDir, "attached-a.svg"), "short", "utf8");
    fs.writeFileSync(path.join(boundaryDir, "attached-a.svg.bak"), "long", "utf8");
    boundarySession.messages.push({
      role: "user",
      content: `See "${path.join(boundaryDir, "attached-a.svg.bak")}".`,
    });
    await core.persistSessionAsync(boundarySession);
    await store.pruneTempImagesAsync(boundarySession.id);
    assert.deepEqual(fs.readdirSync(boundaryDir), ["attached-a.svg.bak"]);

    // Reverse: only attached-a.svg is referenced (with trailing sentence period) -> attached-a.svg.bak is pruned.
    fs.writeFileSync(path.join(boundaryDir, "attached-a.svg"), "short", "utf8");
    boundarySession.messages = [{
      role: "user",
      content: `See ${path.join(boundaryDir, "attached-a.svg")}.`,
    }];
    await core.persistSessionAsync(boundarySession);
    await store.pruneTempImagesAsync(boundarySession.id);
    assert.deepEqual(fs.readdirSync(boundaryDir), ["attached-a.svg"]);

    await store.deleteAsync(session.id);
    await store.deleteAsync(rewindSession.id);
    await store.deleteAsync(boundarySession.id);
  } finally {
    await server.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("cursor fork trims before copying shell outputs and temp images and rewrites paths to fork dir", async () => {
  const workspace = makeTempDir("ph-fork-trim-ws");
  const dataDir = makeTempDir("ph-fork-trim-data");
  const server = await startOkModelServer();
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(server.baseUrl, dataDir), store);
    const parent = await core.newSession(workspace);
    const cursors = [];
    const host = {
      emit: async () => {},
      requestPermission: async () => "allow",
      cursorCreated: async (cursor) => { cursors.push(cursor); },
    };

    const output1 = "11111111111111111111111111111111";
    const output2 = "22222222222222222222222222222222";
    const outputStray = "33333333333333333333333333333333";

    // Turn 1: fallback image 1 + shell output 1.
    await core.prompt(parent, { text: `Turn 1 with output ${output1}`, images: [svgImage("img-1")] }, host, new AbortController().signal);
    const parentTempDir = store.tempImageDirectory(parent.id);
    const [img1] = fs.readdirSync(parentTempDir);
    writeCompletedShellOutput(store, parent.id, output1, "turn 1 log line\n");

    // Turn 2 (after fork point): fallback image 2 + shell output 2 + stray files.
    await core.prompt(parent, { text: `Turn 2 with output ${output2}`, images: [svgImage("img-2")] }, host, new AbortController().signal);
    const img2 = fs.readdirSync(parentTempDir).find((name) => name !== img1);
    assert.ok(img1 && img2);
    fs.writeFileSync(path.join(parentTempDir, "attached-stray.svg"), "unused", "utf8");
    writeCompletedShellOutput(store, parent.id, output2, "turn 2 log line\n");
    writeCompletedShellOutput(store, parent.id, outputStray, "stray log line\n");
    assert.equal(cursors.length, 2);

    // Fork at cursor 2 (keeps Turn 1, drops Turn 2).
    const checkpoint2 = await core.cursorCheckpoint(parent, cursors[1].id);
    const snapshotBeforeFork = JSON.stringify(checkpoint2);
    const forked = await core.forkSession(parent, workspace, [], undefined, { checkpoint: checkpoint2 });

    // Caller's checkpoint object must not be mutated in place.
    assert.equal(JSON.stringify(checkpoint2), snapshotBeforeFork);

    const forkTempDir = store.tempImageDirectory(forked.id);
    const forkShellDir = store.shellOutputDirectory(forked.id);
    assert.deepEqual(fs.readdirSync(forkTempDir), [img1], "fork must copy only pre-fork referenced temp image");
    assert.deepEqual(fs.readdirSync(forkShellDir), [output1], "fork must copy only pre-fork referenced shell output");
    assert.equal(
      forked.workspace.resolveReadableFile(path.join(forkTempDir, img1)),
      fs.realpathSync.native(path.join(forkTempDir, img1)),
      "fork workspace must allow reading its copied temp image",
    );

    // Fork's messages and transcript must point to forkTempDir, NOT parentTempDir!
    const forkSerialized = JSON.stringify({ messages: forked.messages, transcript: forked.transcript });
    assert.ok(forkSerialized.includes(JSON.stringify(path.join(forkTempDir, img1)).slice(1, -1)));
    assert.equal(forkSerialized.includes(JSON.stringify(parentTempDir).slice(1, -1)), false);

    // Fork at cursor 1 (empty history before Turn 1) should not even create temp-images or shell-output dirs.
    const checkpoint1 = await core.cursorCheckpoint(parent, cursors[0].id);
    const emptyFork = await core.forkSession(parent, workspace, [], undefined, { checkpoint: checkpoint1 });
    assert.equal(fs.existsSync(store.tempImageDirectory(emptyFork.id)), false);
    assert.equal(fs.existsSync(store.shellOutputDirectory(emptyFork.id)), false);

    // Deleting parent leaves forked copies intact and readable.
    await store.deleteAsync(parent.id);
    assert.equal(fs.existsSync(parentTempDir), false);
    assert.ok(fs.existsSync(path.join(forkTempDir, img1)));
    const readBack = await readShellOutput(
      forkShellDir,
      { id: output1, stream: "stdout", startLine: 1, startColumn: 1, limit: 10 },
      new AbortController().signal,
    );
    assert.deepEqual(readBack.lines, ["1 | turn 1 log line"]);

    await store.deleteAsync(forked.id);
    await store.deleteAsync(emptyFork.id);
  } finally {
    await server.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("fork and branch clean up copied directories when any later step fails", async () => {
  const workspace = makeTempDir("ph-fork-fail-ws");
  const dataDir = makeTempDir("ph-fork-fail-data");
  const server = await startOkModelServer();
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(server.baseUrl, dataDir), store);
    const source = await core.newSession(workspace);
    const host = { emit: async () => {}, requestPermission: async () => "allow" };

    const outputId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    await core.prompt(source, { text: `Ref ${outputId}`, images: [svgImage("src")] }, host, new AbortController().signal);
    writeCompletedShellOutput(store, source.id, outputId, "hello\n");

    const sessionsDir = path.join(dataDir, "sessions");
    const listSessionArtifacts = () => fs.readdirSync(sessionsDir).filter((name) =>
      (name.endsWith(".shell-output") || name.endsWith(".temp-images")) && !name.startsWith(`${source.id}.`),
    );

    // Case A: copyTempImagesAsync fails after copyShellOutputAsync succeeds.
    const originalCopyTemp = store.copyTempImagesAsync.bind(store);
    store.copyTempImagesAsync = async () => {
      throw new Error("Simulated temp image copy error");
    };
    await assert.rejects(core.forkSession(source), /Simulated temp image copy error/);
    store.copyTempImagesAsync = originalCopyTemp;
    assert.deepEqual(listSessionArtifacts(), [], "shell-output dir must be removed when temp-image copy fails");

    // Case B: saveAsync fails during forkSession after both copies succeed.
    const originalSave = store.saveAsync.bind(store);
    store.saveAsync = async () => {
      throw new Error("Simulated fork save error");
    };
    await assert.rejects(core.forkSession(source), /Simulated fork save error/);
    store.saveAsync = originalSave;
    assert.deepEqual(listSessionArtifacts(), [], "copied dirs must be removed when fork save fails");

    // Case C: linkForkAsync fails during forkSession (parent marked deleted).
    source.deleted = true;
    await assert.rejects(core.forkSession(source), /Unknown session/);
    source.deleted = false;
    assert.deepEqual(listSessionArtifacts(), [], "copied dirs must be removed when linking fork fails");

    // Case D: persistSessionAsync fails during branchSessionAsync after forkSession({ persist: false }) copied dirs.
    store.saveAsync = async () => {
      throw new Error("Simulated branch persist error");
    };
    await assert.rejects(core.branchSessionAsync(source, "Broken branch"), /Simulated branch persist error/);
    store.saveAsync = originalSave;
    assert.deepEqual(listSessionArtifacts(), [], "copied dirs must be removed when branch persist fails");

    await store.deleteAsync(source.id);
  } finally {
    await server.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("fork preserves historySummary and todo references and pruneTempImagesAsync refuses to delete when a cursor chunk is corrupt", async () => {
  const workspace = makeTempDir("ph-fork-meta-ws");
  const dataDir = makeTempDir("ph-fork-meta-data");
  const server = await startOkModelServer();
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(server.baseUrl, dataDir), store);
    const source = await core.newSession(workspace);
    const host = { emit: async () => {}, requestPermission: async () => "allow" };

    const srcTempDir = store.tempImageDirectory(source.id);
    fs.mkdirSync(srcTempDir, { recursive: true });
    fs.writeFileSync(path.join(srcTempDir, "attached-summary.svg"), "from-summary", "utf8");
    fs.writeFileSync(path.join(srcTempDir, "attached-todo.svg"), "from-todo", "utf8");
    fs.writeFileSync(path.join(srcTempDir, "attached-unused.svg"), "unused", "utf8");

    const summaryOutputId = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const todoOutputId = "cccccccccccccccccccccccccccccccc";
    const unusedOutputId = "dddddddddddddddddddddddddddddddd";
    writeCompletedShellOutput(store, source.id, summaryOutputId, "summary output\n");
    writeCompletedShellOutput(store, source.id, todoOutputId, "todo output\n");
    writeCompletedShellOutput(store, source.id, unusedOutputId, "unused output\n");

    source.historySummary = `Summary saw ${path.join(srcTempDir, "attached-summary.svg")} and output ${summaryOutputId}.`;
    source.todos = [
      {
        id: "t1",
        content: `Inspect ${path.join(srcTempDir, "attached-todo.svg").replaceAll("\\", "/")} and ${todoOutputId}`,
        status: "pending",
        priority: "medium",
      },
    ];
    await core.persistSessionAsync(source);

    const forked = await core.forkSession(source);
    const forkTempDir = store.tempImageDirectory(forked.id);
    const forkShellDir = store.shellOutputDirectory(forked.id);
    assert.deepEqual(fs.readdirSync(forkTempDir).sort(), ["attached-summary.svg", "attached-todo.svg"]);
    assert.deepEqual(fs.readdirSync(forkShellDir).sort(), [summaryOutputId, todoOutputId]);
    assert.ok(forked.historySummary?.includes(path.join(forkTempDir, "attached-summary.svg")));
    assert.equal(forked.historySummary?.includes(srcTempDir), false);
    assert.ok(forked.todos?.[0]?.content.includes(forkTempDir.replaceAll("\\", "/")));
    assert.equal(forked.todos?.[0]?.content.includes(srcTempDir.replaceAll("\\", "/")), false);

    // Corrupt cursor chunk check: pruneTempImagesAsync must abort without deleting temp images.
    const corruptSession = await core.newSession(workspace);
    const cursors = [];
    const corruptHost = { ...host, cursorCreated: async (cursor) => { cursors.push(cursor); } };
    await core.prompt(corruptSession, { text: "Turn 1", images: [svgImage("keep-on-corrupt")] }, corruptHost, new AbortController().signal);
    await core.prompt(corruptSession, { text: "Turn 2" }, corruptHost, new AbortController().signal);
    const corruptTempDir = store.tempImageDirectory(corruptSession.id);
    const [imgName] = fs.readdirSync(corruptTempDir);
    fs.writeFileSync(path.join(corruptTempDir, "attached-orphan.svg"), "orphan", "utf8");
    const chunkDir = path.join(dataDir, "sessions", `${corruptSession.id}.cursor-chunks`);
    const chunkFile = fs.readdirSync(chunkDir).find((name) => name.endsWith(".json"));
    assert.ok(chunkFile, "expected a cursor chunk file");
    fs.writeFileSync(path.join(chunkDir, chunkFile), '["tampered"]', "utf8");

    await assert.rejects(store.pruneTempImagesAsync(corruptSession.id), /corrupt/i);
    assert.deepEqual(fs.readdirSync(corruptTempDir).sort(), ["attached-orphan.svg", imgName].sort());

    await store.deleteAsync(source.id);
    await store.deleteAsync(forked.id);
    await store.deleteAsync(corruptSession.id);
  } finally {
    await server.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("post-write save failure preserves recovered fallback image and cursor, and cursor sync failure removes unregistered cursor", async () => {
  const workspace = makeTempDir("ph-flush-fail-ws");
  const dataDir = makeTempDir("ph-flush-fail-data");
  const server = await startOkModelServer();
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(server.baseUrl, dataDir), store);
    const session = await core.newSession(workspace);
    const host = {
      emit: async () => {},
      requestPermission: async () => "allow",
      cursorCreated: async () => {},
    };

    // Turn 1 establishes baseline.
    await core.prompt(session, { text: "Turn 1" }, host, new AbortController().signal);

    // Turn 2: simulate journal append succeeding on disk before fsync throws.
    const originalSave = store.saveAsync.bind(store);
    let injectedFlushError = false;
    store.saveAsync = async (...args) => {
      await originalSave(...args);
      if (!injectedFlushError) {
        injectedFlushError = true;
        throw new Error("Simulated journal fsync error");
      }
    };
    await assert.rejects(
      core.prompt(session, { text: "Turn 2 SVG", images: [svgImage("recovered")] }, host, new AbortController().signal),
      /Simulated journal fsync error/,
    );
    store.saveAsync = originalSave;

    const reloaded = await store.loadAsync(session.id);
    const tempDir = store.tempImageDirectory(session.id);
    const tempFiles = fs.readdirSync(tempDir);
    assert.equal(tempFiles.length, 1, "fallback image referenced by recovered turn must survive flush failure");
    assert.ok(JSON.stringify(reloaded.messages).includes(tempFiles[0]));
    const lastCursor = reloaded.cursors?.at(-1);
    assert.ok(lastCursor, "recovered turn must retain its cursor");
    await store.loadCursorAsync(session.id, lastCursor.id);

    // Cursor sync failure: saveCursorAsync writes manifest then throws before saveAsync runs.
    const syncSession = await core.newSession(workspace);
    const originalSaveCursor = store.saveCursorAsync.bind(store);
    let wroteCursorId;
    store.saveCursorAsync = async (id, cursorId, checkpoint) => {
      wroteCursorId = cursorId;
      await originalSaveCursor(id, cursorId, checkpoint);
      throw new Error("Simulated cursor dir sync error");
    };
    await assert.rejects(
      core.prompt(syncSession, { text: "Cursor sync fail", images: [svgImage("sync-fail")] }, host, new AbortController().signal),
      /Simulated cursor dir sync error/,
    );
    store.saveCursorAsync = originalSaveCursor;

    assert.ok(wroteCursorId);
    assert.equal(fs.existsSync(store.tempImageDirectory(syncSession.id)), false, "uncommitted temp image must be removed");
    await assert.rejects(store.loadCursorAsync(syncSession.id, wroteCursorId), /ENOENT|no such file/i);

    await store.deleteAsync(session.id);
    await store.deleteAsync(syncSession.id);
  } finally {
    await server.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("rewind pruning preserves concurrent temp images prepared by another instance", async () => {
  const workspace = makeTempDir("ph-rewind-race-ws");
  const dataDir = makeTempDir("ph-rewind-race-data");
  const server = await startOkModelServer();
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(server.baseUrl, dataDir), store);
    const session = await core.newSession(workspace);
    const cursors = [];
    const host = {
      emit: async () => {},
      requestPermission: async () => "allow",
      cursorCreated: async (cursor) => { cursors.push(cursor); },
    };

    await core.prompt(session, { text: "Turn 1", images: [svgImage("t1")] }, host, new AbortController().signal);
    const tempDir = store.tempImageDirectory(session.id);
    const [img1] = fs.readdirSync(tempDir);
    await core.prompt(session, { text: "Turn 2", images: [svgImage("t2")] }, host, new AbortController().signal);
    const img2 = fs.readdirSync(tempDir).find((name) => name !== img1);
    assert.ok(img1 && img2);

    // Simulate another harness instance staging a brand-new temp image before rewind pruning runs.
    const concurrentFile = "attached-img_other_instance_in_flight.svg";
    fs.writeFileSync(path.join(tempDir, concurrentFile), "<svg/>", "utf8");

    await core.rewindToCursor(session, cursors[1].id);
    assert.deepEqual(fs.readdirSync(tempDir).sort(), [concurrentFile, img1].sort());

    await store.deleteAsync(session.id);
  } finally {
    await server.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("failed prompt preserves undone subagent for /redo and preserves concurrent background transcript events", async () => {
  const workspace = makeTempDir("ph-rollback-preserve-ws");
  const dataDir = makeTempDir("ph-rollback-preserve-data");
  const server = await startOkModelServer();
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(server.baseUrl, dataDir), store);
    const session = await core.newSession(workspace);
    const host = { emit: async () => {}, requestPermission: async () => "allow" };

    await core.prompt(session, { text: "Turn 1" }, host, new AbortController().signal);
    const child = await core.newSession(workspace, [], undefined, { subagentParentSessionId: session.id });
    session.transcript.push({
      id: "ev-sub",
      role: "event",
      text: "",
      event: { type: "subagent_update", sessionId: child.id, status: "completed", title: "child", turns: 1 },
    });
    await core.persistSessionAsync(session);

    // Undo Turn 1: child is marked undone (not deleted yet) so /redo can restore it.
    assert.equal(await core.undoSession(session), "Undid the previous turn.");
    assert.equal(store.exists(child.id), true);

    // Next prompt fails during saveAsync while a concurrent background event arrives on transcript.
    const originalSave = store.saveAsync.bind(store);
    const bgEvent = {
      id: "ev-bg-live",
      role: "event",
      text: "background status",
      event: { type: "subagent_update", sessionId: "ph_live_bg", status: "running", title: "bg", turns: 1 },
    };
    store.saveAsync = async () => {
      session.transcript.push(bgEvent);
      throw new Error("Simulated save failure");
    };
    await assert.rejects(
      core.prompt(session, { text: "Failing turn", images: [svgImage("fail")] }, host, new AbortController().signal),
      /Simulated save failure/,
    );
    store.saveAsync = originalSave;

    assert.equal(store.exists(child.id), true, "undone subagent must not be deleted when new prompt fails to save");
    assert.ok(session.transcript.includes(bgEvent), "concurrent background transcript event must survive rollback");
    assert.equal(session.transcript.some((entry) => entry.text === "Failing turn"), false);

    // /redo must still restore Turn 1 with its child subagent intact.
    assert.equal(await core.redoSession(session), "Redid the undone turn.");
    assert.equal(store.exists(child.id), true);

    await store.deleteAsync(child.id);
    await store.deleteAsync(session.id);
  } finally {
    await server.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("fork rewrites temp image paths in tool_calls arguments and transcript event rawInput", async () => {
  const workspace = makeTempDir("ph-fork-tool-ws");
  const dataDir = makeTempDir("ph-fork-tool-data");
  const server = await startOkModelServer();
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(server.baseUrl, dataDir), store);
    const source = await core.newSession(workspace);

    const srcTempDir = store.tempImageDirectory(source.id);
    fs.mkdirSync(srcTempDir, { recursive: true });
    const srcImg = path.join(srcTempDir, "attached-tool.svg");
    fs.writeFileSync(srcImg, "<svg/>", "utf8");

    source.messages.push(
      { role: "user", content: "Inspect it" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "read_file", arguments: JSON.stringify({ path: srcImg }) },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_1", name: "read_file", content: `Read ${srcImg}` },
      { role: "assistant", content: "Done." },
    );
    source.transcript.push({
      id: "ev-tool",
      role: "event",
      text: "",
      event: {
        type: "tool_call",
        toolCallId: "call_1",
        title: "read_file",
        kind: "read",
        status: "completed",
        rawInput: { path: srcImg },
      },
    });
    await core.persistSessionAsync(source);

    const forked = await core.forkSession(source);
    const forkTempDir = store.tempImageDirectory(forked.id);
    const forkImg = path.join(forkTempDir, "attached-tool.svg");
    assert.deepEqual(fs.readdirSync(forkTempDir), ["attached-tool.svg"]);

    const forkedToolCall = forked.messages.find((m) => Array.isArray(m.tool_calls))?.tool_calls?.[0];
    assert.ok(forkedToolCall);
    assert.deepEqual(JSON.parse(forkedToolCall.function.arguments), { path: forkImg });

    const forkedEvent = forked.transcript.find((e) => e.id === "ev-tool")?.event;
    assert.deepEqual(forkedEvent?.rawInput, { path: forkImg });

    await store.deleteAsync(source.id);
    assert.equal(fs.existsSync(forkImg), true);
    await store.deleteAsync(forked.id);
  } finally {
    await server.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("late ACP session/fork failure during publishAvailableCommands cleans up fork, parent link, and copied dirs", async () => {
  const workspace = makeTempDir("ph-acp-fork-fail-ws");
  const dataDir = makeTempDir("ph-acp-fork-fail-data");
  const server = await startOkModelServer();
  let ctx;
  try {
    const cfg = makeConfig(server.baseUrl, dataDir);
    ctx = createAcpAppContext(cfg);
    const handlers = new Map();
    const fakeApp = {
      onRequest(method, _validate, handler) {
        handlers.set(method, handler);
        return fakeApp;
      },
    };
    registerLifecycleHandlers(fakeApp, ctx);

    const parent = await ctx.core.newSession(workspace);
    const outputId = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    const host = { emit: async () => {}, requestPermission: async () => "allow" };
    await ctx.core.prompt(parent, { text: `With ${outputId}`, images: [svgImage("acp-fork")] }, host, new AbortController().signal);
    writeCompletedShellOutput(ctx.store, parent.id, outputId, "acp log\n");
    ctx.sessions.set(parent.id, parent);

    const forkHandler = handlers.get("session/fork");
    assert.ok(forkHandler);
    await assert.rejects(
      forkHandler({
        params: { sessionId: parent.id, cwd: workspace, mcpServers: [] },
        client: {
          notify: async () => {
            throw new Error("Simulated client disconnect");
          },
        },
      }),
      /Simulated client disconnect/,
    );

    assert.deepEqual(parent.childSessionIds ?? [], [], "failed fork must be unlinked from active parent");
    const persistedParent = await ctx.store.loadAsync(parent.id);
    assert.deepEqual(persistedParent.childSessionIds ?? [], [], "failed fork must be unlinked from persisted parent");
    assert.equal(ctx.sessions.size, 1, "failed fork must not remain registered in active sessions");
    const sessionsDir = path.join(dataDir, "sessions");
    const leftover = fs.readdirSync(sessionsDir).filter((name) => !name.startsWith(`${parent.id}.`) && !name.startsWith("subagent-index"));
    assert.deepEqual(leftover, [], "failed fork must leave no persisted session files or copied dirs behind");

    await ctx.store.deleteAsync(parent.id);
  } finally {
    ctx?.close();
    await server.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("cursor failure never leaks pending turn to background saves, rollback preserves concurrent rename, undo+new-turn prunes discarded image, and mixed-separator/cased Windows paths rewrite cleanly", async () => {
  const workspace = makeTempDir("ph-r2-fixes-ws");
  const dataDir = makeTempDir("ph-r2-fixes-data");
  const server = await startOkModelServer();
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(server.baseUrl, dataDir), store);
    const host = { emit: async () => {}, requestPermission: async () => "allow" };

    // 1. Background save running during saveCursorAsync must not persist the pending user turn,
    // so when saveCursorAsync fails, reloading does not resurrect the failed turn and its temp image is removed.
    const bgSession = await core.newSession(workspace);
    const originalSaveCursor = store.saveCursorAsync.bind(store);
    store.saveCursorAsync = async () => {
      await core.persistSessionAsync(bgSession);
      throw new Error("Simulated cursor save failure during background persist");
    };
    await assert.rejects(
      core.prompt(
        bgSession,
        { text: "Pending with SVG", images: [svgImage("bg-persisted")] },
        { ...host, cursorCreated: async () => {} },
        new AbortController().signal,
      ),
      /Simulated cursor save failure during background persist/,
    );
    store.saveCursorAsync = originalSaveCursor;
    const reloadedBg = await store.loadAsync(bgSession.id);
    assert.equal(reloadedBg.messages.length, 0, "failed turn must not be persisted by background save during cursor write");
    assert.equal(fs.existsSync(store.tempImageDirectory(bgSession.id)), false, "uncommitted temp image must be removed");

    // 2. Concurrent manual rename during failed prompt save must not be reverted on rollback.
    const renameSession = await core.newSession(workspace);
    const originalSave = store.saveAsync.bind(store);
    store.saveAsync = async () => {
      renameSession.title = "Manual User Title";
      renameSession.titleManuallySet = true;
      throw new Error("Simulated save failure during rename");
    };
    await assert.rejects(
      core.prompt(renameSession, { text: "Auto title candidate" }, host, new AbortController().signal),
      /Simulated save failure during rename/,
    );
    store.saveAsync = originalSave;
    assert.equal(renameSession.title, "Manual User Title");
    assert.equal(renameSession.titleManuallySet, true);

    // 3. /undo followed by a new prompt permanently discards redo and prunes its unused fallback image.
    const undoSession = await core.newSession(workspace);
    await core.prompt(undoSession, { text: "Undone SVG", images: [svgImage("to-discard")] }, host, new AbortController().signal);
    const undoTempDir = store.tempImageDirectory(undoSession.id);
    assert.equal(fs.readdirSync(undoTempDir).length, 1);
    assert.equal(await core.undoSession(undoSession), "Undid the previous turn.");
    assert.equal(fs.readdirSync(undoTempDir).length, 1, "kept while /redo can still restore it");
    await core.prompt(undoSession, { text: "Replacement turn without image" }, host, new AbortController().signal);
    assert.equal(fs.existsSync(undoTempDir), false, "discarded redo image should be pruned once new turn commits");

    // 4. Case-differing and mixed-separator Windows temp-image paths are rewritten cleanly on fork.
    if (process.platform === "win32") {
      const caseSession = await core.newSession(workspace);
      const srcTempDir = store.tempImageDirectory(caseSession.id);
      fs.mkdirSync(srcTempDir, { recursive: true });
      fs.writeFileSync(path.join(srcTempDir, "attached-case.svg"), "<svg/>", "utf8");
      const altCasedPath = path.join(srcTempDir.toUpperCase(), "attached-case.svg");
      const mixedDir = srcTempDir.replace("\\sessions\\", "/sessions\\");
      const mixedPath = `${mixedDir}/attached-case.svg`;
      caseSession.messages.push(
        { role: "user", content: `See "${altCasedPath}".` },
        {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call_mix",
              type: "function",
              function: { name: "read_file", arguments: JSON.stringify({ path: mixedPath }) },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_mix", name: "read_file", content: "ok" },
        { role: "assistant", content: "done" },
      );
      await core.persistSessionAsync(caseSession);
      const forked = await core.forkSession(caseSession);
      const forkTempDir = store.tempImageDirectory(forked.id);
      assert.ok(forked.messages[0].content.includes(path.join(forkTempDir, "attached-case.svg")));
      assert.equal(forked.messages[0].content.toLowerCase().includes(srcTempDir.toLowerCase()), false);
      const rewrittenArg = JSON.parse(forked.messages[1].tool_calls[0].function.arguments).path;
      assert.equal(rewrittenArg.toLowerCase().includes(srcTempDir.toLowerCase()), false);
      assert.ok(rewrittenArg.toLowerCase().includes(forkTempDir.toLowerCase()));
      await store.deleteAsync(caseSession.id);
      await store.deleteAsync(forked.id);

      // 5. Fork rewrites canonical (junction-resolved) temp-image paths when dataDir goes through a junction.
      const realDataDir = makeTempDir("ph-junc-real");
      const junctionParent = makeTempDir("ph-junc-link");
      const junctionDataDir = path.join(junctionParent, "data-link");
      try {
        fs.symlinkSync(realDataDir, junctionDataDir, "junction");
        const jStore = new SessionStore(junctionDataDir, { snapshotFsync: false });
        const jCore = new HarnessCore(makeConfig(server.baseUrl, junctionDataDir), jStore);
        const jSource = await jCore.newSession(workspace);
        const jSrcDir = jStore.tempImageDirectory(jSource.id);
        fs.mkdirSync(jSrcDir, { recursive: true });
        fs.writeFileSync(path.join(jSrcDir, "attached-junc.svg"), "<svg/>", "utf8");
        const canonicalSrcImg = path.join(fs.realpathSync.native(jSrcDir), "attached-junc.svg");
        jSource.transcript.push({
          id: "ev-junc",
          role: "event",
          text: "",
          event: {
            type: "tool_call",
            toolCallId: "call_junc",
            title: "read_file",
            kind: "read",
            status: "completed",
            rawInput: { path: canonicalSrcImg },
          },
        });
        await jCore.persistSessionAsync(jSource);
        const jFork = await jCore.forkSession(jSource);
        const jForkDir = jStore.tempImageDirectory(jFork.id);
        const canonicalForkImg = path.join(fs.realpathSync.native(jForkDir), "attached-junc.svg");
        const jForkEvent = jFork.transcript.find((e) => e.id === "ev-junc")?.event;
        assert.equal(jForkEvent?.rawInput?.path, canonicalForkImg);
        await jStore.deleteAsync(jSource.id);
        assert.equal(fs.existsSync(canonicalForkImg), true);
        await jStore.deleteAsync(jFork.id);
      } finally {
        removeDir(junctionParent);
        removeDir(realDataDir);
      }
    }

    await store.deleteAsync(bgSession.id);
    await store.deleteAsync(renameSession.id);
    await store.deleteAsync(undoSession.id);
  } finally {
    await server.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});
