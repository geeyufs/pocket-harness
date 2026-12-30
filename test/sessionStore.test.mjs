import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { makeAcpHost } from "../dist/acp.js";
import { acquireBakeryLock, acquireBakeryLockSync, warmCurrentProcessIdentity } from "../dist/fileLock.js";
import { isValidAttachmentData, SessionAttachmentLimitError, SessionConflictError, SessionNotFoundError, SessionStore } from "../dist/sessionStore.js";
import { HarnessCore } from "../dist/agent.js";

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pocket-harness-${name}-`));
}

test("subagent lookup uses current index without scanning pre-index files and verifies ownership", async (t) => {
  const dataDir = tempDir("subagent-index");
  try {
    const directory = path.join(dataDir, "sessions");
    fs.mkdirSync(directory);
    const now = new Date().toISOString();
    const session = (id, parentId) => ({
      id, cwd: dataDir, additionalDirectories: [], createdAt: now, updatedAt: now,
      messages: [], transcript: [], subagentParentSessionId: parentId, __pocketHarnessGeneration: 1,
    });
    // Pre-index session files on disk without index entries must not trigger a migration scan.
    for (const saved of [session("unindexed", "parent"), session("top")]) {
      fs.writeFileSync(path.join(directory, `${saved.id}.json`), JSON.stringify(saved));
    }

    const writer = new SessionStore(dataDir, { snapshotFsync: false });
    const listIds = async (store, parentId) => (await store.listSubagentSessionsAsync(parentId)).map(({ id }) => id);
    const initialScan = t.mock.method(writer, "listAsync");
    assert.deepEqual(await listIds(writer, "parent"), []);
    assert.deepEqual(await listIds(writer, "../parent"), []);
    assert.deepEqual(await listIds(writer, ""), []);
    assert.equal(initialScan.mock.callCount(), 0);
    initialScan.mock.restore();

    await writer.saveAsync(session("child-a", "parent"));
    await writer.saveAsync(session("child-b", "parent"));
    await writer.saveAsync(session("unrelated", "other"));
    assert.deepEqual(await Promise.all([listIds(writer, "parent"), listIds(writer, "other")]), [
      ["child-a", "child-b"], ["unrelated"],
    ]);

    await writer.updateAsync("child-b", (saved) => { saved.subagentParentSessionId = "other"; });
    // Simulate a leftover marker for a session whose snapshot was never committed.
    const parentIndex = path.join(directory, ".subagents-v1", "parent");
    fs.writeFileSync(path.join(parentIndex, "missing"), "");
    fs.writeFileSync(path.join(directory, "child-a.json"), "\0");
    const reader = new SessionStore(dataDir, { snapshotFsync: false });
    const fullScan = t.mock.method(reader, "listAsync");
    const reads = t.mock.method(reader, "readSummaryAsync");
    const children = await reader.listSubagentSessionsAsync("parent");
    assert.deepEqual(children.map(({ id, corrupt }) => ({ id, corrupt })), [{ id: "child-a", corrupt: true }]);
    assert.deepEqual(reads.mock.calls.map(({ arguments: [id] }) => id).sort(), ["child-a", "child-b", "missing"]);
    assert.deepEqual(await listIds(reader, "other"), ["child-b", "unrelated"]);
    await reader.deleteSubagentSessionsAsync("parent");
    assert.equal(fullScan.mock.callCount(), 0);
    assert.equal(reader.exists("child-a"), false);
    assert.equal(reader.exists("child-b"), true);
    assert.equal(reader.exists("unindexed"), true);
  } finally {
    removeDir(dataDir);
  }
});

test("subagent index cleans up markers on delete without cached summary and on reparenting", async () => {
  const dataDir = tempDir("subagent-index-cleanup");
  try {
    const sessions = path.join(dataDir, "sessions");
    const now = new Date().toISOString();
    const writer = new SessionStore(dataDir, { snapshotFsync: false, journalMaxRecords: 1 });
    await writer.saveAsync({
      id: "delete-child", cwd: dataDir, additionalDirectories: [], createdAt: now, updatedAt: now,
      messages: [], transcript: [], subagentParentSessionId: "parent",
    });
    fs.unlinkSync(path.join(sessions, "delete-child.json.meta"));
    const reader = new SessionStore(dataDir, { snapshotFsync: false });
    await reader.deleteAsync("delete-child");
    assert.equal(fs.existsSync(path.join(sessions, ".subagents-v1", "parent")), false);

    await writer.saveAsync({
      id: "moved-child", cwd: dataDir, additionalDirectories: [], createdAt: now, updatedAt: now,
      messages: [], transcript: [], subagentParentSessionId: "parent",
    });
    await writer.updateAsync("moved-child", (saved) => { saved.subagentParentSessionId = "new-parent"; });
    assert.equal(fs.existsSync(path.join(sessions, ".subagents-v1", "parent")), false);
    assert.deepEqual((await reader.listSubagentSessionsAsync("new-parent")).map(({ id }) => id), ["moved-child"]);
  } finally {
    removeDir(dataDir);
  }
});

test("core reports save conflicts and I/O errors, and retains the winning session", async () => {
  const dataDir = tempDir("core-save-errors");
  const workspace = tempDir("core-save-workspace");
  try {
    const config = { model: "fake", reasoningEffort: "off", dataDir };
    const first = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const second = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const initial = await first.newSession(workspace);
    const a = await first.loadSessionAsync(initial.id);
    const b = await second.loadSessionAsync(initial.id);
    b.title = "saved title";
    await second.persistSessionAsync(b);
    a.title = "unsaved title";
    await assert.rejects(async () => await first.persistSessionAsync(a), SessionConflictError);
    assert.equal((await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync(initial.id)).title, "saved title");
    second.store.saveAsync = async () => { throw new Error("disk full"); };
    await assert.rejects(async () => await second.persistSessionAsync(b), /disk full/);
  } finally {
    removeDir(dataDir);
    removeDir(workspace);
  }
});

test("provider context and cache measurements survive session reloads", async () => {
  const dataDir = tempDir("core-usage-persistence");
  const workspace = tempDir("core-usage-workspace");
  try {
    const config = { model: "fake", reasoningEffort: "off", dataDir };
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    session.messages.push({ role: "user", content: "hello" });
    session.providerPromptTokens = 1234;
    session.providerPromptMessageCount = 1;
    session.tokenEstimateRatio = 2.5;
    session.lastCacheUsage = { cachedPromptTokens: 900, promptCacheMissTokens: 334 };
    await core.persistSessionAsync(session);
    const reader = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const loaded = await reader.loadSessionAsync(session.id);
    assert.equal(loaded.providerPromptTokens, 1234);
    assert.equal(loaded.providerPromptMessageCount, 1);
    assert.equal(loaded.tokenEstimateRatio, 2.5);
    assert.deepEqual(loaded.lastCacheUsage, { cachedPromptTokens: 900, promptCacheMissTokens: 334 });
    loaded.providerPromptTokens = undefined;
    loaded.providerPromptMessageCount = undefined;
    loaded.tokenEstimateRatio = undefined;
    loaded.lastCacheUsage = undefined;
    await reader.persistSessionAsync(loaded);
    const cleared = await new SessionStore(dataDir, { snapshotFync: false }).loadAsync(session.id);
    assert.equal(cleared.providerPromptTokens, undefined);
    assert.equal(cleared.lastCacheUsage, undefined);
  } finally {
    removeDir(dataDir);
    removeDir(workspace);
  }
});

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function makeSession(id, overrides = {}) {
  const now = new Date().toISOString();
  return {
    id,
    cwd: "C:/work/project",
    additionalDirectories: [],
    createdAt: now,
    updatedAt: now,
    messages: [{ role: "user", content: `hello ${"x".repeat(2_000)}` }],
    transcript: [{ id: "m1", role: "user", text: "hello" }],
    ...overrides,
  };
}

test("attachment validation handles large base64 payloads and rejects malformed padding", async () => {
  assert.equal(isValidAttachmentData("AQID".repeat(2_000_000)), true);
  for (const value of ["", "AAA", "====", "AA=A", "A===", "AB C", "💩"]) {
    assert.equal(isValidAttachmentData(value), false);
  }
  for (const value of ["AAAA", "AAA=", "AA=="]) assert.equal(isValidAttachmentData(value), true);
});

test("audio and files share bounded storage across history and cursor checkpoints", async () => {
  const dataDir = tempDir("store-attachments");
  try {
    const options = { snapshotFsync: false, maxAttachmentBytes: 2048, maxSessionAttachmentBytes: 2048 };
    const store = new SessionStore(dataDir, options);
    const id = "ph_media1";
    const dataA = Buffer.alloc(1024, 1).toString("base64");
    const dataB = Buffer.alloc(1024, 2).toString("base64");
    const dataC = Buffer.alloc(1024, 3).toString("base64");
    const audio = { type: "audio", mimeType: "audio/wav", data: dataA };
    const file = { type: "file", mimeType: "application/pdf", filename: "test.pdf", uri: "file:///test.pdf", data: dataB };
    const state = makeSession(id, {
      messages: [{ role: "user", content: [audio] }],
      transcript: [{ id: "m1", role: "user", text: "", parts: [audio] }],
    });
    await store.saveAsync(state);
    const sessionsDir = path.join(dataDir, "sessions");
    const blobDir = path.join(sessionsDir, `${id}.attachments`);
    const snapshot = fs.readFileSync(path.join(sessionsDir, `${id}.json`), "utf8");
    assert.equal(snapshot.includes(dataA), false);
    await store.saveCursorAsync(id, "cursor1", { messages: state.messages, archivedMessages: [], transcript: state.transcript });
    assert.equal(fs.readFileSync(path.join(sessionsDir, `${id}.cursors`, "cursor1.json"), "utf8").includes(dataA), false);
    assert.equal(fs.readdirSync(blobDir).length, 1);
    assert.deepEqual((await new SessionStore(dataDir, options).loadAsync(id)).messages, state.messages);
    assert.deepEqual((await store.loadCursorAsync(id, "cursor1")).transcript, state.transcript);
    await store.assertAttachmentCapacityAsync(id, { ...state, archivedMessages: [] }, [file]);
    const next = { ...state, messages: [{ role: "user", content: [file] }], transcript: [{ id: "m2", role: "user", text: "", parts: [file] }] };
    await store.saveAsync(next);
    assert.equal(fs.readdirSync(blobDir).length, 2, "the cursor still needs the previous attachment");
    await assert.rejects(async () => await store.assertAttachmentCapacityAsync(id, { ...next, archivedMessages: [] }, [{ ...file, data: dataC }]), SessionAttachmentLimitError);
    assert.deepEqual((await new SessionStore(dataDir, options).loadAsync(id)).messages, next.messages);
    await store.deleteCursorAsync(id, "cursor1");
    assert.equal(fs.readdirSync(blobDir).length, 1, "deleting the final reference reclaims the old attachment");
    const abandonedBlob = path.join(blobDir, "a".repeat(64));
    fs.writeFileSync(abandonedBlob, Buffer.alloc(1024), { mode: 0o600 });
    await store.assertAttachmentCapacityAsync(id, { ...next, archivedMessages: [] }, [{ ...file, data: dataC }]);
    assert.equal(fs.existsSync(abandonedBlob), false, "a blob staged before a crash does not consume the quota");

    const fork = { ...next, id: "ph_mediafork", parentSessionId: id };
    await store.saveAsync(fork);
    await store.deleteAsync(id);
    assert.equal(fs.existsSync(blobDir), false);
    assert.deepEqual((await new SessionStore(dataDir, options).loadAsync(fork.id)).messages, fork.messages);
  } finally {
    removeDir(dataDir);
  }
});

test("replacing the end of the session releases attachment quota", async () => {
  const dataDir = tempDir("store-tail-attachment");
  try {
    const id = "ph_tail_attachment";
    const options = { snapshotFsync: false, journalMaxRecords: 100, maxAttachmentBytes: 4, maxSessionAttachmentBytes: 4 };
    const store = new SessionStore(dataDir, options);
    const fileA = { type: "file", mimeType: "application/pdf", filename: "a.pdf", uri: "file:///a.pdf", data: "AQEBAQ==" };
    const fileB = { ...fileA, filename: "b.pdf", uri: "file:///b.pdf", data: "AgICAg==" };
    const prefix = { role: "user", content: "Earlier message" };
    const initial = makeSession(id, {
      messages: [prefix, { role: "user", content: [fileA] }, { role: "assistant", content: "Draft" }],
      transcript: [],
      archivedMessages: [],
    });
    await store.saveAsync(initial);
    await assert.rejects(store.assertAttachmentCapacityAsync(id, initial, [fileB]), SessionAttachmentLimitError);

    const updated = { ...initial, messages: [...initial.messages.slice(0, 2), { role: "assistant", content: "Draft grows" }] };
    await store.saveAsync(updated);
    const journalPath = path.join(dataDir, "sessions", `${id}.jsonl`);
    assert.equal(JSON.parse(fs.readFileSync(journalPath, "utf8")).arrays.messages.keepFront, 2);

    const edited = { ...initial, messages: [prefix, { role: "user", content: "Edited message" }] };
    await store.saveAsync(edited);
    const reopened = new SessionStore(dataDir, options);
    assert.deepEqual((await reopened.loadAsync(id)).messages, edited.messages);
    await reopened.assertAttachmentCapacityAsync(id, edited, [fileB]);
  } finally {
    removeDir(dataDir);
  }
});

test("attachment quota recovers after a committed journal save fails to compact", async () => {
  const dataDir = tempDir("store-attachment-compaction-retry");
  const originalRename = fs.promises.rename;
  try {
    const id = "ph_attachment_retry";
    const snapshotPath = path.join(dataDir, "sessions", `${id}.json`);
    const options = { snapshotFsync: false, journalMaxRecords: 100, maxAttachmentBytes: 4, maxSessionAttachmentBytes: 4 };
    const store = new SessionStore(dataDir, options);
    const fileA = { type: "file", mimeType: "application/pdf", filename: "a.pdf", uri: "file:///a.pdf", data: "AQEBAQ==" };
    const fileB = { ...fileA, filename: "b.pdf", uri: "file:///b.pdf", data: "AgICAg==" };
    const prefix = { role: "user", content: "Earlier message" };
    const initial = makeSession(id, {
      messages: [prefix, { role: "user", content: [fileA] }],
      transcript: [],
      archivedMessages: [],
    });
    await store.saveAsync(initial);
    const oldSnapshot = fs.readFileSync(snapshotPath, "utf8");
    let failed = false;
    fs.promises.rename = async (source, target) => {
      if (target === snapshotPath) {
        failed = true;
        throw Object.assign(new Error("simulated snapshot replacement failure"), { code: "EACCES" });
      }
      await originalRename(source, target);
    };
    const edited = { ...initial, messages: [prefix, { role: "user", content: "Edited message" }] };
    await store.saveAsync(edited);
    fs.promises.rename = originalRename;
    assert.equal(failed, true);
    assert.equal(fs.readFileSync(snapshotPath, "utf8"), oldSnapshot);

    const reopened = new SessionStore(dataDir, options);
    const loaded = await reopened.loadAsync(id);
    assert.deepEqual(loaded.messages, edited.messages);
    await reopened.assertAttachmentCapacityAsync(id, loaded, [fileB]);
    loaded.messages.push({ role: "user", content: [fileB] });
    await reopened.saveAsync(loaded);
    assert.deepEqual((await new SessionStore(dataDir, options).loadAsync(id)).messages, loaded.messages);
  } finally {
    fs.promises.rename = originalRename;
    removeDir(dataDir);
  }
});

test("stale journal generations do not keep removed attachments against the quota", async () => {
  const dataDir = tempDir("store-stale-attachment");
  const originalUnlink = fs.promises.unlink;
  try {
    const id = "ph_stale_attachment";
    const journalPath = path.join(dataDir, "sessions", `${id}.jsonl`);
    const blobDir = path.join(dataDir, "sessions", `${id}.attachments`);
    const options = { snapshotFsync: false, journalMaxRecords: 2, maxAttachmentBytes: 4, maxSessionAttachmentBytes: 4 };
    const store = new SessionStore(dataDir, options);
    const fileA = { type: "file", mimeType: "application/pdf", filename: "a.pdf", uri: "file:///a.pdf", data: Buffer.alloc(4, 1).toString("base64") };
    const fileB = { ...fileA, filename: "b.pdf", uri: "file:///b.pdf", data: Buffer.alloc(4, 2).toString("base64") };
    const base = makeSession(id, { messages: [], transcript: [], archivedMessages: [] });
    await store.saveAsync(base);
    await store.saveAsync({ ...base, messages: [{ role: "user", content: [fileA] }], transcript: [{ id: "a", role: "user", text: "", parts: [fileA] }] });
    let blockedRemoval = false;
    fs.promises.unlink = async (target) => {
      if (target === journalPath && !blockedRemoval) {
        blockedRemoval = true;
        throw Object.assign(new Error("simulated journal removal failure"), { code: "EACCES" });
      }
      return await originalUnlink(target);
    };
    await store.saveAsync(base);
    fs.promises.unlink = originalUnlink;
    assert.equal(blockedRemoval, true);
    assert.match(fs.readFileSync(journalPath, "utf8"), /__pocket_attachment_v1__:/);
    assert.equal(fs.readdirSync(blobDir).length, 0, "obsolete journal references must not retain the removed blob");
    await assert.doesNotReject(async () => await store.assertAttachmentCapacityAsync(id, base, [fileB]));

    await store.saveCursorAsync(id, "retained", { messages: [{ role: "user", content: [fileA] }], transcript: [] });
    await assert.rejects(async () => await store.assertAttachmentCapacityAsync(id, base, [fileB]), SessionAttachmentLimitError);
    await store.deleteCursorAsync(id, "retained");
    await assert.doesNotReject(async () => await store.assertAttachmentCapacityAsync(id, base, [fileB]));
    const current = { ...base, messages: [{ role: "user", content: [fileB] }], transcript: [{ id: "b", role: "user", text: "", parts: [fileB] }] };
    await store.saveAsync(current);
    assert.equal(fs.readdirSync(blobDir).length, 1, "current-generation journal references must retain their blob");
    assert.deepEqual((await new SessionStore(dataDir, options).loadAsync(id)).messages, current.messages);
  } finally {
    fs.promises.unlink = originalUnlink;
    removeDir(dataDir);
  }
});

test("session store rejects snapshots without a valid generation or with raw inline attachments", async () => {
  const dataDir = tempDir("store-strict-format");
  try {
    const sessionsDir = path.join(dataDir, "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const store = new SessionStore(dataDir, { snapshotFsync: false });

    const missingGen = makeSession("ph_nogen");
    fs.writeFileSync(path.join(sessionsDir, "ph_nogen.json"), JSON.stringify(missingGen));
    await assert.rejects(async () => await store.loadAsync("ph_nogen"), /missing or invalid snapshot generation/);

    const inlineData = Buffer.alloc(128, 7).toString("base64");
    const part = { type: "audio", mimeType: "audio/wav", data: inlineData };
    const inlineSession = {
      ...makeSession("ph_inline1", {
        messages: [{ role: "user", content: [part] }],
        transcript: [{ id: "m1", role: "user", text: "", parts: [part] }],
      }),
      __pocketHarnessGeneration: 1,
    };
    fs.writeFileSync(path.join(sessionsDir, "ph_inline1.json"), JSON.stringify(inlineSession));
    await assert.rejects(async () => await store.loadAsync("ph_inline1"), /Invalid saved attachment reference/);
  } finally {
    removeDir(dataDir);
  }
});

test("session store keeps a snapshot and appends small per-session journal deltas", async () => {
  const dataDir = tempDir("store-journal");
  try {
    const sessionsDir = path.join(dataDir, "sessions");
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const id = "ph_journal1";
    const snapshotPath = path.join(sessionsDir, `${id}.json`);
    const journalPath = path.join(sessionsDir, `${id}.jsonl`);

    const base = makeSession(id, {
      updatedAt: "2026-01-01T00:00:00.000Z",
      archivedMessages: [{ role: "user", content: "archived-1" }],
    });
    await store.saveAsync(base);
    assert.equal(fs.existsSync(snapshotPath), true);
    assert.equal(fs.existsSync(journalPath), false);
    const baseSnapshot = fs.readFileSync(snapshotPath, "utf8");

    const second = {
      ...base,
      updatedAt: "2026-01-01T00:00:01.000Z",
      messages: [...base.messages, { role: "assistant", content: "answer" }],
      transcript: [...base.transcript, { id: "m2", role: "assistant", text: "answer" }],
      archivedMessages: [...base.archivedMessages, { role: "assistant", content: "archived-2" }],
    };
    await store.saveAsync(second);
    assert.equal(fs.existsSync(journalPath), true);
    assert.equal(fs.readFileSync(snapshotPath, "utf8"), baseSnapshot);
    const firstLines = fs.readFileSync(journalPath, "utf8").trim().split(/\r?\n/u);
    assert.equal(firstLines.length, 1);
    const firstRecord = JSON.parse(firstLines[0]);
    assert.equal(firstRecord.arrays.messages.append.length, 1);
    assert.equal(firstRecord.arrays.messages.replace, undefined);
    assert.equal(firstRecord.arrays.messages.dropFront, undefined);
    assert.equal(firstRecord.arrays.archivedMessages.append.length, 1);
    assert.equal(firstRecord.arrays.transcript.append.length, 1);
    assert.ok(fs.statSync(journalPath).size < fs.statSync(snapshotPath).size);

    const pruned = {
      ...second,
      updatedAt: "2026-01-01T00:00:02.000Z",
      messages: [second.messages[0], { role: "assistant", content: "[Earlier tool output omitted]" }],
    };
    await store.saveAsync(pruned);
    const secondLines = fs.readFileSync(journalPath, "utf8").trim().split(/\r?\n/u);
    assert.equal(secondLines.length, 2);
    const secondRecord = JSON.parse(secondLines[1]);
    assert.equal(firstRecord.v, 1);
    assert.equal(secondRecord.v, 2, "older builds must refuse a record they would misread");
    assert.equal(secondRecord.arrays.messages.keepFront, 1);
    assert.equal(secondRecord.arrays.messages.append.length, 1);
    assert.equal(secondRecord.arrays.messages.replace, undefined);

    const compacted = {
      ...pruned,
      updatedAt: "2026-01-01T00:00:03.000Z",
      messages: pruned.messages.slice(1),
      transcript: [],
      archivedMessages: [...pruned.archivedMessages, { role: "user", content: "archived-3" }],
    };
    await store.saveAsync(compacted);
    const thirdRecord = JSON.parse(fs.readFileSync(journalPath, "utf8").trim().split(/\r?\n/u)[2]);
    assert.equal(thirdRecord.arrays.messages.dropFront, 1);
    assert.equal(thirdRecord.arrays.messages.replace, undefined);
    assert.deepEqual(thirdRecord.arrays.messages.append, undefined);
    assert.equal(thirdRecord.arrays.transcript.replace.length, 0);

    const other = makeSession("ph_other2");
    await store.saveAsync(other);
    assert.equal(fs.existsSync(path.join(sessionsDir, "ph_other2.json")), true);
    assert.equal(fs.existsSync(path.join(sessionsDir, "ph_other2.jsonl")), false);

    fs.appendFileSync(journalPath, '{"v":1,"arrays":', "utf8");
    const reader = new SessionStore(dataDir, { snapshotFsync: false });
    const loaded = await reader.loadAsync(id);
    assert.equal(loaded.updatedAt, "2026-01-01T00:00:03.000Z");
    assert.equal(loaded.messages.length, 1);
    assert.equal(loaded.messages[0].content, "[Earlier tool output omitted]");
    assert.equal(loaded.transcript.length, 0);
    assert.equal(loaded.archivedMessages.length, 3);
    assert.equal(loaded.archivedMessages[2].content, "archived-3");
    assert.deepEqual(
      (await reader.listAsync()).map((session) => session.id).sort(),
      [id, "ph_other2"],
    );
  } finally {
    removeDir(dataDir);
  }
});

test("interrupted journal appends distinguish incomplete and completed records", async () => {
  for (const failure of ["partial", "partial-unrepaired", "complete"]) {
    const dataDir = tempDir("store-append-failure");
    const originalAppend = fs.promises.appendFile;
    const originalTruncate = fs.promises.truncate;
    try {
      const id = "ph_append_failure";
      const journalPath = path.join(dataDir, "sessions", `${id}.jsonl`);
      const store = new SessionStore(dataDir, { snapshotFsync: false });
      const base = makeSession(id);
      await store.saveAsync(base);
      const prior = { ...base, title: "Previously committed" };
      await store.saveAsync(prior);
      const attempted = { ...prior, title: "New title", historySummary: "Compacted summary" };
      let failureInjected = false;
      fs.promises.appendFile = async (target, data, ...args) => {
        if (target === journalPath && !failureInjected) {
          failureInjected = true;
          const written = failure === "complete" ? data : String(data).slice(0, -1);
          await originalAppend(target, written, ...args);
          throw Object.assign(new Error("simulated append failure"), { code: "ENOSPC" });
        }
        return await originalAppend(target, data, ...args);
      };
      fs.promises.truncate = async (target, ...args) => {
        if (failure === "partial-unrepaired" && target === journalPath) throw new Error("simulated truncate failure");
        return await originalTruncate(target, ...args);
      };
      if (failure === "complete") {
        await assert.doesNotReject(async () => await store.saveAsync(attempted), failure);
      } else {
        await assert.rejects(async () => await store.saveAsync(attempted), /simulated append failure/, failure);
      }
      assert.equal(failureInjected, true, failure);
      fs.promises.appendFile = originalAppend;
      fs.promises.truncate = originalTruncate;
      if (failure === "partial-unrepaired") {
        const journal = fs.readFileSync(journalPath, "utf8");
        assert.equal(journal.endsWith("\n"), false);
        assert.doesNotThrow(() => JSON.parse(journal.split("\n").at(-1)), "the interrupted record is otherwise valid JSON");
        const recovered = await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync(id);
        assert.equal(recovered.title, prior.title);
        assert.equal(recovered.historySummary, undefined);
        await store.loadAsync(id);
      }
      const later = { ...(failure === "complete" ? attempted : prior), updatedAt: "2026-01-01T00:00:05.000Z" };
      await assert.doesNotReject(async () => await store.saveAsync(later), failure);
      const loaded = await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync(id);
      assert.equal(loaded.title, later.title, failure);
      assert.equal(loaded.historySummary, later.historySummary, failure);
    } finally {
      fs.promises.appendFile = originalAppend;
      fs.promises.truncate = originalTruncate;
      removeDir(dataDir);
    }
  }
});

test("a committed journal save remains successful when snapshot maintenance fails", async () => {
  for (const failure of ["snapshot", "journal-removal"]) {
    const dataDir = tempDir("store-compact-maintenance");
    const originalRename = fs.promises.rename;
    const originalWrite = fs.promises.writeFile;
    const originalUnlink = fs.promises.unlink;
    try {
      const id = "ph_maintenance";
      const snapshotPath = path.join(dataDir, "sessions", `${id}.json`);
      const journalPath = path.join(dataDir, "sessions", `${id}.jsonl`);
      const store = new SessionStore(dataDir, { snapshotFsync: false, journalMaxRecords: 1 });
      const file = { type: "file", mimeType: "application/pdf", filename: "report.pdf", uri: "file:///report.pdf", data: "AQID" };
      const base = makeSession(id, { messages: [{ role: "user", content: [file] }] });
      await store.saveAsync(base);
      const next = { ...base, historySummary: "The committed summary", messages: [{ role: "user", content: "after compaction" }], archivedMessages: base.messages };
      let failureInjected = false;
      fs.promises.rename = async (source, target) => {
        if (failure === "snapshot" && target === snapshotPath) {
          failureInjected = true;
          throw Object.assign(new Error("simulated snapshot rename failure"), { code: "EACCES" });
        }
        return await originalRename(source, target);
      };
      fs.promises.writeFile = async (target, ...args) => {
        if (failure === "snapshot" && target === snapshotPath) {
          throw Object.assign(new Error("simulated snapshot replacement failure"), { code: "EACCES" });
        }
        return await originalWrite(target, ...args);
      };
      fs.promises.unlink = async (target) => {
        if (failure === "journal-removal" && target === journalPath && !failureInjected) {
          failureInjected = true;
          throw Object.assign(new Error("simulated journal removal failure"), { code: "EACCES" });
        }
        return await originalUnlink(target);
      };
      await assert.doesNotReject(async () => await store.saveAsync(next), failure);
      assert.equal(failureInjected, true, failure);
      fs.promises.rename = originalRename;
      fs.promises.writeFile = originalWrite;
      fs.promises.unlink = originalUnlink;
      const later = { ...next, title: "Still writable after maintenance failure" };
      await assert.doesNotReject(async () => await store.saveAsync(later), failure);
      const loaded = await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync(id);
      assert.equal(loaded.historySummary, next.historySummary, failure);
      assert.equal(loaded.title, later.title, failure);
      assert.deepEqual(loaded.messages, later.messages, failure);
      assert.deepEqual(loaded.archivedMessages, base.messages, failure);
    } finally {
      fs.promises.rename = originalRename;
      fs.promises.writeFile = originalWrite;
      fs.promises.unlink = originalUnlink;
      removeDir(dataDir);
    }
  }
});

test("session journals compact into the snapshot once they reach the record limit", async () => {
  const dataDir = tempDir("store-compact");
  try {
    const sessionsDir = path.join(dataDir, "sessions");
    const id = "ph_compact1";
    const snapshotPath = path.join(sessionsDir, `${id}.json`);
    const journalPath = path.join(sessionsDir, `${id}.jsonl`);
    const store = new SessionStore(dataDir, {
      snapshotFsync: false,
      journalMaxRecords: 2,
      journalMaxBytes: 10_000_000,
    });
    let session = makeSession(id, { updatedAt: "2026-01-01T00:00:00.000Z", archivedMessages: [] });
    await store.saveAsync(session);
    session = {
      ...session,
      updatedAt: "2026-01-01T00:00:01.000Z",
      messages: [...session.messages, { role: "assistant", content: "one" }],
    };
    await store.saveAsync(session);
    assert.equal(fs.existsSync(journalPath), true);
    session = {
      ...session,
      updatedAt: "2026-01-01T00:00:02.000Z",
      messages: [...session.messages, { role: "assistant", content: "two" }],
    };
    await store.saveAsync(session);
    assert.equal(fs.existsSync(journalPath), false);
    const snapshot = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
    assert.equal(snapshot.updatedAt, "2026-01-01T00:00:02.000Z");
    assert.equal(snapshot.messages.length, 3);
    const loaded = await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync(id);
    assert.equal(loaded.messages.length, 3);
    assert.equal(loaded.messages[2].content, "two");
  } finally {
    removeDir(dataDir);
  }
});

test("session store uses write locks, clears stale locks, and detects conflicting writers", async () => {
  const dataDir = tempDir("store-lock");
  try {
    const sessionsDir = path.join(dataDir, "sessions");
    const id = "ph_lock1";
    const lockPath = path.join(sessionsDir, `${id}.json.lock`);
    const store = new SessionStore(dataDir, {
      snapshotFsync: false,
      lockTimeoutMs: 80,
      lockStaleMs: 1_000,
    });
    const base = makeSession(id, { updatedAt: "2026-01-01T00:00:00.000Z" });
    await store.saveAsync(base);

    const lockDir = `${lockPath}.d`;
    fs.mkdirSync(lockDir, { recursive: true });
    const liveTicket = path.join(lockDir, "ticket-1-00000000-0000-0000-0000-000000000001");
    fs.writeFileSync(
      liveTicket,
      JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: "00000000-0000-0000-0000-000000000001", ticket: 1 }),
      "utf8",
    );
    await assert.rejects(async () => await store.saveAsync({ ...base, updatedAt: "2026-01-01T00:00:01.000Z" }),
      /Timed out waiting for session lock/,
    );
    assert.equal(fs.existsSync(liveTicket), true);
    fs.unlinkSync(liveTicket);
    fs.rmdirSync(lockDir);

    fs.mkdirSync(lockDir, { recursive: true });
    const deadTicket = path.join(lockDir, "ticket-1-00000000-0000-0000-0000-000000000002");
    fs.writeFileSync(
      deadTicket,
      JSON.stringify({ pid: 999_999_999, createdAt: Date.now() - 5_000, token: "00000000-0000-0000-0000-000000000002", ticket: 1 }),
      "utf8",
    );
    await store.saveAsync({ ...base, updatedAt: "2026-01-01T00:00:02.000Z" });
    assert.equal(fs.existsSync(deadTicket), false);

    // An old lock owned by a live process must NOT be evicted solely due to age.
    fs.mkdirSync(lockDir, { recursive: true });
    const oldLiveTicket = path.join(lockDir, "ticket-1-11111111-1111-1111-1111-111111111111");
    fs.writeFileSync(
      oldLiveTicket,
      JSON.stringify({
        pid: process.pid,
        createdAt: Date.now() - 60_000,
        token: "11111111-1111-1111-1111-111111111111",
        ticket: 1,
      }),
      "utf8",
    );
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(oldLiveTicket, past, past);
    await assert.rejects(async () => await store.saveAsync({ ...base, updatedAt: "2026-01-01T00:00:03.000Z" }),
      /Timed out waiting for session lock/,
    );
    assert.equal(fs.existsSync(oldLiveTicket), true);
    fs.unlinkSync(oldLiveTicket);
    fs.rmdirSync(lockDir);

    // On platforms with exact OS process identity checks, verify a matching live
    // pidIdentity past the ceiling is kept, while a mismatched (reused PID) one is reclaimed.
    if (process.platform === "win32" || process.platform === "linux" || process.platform === "darwin") {
      await warmCurrentProcessIdentity();
      const farPast = new Date(Date.now() - 10 * 60_000);
      const probePath = path.join(sessionsDir, "probe-id.lock");
      const releaseProbe = acquireBakeryLockSync(probePath, { lockTimeoutMs: 2_000, lockStaleMs: 5_000 });
      const probeDir = `${probePath}.d`;
      const probeTicket = fs.readdirSync(probeDir).find((name) => name.startsWith("ticket-"));
      assert.ok(probeTicket);
      const currentIdentity = JSON.parse(fs.readFileSync(path.join(probeDir, probeTicket), "utf8")).pidIdentity;
      releaseProbe();
      assert.equal(typeof currentIdentity, "string");

      fs.mkdirSync(lockDir, { recursive: true });
      const blockedLiveTicket = path.join(lockDir, "ticket-1-22222222-2222-2222-2222-222222222222");
      fs.writeFileSync(
        blockedLiveTicket,
        JSON.stringify({
          pid: process.pid,
          pidIdentity: currentIdentity,
          createdAt: farPast.getTime(),
          token: "22222222-2222-2222-2222-222222222222",
          ticket: 1,
        }),
        "utf8",
      );
      fs.utimesSync(blockedLiveTicket, farPast, farPast);
      await assert.rejects(async () => await store.saveAsync({ ...base, updatedAt: "2026-01-01T00:00:05.000Z" }),
        /Timed out waiting for session lock/,
      );
      assert.equal(fs.existsSync(blockedLiveTicket), true);
      fs.unlinkSync(blockedLiveTicket);
      fs.rmdirSync(lockDir);

      fs.mkdirSync(lockDir, { recursive: true });
      const reusedPidTicket = path.join(lockDir, "ticket-1-33333333-3333-3333-3333-333333333333");
      fs.writeFileSync(
        reusedPidTicket,
        JSON.stringify({
          pid: process.pid,
          pidIdentity: `${process.platform}:1`,
          createdAt: farPast.getTime(),
          token: "33333333-3333-3333-3333-333333333333",
          ticket: 1,
        }),
        "utf8",
      );
      fs.utimesSync(reusedPidTicket, farPast, farPast);
      await store.saveAsync({ ...base, updatedAt: "2026-01-01T00:00:06.000Z" });
      assert.equal(fs.existsSync(reusedPidTicket), false);
    }

    const writerA = new SessionStore(dataDir, { snapshotFsync: false });
    const writerB = new SessionStore(dataDir, { snapshotFsync: false });
    const stateA = await writerA.loadAsync(id);
    const stateB = await writerB.loadAsync(id);
    const nextA = {
      ...stateA,
      updatedAt: "2026-01-01T00:00:03.000Z",
      messages: [...stateA.messages, { role: "assistant", content: "from A" }],
    };
    await writerA.saveAsync(nextA);
    await assert.rejects(
      async () =>
        await writerB.saveAsync({
          ...stateB,
          updatedAt: "2026-01-01T00:00:04.000Z",
          messages: [...stateB.messages, { role: "assistant", content: "from B" }],
        }),
      SessionConflictError,
    );
    const reloadedB = await writerB.loadAsync(id);
    await writerB.saveAsync({
      ...reloadedB,
      updatedAt: "2026-01-01T00:00:05.000Z",
      messages: [...reloadedB.messages, { role: "assistant", content: "from B" }],
    });
    const final = await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync(id);
    assert.equal(final.messages.length, 3);
    assert.equal(final.messages[1].content, "from A");
    assert.equal(final.messages[2].content, "from B");

    assert.equal(await store.deleteAsync(id), true);
    assert.equal(fs.existsSync(path.join(sessionsDir, `${id}.json`)), false);
    assert.equal(fs.existsSync(path.join(sessionsDir, `${id}.jsonl`)), false);
    await assert.rejects(async () => await store.loadAsync(id), SessionNotFoundError);
  } finally {
    removeDir(dataDir);
  }
});

test("session journals persist equal-length replacements and truncated tails stay writable", async () => {
  const dataDir = tempDir("store-content");
  try {
    const sessionsDir = path.join(dataDir, "sessions");
    const id = "ph_content1";
    const journalPath = path.join(sessionsDir, `${id}.jsonl`);
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const base = makeSession(id, {
      updatedAt: "2026-01-01T00:00:00.000Z",
      messages: [
        {
          role: "assistant",
          content: "cat",
          reasoning_items: [{ type: "reasoning", id: "rs_1", encrypted_content: "aaa" }],
        },
      ],
      archivedMessages: [{ role: "user", content: "red" }],
      transcript: [{ id: "m1", role: "assistant", text: "yes" }],
    });
    await store.saveAsync(base);
    const changed = {
      ...base,
      updatedAt: "2026-01-01T00:00:01.000Z",
      messages: [
        {
          role: "assistant",
          content: "dog",
          reasoning_items: [{ type: "reasoning", id: "rs_1", encrypted_content: "bbb" }],
        },
      ],
      archivedMessages: [{ role: "user", content: "tan" }],
      transcript: [{ id: "m1", role: "assistant", text: "no!" }],
    };
    await store.saveAsync(changed);
    const reloaded = await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync(id);
    assert.equal(reloaded.messages[0].content, "dog");
    assert.equal(reloaded.messages[0].reasoning_items[0].encrypted_content, "bbb");
    assert.equal(reloaded.archivedMessages[0].content, "tan");
    assert.equal(reloaded.transcript[0].text, "no!");

    fs.appendFileSync(journalPath, '{"v":1,"arrays":', "utf8");
    const recovered = new SessionStore(dataDir, { snapshotFsync: false });
    const loaded = await recovered.loadAsync(id);
    assert.equal(loaded.messages[0].content, "dog");
    const next = {
      ...loaded,
      updatedAt: "2026-01-01T00:00:02.000Z",
      messages: [...loaded.messages, { role: "assistant", content: "next" }],
    };
    await recovered.saveAsync(next);
    const final = await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync(id);
    assert.equal(final.messages.length, 2);
    assert.equal(final.messages[1].content, "next");
  } finally {
    removeDir(dataDir);
  }
});

test("session listing uses a metadata summary without loading full histories", async () => {
  const dataDir = tempDir("store-summary");
  try {
    const sessionsDir = path.join(dataDir, "sessions");
    const id = "ph_summary1";
    const summaryPath = path.join(sessionsDir, `${id}.json.meta`);
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const base = makeSession(id, {
      updatedAt: "2026-01-01T00:00:00.000Z",
      title: "Original title",
    });
    await store.saveAsync(base);
    assert.equal(fs.existsSync(summaryPath), true);
    const first = await new SessionStore(dataDir, { snapshotFsync: false }).listAsync();
    assert.equal(first.length, 1);
    assert.equal(first[0].title, "Original title");
    assert.equal("messages" in first[0], false);
    assert.equal("transcript" in first[0], false);

    const renamed = {
      ...base,
      updatedAt: "2026-01-01T00:00:05.000Z",
      title: "Renamed title",
      messages: [...base.messages, { role: "assistant", content: "more" }],
      transcript: [...base.transcript, { id: "m2", role: "assistant", text: "more" }],
    };
    await store.saveAsync(renamed);
    const listed = await new SessionStore(dataDir, { snapshotFsync: false }).listAsync();
    assert.equal(listed[0].title, "Renamed title");
    assert.equal(listed[0].updatedAt, "2026-01-01T00:00:05.000Z");

    fs.unlinkSync(summaryPath);
    const rebuilt = await new SessionStore(dataDir, { snapshotFsync: false }).listAsync();
    assert.equal(rebuilt[0].title, "Renamed title");
    assert.equal(JSON.parse(fs.readFileSync(summaryPath, "utf8")).title, "Renamed title");

    const reader = new SessionStore(dataDir, { snapshotFsync: false });
    assert.equal(await reader.deleteAsync(id), true);
    assert.equal(fs.existsSync(summaryPath), false);
  } finally {
    removeDir(dataDir);
  }
});

test("failed mixed-generation journal repair preserves later committed records", async () => {
  const dataDir = tempDir("store-repair-failure");
  const originalUnlink = fs.promises.unlink;
  const originalWrite = fs.promises.writeFile;
  try {
    const id = "ph_repair_failure";
    const journalPath = path.join(dataDir, "sessions", `${id}.jsonl`);
    const store = new SessionStore(dataDir, { snapshotFsync: false, journalMaxRecords: 2, journalMaxBytes: 10_000_000 });
    const base = makeSession(id);
    await store.saveAsync(base);
    await store.saveAsync({ ...base, title: "First save" });
    let blockedRemoval = false;
    fs.promises.unlink = async (target) => {
      if (target === journalPath && !blockedRemoval) {
        blockedRemoval = true;
        throw Object.assign(new Error("simulated journal removal failure"), { code: "EACCES" });
      }
      return await originalUnlink(target);
    };
    const snapshotState = { ...base, title: "Snapshot state" };
    await store.saveAsync(snapshotState);
    assert.equal(blockedRemoval, true);
    fs.promises.unlink = originalUnlink;
    const committed = { ...snapshotState, title: "Later committed save", historySummary: "Must survive repair" };
    await store.saveAsync(committed);
    const originalJournal = fs.readFileSync(journalPath, "utf8");
    assert.ok(new Set(originalJournal.trim().split("\n").map((line) => JSON.parse(line).g)).size > 1);

    let repairFailureInjected = false;
    fs.promises.writeFile = async (target, data, ...args) => {
      if (typeof target === "string" && (target === journalPath || target.startsWith(`${journalPath}.`))) {
        repairFailureInjected = true;
        await originalWrite(target, "", ...args);
        throw Object.assign(new Error("simulated repair write failure"), { code: "ENOSPC" });
      }
      return await originalWrite(target, data, ...args);
    };
    const reader = new SessionStore(dataDir, { snapshotFsync: false });
    await assert.rejects(async () => await reader.loadAsync(id), /simulated repair write failure/);
    assert.equal(repairFailureInjected, true);
    assert.equal(fs.readFileSync(journalPath, "utf8"), originalJournal);
    fs.promises.writeFile = originalWrite;
    const loaded = await reader.loadAsync(id);
    assert.equal(loaded.title, committed.title);
    assert.equal(loaded.historySummary, committed.historySummary);
    const later = { ...loaded, title: "Writable after failed repair" };
    await reader.saveAsync(later);
    const reloaded = await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync(id);
    assert.equal(reloaded.title, later.title);
    assert.equal(reloaded.historySummary, committed.historySummary);
  } finally {
    fs.promises.unlink = originalUnlink;
    fs.promises.writeFile = originalWrite;
    removeDir(dataDir);
  }
});

test("session journals ignore stale pre-compaction generations after a crash", async () => {
  const dataDir = tempDir("store-generation");
  try {
    const sessionsDir = path.join(dataDir, "sessions");
    const id = "ph_generation1";
    const journalPath = path.join(sessionsDir, `${id}.jsonl`);
    const store = new SessionStore(dataDir, {
      snapshotFsync: false,
      journalMaxRecords: 2,
      journalMaxBytes: 10_000_000,
    });
    let session = makeSession(id, { updatedAt: "2026-01-01T00:00:00.000Z" });
    await store.saveAsync(session);
    session = {
      ...session,
      updatedAt: "2026-01-01T00:00:01.000Z",
      messages: [...session.messages, { role: "assistant", content: "second" }],
    };
    await store.saveAsync(session);
    const staleJournal = fs.readFileSync(journalPath, "utf8");
    session = {
      ...session,
      updatedAt: "2026-01-01T00:00:02.000Z",
      messages: [...session.messages, { role: "assistant", content: "third" }],
    };
    await store.saveAsync(session);
    assert.equal(fs.existsSync(journalPath), false);
    fs.writeFileSync(journalPath, staleJournal, "utf8");
    const loaded = await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync(id);
    assert.equal(loaded.messages.length, 3);
    assert.deepEqual(
      loaded.messages.map((message) => message.content.slice(0, 6)),
      ["hello ", "second", "third"],
    );
    assert.equal(fs.existsSync(journalPath), true);
    assert.equal(fs.readFileSync(journalPath, "utf8"), "");
  } finally {
    removeDir(dataDir);
  }
});

test("getSummary reads metadata without hydrating attachments and reports missing sessions", async () => {
  const dataDir = tempDir("store-summary-only");
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const id = "ph_summary_only";
    const audio = { type: "audio", mimeType: "audio/wav", data: Buffer.from("audio-bytes").toString("base64") };
    await store.saveAsync(makeSession(id, {
      subagentParentSessionId: "ph_parent_1",
      archived: true,
      messages: [{ role: "user", content: [audio] }],
      transcript: [{ id: "m1", role: "user", text: "", parts: [audio] }],
    }));
    const summaryFile = path.join(dataDir, "sessions", `${id}.summary.json`);
    if (fs.existsSync(summaryFile)) fs.unlinkSync(summaryFile);
    fs.rmSync(path.join(dataDir, "sessions", `${id}.attachments`), { recursive: true, force: true });
    const summary = await new SessionStore(dataDir, { snapshotFsync: false }).getSummaryAsync(id);
    assert.equal(summary.subagentParentSessionId, "ph_parent_1");
    assert.equal(summary.archived, true);
    await assert.rejects(async () => await store.getSummaryAsync("ph_missing_1"), SessionNotFoundError);
    await assert.rejects(async () => await store.getSummaryAsync("../invalid"), SessionNotFoundError);
  } finally {
    removeDir(dataDir);
  }
});

test("metadata-only saves skip attachment staging and message replacement compacts attachments", async () => {
  const dataDir = tempDir("store-meta-skip-attach");
  const originalReaddir = fs.promises.readdir;
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false, journalMaxRecords: 100 });
    const id = "ph_meta_skip";
    const attachmentDir = path.join(dataDir, "sessions", `${id}.attachments`);
    const journalPath = path.join(dataDir, "sessions", `${id}.jsonl`);
    const audio = { type: "audio", mimeType: "audio/wav", data: Buffer.from("media-payload").toString("base64") };
    const initial = makeSession(id, {
      title: "Original",
      messages: [{ role: "user", content: [audio] }],
      transcript: [{ id: "m1", role: "user", text: "hi" }],
    });
    await store.saveAsync(initial);
    assert.equal(fs.readdirSync(attachmentDir).length, 1);

    let attachmentDirReads = 0;
    fs.promises.readdir = async (target, ...args) => {
      if (path.resolve(String(target)) === path.resolve(attachmentDir)) attachmentDirReads += 1;
      return await originalReaddir(target, ...args);
    };
    await store.saveAsync({ ...initial, title: "Renamed" });
    fs.promises.readdir = originalReaddir;
    assert.equal(attachmentDirReads, 0, "title-only save should not scan attachment storage");

    // Replacing messages to drop the attachment should trigger early snapshot compaction and prune the blob.
    await store.saveAsync({ ...initial, title: "Renamed", messages: [{ role: "user", content: "compacted" }] });
    assert.equal(fs.existsSync(journalPath), false);
    assert.equal(fs.readdirSync(attachmentDir).length, 0);
  } finally {
    fs.promises.readdir = originalReaddir;
    removeDir(dataDir);
  }
});

test("output of a running command reaches the client but is not saved", async () => {
  const sent = [];
  const client = { notify: async (_method, params) => { sent.push(params.update); } };
  const session = { transcript: [] };
  const host = makeAcpHost(client, "ph_live", { debug: false }, { supportsSubagents: true }, session);
  const update = (status, text) => ({
    type: "tool_call_update", toolCallId: "c1", status,
    ...(text === undefined ? {} : { content: [{ type: "content", content: { type: "text", text } }] }),
  });
  await host.emit(update("in_progress"));
  await host.emit(update("in_progress", "line 1"));
  await host.emit({ type: "subagent_event", sessionId: "ph_child", event: update("in_progress", "line 1") });
  await host.emit(update("completed", "line 1\nline 2"));
  assert.equal(sent.length, 4);
  assert.deepEqual(session.transcript.map((entry) => [entry.event.status, entry.event.content?.[0].content.text]), [
    ["in_progress", undefined],
    ["completed", "line 1\nline 2"],
  ]);
});

test("primitive fingerprint reuse detects in-place mutations and text-only appends skip attachment dir scans", async () => {
  const dataDir = tempDir("store-fp-reuse");
  const originalReaddir = fs.promises.readdir;
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false, journalMaxRecords: 100 });
    const id = "ph_fp_reuse";
    const attachmentDir = path.join(dataDir, "sessions", `${id}.attachments`);
    const msg = { role: "user", content: "hello" };
    const deltaEntry = {
      id: "e1",
      role: "event",
      text: "",
      event: { type: "message_delta", messageId: "m1", text: "alpha" },
    };
    const session = makeSession(id, {
      messages: [msg],
      transcript: [{ id: "u1", role: "user", text: "hello" }, deltaEntry],
    });
    await store.saveAsync(session);

    let attachmentDirReads = 0;
    fs.promises.readdir = async (target, ...args) => {
      if (path.resolve(String(target)) === path.resolve(attachmentDir)) attachmentDirReads += 1;
      return await originalReaddir(target, ...args);
    };
    session.messages.push({ role: "assistant", content: "world" });
    session.transcript.push({ id: "a1", role: "assistant", text: "world" });
    await store.saveAsync(session);
    fs.promises.readdir = originalReaddir;
    assert.equal(attachmentDirReads, 0, "text-only append should not scan attachment storage");

    // In-place mutations to previously fingerprinted primitive entries must still be detected.
    msg.content = "hello-mutated";
    deltaEntry.event.text = "alpha-mutated";
    await store.saveAsync(session);
    const reloaded = await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync(id);
    assert.equal(reloaded.messages[0].content, "hello-mutated");
    assert.equal(reloaded.transcript[1].event.text, "alpha-mutated");
  } finally {
    fs.promises.readdir = originalReaddir;
    removeDir(dataDir);
  }
});

test("ACP host coalesces adjacent live and transcript deltas without mutating persisted entries", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dataDir = tempDir("store-coalesce");
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false, journalMaxRecords: 100 });
    const id = "ph_coalesce";
    const session = makeSession(id, {
      messages: [{ role: "user", content: "hi" }],
      transcript: [{ id: "u1", role: "user", text: "hi" }],
    });
    await store.saveAsync(session);

    const sent = [];
    const client = {
      notify: async (_method, params) => {
        sent.push(params);
      },
      request: async () => ({}),
    };
    const host = makeAcpHost(
      client,
      id,
      { dataDir, debug: false },
      {
        supportsCompaction: true,
        supportsElicitationForm: false,
        supportsElicitationUrl: false,
        supportsSubagents: true,
        supportsCursors: false,
        supportsPrivateRewind: false,
        supportsMcpAttribution: false,
        supportsTokenUsage: false,
      },
      session,
    );

    await host.emit({ type: "thought_delta", messageId: "t1", text: "Think " });
    assert.equal(sent[0].update.content.text, "Think ");
    await host.emit({ type: "thought_delta", messageId: "t1", text: "hard" });
    await host.emit({ type: "thought_delta", messageId: "t1", text: "." });
    await host.emit({ type: "message_delta", messageId: "m1", text: "Hel" });
    await host.emit({ type: "message_delta", messageId: "m1", text: "lo " });
    await host.emit({ type: "message_delta", messageId: "m1", text: "world" });
    await host.emit({ type: "tool_call", toolCallId: "c1", name: "read_file", title: "Read", kind: "read", rawInput: {} });
    await host.emit({ type: "message_delta", messageId: "m1", text: " after tool" });
    await host.emit({ type: "subagent_event", sessionId: "sub1", event: { type: "message_delta", messageId: "sm1", text: "part1" } });
    await host.emit({ type: "subagent_event", sessionId: "sub1", event: { type: "message_delta", messageId: "sm1", text: "part2" } });

    await host.flushLiveDeltas();
    assert.deepEqual(sent.map(({ sessionId, update }) => [sessionId, update.sessionUpdate, update.content?.text]), [
      [id, "agent_thought_chunk", "Think "],
      [id, "agent_thought_chunk", "hard."],
      [id, "agent_message_chunk", "Hel"],
      [id, "agent_message_chunk", "lo world"],
      [id, "tool_call", undefined],
      [id, "agent_message_chunk", " after tool"],
      ["sub1", "agent_message_chunk", "part1"],
      ["sub1", "agent_message_chunk", "part2"],
    ]);
    // Transcript coalesced adjacent deltas while preserving order across tool_call.
    assert.equal(session.transcript.length, 6);
    assert.equal(session.transcript[1].event.type, "thought_delta");
    assert.equal(session.transcript[1].event.text, "Think hard.");
    assert.equal(session.transcript[2].event.type, "message_delta");
    assert.equal(session.transcript[2].event.text, "Hello world");
    assert.equal(session.transcript[3].event.type, "tool_call");
    assert.equal(session.transcript[4].event.type, "message_delta");
    assert.equal(session.transcript[4].event.text, " after tool");
    assert.equal(session.transcript[5].event.type, "subagent_event");
    assert.equal(session.transcript[5].event.event.text, "part1part2");

    // Persist once, then emit another chunk with the same subagent messageId:
    // it must append a new entry rather than rewriting the already-persisted entry.
    await store.saveAsync(session);
    await host.emit({ type: "subagent_event", sessionId: "sub1", event: { type: "message_delta", messageId: "sm1", text: "part3" } });
    assert.equal(session.transcript.length, 7);
    await store.saveAsync(session);

    const journalLines = fs
      .readFileSync(path.join(dataDir, "sessions", `${id}.jsonl`), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const lastRecord = journalLines.at(-1);
    assert.ok(Array.isArray(lastRecord.arrays?.transcript?.append));
    assert.equal(lastRecord.arrays?.transcript?.replace, undefined);
    assert.equal(lastRecord.arrays.transcript.append.length, 1);
    assert.equal(lastRecord.arrays.transcript.append[0].event.event.text, "part3");

    // A no-op save on a cloned session must also mark the last transcript entry as persisted
    // so subsequent matching deltas append rather than rewriting the transcript.
    const cloned = structuredClone(session);
    await store.saveAsync(cloned);
    const clonedHost = makeAcpHost(
      client,
      id,
      { dataDir, debug: false },
      {
        supportsCompaction: true,
        supportsElicitationForm: false,
        supportsElicitationUrl: false,
        supportsSubagents: true,
        supportsCursors: false,
        supportsPrivateRewind: false,
        supportsMcpAttribution: false,
        supportsTokenUsage: false,
      },
      cloned,
    );
    await clonedHost.emit({ type: "subagent_event", sessionId: "sub1", event: { type: "message_delta", messageId: "sm1", text: "part4" } });
    assert.equal(cloned.transcript.length, 8);
    await store.saveAsync(cloned);
    const afterCloneLines = fs
      .readFileSync(path.join(dataDir, "sessions", `${id}.jsonl`), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const afterCloneRecord = afterCloneLines.at(-1);
    assert.ok(Array.isArray(afterCloneRecord.arrays?.transcript?.append));
    assert.equal(afterCloneRecord.arrays?.transcript?.replace, undefined);
    assert.equal(afterCloneRecord.arrays.transcript.append[0].event.event.text, "part4");

    // Releasing snapshots drops retained text without losing conflict/diff tracking.
    store.releaseSessionSnapshots(id);
    cloned.messages.push({ role: "assistant", content: "after-release" });
    await store.saveAsync(cloned);
    const reloaded = await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync(id);
    assert.equal(reloaded.messages.at(-1).content, "after-release");
  } finally {
    removeDir(dataDir);
  }
});

test("ACP live delta buffering bounds batch size and waits for a blocked timer write", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sent = [];
  const blockedWriteStarted = Promise.withResolvers();
  const blockedWrite = Promise.withResolvers();
  const host = makeAcpHost({
    async notify(_method, { update }) {
      const { text } = update.content;
      sent.push(text);
      if (text === "blocked") {
        blockedWriteStarted.resolve();
        await blockedWrite.promise;
      }
    },
  }, "ph_live", { debug: false }, {}, { transcript: [] });
  const emit = (text) => host.emit({ type: "message_delta", messageId: "m1", text });
  const largeDelta = "x".repeat(8 * 1024);

  await emit("first");
  await emit(largeDelta);
  await emit("blocked");
  assert.deepEqual(sent, ["first", largeDelta]);

  t.mock.timers.tick(100);
  await blockedWriteStarted.promise;
  const next = emit("pending behind the blocked write");
  const transportError = new Error("client write failed");
  const failure = assert.rejects(next, transportError);
  assert.deepEqual(sent, ["first", largeDelta, "blocked"]);
  blockedWrite.reject(transportError);
  await failure;
  await assert.rejects(host.flushLiveDeltas(), transportError);
  assert.deepEqual(sent, ["first", largeDelta, "blocked"]);
});

test("ACP side notifications are ordered with live text and can fail independently", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sent = [];
  const notificationStarted = Promise.withResolvers();
  const finishNotification = Promise.withResolvers();
  const host = makeAcpHost({
    async notify(_method, { update }) { sent.push(update.content.text); },
  }, "ph_live", { debug: false }, {}, { transcript: [] });
  const emit = (text) => host.emit({ type: "message_delta", messageId: "m1", text });

  await emit("first");
  await emit("buffered");
  const notification = host.sendLiveNotification(async () => {
    sent.push("notice");
    notificationStarted.resolve();
    await finishNotification.promise;
  });
  const notificationFailed = assert.rejects(notification, /notice failed/);
  const nextDelta = emit("after notice");
  await notificationStarted.promise;
  assert.deepEqual(sent, ["first", "buffered", "notice"]);

  finishNotification.reject(new Error("notice failed"));
  await notificationFailed;
  await nextDelta;
  await host.flushLiveDeltas();
  assert.deepEqual(sent, ["first", "buffered", "notice", "after notice"]);
});

test("session store skips redundant summary writes on load and unchanged saves", async () => {
  const dataDir = tempDir("store-summary-skip");
  const originalWrite = fs.promises.writeFile;
  try {
    const id = "ph_summary_skip";
    const summaryPrefix = path.join(dataDir, "sessions", `${id}.json.meta`);
    const store = new SessionStore(dataDir);
    const session = makeSession(id);
    await store.saveAsync(session);

    let summaryWrites = 0;
    fs.promises.writeFile = async (target, ...args) => {
      if (typeof target === "string" && target.startsWith(summaryPrefix)) {
        summaryWrites += 1;
      }
      return await originalWrite(target, ...args);
    };

    // Unchanged save should not rewrite the already-fresh summary file.
    await store.saveAsync(session);
    assert.equal(summaryWrites, 0);

    // Loading a session whose summary already matches should not rewrite it either.
    const reader = new SessionStore(dataDir);
    await reader.loadAsync(id);
    assert.equal(summaryWrites, 0);
  } finally {
    fs.promises.writeFile = originalWrite;
    removeDir(dataDir);
  }
});

test("first bakery lock does not block synchronously on process identity lookup", async () => {
  const { execFileSync } = await import("node:child_process");
  const dataDir = tempDir("lock-nonblocking");
  try {
    const lockPath = path.join(dataDir, "first.lock");
    const moduleUrl = new URL("../dist/fileLock.js", import.meta.url).href;
    const script = `
      import { acquireBakeryLockSync, warmCurrentProcessIdentity } from ${JSON.stringify(moduleUrl)};
      const started = performance.now();
      const release = acquireBakeryLockSync(${JSON.stringify(lockPath)}, { lockTimeoutMs: 2000, lockStaleMs: 5000 });
      const lockMs = performance.now() - started;
      release();
      const identity = await warmCurrentProcessIdentity();
      console.log(JSON.stringify({ lockMs, hasIdentity: typeof identity === "string" }));
    `;
    const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      timeout: 10_000,
    }).trim();
    const parsed = JSON.parse(output);
    assert.ok(parsed.lockMs < 150, `expected first lock to avoid blocking PowerShell startup, took ${Math.round(parsed.lockMs)}ms`);
    if (process.platform === "win32" || process.platform === "linux" || process.platform === "darwin") {
      assert.equal(parsed.hasIdentity, true);
    }
  } finally {
    removeDir(dataDir);
  }
});

test("saveAsync, saveCursorAsync, deleteCursorAsync, and listAsync work without blocking the event loop", async () => {
  const dataDir = tempDir("async-store");
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const sessionA = makeSession("async-a", { updatedAt: "2026-01-01T00:00:01.000Z", title: "Alpha" });
    const sessionB = makeSession("async-b", { updatedAt: "2026-01-01T00:00:02.000Z", title: "Beta" });

    // Concurrent saveAsync calls on the same session must serialize cleanly without SessionConflictError.
    await store.saveAsync(sessionA);
    const updated1 = {
      ...sessionA,
      updatedAt: "2026-01-01T00:00:03.000Z",
      messages: [...sessionA.messages, { role: "user", content: "msg-1" }],
    };
    const updated2 = {
      ...updated1,
      updatedAt: "2026-01-01T00:00:04.000Z",
      messages: [...updated1.messages, { role: "assistant", content: "msg-2" }],
    };
    await Promise.all([store.saveAsync(updated1), store.saveAsync(updated2)]);
    const reloaded = await store.loadAsync("async-a");
    assert.equal(reloaded.messages.length, 3);
    assert.equal(reloaded.messages[2].content, "msg-2");

    // While a lock is held externally, saveAsync yields to the event loop instead of blocking it.
    await store.saveAsync(sessionB);
    const lockPath = path.join(dataDir, "sessions", "async-b.json.lock");
    const release = acquireBakeryLockSync(lockPath, { lockTimeoutMs: 2_000, lockStaleMs: 5_000 });
    let timerTicks = 0;
    const ticker = setInterval(() => { timerTicks += 1; }, 10);
    setTimeout(() => { release(); }, 60);
    try {
      await store.saveAsync({
        ...sessionB,
        updatedAt: "2026-01-01T00:00:05.000Z",
        title: "Beta updated",
      });
    } finally {
      clearInterval(ticker);
    }
    assert.ok(timerTicks >= 1, `expected event loop timer to fire while saveAsync waited for lock, got ${timerTicks} ticks`);
    assert.equal((await store.loadAsync("async-b")).title, "Beta updated");

    // saveCursorAsync and deleteCursorAsync round-trip cleanly and reject invalid checkpoints.
    await store.saveCursorAsync("async-a", "cur_1", {
      messages: reloaded.messages,
      transcript: reloaded.transcript,
      archivedMessages: [],
      title: "Alpha",
    });
    const loadedCursor = await store.loadCursorAsync("async-a", "cur_1");
    assert.equal(loadedCursor.messages.length, 3);
    await assert.rejects(
      () => store.saveCursorAsync("async-a", "cur_bad", "not-an-object"),
      /Cursor checkpoint must be an object/,
    );
    await store.deleteCursorAsync("async-a", "cur_1");
    await assert.rejects(async () => await store.loadCursorAsync("async-a", "cur_1"));

    // listAsync reports corrupt session files as damaged and rebuilds missing summaries in order.
    fs.writeFileSync(path.join(dataDir, "sessions", "corrupt.json"), "{bad json", "utf8");
    fs.unlinkSync(path.join(dataDir, "sessions", "async-b.json.meta"));
    const asyncList = await store.listAsync();
    assert.deepEqual(asyncList.map((entry) => entry.id), ["async-b", "async-a", "corrupt"]);
    assert.equal(asyncList[2].corrupt, true);
    assert.match(asyncList[2].title, /Damaged session: corrupt/);
    assert.ok(typeof asyncList[2].error === "string" && asyncList[2].error.length > 0);
  } finally {
    removeDir(dataDir);
  }
});

test("deleteAsync prevents queued saveAsync from recreating a deleted session and mutations during saveAsync are not lost", async () => {
  const dataDir = tempDir("async-races");
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });

    // 1. A pending saveAsync must not recreate a session deleted concurrently via deleteAsync,
    // and requireExisting: true prevents a separate post-delete save from recreating it either.
    const doomed = makeSession("doomed-1", { title: "Initial" });
    await store.saveAsync(doomed);
    const lockPath = path.join(dataDir, "sessions", "doomed-1.json.lock");
    const release = acquireBakeryLockSync(lockPath, { lockTimeoutMs: 2_000, lockStaleMs: 5_000 });
    const pendingSave = store.saveAsync({ ...doomed, title: "Stale update", updatedAt: "2026-01-01T00:00:10.000Z" });
    const pendingDelete = store.deleteAsync("doomed-1");
    setTimeout(() => { release(); }, 30);
    await Promise.all([pendingSave, pendingDelete]);
    assert.equal(store.exists("doomed-1"), false);
    assert.deepEqual((await store.listAsync()).map((entry) => entry.id), []);
    await assert.rejects(
      () => store.saveAsync({ ...doomed, title: "Late rename" }, { requireExisting: true }),
      /Unknown session/,
    );
    assert.equal(store.exists("doomed-1"), false);

    // 2. Mutating a live session object while saveAsync is in flight must not cause the cache
    // to treat the unpersisted mutation as already saved.
    const live = makeSession("mutating-1", { title: "Title A", updatedAt: "2026-01-01T00:00:01.000Z" });
    await store.saveAsync(live);
    live.title = "Title B";
    live.updatedAt = "2026-01-01T00:00:02.000Z";
    const saveB = store.saveAsync(live);
    // Mutate the live object immediately before saveB finishes awaiting I/O.
    live.title = "Title C";
    live.updatedAt = "2026-01-01T00:00:03.000Z";
    await saveB;
    assert.equal((await store.loadAsync("mutating-1")).title, "Title B");
    // A subsequent saveAsync must still see Title C as changed and persist it.
    await store.saveAsync(live);
    assert.equal((await store.loadAsync("mutating-1")).title, "Title C");

    // 3. Async attachments round-trip via assertAttachmentCapacityAsync, saveAsync, and loadAsync.
    const mediaSession = makeSession("media-async-1", {
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "see image" },
            { type: "image", data: Buffer.from("fake-png-bytes").toString("base64"), mimeType: "image/png" },
          ],
        },
      ],
    });
    await store.assertAttachmentCapacityAsync("media-async-1", {
      messages: [],
      archivedMessages: [],
      transcript: [],
    }, mediaSession.messages[0].content);
    await store.saveAsync(mediaSession);
    const loadedMedia = await store.loadAsync("media-async-1");
    assert.equal(loadedMedia.messages[0].content[1].data, Buffer.from("fake-png-bytes").toString("base64"));

    // 4. Concurrent updateAsync metadata changes serialize atomically and preserve both updates.
    const metaSession = makeSession("meta-atomic-1", { title: "Before", archived: false });
    await store.saveAsync(metaSession);
    await Promise.all([
      store.updateAsync("meta-atomic-1", (stored) => {
        stored.title = "Renamed";
        return true;
      }),
      store.updateAsync("meta-atomic-1", (stored) => {
        stored.archived = true;
        return true;
      }),
    ]);
    const finalMeta = await store.loadAsync("meta-atomic-1");
    assert.equal(finalMeta.title, "Renamed");
    assert.equal(finalMeta.archived, true);
  } finally {
    removeDir(dataDir);
  }
});

test("PH-11: snapshots flush by default, journal writes retry transient EBUSY locks, and zeroed snapshots appear as damaged", async () => {
  const dataDir = tempDir("ph11-durability");
  try {
    // 1. Default SessionStore enables snapshotFsync (flushes via open + sync).
    const defaultStore = new SessionStore(dataDir);
    let syncCalled = false;
    const origOpen = fs.promises.open;
    fs.promises.open = async (...openArgs) => {
      const handle = await origOpen.apply(fs.promises, openArgs);
      if (String(openArgs[0]).endsWith(".tmp")) {
        const origSync = handle.sync.bind(handle);
        handle.sync = async () => {
          syncCalled = true;
          return origSync();
        };
      }
      return handle;
    };
    try {
      const initial = makeSession("durable-1", { title: "Step 1" });
      await defaultStore.saveAsync(initial);
    } finally {
      fs.promises.open = origOpen;
    }
    assert.equal(syncCalled, true, "default SessionStore must fsync snapshots");

    // 2. Transient EBUSY on journal append is retried, flushes to disk, and saveAsync completes cleanly.
    let ebusyInjected = false;
    let journalSynced = false;
    const origOpenForJournal = fs.promises.open;
    fs.promises.open = async (...openArgs) => {
      const target = String(openArgs[0]);
      const flags = openArgs[1];
      if (!ebusyInjected && target.endsWith(".jsonl") && flags === "a") {
        ebusyInjected = true;
        const err = new Error("EBUSY: resource busy or locked");
        err.code = "EBUSY";
        throw err;
      }
      const handle = await origOpenForJournal.apply(fs.promises, openArgs);
      if (target.endsWith(".jsonl") && flags === "a") {
        const origSync = handle.sync.bind(handle);
        handle.sync = async () => {
          journalSynced = true;
          return origSync();
        };
      }
      return handle;
    };
    try {
      const current = await defaultStore.loadAsync("durable-1");
      current.title = "Step 2";
      current.updatedAt = "2026-01-01T00:00:10.000Z";
      current.messages.push({ role: "user", content: "hello after transient lock" });
      await defaultStore.saveAsync(current);
    } finally {
      fs.promises.open = origOpenForJournal;
    }
    assert.equal(ebusyInjected, true);
    assert.equal(journalSynced, true, "default SessionStore must fsync journal appends");
    const reloaded = await defaultStore.loadAsync("durable-1");
    assert.equal(reloaded.title, "Step 2");
    assert.equal(reloaded.messages.at(-1).content, "hello after transient lock");

    // 3. Replacing a snapshot with zeros (even preserving exact size and mtime) causes listAsync()
    // to report the thread as damaged while preserving cached archive/cwd metadata.
    const archivedSession = makeSession("zeroed-1", { title: "Archived thread", archived: true });
    await defaultStore.saveAsync(archivedSession);
    const damagedPath = path.join(dataDir, "sessions", "zeroed-1.json");
    const origStat = fs.statSync(damagedPath);
    fs.writeFileSync(damagedPath, Buffer.alloc(origStat.size, 0));
    fs.utimesSync(damagedPath, origStat.atime, origStat.mtime);
    const listedAsync = await defaultStore.listAsync();
    const damaged = listedAsync.find((entry) => entry.id === "zeroed-1");
    assert.ok(damaged, "zeroed snapshot must appear in list instead of being silently omitted");
    assert.equal(damaged.corrupt, true);
    assert.equal(damaged.archived, true);
    assert.equal(damaged.cwd, archivedSession.cwd);
    assert.match(damaged.title, /Damaged session: zeroed-1/);
    assert.ok(typeof damaged.error === "string" && damaged.error.length > 0);
  } finally {
    removeDir(dataDir);
  }
});

test("saving does not serialize earlier tool output again", async () => {
  const dataDir = tempDir("store-tool-output");
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false, journalMaxRecords: 100 });
    let serialized = 0;
    const rawOutput = { toJSON: () => { serialized += 1; return { output: "tool output" }; } };
    let subagentSerialized = 0;
    const subagentRawOutput = { toJSON: () => { subagentSerialized += 1; return { output: "subagent output" }; } };
    const session = makeSession("ph_tool_output", {
      messages: [{ role: "user", content: "hello" }],
      transcript: [
        { id: "t1", role: "event", text: "", event: { type: "tool_call_update", toolCallId: "c1", status: "completed", rawOutput } },
        {
          id: "t2",
          role: "event",
          text: "",
          event: {
            type: "subagent_event",
            sessionId: "s1",
            event: { type: "tool_call_update", toolCallId: "c2", status: "completed", rawOutput: subagentRawOutput },
          },
        },
      ],
    });
    await store.saveAsync(session);
    const snapshotText = fs.readFileSync(path.join(dataDir, "sessions", "ph_tool_output.json"), "utf8");
    assert.equal(snapshotText.includes("\n"), false, "snapshot should be written as compact single-line JSON");
    const afterFirstSave = serialized;
    const afterFirstSubagentSave = subagentSerialized;
    for (let turn = 0; turn < 3; turn++) {
      session.transcript.push({ id: `a${turn}`, role: "assistant", text: `answer ${turn}` });
      await store.saveAsync(session);
    }
    assert.equal(serialized, afterFirstSave);
    assert.equal(subagentSerialized, afterFirstSubagentSave);
    // Entries are replaced, never edited, and a replacement must still be saved.
    session.transcript[0] = { ...session.transcript[0], event: { ...session.transcript[0].event, rawOutput: { output: "replaced" } } };
    await store.saveAsync(session);
    const reloaded = await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync(session.id);
    assert.deepEqual(reloaded.transcript[0].event.rawOutput, { output: "replaced" });
    assert.equal(reloaded.transcript.length, 5);
  } finally {
    removeDir(dataDir);
  }
});

test("a growing reply and late tool results do not rewrite a long session", async () => {
  const dataDir = tempDir("store-partial-saves");
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const id = "ph_partial_saves";
    const session = makeSession(id, {
      messages: Array.from({ length: 20 }, (_, index) => ({ role: index % 2 === 0 ? "user" : "assistant", content: String(index).padEnd(30_000, "x") })),
      transcript: Array.from({ length: 20 }, (_, index) => ({ id: `t${index}`, role: "user", text: String(index).padEnd(30_000, "x") })),
    });
    await store.saveAsync(session);
    const snapshotPath = path.join(dataDir, "sessions", `${id}.json`);
    const journalPath = path.join(dataDir, "sessions", `${id}.jsonl`);
    const snapshot = fs.readFileSync(snapshotPath, "utf8");
    const reloaded = async () => await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync(id);

    // The reply grows between saves.
    for (let step = 1; step <= 15; step++) {
      const text = "word ".repeat(step * 10);
      session.messages = [...session.messages.slice(0, 20), { role: "assistant", content: text }];
      session.transcript = [...session.transcript.slice(0, 20), { id: "reply", role: "assistant", text }];
      await store.saveAsync(session);
    }
    // Parallel tools: the second result is saved first, then the first one takes its place before it.
    const call = (name) => ({ id: name, type: "function", function: { name: "read_file", arguments: "{}" } });
    session.messages = [...session.messages.slice(0, 20), { role: "assistant", content: null, tool_calls: [call("a"), call("b")] }, { role: "tool", tool_call_id: "b", content: "second" }];
    await store.saveAsync(session);
    session.messages = [...session.messages.slice(0, 21), { role: "tool", tool_call_id: "a", content: "first" }, session.messages[21]];
    await store.saveAsync(session);

    assert.equal(fs.readFileSync(snapshotPath, "utf8"), snapshot, "the session file must not be rewritten");
    assert.ok(fs.statSync(journalPath).size < 50_000, `journal grew to ${fs.statSync(journalPath).size} bytes`);
    const saved = await reloaded();
    assert.deepEqual(saved.messages, session.messages);
    assert.deepEqual(saved.transcript, session.transcript);

    // Undo shortens the history again.
    session.messages = session.messages.slice(0, 18);
    session.transcript = session.transcript.slice(0, 18);
    await store.saveAsync(session);
    const undone = await reloaded();
    assert.deepEqual(undone.messages, session.messages);
    assert.deepEqual(undone.transcript, session.transcript);
  } finally {
    removeDir(dataDir);
  }
});

test("saveAsync with writeSummary: false defers summary file rewrites until a full save catches up", async () => {
  const dataDir = tempDir("ph-defer-summary-");
  try {
    const store = new SessionStore(dataDir);
    const base = {
      id: "defer-summary-1",
      cwd: dataDir,
      additionalDirectories: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      title: "Initial",
      messages: [{ role: "user", content: "hi" }],
      transcript: [{ id: "u1", role: "user", text: "hi" }],
    };
    await store.saveAsync(base);
    const summaryPath = path.join(dataDir, "sessions", `${base.id}.json.meta`);
    const summaryBefore = fs.readFileSync(summaryPath, "utf8");

    const updated = {
      ...base,
      updatedAt: "2026-01-01T00:00:05.000Z",
      messages: [...base.messages, { role: "assistant", content: "working" }],
      transcript: [...base.transcript, { id: "a1", role: "assistant", text: "working" }],
    };
    await store.saveAsync(updated, { writeSummary: false });
    assert.equal(fs.readFileSync(summaryPath, "utf8"), summaryBefore, "summary file should not be rewritten during intermediate save");

    // Listing/reading summary in-process uses the hot cache without rewriting the summary file on disk.
    const listed = await store.getSummaryAsync(base.id);
    assert.equal(listed.updatedAt, "2026-01-01T00:00:05.000Z");
    assert.equal(fs.readFileSync(summaryPath, "utf8"), summaryBefore, "in-process summary read should not rewrite deferred summary file");

    // Calling saveAsync with default writeSummary: true (even with identical session state) catches up the summary.
    await store.saveAsync(updated);
    const summaryAfter = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
    assert.equal(summaryAfter.updatedAt, "2026-01-01T00:00:05.000Z");
  } finally {
    removeDir(dataDir);
  }
});

test("shared bakery locks retry transient release unlinks, avoid self-deadlock, and record startup identity on the first async lock", async () => {
  const { execFileSync } = await import("node:child_process");
  const dataDir = tempDir("lock-release-resilience");
  try {
    // 1. Brief transient EBUSY on release() is retried and removes the ticket immediately.
    const lockPath1 = path.join(dataDir, "brief.lock");
    const lockDir1 = `${lockPath1}.d`;
    const release1 = await acquireBakeryLock(lockPath1, { lockTimeoutMs: 2_000, lockStaleMs: 5_000 });
    const ticket1 = fs.readdirSync(lockDir1).find((name) => name.startsWith("ticket-"));
    assert.ok(ticket1);
    const ticket1Path = path.join(lockDir1, ticket1);
    let briefFailures = 0;
    const origUnlinkSync = fs.unlinkSync;
    fs.unlinkSync = (target) => {
      if (String(target) === ticket1Path && briefFailures < 2) {
        briefFailures += 1;
        throw Object.assign(new Error("EBUSY: simulated antivirus scan"), { code: "EBUSY" });
      }
      return origUnlinkSync(target);
    };
    try {
      release1();
    } finally {
      fs.unlinkSync = origUnlinkSync;
    }
    assert.equal(briefFailures, 2);
    assert.equal(fs.existsSync(ticket1Path), false);

    // 2. Prolonged EBUSY beyond sync retries does not block later locks in the same process
    // and is removed by background async retry once the transient lock clears.
    const lockPath2 = path.join(dataDir, "prolonged.lock");
    const lockDir2 = `${lockPath2}.d`;
    const release2 = await acquireBakeryLock(lockPath2, { lockTimeoutMs: 2_000, lockStaleMs: 5_000 });
    const ticket2 = fs.readdirSync(lockDir2).find((name) => name.startsWith("ticket-"));
    assert.ok(ticket2);
    const ticket2Path = path.join(lockDir2, ticket2);
    let asyncFailures = 0;
    let asyncCleared = false;
    const origPromisesUnlink = fs.promises.unlink;
    fs.unlinkSync = (target) => {
      if (String(target) === ticket2Path) {
        throw Object.assign(new Error("EBUSY: prolonged antivirus lock"), { code: "EBUSY" });
      }
      return origUnlinkSync(target);
    };
    fs.promises.unlink = async (target) => {
      if (String(target) === ticket2Path && asyncFailures < 2) {
        asyncFailures += 1;
        throw Object.assign(new Error("EBUSY: prolonged antivirus lock"), { code: "EBUSY" });
      }
      const res = await origPromisesUnlink.call(fs.promises, target);
      if (String(target) === ticket2Path) asyncCleared = true;
      return res;
    };
    try {
      release2();
      // Even while ticket2Path is still on disk and sync unlink fails, re-acquiring in-process succeeds immediately.
      assert.equal(fs.existsSync(ticket2Path), true);
      const release2Next = await acquireBakeryLock(lockPath2, { lockTimeoutMs: 500, lockStaleMs: 5_000 });
      release2Next();

      const waitDeadline = Date.now() + 2_000;
      while (!asyncCleared && Date.now() < waitDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(asyncFailures, 2);
      assert.equal(fs.existsSync(ticket2Path), false);
    } finally {
      fs.unlinkSync = origUnlinkSync;
      fs.promises.unlink = origPromisesUnlink;
    }

    // 3. In a fresh process with no prior warm-up, the very first async acquireBakeryLock records pidIdentity
    // and reclaims a mismatched stale pidIdentity after staleMs (without waiting 5+ minutes).
    if (process.platform === "win32" || process.platform === "linux" || process.platform === "darwin") {
      const freshLockPath = path.join(dataDir, "fresh-async.lock");
      const moduleUrl = new URL("../dist/fileLock.js", import.meta.url).href;
      const script = `
        import * as fs from "node:fs";
        import * as path from "node:path";
        import { acquireBakeryLock } from ${JSON.stringify(moduleUrl)};
        const lockPath = ${JSON.stringify(freshLockPath)};
        const lockDir = lockPath + ".d";
        const release = await acquireBakeryLock(lockPath, { lockTimeoutMs: 2000, lockStaleMs: 1000 });
        const ticket = fs.readdirSync(lockDir).find((name) => name.startsWith("ticket-"));
        const meta = JSON.parse(fs.readFileSync(path.join(lockDir, ticket), "utf8"));
        release();
        // Plant a stale lock with current live PID but a mismatched startup identity, aged just past staleMs.
        fs.mkdirSync(lockDir, { recursive: true });
        const reused = path.join(lockDir, "ticket-1-44444444-4444-4444-4444-444444444444");
        fs.writeFileSync(reused, JSON.stringify({
          pid: process.pid,
          pidIdentity: process.platform + ":mismatched",
          createdAt: Date.now() - 5000,
          token: "44444444-4444-4444-4444-444444444444",
          ticket: 1,
        }), "utf8");
        const staleAt = new Date(Date.now() - 5000);
        fs.utimesSync(reused, staleAt, staleAt);
        const release2 = await acquireBakeryLock(lockPath, { lockTimeoutMs: 2000, lockStaleMs: 1000 });
        const reclaimed = !fs.existsSync(reused);
        release2();
        console.log(JSON.stringify({ pidIdentity: meta.pidIdentity, reclaimed }));
      `;
      const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
        encoding: "utf8",
        timeout: 15_000,
      }).trim();
      const parsed = JSON.parse(output);
      assert.match(String(parsed.pidIdentity ?? ""), /^(win32:\d+|linux:\d+|darwin:.+)$/u);
      assert.equal(parsed.reclaimed, true);

      // 4. Remote live PID with a mismatched startup identity is reclaimed after staleMs,
      // and lock timeouts / abort signals are respected instead of hanging on remote lookups.
      const { spawn } = await import("node:child_process");
      const remote = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
        windowsHide: true,
      });
      try {
        const remoteLockPath = path.join(dataDir, "remote-pid.lock");
        const remoteLockDir = `${remoteLockPath}.d`;
        fs.mkdirSync(remoteLockDir, { recursive: true });
        const remoteTicket = path.join(remoteLockDir, "ticket-1-55555555-5555-5555-5555-555555555555");
        fs.writeFileSync(remoteTicket, JSON.stringify({
          pid: remote.pid,
          pidIdentity: `${process.platform}:mismatched-remote`,
          createdAt: Date.now() - 5_000,
          token: "55555555-5555-5555-5555-555555555555",
          ticket: 1,
        }), "utf8");
        const staleAt = new Date(Date.now() - 5_000);
        fs.utimesSync(remoteTicket, staleAt, staleAt);
        const releaseRemote = await acquireBakeryLock(remoteLockPath, { lockTimeoutMs: 5_000, lockStaleMs: 1_000 });
        assert.equal(fs.existsSync(remoteTicket), false);
        releaseRemote();

        // Tight timeout and abort signal against a contended remote live lock stay bounded.
        const remote2 = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
          stdio: "ignore",
          windowsHide: true,
        });
        try {
          const budgetLockPath = path.join(dataDir, "budget.lock");
          const budgetLockDir = `${budgetLockPath}.d`;
          fs.mkdirSync(budgetLockDir, { recursive: true });
          const budgetTicket = path.join(budgetLockDir, "ticket-1-66666666-6666-6666-6666-666666666666");
          fs.writeFileSync(budgetTicket, JSON.stringify({
            pid: remote2.pid,
            createdAt: Date.now() - 5_000,
            token: "66666666-6666-6666-6666-666666666666",
            ticket: 1,
          }), "utf8");
          fs.utimesSync(budgetTicket, staleAt, staleAt);
          const started = performance.now();
          await assert.rejects(
            () => acquireBakeryLock(budgetLockPath, { lockTimeoutMs: 30, lockStaleMs: 1_000 }),
            /Timed out waiting for lock/u,
          );
          const elapsed = performance.now() - started;
          assert.ok(elapsed < 150, `expected 30ms lock timeout to stay bounded, took ${Math.round(elapsed)}ms`);

          const controller = new AbortController();
          setTimeout(() => controller.abort(new Error("cancelled-lock")), 20);
          const abortStarted = performance.now();
          await assert.rejects(
            () => acquireBakeryLock(budgetLockPath, { lockTimeoutMs: 5_000, lockStaleMs: 1_000, signal: controller.signal }),
            (err) => err?.name === "AbortError" || /cancelled-lock/u.test(String(err)),
          );
          const abortElapsed = performance.now() - abortStarted;
          assert.ok(abortElapsed < 150, `expected aborted lock wait to stop promptly, took ${Math.round(abortElapsed)}ms`);
        } finally {
          remote2.kill();
        }
      } finally {
        remote.kill();
      }
    }
  } finally {
    removeDir(dataDir);
  }
});

test("journal appends, journal repairs, and rewind cursor checkpoints flush to disk by default", async () => {
  const dataDir = tempDir("durable-all-saves");
  try {
    const store = new SessionStore(dataDir);
    const id = "flush-all-1";
    const base = makeSession(id, { title: "Initial", updatedAt: "2026-01-01T00:00:00.000Z" });
    await store.saveAsync(base);

    const events = [];
    let failSyncMode = null;
    const origOpen = fs.promises.open;
    const origRename = fs.promises.rename;
    fs.promises.open = async (...openArgs) => {
      const target = String(openArgs[0]);
      const flags = openArgs[1];
      const handle = await origOpen.apply(fs.promises, openArgs);
      const origSync = handle.sync.bind(handle);
      handle.sync = async () => {
        if (failSyncMode === "journal-ebusy" && target.endsWith(".jsonl")) {
          failSyncMode = null;
          throw Object.assign(new Error("EBUSY: transient sync lock"), { code: "EBUSY" });
        }
        if (failSyncMode === "journal-eio" && target.endsWith(".jsonl")) {
          failSyncMode = null;
          throw Object.assign(new Error("EIO: disk flush error"), { code: "EIO" });
        }
        if (failSyncMode === "cursor-eio" && target.includes(`${id}.cursors`)) {
          failSyncMode = null;
          throw Object.assign(new Error("EIO: cursor flush error"), { code: "EIO" });
        }
        events.push(`sync:${path.basename(target)}:${String(flags)}`);
        return origSync();
      };
      return handle;
    };
    fs.promises.rename = async (from, to) => {
      events.push(`rename:${path.basename(String(from))}->${path.basename(String(to))}`);
      return origRename.call(fs.promises, from, to);
    };
    try {
      // 1. Everyday journal append retries transient sync EBUSY without duplicating the record and flushes.
      events.length = 0;
      failSyncMode = "journal-ebusy";
      const turn1 = {
        ...base,
        updatedAt: "2026-01-01T00:00:05.000Z",
        messages: [...base.messages, { role: "assistant", content: "turn one" }],
      };
      await store.saveAsync(turn1);
      assert.ok(events.some((e) => e.startsWith(`sync:${id}.jsonl:`)));
      const journalPath = path.join(dataDir, "sessions", `${id}.jsonl`);
      const journalLines = fs.readFileSync(journalPath, "utf8").trim().split("\n");
      assert.equal(journalLines.length, 1, "transient sync retry must not duplicate the journal line");

      // 2. Hard I/O sync failure on journal append surfaces as an error instead of being swallowed.
      failSyncMode = "journal-eio";
      const turn2 = {
        ...turn1,
        updatedAt: "2026-01-01T00:00:10.000Z",
        messages: [...turn1.messages, { role: "user", content: "turn two" }],
      };
      await assert.rejects(() => store.saveAsync(turn2), /EIO: disk flush error/u);

      // 3. Tail-truncation journal repair flushes the truncated journal.
      fs.appendFileSync(journalPath, '{"v":1,"g":1,"truncated', "utf8");
      events.length = 0;
      const freshReader1 = new SessionStore(dataDir);
      await freshReader1.loadAsync(id);
      assert.ok(events.some((e) => e === `sync:${id}.jsonl:r+`), `expected sync on tail-truncated journal, got ${JSON.stringify(events)}`);

      // 4. Full atomic journal rewrite repair flushes temp file before rename.
      const reloadedAfterRepair = await store.loadAsync(id);
      const compacted = {
        ...reloadedAfterRepair,
        updatedAt: "2026-01-01T00:00:15.000Z",
        messages: [...reloadedAfterRepair.messages, { role: "assistant", content: "compacted" }],
      };
      await store.saveAsync(compacted, { compactSnapshot: true });
      const turnAfterCompact = {
        ...compacted,
        updatedAt: "2026-01-01T00:00:20.000Z",
        messages: [...compacted.messages, { role: "user", content: "after compact" }],
      };
      await store.saveAsync(turnAfterCompact);
      const existingJournal = fs.readFileSync(journalPath, "utf8");
      fs.writeFileSync(journalPath, `${JSON.stringify({ v: 1, g: 1, meta: { title: "stale-gen" } })}\n${existingJournal}`, "utf8");
      events.length = 0;
      const freshReader2 = new SessionStore(dataDir);
      await freshReader2.loadAsync(id);
      const rewriteSyncIdx = events.findIndex((e) => e.startsWith(`sync:${id}.jsonl.`) && e.includes(".tmp:"));
      const rewriteRenameIdx = events.findIndex((e) => e.endsWith(`->${id}.jsonl`));
      assert.ok(rewriteSyncIdx >= 0 && rewriteRenameIdx > rewriteSyncIdx, `expected journal rewrite sync before rename, got ${JSON.stringify(events)}`);

      // 5. Rewind cursor checkpoint flushes chunks and manifest before renaming, and flush error cleans up temp.
      const checkpoint = {
        messages: turn1.messages,
        transcript: turn1.transcript,
        archivedMessages: [],
        title: turn1.title,
      };
      failSyncMode = "cursor-eio";
      await assert.rejects(() => store.saveCursorAsync(id, "cur_fail", checkpoint), /EIO: cursor flush error/u);
      const cursorDir = path.join(dataDir, "sessions", `${id}.cursors`);
      assert.deepEqual(fs.readdirSync(cursorDir).filter((n) => n.endsWith(".tmp")), []);
      assert.equal(fs.existsSync(path.join(cursorDir, "cur_fail.json")), false);

      events.length = 0;
      await store.saveCursorAsync(id, "cur_ok", checkpoint);
      const chunkSyncIdx = events.findIndex((e) => e.includes(".json.") && e.includes(".tmp:") && !e.includes("cur_ok.json."));
      const manifestSyncIdx = events.findIndex((e) => e.startsWith("sync:cur_ok.json."));
      const manifestRenameIdx = events.findIndex((e) => e.endsWith("->cur_ok.json"));
      assert.ok(chunkSyncIdx >= 0, `expected chunk sync, got ${JSON.stringify(events)}`);
      assert.ok(manifestSyncIdx > chunkSyncIdx && manifestRenameIdx > manifestSyncIdx, `expected chunk sync -> manifest sync -> manifest rename, got ${JSON.stringify(events)}`);
      const loaded = await store.loadCursorAsync(id, "cur_ok");
      assert.equal(loaded.messages.length, turn1.messages.length);
    } finally {
      fs.promises.open = origOpen;
      fs.promises.rename = origRename;
    }
  } finally {
    removeDir(dataDir);
  }
});

test("media attachments and summary caches retry transient locks, and failed summary updates never overwrite in place or leak temp files", async () => {
  const dataDir = tempDir("attach-summary-retries");
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const id = "retry-media-1";
    const imgData = Buffer.from("fake-image-payload-for-retry").toString("base64");
    const origRename = fs.promises.rename;
    const origWriteFile = fs.promises.writeFile;

    // 1. Transient EBUSY on new attachment blob rename and summary cache rename both retry and succeed.
    let attachBlocked = false;
    let summaryBlocked = false;
    fs.promises.rename = async (from, to) => {
      const dest = String(to);
      if (!attachBlocked && dest.includes(`${id}.attachments`)) {
        attachBlocked = true;
        throw Object.assign(new Error("EBUSY: attachment blob locked"), { code: "EBUSY" });
      }
      if (!summaryBlocked && dest.endsWith(`${id}.json.meta`)) {
        summaryBlocked = true;
        throw Object.assign(new Error("EBUSY: summary locked"), { code: "EBUSY" });
      }
      return origRename.call(fs.promises, from, to);
    };
    try {
      const session = makeSession(id, {
        title: "Original Summary",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "attached" },
              { type: "image", data: imgData, mimeType: "image/png" },
            ],
          },
        ],
      });
      await store.saveAsync(session);
    } finally {
      fs.promises.rename = origRename;
    }
    assert.equal(attachBlocked, true);
    assert.equal(summaryBlocked, true);
    const loaded = await store.loadAsync(id);
    assert.equal(loaded.messages[0].content[1].data, imgData);
    const summaryPath = path.join(dataDir, "sessions", `${id}.json.meta`);
    const summaryBefore = fs.readFileSync(summaryPath, "utf8");
    assert.equal(JSON.parse(summaryBefore).title, "Original Summary");

    // 2. Persistent summary rename failure must NOT overwrite .json.meta in place and must clean up .tmp.
    let directOverwriteAttempted = false;
    fs.promises.rename = async (from, to) => {
      if (String(to) === summaryPath) {
        throw Object.assign(new Error("EBUSY: persistent summary lock"), { code: "EBUSY" });
      }
      return origRename.call(fs.promises, from, to);
    };
    fs.promises.writeFile = async (target, ...args) => {
      if (String(target) === summaryPath) directOverwriteAttempted = true;
      return origWriteFile.call(fs.promises, target, ...args);
    };
    try {
      await store.saveAsync({
        ...loaded,
        title: "Updated Title",
        updatedAt: "2026-01-01T00:00:10.000Z",
      });
    } finally {
      fs.promises.rename = origRename;
      fs.promises.writeFile = origWriteFile;
    }
    assert.equal(directOverwriteAttempted, false, "failed summary rename must not fall back to overwriting target in place");
    assert.equal(fs.readFileSync(summaryPath, "utf8"), summaryBefore, "existing summary file must remain untouched");
    const leftovers = fs.readdirSync(path.join(dataDir, "sessions")).filter((name) => name.includes(".json.meta.") && name.endsWith(".tmp"));
    assert.deepEqual(leftovers, [], "failed summary update must not leave temporary files behind");
    assert.equal((await store.loadAsync(id)).title, "Updated Title");
  } finally {
    removeDir(dataDir);
  }
});

test("deleteAsync stages atomically so a locked supporting folder keeps the conversation loadable, and cleans empty subagent folders", async () => {
  const dataDir = tempDir("delete-order-and-locks");
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const id = "ph-locked-delete";
    const childId = "ph-locked-child";
    const imgData = Buffer.from("attached-image-bytes").toString("base64");
    await store.saveAsync(makeSession(id, {
      title: "Parent",
      messages: [{ role: "user", content: [{ type: "image", data: imgData, mimeType: "image/png" }] }],
    }));
    await store.saveAsync(makeSession(childId, { title: "Child", subagentParentSessionId: id }));
    const sessionsDir = path.join(dataDir, "sessions");
    const tempImgDir = store.tempImageDirectory(id);
    const shellDir = store.shellOutputDirectory(id);
    fs.mkdirSync(tempImgDir, { recursive: true });
    fs.writeFileSync(path.join(tempImgDir, "img.png"), "bytes");
    fs.mkdirSync(shellDir, { recursive: true });
    fs.writeFileSync(path.join(shellDir, "out.log"), "output");

    // Deleting subagents cleans the empty parent subagent index directory.
    await store.deleteSubagentSessionsAsync(id);
    assert.equal(fs.existsSync(path.join(sessionsDir, ".subagents-v1", id)), false);

    // A persistent lock on one supporting folder rolls back staged moves BEFORE unlinking anything.
    const origRename = fs.promises.rename;
    fs.promises.rename = async (from, to) => {
      if (String(from) === tempImgDir) {
        throw Object.assign(new Error("EBUSY: temp images locked"), { code: "EBUSY" });
      }
      return origRename.call(fs.promises, from, to);
    };
    try {
      await assert.rejects(() => store.deleteAsync(id), /EBUSY/u);
    } finally {
      fs.promises.rename = origRename;
    }
    // The conversation remains listed AND fully loadable with its attachments and supporting folders intact.
    assert.equal(store.exists(id), true);
    assert.equal((await store.listAsync()).some((s) => s.id === id), true);
    const loaded = await store.loadAsync(id);
    assert.equal(loaded.messages[0].content[0].data, imgData);
    assert.equal(fs.existsSync(shellDir), true);

    // Deleting a session whose ID is a prefix of another session must NOT erase the other session's interrupted staging folder,
    // and a failed retry on the same session must NOT purge its earlier staging before its live snapshot moves.
    const prefixId = "ph-locked";
    await store.saveAsync(makeSession(prefixId, { title: "Prefix" }));
    const interruptedStaging = path.join(sessionsDir, `.deleting-${id}-00000000-0000-4000-8000-000000000001`);
    fs.mkdirSync(path.join(interruptedStaging, "attachments"), { recursive: true });
    fs.writeFileSync(path.join(interruptedStaging, "attachments", "keep"), "data");
    const oldTime = new Date(Date.now() - 120_000);
    fs.utimesSync(interruptedStaging, oldTime, oldTime);
    assert.equal(await store.deleteAsync(prefixId), true);
    assert.equal(fs.existsSync(interruptedStaging), true);

    const snapshotPath = path.join(sessionsDir, `${id}.json`);
    fs.promises.rename = async (from, to) => {
      if (String(from) === snapshotPath) {
        throw Object.assign(new Error("EBUSY: snapshot locked"), { code: "EBUSY" });
      }
      return origRename.call(fs.promises, from, to);
    };
    try {
      await assert.rejects(() => store.deleteAsync(id), /EBUSY/u);
    } finally {
      fs.promises.rename = origRename;
    }
    assert.equal(fs.existsSync(interruptedStaging), true);

    // Once the lock clears, retrying deleteAsync removes both the locked folder, the main file, and its own abandoned staging.
    assert.equal(await store.deleteAsync(id), true);
    assert.equal(store.exists(id), false);
    assert.equal(fs.existsSync(tempImgDir), false);
    assert.equal(fs.existsSync(shellDir), false);
    assert.equal(fs.existsSync(interruptedStaging), false);
    assert.deepEqual(fs.readdirSync(sessionsDir).filter((n) => n.startsWith(".deleting-")), []);
  } finally {
    removeDir(dataDir);
  }
});

test("attachment cleanup clears crashed temporary rewind files, continues past locked files, and cleans invalidated locked cursors", async () => {
  const dataDir = tempDir("prune-rewind-temps-and-locks");
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const id = "ph-prune-resilience";
    const imgA = Buffer.from("image-a").toString("base64");
    const imgB = Buffer.from("image-b").toString("base64");
    const imgCursorOnly = Buffer.from("cursor-only-image").toString("base64");
    await store.saveAsync(makeSession(id, {
      messages: [
        { role: "user", content: [{ type: "image", data: imgA, mimeType: "image/png" }] },
        { role: "user", content: [{ type: "image", data: imgB, mimeType: "image/png" }] },
      ],
    }));
    await store.saveCursorAsync(id, "cur-1", {
      messages: [{ role: "user", content: [{ type: "image", data: imgCursorOnly, mimeType: "image/png" }] }],
    });
    const sessionsDir = path.join(dataDir, "sessions");
    const attachDir = path.join(sessionsDir, `${id}.attachments`);
    const cursorDir = path.join(sessionsDir, `${id}.cursors`);
    const chunkDir = path.join(sessionsDir, `${id}.cursor-chunks`);

    // Plant crashed temporary rewind files in both .cursors and .cursor-chunks.
    const staleCursorTmp = path.join(cursorDir, "cur-1.json.1234.abc.deadbeef.tmp");
    const fakeHash = "a".repeat(64);
    const staleChunkTmp = path.join(chunkDir, `${fakeHash}.json.1234.abc.deadbeef.tmp`);
    fs.writeFileSync(staleCursorTmp, "partial");
    fs.writeFileSync(staleChunkTmp, "partial");

    // Lock cur-1.json during deleteCursorAsync so the cursor unlink fails, then verify cleanup after unlock.
    const cursorPath = path.join(cursorDir, "cur-1.json");
    const origUnlink = fs.promises.unlink;
    fs.promises.unlink = async (target) => {
      if (String(target) === cursorPath) {
        throw Object.assign(new Error("EBUSY: locked cursor"), { code: "EBUSY" });
      }
      return origUnlink.call(fs.promises, target);
    };
    try {
      await assert.rejects(() => store.deleteCursorAsync(id, "cur-1"), /EBUSY/u);
    } finally {
      fs.promises.unlink = origUnlink;
    }
    // Invalidated cursor cannot be loaded, and its chunk/attachment are already unreferenced.
    await assert.rejects(() => store.loadCursorAsync(id, "cur-1"), { code: "ENOENT" });
    assert.deepEqual(fs.readdirSync(chunkDir).filter((n) => n.endsWith(".json")), []);

    // Lock one attachment file while removing both attachments from the session.
    const hashes = fs.readdirSync(attachDir).filter((name) => /^[a-f0-9]{64}$/u.test(name)).sort();
    assert.equal(hashes.length, 2);
    const [lockedHash, unlockedHash] = hashes;
    fs.promises.unlink = async (target) => {
      if (String(target) === path.join(attachDir, lockedHash)) {
        throw Object.assign(new Error("EBUSY: locked attachment"), { code: "EBUSY" });
      }
      return origUnlink.call(fs.promises, target);
    };
    try {
      const loaded = await store.loadAsync(id);
      await store.saveAsync({ ...loaded, messages: [], updatedAt: "2026-01-01T00:00:10.000Z" });
    } finally {
      fs.promises.unlink = origUnlink;
    }

    // Even though lockedHash failed to unlink, unlockedHash, both crashed rewind .tmp files, and the unlocked cur-1.json + marker were cleaned up.
    assert.equal(fs.existsSync(path.join(attachDir, lockedHash)), true);
    assert.equal(fs.existsSync(path.join(attachDir, unlockedHash)), false);
    assert.equal(fs.existsSync(staleCursorTmp), false);
    assert.equal(fs.existsSync(staleChunkTmp), false);
    assert.equal(fs.existsSync(cursorPath), false);
    assert.equal(fs.existsSync(`${cursorPath}.deleted`), false);
  } finally {
    removeDir(dataDir);
  }
});
