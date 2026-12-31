import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { promises as nativeFs } from "node:fs";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Script } from "node:vm";
import { HarnessCore } from "../dist/agent.js";
import { CliHost } from "../dist/cliHost.js";
import { loadConfig } from "../dist/config.js";
import { startConfigUiServer } from "../dist/configUi.js";
import { activeProjectRoots, registerProjectRestore, registerProjectWork, RESTORE_BUSY } from "../dist/recycleBin/activity.js";
import { BrowserBin } from "../dist/recycleBin/browser.js";
import { prepareRestore, restore } from "../dist/recycleBin/restore.js";
import { RecycleBin } from "../dist/recycleBin/store.js";
import { SessionStore } from "../dist/sessionStore.js";

async function fixture(t, overrides = {}) {
  const base = await fs.mkdtemp(path.join(tmpdir(), "ph-bin-"));
  const cwd = path.join(base, "project");
  const dataDir = path.join(base, "data");
  await fs.mkdir(cwd);
  let tool;
  let repeatPreview = false;
  const calls = [];
  const model = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    calls.push(body);
    const lastTool = body.messages.at(-1);
    const preview = repeatPreview && lastTool?.role === "tool" && /preview_id: "([^"]+)"/u.exec(lastTool.content);
    const next = preview ? { ...tool, args: { ...tool.args, preview_id: preview[1] } } :
      lastTool?.role === "tool" ? undefined : tool;
    const delta = next === undefined ? { content: "Done." } : {
      tool_calls: [{ index: 0, id: `call_${calls.length}`, type: "function", function: {
        name: next.name, arguments: JSON.stringify(next.args),
      } }],
    };
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: next ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise(resolve => model.listen(0, "127.0.0.1", resolve));
  const config = {
    ...loadConfig({ noConfig: true }).config, dataDir, model: "fake", apiKey: "test",
    baseUrl: `http://127.0.0.1:${model.address().port}/v1`, apiStyle: "chat",
    gitBackups: false, fullAccess: true, autoCompact: false, precomputeCompaction: false, ...overrides,
  };
  const sessions = [];
  const core = new HarnessCore(config, new SessionStore(dataDir), undefined, { activeSessions: () => sessions });
  const bin = new RecycleBin(dataDir);
  t.after(async () => {
    await core.closeConfigUi();
    model.closeAllConnections();
    await new Promise(resolve => model.close(resolve));
    await fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const newSession = async (directory = cwd, options) => {
    const session = await core.newSession(directory, [], undefined, options);
    sessions.push(session);
    return session;
  };
  const session = await newSession();
  const prompt = (text, host = makeHost(), target = session) => core.prompt(target, { text, generateTitle: false }, host, AbortSignal.timeout(8000));
  return {
    base, cwd, dataDir, core, session, bin, calls, newSession, prompt,
    tool(name, args, confirmPreview = false) { tool = { name, args }; repeatPreview = confirmPreview; },
  };
}

function makeHost(...answers) {
  const events = [];
  const questions = [];
  return {
    events, questions,
    emit(event) { events.push(event); },
    requestPermission() { assert.fail("Full Access should only use the recycle bin elicitation here"); },
    async elicit(request, _signal, toolCallId) {
      questions.push({ request, toolCallId });
      const answer = answers.shift();
      assert.notEqual(answer, undefined);
      return { action: "accept", content: { answer } };
    },
  };
}

const assistantText = host => host.events.filter(event => event.type === "message_delta").map(event => event.text).join("");
const deletedPatch = file => `--- a/${file}\n+++ /dev/null\n@@ -1 +0,0 @@\n-original\n`;

async function openBin(f) {
  const host = makeHost();
  assert.equal(await f.prompt("/recycle-bin --no-open", host), "end_turn");
  const url = new URL(assistantText(host).match(/http:\/\/127\.0\.0\.1:\d+\/recycle-bin\?session=[\w-]+/u)[0]);
  const page = await (await fetch(url)).text();
  const token = /const TOKEN = "([^"]+)"/u.exec(page)[1];
  const headers = { "x-pocket-harness-token": token };
  const api = body => fetch(new URL("/api/recycle-bin" + url.search, url), {
    headers, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  });
  return { url, api, page, headers };
}

test("default-on delete and patch protection keeps readable batches, excludes .git, and stays out of the model", async t => {
  const f = await fixture(t);
  f.session.title = '.Tools / "scratch"';
  const folder = path.join(f.cwd, "folder");
  await fs.mkdir(path.join(folder, ".git"), { recursive: true });
  await fs.writeFile(path.join(folder, ".git", "config"), "metadata");
  await fs.writeFile(path.join(folder, "keep.txt"), "folder data");
  await fs.writeFile(path.join(f.cwd, "source"), "same name as the source map");
  await fs.writeFile(path.join(f.cwd, "other.tmp"), "glob");
  await fs.writeFile(path.join(f.cwd, "patch.txt"), "original\n");
  for (const [index, [name, args, preview]] of [
    ["delete_file", { path: "folder" }, true],
    ["delete_file", { path: "source" }, false],
    ["delete_file", { pattern: "*.tmp" }, true],
    ["apply_patch", { patch: deletedPatch("patch.txt") }, false],
  ].entries()) {
    f.tool(name, args, preview);
    assert.equal(await f.prompt(`Delete test item ${index}`), "end_turn");
  }
  assert.deepEqual(await fs.readdir(f.cwd), []);
  const batches = await f.bin.list();
  assert.equal(batches.length, 4);
  assert.equal(new Set(batches.map(batch => batch.timestamp)).size, 4);
  for (const batch of batches) {
    assert.equal(batch.context.session, f.session.id);
    assert.match(batch.thread, /^Tools _ _scratch_/u);
    assert.match(batch.date, /^\d{4}-\d{2}-\d{2}$/u);
    assert.ok((await fs.readFile(path.join(batch.directory, "source"), "utf8")).includes(JSON.stringify(batch.items[0].original)));
  }
  const directory = batches.find(batch => batch.items[0].kind === "folder");
  assert.deepEqual(await fs.readdir(path.join(directory.directory, "folder")), ["keep.txt"]);
  assert.equal(directory.items[0].bytes, 11);
  const reserved = batches.find(batch => batch.items[0].original === path.join(f.cwd, "source"));
  assert.equal(await fs.readFile(path.join(reserved.directory, reserved.items[0].name), "utf8"), "same name as the source map");
  assert.doesNotMatch(JSON.stringify(f.calls), /recycle[ -]bin/iu);
  f.tool("read_file", { path: path.join(directory.directory, "folder", "keep.txt") });
  await f.prompt("Read private storage by absolute path");
  assert.match(f.calls.at(-1).messages.at(-1).content, /Path is not available/u);
});

test("oversized folder entries ask before any mutation, and a session can remember the permanent choice", async t => {
  const f = await fixture(t, { recycleBinMaxFileMb: 0.000004 });
  await fs.mkdir(path.join(f.cwd, "mixed"));
  await fs.writeFile(path.join(f.cwd, "mixed", "big"), "12345");
  await fs.writeFile(path.join(f.cwd, "mixed", "exact"), "1234");
  f.tool("delete_file", { path: "mixed" });
  const cancelled = makeHost("cancel");
  assert.equal(await f.prompt("Decline the deletion", cancelled), "end_turn");
  assert.equal(f.calls.length, 2);
  const refusal = f.calls.at(-1).messages.at(-1).content;
  assert.match(refusal, /The user explicitly said not to delete "mixed.*big"/u);
  assert.match(refusal, /Nothing was deleted\. Skip this file if the task allows\. Otherwise, stop and report/u);
  assert.doesNotMatch(refusal, /recycle[ -]bin/iu);
  assert.deepEqual(await fs.readdir(path.join(f.cwd, "mixed")), ["big", "exact"]);
  assert.equal((await f.bin.list()).length, 0);
  assert.deepEqual(cancelled.questions[0].request.requestedSchema.properties.answer.oneOf.map(choice => choice.title), [
    "Put in recycle bin anyway", "Delete permanently and ask again", "Delete permanently and remember (this session)", "Do not delete",
  ]);
  const dismissed = { ...makeHost(), elicit: async () => ({ action: "cancel" }) };
  assert.equal(await f.prompt("Dismiss the question", dismissed), "cancelled");
  assert.match(JSON.stringify(dismissed.events), /Deletion cancelled. Nothing was deleted/u);
  const unavailable = makeHost();
  unavailable.supportsFormElicitation = false;
  assert.equal(await f.prompt("Require interaction", unavailable), "cancelled");
  assert.match(JSON.stringify(unavailable.events), /Interactive questions are unavailable/u);
  assert.deepEqual(await fs.readdir(path.join(f.cwd, "mixed")), ["big", "exact"]);

  const terminal = new CliHost("fake", true, { isTTY: true });
  terminal.setReadline({});
  const prompts = [];
  terminal.askLine = async label => { prompts.push(label); return "2"; };
  terminal.startTurn();
  assert.equal(await f.prompt("Terminal confirmation", terminal), "end_turn");
  terminal.endTurn();
  assert.deepEqual(prompts, ["Choose 1-4 (blank to cancel): "]);
  const [mixed] = await f.bin.list();
  assert.deepEqual(await fs.readdir(path.join(mixed.directory, "mixed")), ["exact"]);

  await fs.writeFile(path.join(f.cwd, "patch.txt"), "original\n");
  f.tool("apply_patch", { patch: deletedPatch("patch.txt") });
  const override = makeHost("keep");
  await f.prompt("Save the oversized deletion patch", override);
  assert.equal(override.questions.length, 1);
  assert.equal((await f.bin.list()).length, 2);
  for (const [name, host] of [["first", makeHost("remember")], ["second", makeHost()]]) {
    await fs.writeFile(path.join(f.cwd, name), "over the limit");
    f.tool("delete_file", { path: name });
    await f.prompt(`Permanently delete ${name}`, host);
    await assert.rejects(fs.access(path.join(f.cwd, name)), { code: "ENOENT" });
    assert.equal(host.questions.length, name === "first" ? 1 : 0);
  }
  assert.equal((await f.bin.list()).length, 2);
});

test("browser restore requires a fresh explicit confirmation and rechecks the project, conflicts, and parent paths", async t => {
  const f = await fixture(t);
  const original = path.join(f.cwd, "folder", "version.txt");
  await fs.mkdir(path.dirname(original));
  await fs.writeFile(original, "archived");
  f.tool("delete_file", { path: "folder/version.txt" });
  await f.prompt("Delete a file");
  const sessionId = f.session.id;
  const currentThread = "Renamed thread";
  f.session.title = currentThread;
  const { api, page, url } = await openBin(f);
  new Script(/<script>([\s\S]+)<\/script>/u.exec(page)[1]);
  assert.doesNotMatch(page, /id="(?:settings|save-settings|scope|empty-scope)"|data-settings-scope|No deleted items in this scope/u);
  for (const label of ["Search deleted items", "Restore selected", "Open folder", "Permanently delete all items from the Recycle Bin?"]) {
    assert.ok(page.includes(label));
  }
  assert.equal((await fetch(new URL("/api/recycle-bin" + url.search, url))).status, 403);
  const [batch] = (await (await api()).json()).batches;
  assert.equal(batch.context.session, sessionId);
  assert.notEqual(batch.context.title, currentThread);
  const id = batch.items[0].id;
  const prepare = async () => (await api({ action: "prepare", ids: [id] })).json();
  const confirm = (confirmation, choices = {}) => api({ action: "restore", confirmation, choices });
  assert.equal((await confirm(id)).status, 409);
  const beforeChange = await prepare();
  await fs.writeFile(original, "current");
  assert.match((await (await confirm(beforeChange.confirmation)).json()).error, /destination changed/u);
  assert.equal(await fs.readFile(original, "utf8"), "current");
  const conflict = await prepare();
  assert.equal(conflict.items[0].existing, "file");
  assert.equal((await confirm(conflict.confirmation)).status, 409);

  const other = await f.newSession();
  const late = await prepare();
  other.activeSubagents = new Set([f.session]);
  assert.match((await (await confirm(late.confirmation, { [id]: "replace" })).json()).error, /background commands or subagents/u);
  assert.deepEqual((await (await api()).json()).batches[0].busyIds, [id]);
  const blocked = await prepare();
  assert.match(blocked.error, /affected project/u);
  other.activeSubagents.clear();

  const backup = await prepare();
  const response = await confirm(backup.confirmation, { [id]: "backup" });
  assert.equal(response.status, 200, JSON.stringify(await response.json()));
  assert.equal(await fs.readFile(original, "utf8"), "archived");
  const [saved] = await f.bin.list();
  assert.equal(saved.context.title, currentThread);
  assert.equal(await fs.readFile(path.join(saved.directory, saved.items[0].name), "utf8"), "current");
  await fs.rm(path.dirname(original), { recursive: true });
  const clean = await (await api({ action: "prepare", ids: [saved.items[0].id] })).json();
  assert.equal(clean.items[0].existing, undefined);
  assert.equal((await confirm(clean.confirmation)).status, 200);
  assert.equal(await fs.readFile(original, "utf8"), "current");
});

test("a changed folder conflict leaves both copies intact, and replacement removes the whole old folder", async t => {
  const f = await fixture(t);
  const original = path.join(f.cwd, "folder");
  await fs.mkdir(original);
  await fs.writeFile(path.join(original, "stored.txt"), "archived");
  f.tool("delete_file", { path: "folder" });
  await f.prompt("Bin a folder");
  await fs.mkdir(original);
  const live = path.join(original, "live.txt");
  await fs.writeFile(live, "first");
  const [{ items: [item] }] = await f.bin.list();
  const { api } = await openBin(f);
  const prepare = async () => (await api({ action: "prepare", ids: [item.id] })).json();
  const replace = confirmation => api({ action: "restore", confirmation, choices: { [item.id]: "replace" } });
  const preview = await prepare();
  assert.equal(preview.items[0].existing, "folder");
  const before = await fs.stat(live);
  await fs.writeFile(live, "later");
  await fs.utimes(live, before.atime, before.mtime);
  assert.match((await (await replace(preview.confirmation)).json()).error, /destination changed/u);
  assert.equal(await fs.readFile(live, "utf8"), "later");
  assert.equal((await f.bin.list()).length, 1);
  const retry = await prepare();
  assert.equal((await replace(retry.confirmation)).status, 200);
  assert.deepEqual(await fs.readdir(original), ["stored.txt"]);
  assert.equal(await fs.readFile(path.join(original, "stored.txt"), "utf8"), "archived");
  assert.deepEqual(await f.bin.list(), []);
});

test("unavailable storage fails closed before removing any files and returns a storage-neutral error", async t => {
  const f = await fixture(t);
  await fs.mkdir(f.dataDir, { recursive: true });
  await fs.writeFile(f.bin.root, "this path is unexpectedly a file");
  const original = path.join(f.cwd, "keep.txt");
  await fs.writeFile(original, "keep me");
  f.tool("delete_file", { path: "keep.txt" });
  await f.prompt("Deletion with unavailable storage");
  assert.equal(await fs.readFile(original, "utf8"), "keep me");
  assert.match(f.calls.at(-1).messages.at(-1).content, /Nothing was deleted/u);
  assert.doesNotMatch(JSON.stringify(f.calls), /recycle[ -]bin/iu);
});

test("Settings still validates Recycle Bin options and the browser lists and empties all projects", async t => {
  const f = await fixture(t);
  const userDir = path.join(f.base, "settings");
  await fs.mkdir(userDir);
  await fs.writeFile(path.join(userDir, "config.json"), JSON.stringify({ model: "unrelated-model", recycleBinMaxFileMb: 5 }));
  const context = { session: f.session.id, project: f.cwd, title: "Same" };
  const original = path.join(f.cwd, "note");
  const otherProject = path.join(f.base, "other-project");
  const otherFile = path.join(otherProject, "note");
  await fs.mkdir(otherProject);
  await fs.writeFile(original, "x");
  await fs.writeFile(otherFile, "y");
  await f.bin.locked(async () => {
    await f.bin.capture(context, [{ original, bytes: 1, kind: "file" }], () => {}, new Date(Date.now() - 2 * 86_400_000));
    await f.bin.capture(context, [{ original, bytes: 1, kind: "file" }], () => {});
    await f.bin.capture({ session: "different", project: otherProject }, [{ original: otherFile, bytes: 1, kind: "file" }], () => {});
  });
  const page = new BrowserBin({ dataDir: () => f.dataDir, days: () => 1, context: async () => context, isBusy: async () => false });
  const server = await startConfigUiServer({
    projectDir: f.base, userDir, env: { POCKET_HARNESS_NO_CONFIG: "1" }, recycleBinPage: key => key === "test" ? page : undefined,
  });
  t.after(() => server.close());
  const headers = { "x-pocket-harness-token": server.token };
  const get = route => fetch(new URL(route, server.url), { headers });
  const settings = "/api/config";
  const initial = await (await get(settings)).json();
  const save = (values, expectedRevision = initial.scopes.personal.revision) => fetch(new URL(settings, server.url), {
    method: "POST", headers, body: JSON.stringify({ scope: "personal", values, expectedRevision }),
  });
  assert.equal((await save({ recycleBinDays: 31 })).status, 400);
  assert.equal((await save({ recycleBinDays: 0 })).status, 400);
  assert.equal((await save({ recycleBinDays: 1.5 })).status, 400);
  assert.equal((await save({ recycleBinMaxFileMb: -1 })).status, 400);
  assert.equal((await save({ recycleBinMaxFileMb: 1e100 })).status, 400);
  assert.equal((await save({ recycleBinMaxMb: -1 })).status, 400);
  assert.equal((await save({ recycleBinMaxMb: 1e100 })).status, 400);
  const saved = await save({ ...initial.scopes.personal.values, recycleBinDays: 30, recycleBinEnabled: false, recycleBinMaxFileMb: null, recycleBinMaxMb: 250 });
  assert.equal(saved.status, 200);
  assert.equal((await save({ recycleBinDays: 3 })).status, 409);
  const savedGlobal = await fetch(new URL(settings, server.url), {
    method: "POST", headers, body: JSON.stringify({
      scope: "project", values: { recycleBinDays: 7 }, expectedRevision: initial.scopes.project.revision,
    }),
  });
  assert.equal(savedGlobal.status, 200);
  const configState = await (await get("/api/config")).json();
  assert.deepEqual(configState.scopes.personal.values, { model: "unrelated-model", recycleBinDays: 30, recycleBinEnabled: false, recycleBinMaxMb: 250 });
  assert.deepEqual(configState.scopes.project.values, { recycleBinDays: 7 });
  const route = "/api/recycle-bin?session=test";
  const { batches } = await (await get(route)).json();
  assert.deepEqual(batches.map(batch => batch.context.project).sort(), [f.cwd, otherProject].sort());
  assert.equal((await f.bin.list()).length, 2);
  const empty = body => fetch(new URL(route, server.url), { method: "POST", headers, body: JSON.stringify(body) });
  assert.equal((await empty({ action: "empty", scope: "project" })).status, 409);
  assert.equal((await f.bin.list()).length, 2);
  assert.deepEqual(await (await empty({ action: "empty" })).json(), { count: 2 });
  assert.deepEqual(await f.bin.list(), []);
});

test("local commands leave history and model calls untouched, with session overrides and scoped empty", async t => {
  const f = await fixture(t);
  const other = await f.newSession();
  const original = path.join(f.cwd, "note");
  await fs.writeFile(original, "x");
  await f.bin.locked(async () => {
    for (const session of [f.session, other]) {
      await f.bin.capture({ session: session.id, project: f.cwd }, [{ original, bytes: 1, kind: "file" }], () => {});
    }
  });
  const snapshot = structuredClone({ messages: f.session.messages, transcript: f.session.transcript });
  const off = makeHost("session");
  await f.prompt("/recycle-bin off", off);
  assert.match(assistantText(off), /disabled for this session/u);
  const status = makeHost();
  await f.prompt("/recycle-bin status", status, other);
  assert.match(assistantText(status), /is enabled/u);
  const empty = makeHost("session");
  await f.prompt("/recycle-bin empty", empty);
  assert.deepEqual((await f.bin.list()).map(batch => batch.context.session), [other.id]);
  await openBin(f);
  await f.prompt("/recycle-bin close");
  assert.equal(f.calls.length, 0);
  assert.deepEqual({ messages: f.session.messages, transcript: f.session.transcript }, snapshot);
  f.tool("delete_file", { path: "note" });
  await f.prompt("Delete while disabled");
  await assert.rejects(fs.access(original), { code: "ENOENT" });
  assert.deepEqual((await f.bin.list()).map(batch => batch.context.session), [other.id]);
});

test("restore rejects Git conflicts and keeps cross-project backups in their original project scopes", async t => {
  const f = await fixture(t);
  const project = path.join(f.base, "other-project");
  const folder = path.join(project, "folder");
  const git = path.join(folder, ".git");
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, "archived"), "archived folder");
  const file = path.join(f.cwd, "file");
  await fs.writeFile(file, "archived file");
  const [folderBatch, fileBatch] = await f.bin.locked(async () => [
    await f.bin.capture({ session: "other", project }, [{ original: folder, bytes: 15, kind: "folder" }], () => {}),
    await f.bin.capture({ session: f.session.id, project: f.cwd }, [{ original: file, bytes: 13, kind: "file" }], () => {}),
  ]);
  await fs.rename(path.join(folder, "archived"), path.join(folder, "current"));
  await fs.mkdir(git);
  await fs.writeFile(path.join(git, "config"), "metadata");
  await fs.writeFile(file, "current file");
  const { api } = await openBin(f);
  const items = [folderBatch.items[0], fileBatch.items[0]];
  const prepare = async () => (await api({ action: "prepare", ids: items.map(item => item.id) })).json();
  assert.match((await prepare()).error, /cannot replace.*Git metadata/u);
  assert.equal(await fs.readFile(path.join(git, "config"), "utf8"), "metadata");
  assert.equal(await fs.readFile(file, "utf8"), "current file");
  await fs.rename(git, path.join(project, "saved-metadata"));
  const { confirmation } = await prepare();
  const choices = Object.fromEntries(items.map(item => [item.id, "backup"]));
  assert.equal((await api({ action: "restore", confirmation, choices })).status, 200);
  assert.equal(await fs.readFile(path.join(folder, "archived"), "utf8"), "archived folder");
  assert.equal(await fs.readFile(file, "utf8"), "archived file");
  await f.prompt("/recycle-bin empty", makeHost("project"));
  const [backup] = await f.bin.list();
  assert.equal(backup.context.project, project);
  assert.equal(await fs.readFile(path.join(backup.directory, backup.items[0].name, "current"), "utf8"), "archived folder");
});

test("rollback keeps the selected batch across retention cleanup and removes interrupted captures", async t => {
  const f = await fixture(t);
  const original = path.join(f.cwd, "file");
  const context = { session: f.session.id, project: f.cwd };
  await fs.writeFile(original, "archived");
  await f.bin.locked(async () => {
    const batch = await f.bin.capture(context, [{ original, bytes: 8, kind: "file" }], () => {}, new Date(Date.now() - 2 * 86_400_000));
    const abandoned = await fs.mkdtemp(path.join(path.dirname(batch.directory), ".writing-"));
    await fs.writeFile(path.join(abandoned, "partial"), "interrupted copy");
    await fs.writeFile(original, "current");
    const [item] = batch.items;
    const plan = await prepareRestore(f.bin, [{ batch, item }]);
    let checks = 0;
    await assert.rejects(restore(f.bin, plan, new Map([[item.id, "backup"]]), context, 1, async () => {
      if (++checks === 3) throw new Error("project became busy");
    }), /project became busy/u);
    assert.equal(await fs.readFile(original, "utf8"), "current");
    assert.equal(await fs.readFile(path.join(batch.directory, item.name), "utf8"), "archived");
    await assert.rejects(fs.access(abandoned), { code: "ENOENT" });
    assert.deepEqual((await f.bin.list()).map(entry => entry.directory), [batch.directory]);
  });
});

test("deletions wait through a long-held bin lock and can be cancelled while queued", async t => {
  const f = await fixture(t);
  const original = path.join(f.cwd, "note");
  await fs.writeFile(original, "archive me");
  let unlock;
  let acquired;
  const held = new Promise(resolve => { acquired = resolve; });
  const lock = f.bin.locked(async () => {
    await new Promise(resolve => { unlock = resolve; acquired(); });
  });
  await held;
  try {
    const abort = new AbortController();
    const queued = f.bin.locked(() => assert.fail("Cancelled operation took the lock"), abort.signal);
    await delay(50);
    abort.abort();
    await assert.rejects(queued, { name: "AbortError" });
    f.tool("delete_file", { path: "note" });
    const deletion = f.prompt("Wait until the bin lock is available");
    await delay(5300);
    assert.equal(await fs.readFile(original, "utf8"), "archive me");
    unlock();
    assert.equal(await deletion, "end_turn");
    await assert.rejects(fs.access(original), { code: "ENOENT" });
    assert.equal((await f.bin.list()).length, 1);
  } finally {
    unlock();
    await lock;
  }
});

test("settings reload preserves deletion protection in an existing session", async t => {
  const f = await fixture(t, { recycleBinMaxFileMb: 0.000001 });
  const status = makeHost();
  f.core.reloadConfig({ ...f.session.config, recycleBinEnabled: false, recycleBinMaxFileMb: undefined });
  await f.prompt("/recycle-bin status", status);
  assert.match(assistantText(status), /is enabled.*0.000001 MB/u);
  const newSession = await f.newSession();
  const newStatus = makeHost();
  await f.prompt("/recycle-bin status", newStatus, newSession);
  assert.match(assistantText(newStatus), /is disabled.*unlimited/u);
  const original = path.join(f.cwd, "note");
  await fs.writeFile(original, "over the limit");
  f.tool("delete_file", { path: "note" });
  const keep = makeHost("keep");
  await f.prompt("Keep the deleted item", keep);
  assert.equal(keep.questions.length, 1);
  assert.equal((await f.bin.list()).length, 1);
});

test("the browser observes a background job in another Pocket Harness process", async t => {
  const f = await fixture(t);
  const original = path.join(f.cwd, "note");
  await fs.writeFile(original, "archive me");
  f.tool("delete_file", { path: "note" });
  await f.prompt("Bin note");
  const { api } = await openBin(f);
  const [batch] = await f.bin.list();
  const [item] = batch.items;
  const prepare = async () => (await api({ action: "prepare", ids: [item.id] })).json();
  const { confirmation } = await prepare();
  const child = spawn(process.execPath, ["--input-type=module", "--eval", `
    import { executeTool, detectShell, ShellJobManager } from "./dist/tools.js";
    import { Workspace } from "./dist/workspace.js";
    const jobs = new ShellJobManager();
    const command = detectShell().kind === "powershell" ? "Start-Sleep -Seconds 20" : "sleep 20";
    const job = await executeTool("shell", { command, background: true, timeout_ms: 20000 }, {
      workspace: new Workspace(process.argv[1]), jobs, config: {}, signal: AbortSignal.timeout(5000),
    });
    if (job.isError) throw new Error(job.output);
    process.once("message", () => { jobs.kill(job.rawOutput.job_id); process.disconnect(); });
    process.send("ready");
  `, f.cwd], { stdio: ["ignore", "ignore", "inherit", "ipc"], windowsHide: true });
  const exited = once(child, "exit");
  try {
    const started = await Promise.race([once(child, "message").then(([message]) => message), exited]);
    assert.equal(started, "ready");
    assert.deepEqual((await (await api()).json()).batches[0].busyIds, [item.id]);
    const result = await api({ action: "restore", confirmation, choices: {} });
    assert.match((await result.json()).error, /background commands or subagents/u);
    await assert.rejects(fs.access(original), { code: "ENOENT" });
  } finally {
    if (child.connected) child.send("stop");
    await exited;
  }
  const retry = await prepare();
  assert.equal((await api({ action: "restore", confirmation: retry.confirmation, choices: {} })).status, 200);
  assert.equal(await fs.readFile(original, "utf8"), "archive me");
});

test("damaged batches are flagged and preserved during new deletions and scoped empty, and expire automatically after retention", async t => {
  const f = await fixture(t);
  const original = path.join(f.cwd, "note");
  const context = { session: f.session.id, project: f.cwd };
  await fs.writeFile(original, "deleted content");
  const damaged = [];
  for (const badRecord of ["{", JSON.stringify({ context }), undefined]) {
    const batch = await f.bin.locked(() => f.bin.capture(context, [{ original, bytes: 15, kind: "file" }],
      () => {}, new Date()));
    const record = path.join(batch.directory, ".items.json");
    if (badRecord === undefined) await fs.unlink(record);
    else await fs.writeFile(record, badRecord);
    damaged.push(batch.directory);
  }
  // Also plant an expired damaged batch older than the 1-day retention period.
  const expiredDamaged = await f.bin.locked(() => f.bin.capture(context, [{ original, bytes: 15, kind: "file" }],
    () => {}, new Date(Date.now() - 2 * 86_400_000)));
  await fs.unlink(path.join(expiredDamaged.directory, ".items.json"));

  f.tool("delete_file", { path: "note" });
  await f.prompt("Delete note with damaged batches");
  await assert.rejects(fs.access(original), { code: "ENOENT" });
  await assert.rejects(fs.access(expiredDamaged.directory), { code: "ENOENT" });
  const { api, page } = await openBin(f);
  assert.match(page, /recover files from these locations/u);
  const state = await (await api()).json();
  assert.equal(state.batches.length, 1);
  assert.deepEqual(state.damaged, damaged.sort());
  const host = makeHost("project");
  await f.prompt("/recycle-bin empty", host);
  assert.match(assistantText(host), /Kept 3 damaged batch/u);
  assert.deepEqual((await (await api()).json()).damaged, damaged);
  assert.deepEqual(await (await api({ action: "empty" })).json(), { count: 0, damagedCount: 3 });
  for (const directory of damaged) await assert.rejects(fs.access(directory), { code: "ENOENT" });
});

test("a restore can skip selected conflicts and leaves skipped items in the bin", async t => {
  const f = await fixture(t);
  const captures = [];
  for (const name of ["replace", "skip", "absent"]) {
    const original = path.join(f.cwd, name);
    await fs.writeFile(original, "archived");
    captures.push({ original, bytes: 8, kind: "file" });
  }
  const batch = await f.bin.locked(() => f.bin.capture({ session: f.session.id, project: f.cwd }, captures, () => {}));
  const [replace, skip, absent] = batch.items;
  await fs.writeFile(replace.original, "replace me");
  await fs.writeFile(skip.original, "keep me");
  await fs.unlink(absent.original);
  const { api, page } = await openBin(f);
  assert.match(page, /Skip this item/u);
  assert.match(page, /Restore cancelled\. No items were changed\./u);
  const prepare = async ids => (await api({ action: "prepare", ids })).json();
  const submit = async (confirmation, choices) => (await api({ action: "restore", confirmation, choices })).json();
  const allSkipped = await prepare([skip.id]);
  assert.deepEqual(await submit(allSkipped.confirmation, { [skip.id]: "skip" }), { count: 0, skipped: 1, notices: [] });
  const mixed = await prepare(batch.items.map(item => item.id));
  await fs.writeFile(skip.original, "edited after confirmation");
  assert.deepEqual(await submit(mixed.confirmation, { [skip.id]: "skip", [replace.id]: "replace" }),
    { count: 2, skipped: 1, notices: [] });
  assert.equal(await fs.readFile(replace.original, "utf8"), "archived");
  assert.equal(await fs.readFile(absent.original, "utf8"), "archived");
  assert.equal(await fs.readFile(skip.original, "utf8"), "edited after confirmation");
  assert.deepEqual((await f.bin.list())[0].items, [skip]);
});

test("Recycle Bin retries Windows sharing violations while saving and restoring", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t);
  const folder = path.join(f.cwd, "folder");
  await fs.mkdir(folder);
  await fs.writeFile(path.join(folder, "file"), "archived");
  const failedMoves = new Set();
  const rename = nativeFs.rename;
  t.mock.method(nativeFs, "rename", async (from, to) => {
    const key = path.basename(from).startsWith(".writing-") ? "publish" :
      path.basename(to) === "previous" ? "displace" :
      path.basename(from) === "incoming" && to === folder ? "install" : undefined;
    if (key && !failedMoves.has(key)) {
      failedMoves.add(key);
      throw Object.assign(new Error("Simulated sharing violation"), { code: "EBUSY" });
    }
    return rename(from, to);
  });
  f.tool("delete_file", { path: "folder" });
  await f.prompt("Bin the folder");
  const [{ items: [item] }] = await f.bin.list();
  await fs.mkdir(folder);
  await fs.writeFile(path.join(folder, "file"), "current");
  const { api } = await openBin(f);
  const { confirmation } = await (await api({ action: "prepare", ids: [item.id] })).json();
  const result = await api({ action: "restore", confirmation, choices: { [item.id]: "replace" } });
  assert.equal(result.status, 200, JSON.stringify(await result.json()));
  assert.equal(await fs.readFile(path.join(folder, "file"), "utf8"), "archived");
  assert.deepEqual(failedMoves, new Set(["publish", "displace", "install"]));
});

test("renamed and unrecorded payloads are preserved within retention and scoped empty, then expired after retention", async t => {
  const f = await fixture(t);
  const original = path.join(f.cwd, "note");
  const context = { session: f.session.id, project: f.cwd };
  await fs.writeFile(original, "archived");
  const capture = () => f.bin.capture(context, [{ original, bytes: 8, kind: "file" }],
    () => {}, new Date());
  const [missing, extra] = await f.bin.locked(async () => [await capture(), await capture()]);
  const renamed = path.join(missing.directory, "renamed");
  const unrecorded = path.join(extra.directory, "unrecorded");
  await fs.rename(path.join(missing.directory, missing.items[0].name), renamed);
  await fs.writeFile(unrecorded, "recoverable");
  const { api } = await openBin(f);
  const state = await (await api()).json();
  assert.deepEqual(state.damaged, [missing.directory, extra.directory].sort());
  assert.deepEqual(state.batches, []);
  const host = makeHost("project");
  await f.prompt("/recycle-bin empty", host);
  assert.match(assistantText(host), /Kept 2 damaged batch/u);
  assert.equal(await fs.readFile(renamed, "utf8"), "archived");
  assert.equal(await fs.readFile(unrecorded, "utf8"), "recoverable");
  // Once past retention, pruning removes damaged batches automatically.
  await f.bin.locked(() => f.bin.prune(1, Date.now() + 2 * 86_400_000));
  assert.deepEqual((await f.bin.scan()).damaged, []);
});

test("a locked expired batch does not block listings or new deletions and is retried later", async t => {
  const f = await fixture(t);
  const context = { session: f.session.id, project: f.cwd };
  const expired = new Date(Date.now() - 2 * 86_400_000);
  for (const name of ["expired-locked", "expired-normal"]) {
    const original = path.join(f.cwd, name);
    await fs.writeFile(original, "old");
    await f.bin.locked(() => f.bin.capture(context, [{ original, bytes: 3, kind: "file" }], () => {}, expired));
  }
  let blocked;
  let locked = true;
  const removeBatch = RecycleBin.prototype.removeBatch;
  t.mock.method(RecycleBin.prototype, "removeBatch", async function (directory) {
    if (locked && path.basename(directory).startsWith(".pruning-")) {
      const payload = await fs.readdir(directory);
      if (payload.includes("expired-locked")) {
        blocked = directory;
        // Simulate recursive removal losing the record before reaching a locked payload.
        await fs.rm(path.join(directory, ".items.json"), { force: true });
        throw Object.assign(new Error("Simulated sharing violation"), { code: "EBUSY" });
      }
    }
    await removeBatch.call(this, directory);
  });
  const { api } = await openBin(f);
  const initial = await api();
  assert.equal(initial.status, 200);
  assert.deepEqual(await initial.json(), { batches: [], damaged: [] });
  assert.equal(await fs.readFile(path.join(blocked, "expired-locked"), "utf8"), "old");
  const newFile = path.join(f.cwd, "new");
  await fs.writeFile(newFile, "new");
  f.tool("delete_file", { path: "new" });
  await f.prompt("Delete a new file while cleanup is blocked");
  await assert.rejects(fs.access(newFile), { code: "ENOENT" });
  locked = false;
  const state = await (await api()).json();
  assert.equal(state.batches.length, 1);
  assert.deepEqual(state.damaged, []);
  await assert.rejects(fs.access(blocked), { code: "ENOENT" });
});

test("restore preserves changes made during the activity check and during displacement", async t => {
  const f = await fixture(t);
  const original = path.join(f.cwd, "note");
  const context = { session: f.session.id, project: f.cwd };
  await fs.writeFile(original, "archived");
  const batch = await f.bin.locked(() => f.bin.capture(context, [{ original, bytes: 8, kind: "file" }], () => {}));
  const [item] = batch.items;
  const choices = new Map([[item.id, "replace"]]);
  await fs.writeFile(original, "current");
  const firstPlan = await prepareRestore(f.bin, [{ batch, item }]);
  let activityChecks = 0;
  await assert.rejects(f.bin.locked(() => restore(f.bin, firstPlan, choices, context, 1, async () => {
    if (++activityChecks === 3) await fs.writeFile(original, "changed during activity check");
  })), /destination changed/u);
  assert.equal(await fs.readFile(original, "utf8"), "changed during activity check");
  const secondPlan = await prepareRestore(f.bin, [{ batch, item }]);
  const rename = nativeFs.rename;
  t.mock.method(nativeFs, "rename", async (from, to) => {
    if (from === original && path.basename(to) === "previous") {
      await fs.writeFile(original, "changed immediately before rename");
    }
    return rename(from, to);
  });
  await assert.rejects(f.bin.locked(() => restore(f.bin, secondPlan, choices, context, 1, async () => {})), /destination changed/u);
  assert.equal(await fs.readFile(original, "utf8"), "changed immediately before rename");
  assert.equal(await fs.readFile(path.join(batch.directory, item.name), "utf8"), "archived");
});

test("successful restore retains an edit made to the displaced file after the move check", async t => {
  const f = await fixture(t);
  const original = path.join(f.cwd, "note");
  const context = { session: f.session.id, project: f.cwd };
  await fs.writeFile(original, "archived");
  const batch = await f.bin.locked(() => f.bin.capture(context, [{ original, bytes: 8, kind: "file" }], () => {}));
  const [item] = batch.items;
  await fs.writeFile(original, "current");
  const plan = await prepareRestore(f.bin, [{ batch, item }]);
  let edited;
  const notices = await f.bin.locked(() => restore(f.bin, plan, new Map([[item.id, "replace"]]), context, 1, async () => {
    if (edited !== undefined) return;
    const stage = (await fs.readdir(f.cwd)).find(name => name.startsWith(".pocket-restore-"));
    if (stage === undefined) return;
    const previous = path.join(f.cwd, stage, "previous");
    try {
      await fs.writeFile(previous, "late edit to previous", { flag: "r+" });
      edited = previous;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }));
  assert.ok(edited);
  assert.ok(notices.some(notice => notice.includes(edited)));
  assert.equal(await fs.readFile(edited, "utf8"), "late edit to previous");
  assert.equal(await fs.readFile(original, "utf8"), "archived");
});

test("rollback preserves a newly installed folder edited before installation returns", async t => {
  const f = await fixture(t);
  const context = { session: f.session.id, project: f.cwd };
  const untouched = path.join(f.cwd, "untouched");
  const first = path.join(f.cwd, "first");
  const second = path.join(f.cwd, "second");
  await fs.writeFile(untouched, "archived");
  const captures = [{ original: untouched, bytes: 8, kind: "file" }];
  for (const original of [first, second]) {
    await fs.mkdir(original);
    await fs.writeFile(path.join(original, "note"), "archived");
    captures.push({ original, bytes: 8, kind: "folder" });
  }
  const batch = await f.bin.locked(() => f.bin.capture(context, captures, () => {}));
  await fs.writeFile(untouched, "current file");
  for (const original of [first, second]) await fs.writeFile(path.join(original, "note"), "current");
  const plan = await prepareRestore(f.bin, batch.items.map(item => ({ batch, item })));
  const choices = new Map(batch.items.map(item => [item.id, "replace"]));
  const rename = nativeFs.rename;
  t.mock.method(nativeFs, "rename", async (from, to) => {
    if (path.basename(from) === "incoming" && to === second) throw new Error("Simulated install failure");
    await rename(from, to);
    if (path.basename(from) === "incoming" && to === first) {
      await fs.writeFile(path.join(first, "note"), "edited installed item");
    }
  });
  await assert.rejects(f.bin.locked(() => restore(f.bin, plan, choices, context, 1, async () => {})),
    /Simulated install failure.*rollback needs attention/u);
  assert.equal(await fs.readFile(path.join(first, "note"), "utf8"), "edited installed item");
  assert.equal(await fs.readFile(path.join(second, "note"), "utf8"), "current");
  assert.equal(await fs.readFile(untouched, "utf8"), "current file");
  const recovery = (await fs.readdir(f.cwd)).find(name => name.startsWith(".pocket-restore-"));
  assert.equal(await fs.readFile(path.join(f.cwd, recovery, "previous", "note"), "utf8"), "current");
  assert.equal((await f.bin.list())[0].items.length, 3);
});

test("a locked tracking record leaves a partially consumed batch recoverable and usable", async t => {
  const f = await fixture(t);
  const context = { session: f.session.id, project: f.cwd };
  const captures = [];
  for (const name of ["keep", "remove"]) {
    const original = path.join(f.cwd, name);
    await fs.writeFile(original, name);
    captures.push({ original, bytes: name.length, kind: "file" });
  }
  const batch = await f.bin.locked(() => f.bin.capture(context, captures, () => {}));
  const [keep, remove] = batch.items;
  const { api } = await openBin(f);
  const rename = nativeFs.rename;
  let lockRecord = true;
  let lockPayload = false;
  let lockSource = false;
  const blocked = () => Object.assign(new Error("Simulated sharing violation"), { code: "EBUSY" });
  t.mock.method(nativeFs, "rename", async (from, to) => {
    if (lockRecord && to === path.join(batch.directory, ".items.json")) throw blocked();
    if (lockPayload && to === path.join(batch.directory, remove.name)) throw blocked();
    if (lockSource && to === path.join(batch.directory, "source")) throw blocked();
    return rename(from, to);
  });
  const deleteSelected = () => api({ action: "delete", ids: [remove.id] });
  assert.equal((await deleteSelected()).status, 409);
  assert.deepEqual((await f.bin.list())[0].items, [keep, remove]);
  assert.equal(await fs.readFile(path.join(batch.directory, remove.name), "utf8"), "remove");

  lockPayload = true;
  const paused = await deleteSelected();
  assert.match((await paused.json()).error, /Recovery files remain/u);
  lockPayload = false;
  const recovered = await (await api()).json();
  assert.deepEqual(recovered.damaged, []);
  assert.deepEqual(recovered.batches[0].items, [keep, remove]);
  lockRecord = false;
  lockSource = true;
  assert.deepEqual(await (await deleteSelected()).json(), { count: 1 });
  assert.deepEqual((await f.bin.list())[0].items, [keep]);
  lockSource = false;
  const refreshed = await (await api()).json();
  assert.deepEqual(refreshed.batches[0].items, [keep]);
  const source = await fs.readFile(path.join(batch.directory, "source"), "utf8");
  assert.match(source, /"keep"/u);
  assert.doesNotMatch(source, /"remove"/u);
});

test("damaged project activity markers are skipped and cleaned up, live work still blocks restores, and markers sync before publish", async t => {
  const base = await fs.mkdtemp(path.join(tmpdir(), "ph-activity-"));
  const activityDir = path.join(base, "project-activity");
  const projectA = path.join(base, "project-a");
  const projectB = path.join(base, "project-b");
  await fs.mkdir(activityDir, { recursive: true });
  await fs.mkdir(projectA, { recursive: true });
  await fs.mkdir(projectB, { recursive: true });
  t.after(async () => {
    await fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const damagedPayloads = [
    "",
    '{"kind":"work","pid":123',
    "\0\0\0\0",
    "null",
    "{}",
    JSON.stringify({ kind: "work", pid: process.pid, startedAt: Date.now(), roots: ["relative/path"] }),
    JSON.stringify({ kind: "work", pid: process.pid, startedAt: Date.now(), roots: [] }),
    JSON.stringify({ kind: "work", pid: process.pid, startedAt: Date.now(), roots: [path.join(projectA, "bad\0path")] }),
    JSON.stringify({ kind: "work", pid: -1, startedAt: Date.now(), roots: [projectA] }),
  ];
  const plantDamaged = async () => {
    const paths = [];
    for (const content of damagedPayloads) {
      const marker = path.join(activityDir, `${randomUUID()}.json`);
      await fs.writeFile(marker, content, "utf8");
      paths.push(marker);
    }
    return paths;
  };

  // Directory with a marker-like name must be skipped without crashing or deleting it.
  const folderEntry = path.join(activityDir, `${randomUUID()}.json`);
  await fs.mkdir(folderEntry);
  // Orphaned temp file left by a crash before rename.
  const orphanTemp = path.join(activityDir, `${randomUUID()}.json.tmp`);
  await fs.writeFile(orphanTemp, '{"kind":"work"', "utf8");

  // Verify marker writes sync to disk before rename, and sync failure cleans up temp without publishing.
  const events = [];
  let failNextSync = true;
  const open = nativeFs.open;
  const rename = nativeFs.rename;
  t.mock.method(nativeFs, "open", async (...args) => {
    const handle = await open(...args);
    const target = String(args[0]);
    if (target.startsWith(activityDir) && target.endsWith(".json.tmp")) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        if (failNextSync) {
          failNextSync = false;
          throw Object.assign(new Error("Simulated disk sync failure"), { code: "EIO" });
        }
        events.push("sync");
        return sync();
      };
    }
    return handle;
  });
  t.mock.method(nativeFs, "rename", async (from, to) => {
    if (String(from).startsWith(activityDir) && String(to).endsWith(".json")) {
      events.push("rename");
    }
    return rename(from, to);
  });

  await assert.rejects(registerProjectWork([projectA], undefined, activityDir), /Simulated disk sync failure/u);
  const afterFailedSync = await fs.readdir(activityDir);
  assert.deepEqual(afterFailedSync.filter(name => name.endsWith(".json.tmp")), []);
  assert.deepEqual(afterFailedSync.filter(name => name.endsWith(".json")), [path.basename(folderEntry)]);

  const releaseA = await registerProjectWork([projectA], undefined, activityDir);
  t.after(() => releaseA());
  assert.deepEqual(events, ["sync", "rename"]);

  // Plant damaged files and an orphaned temp file alongside live work in projectA.
  const damagedFirst = await plantDamaged();
  await fs.writeFile(orphanTemp, '{"kind":"work"', "utf8");
  const roots = await activeProjectRoots(activityDir);
  assert.deepEqual(roots, [projectA]);
  for (const marker of damagedFirst) {
    await assert.rejects(fs.access(marker), { code: "ENOENT" });
  }
  // Unlocked scan must leave in-flight/orphaned .tmp files and unexpected directories alone.
  await fs.access(orphanTemp);
  await fs.access(folderEntry);

  // Live work in projectA must still block restore in projectA even when damaged markers exist.
  const damagedSecond = await plantDamaged();
  await assert.rejects(registerProjectRestore([projectA], activityDir), new RegExp(RESTORE_BUSY, "u"));

  // Unrelated projectB can still register work and restore while projectA has live work and damaged files exist,
  // and a full locked scan cleans up all remaining damaged markers and orphaned .tmp files.
  const damagedThird = await plantDamaged();
  const releaseBWork = await registerProjectWork([projectB], undefined, activityDir);
  releaseBWork();
  const releaseBRestore = await registerProjectRestore([projectB], activityDir);
  releaseBRestore();
  for (const marker of [...damagedSecond, ...damagedThird]) {
    await assert.rejects(fs.access(marker), { code: "ENOENT" });
  }
  await assert.rejects(fs.access(orphanTemp), { code: "ENOENT" });
  await fs.access(folderEntry);
});

test("damaged crash files in the shared activity folder do not block commands, background tasks, subagents, or Recycle Bin restores", async t => {
  const base = await fs.mkdtemp(path.join(tmpdir(), "ph-crash-activity-"));
  const home = path.join(base, "home");
  const cwd = path.join(base, "project");
  const dataDir = path.join(base, "data");
  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(cwd, { recursive: true });
  await fs.mkdir(dataDir, { recursive: true });
  t.after(async () => {
    await fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const childEnv = { ...process.env, HOME: home, USERPROFILE: home, POCKET_HARNESS_NO_CONFIG: "1" };
  const script = `
    import assert from "node:assert/strict";
    import { randomUUID } from "node:crypto";
    import * as fs from "node:fs/promises";
    import * as http from "node:http";
    import * as path from "node:path";
    import { HarnessCore } from "./dist/agent.js";
    import { loadConfig } from "./dist/config.js";
    import { BrowserBin } from "./dist/recycleBin/browser.js";
    import { RecycleBin } from "./dist/recycleBin/store.js";
    import { defaultRunningAgentsDir } from "./dist/runningAgents.js";
    import { SessionStore } from "./dist/sessionStore.js";
    import { detectShell, executeTool, ShellJobManager } from "./dist/tools.js";
    import { canonicalizeForContainment, Workspace } from "./dist/workspace.js";

    const [cwd, dataDir] = process.argv.slice(1);
    const activityDir = path.join(canonicalizeForContainment(defaultRunningAgentsDir()), "project-activity");
    const plantCrashFiles = async () => {
      await fs.mkdir(activityDir, { recursive: true });
      const files = [
        path.join(activityDir, randomUUID() + ".json"),
        path.join(activityDir, randomUUID() + ".json"),
      ];
      await fs.writeFile(files[0], "", "utf8");
      await fs.writeFile(files[1], '{"kind":"work","pid":', "utf8");
      return files;
    };

    const workspace = new Workspace(cwd);
    const jobs = new ShellJobManager();

    // 1. Foreground command succeeds and cleans up damaged crash files.
    const fgCrash = await plantCrashFiles();
    const fgCmd = detectShell().kind === "powershell" ? "Write-Output ok" : "echo ok";
    const fg = await executeTool("shell", { command: fgCmd, timeout_ms: 10000 }, {
      workspace, jobs, config: {}, signal: AbortSignal.timeout(10000),
    });
    assert.equal(fg.isError, false, fg.output);
    for (const file of fgCrash) await assert.rejects(fs.access(file), { code: "ENOENT" });

    // 2. Background task succeeds despite damaged crash files, and while active still blocks Recycle Bin restore.
    const bgCrash = await plantCrashFiles();
    const bgCmd = detectShell().kind === "powershell" ? "Start-Sleep -Seconds 20" : "sleep 20";
    const bg = await executeTool("shell", { command: bgCmd, background: true, timeout_ms: 20000 }, {
      workspace, jobs, config: {}, signal: AbortSignal.timeout(10000),
    });
    assert.equal(bg.isError, false, bg.output);
    for (const file of bgCrash) await assert.rejects(fs.access(file), { code: "ENOENT" });

    const original = path.join(cwd, "restore-me.txt");
    await fs.writeFile(original, "saved", "utf8");
    const bin = new RecycleBin(dataDir);
    const batch = await bin.locked(() => bin.capture(
      { session: "s1", project: cwd },
      [{ original, bytes: 5, kind: "file" }],
      () => {},
    ));
    await fs.unlink(original);
    const browserBin = new BrowserBin({
      dataDir: () => dataDir,
      days: () => 1,
      context: async () => ({ session: "s1", project: cwd }),
      isBusy: async () => false,
    });
    const [item] = batch.items;

    // With damaged files AND active background task, listing marks item busy and prepare is still blocked.
    await plantCrashFiles();
    const busyList = await browserBin.list();
    assert.deepEqual(busyList.batches[0].busyIds, [item.id]);
    await assert.rejects(browserBin.perform({ action: "prepare", ids: [item.id] }, async () => {}), /background commands or subagents/u);
    jobs.kill(bg.rawOutput.job_id);
    const stopped = await jobs.waitForClose(bg.rawOutput.job_id, 5000);
    assert.notEqual(stopped?.status, "running");
    assert.notEqual(stopped?.terminationUnconfirmed, true);

    // 3. Subagent succeeds despite damaged crash files.
    const subCrash = await plantCrashFiles();
    let callCount = 0;
    const model = http.createServer(async (request, response) => {
      for await (const _ of request) {}
      callCount += 1;
      const delta = callCount === 1
        ? { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "subagent", arguments: JSON.stringify({ description: "say hi", prompt: "say hi" }) } }] }
        : { content: "Done." };
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: callCount === 1 ? "tool_calls" : "stop" }] }) + "\\n\\ndata: [DONE]\\n\\n");
    });
    await new Promise(resolve => model.listen(0, "127.0.0.1", resolve));
    try {
      const config = {
        ...loadConfig({ noConfig: true }).config, dataDir, model: "fake", apiKey: "test",
        baseUrl: "http://127.0.0.1:" + model.address().port + "/v1", apiStyle: "chat",
        gitBackups: false, fullAccess: true, autoCompact: false, precomputeCompaction: false,
      };
      const core = new HarnessCore(config, new SessionStore(dataDir));
      const session = await core.newSession(cwd);
      session.waitForTurnWork = true;
      const events = [];
      const host = { emit(event) { events.push(event); }, requestPermission() { throw new Error("unexpected"); } };
      const stop = await core.prompt(session, { text: "run subagent", generateTitle: false }, host, AbortSignal.timeout(10000));
      assert.equal(stop, "end_turn");
      assert.ok(callCount >= 3, "expected parent + subagent + final parent calls, got " + callCount);
      for (const file of subCrash) await assert.rejects(fs.access(file), { code: "ENOENT" });
    } finally {
      model.closeAllConnections();
      await new Promise(resolve => model.close(resolve));
    }

    // 4. Recycle Bin list, prepare, and restore succeed despite damaged crash files.
    const restoreCrash = await plantCrashFiles();
    const list = await browserBin.list();
    assert.deepEqual(list.batches[0].busyIds, []);
    for (const file of restoreCrash) await assert.rejects(fs.access(file), { code: "ENOENT" });
    const restoreCrash2 = await plantCrashFiles();
    const prepared = await browserBin.perform({ action: "prepare", ids: [item.id] }, async () => {});
    for (const file of restoreCrash2) await assert.rejects(fs.access(file), { code: "ENOENT" });
    const restoreCrash3 = await plantCrashFiles();
    const restored = await browserBin.perform({ action: "restore", confirmation: prepared.confirmation, choices: {} }, async () => {});
    assert.equal(restored.count, 1);
    assert.equal(await fs.readFile(original, "utf8"), "saved");
    for (const file of restoreCrash3) await assert.rejects(fs.access(file), { code: "ENOENT" });
  `;

  const child = spawn(process.execPath, ["--input-type=module", "--eval", script, cwd, dataDir], {
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr += chunk; });
  const [code, signal] = await once(child, "exit");
  assert.equal(code, 0, `child exited with code=${code} signal=${signal}\nstdout:\n${stdout}\nstderr:\n${stderr}`);
});

test("Recycle Bin total size limit defaults to unlimited, evicts oldest batches when configured, and prompts when a deletion exceeds the total limit or runs out of space", async t => {
  const inherited = Object.entries(process.env).filter(([key]) => key.toUpperCase().startsWith("POCKET_HARNESS_"));
  for (const [key] of inherited) delete process.env[key];
  try {
    const defaults = loadConfig({ noConfig: true }).config;
    assert.equal(defaults.recycleBinMaxMb, undefined);
    assert.equal(defaults.recycleBinMaxFileMb, undefined);
  } finally {
    Object.assign(process.env, Object.fromEntries(inherited));
  }

  // Configure a 10-byte total Recycle Bin limit (0.00001 MB).
  const f = await fixture(t, { recycleBinMaxMb: 0.00001 });
  const statusHost = makeHost();
  await f.prompt("/recycle-bin status", statusHost);
  assert.match(assistantText(statusHost), /Maximum total size is 0\.00001 MB/u);

  // 1. Deleting files within the total limit evicts the oldest recycled batches automatically.
  const first = path.join(f.cwd, "a.txt");
  const second = path.join(f.cwd, "b.txt");
  const third = path.join(f.cwd, "c.txt");
  await fs.writeFile(first, "12345");
  await fs.writeFile(second, "67890");
  await fs.writeFile(third, "abcde");
  f.tool("delete_file", { path: "a.txt" });
  await f.prompt("Delete first");
  await delay(15);
  f.tool("delete_file", { path: "b.txt" });
  await f.prompt("Delete second");
  assert.equal((await f.bin.list()).length, 2);
  await delay(15);
  f.tool("delete_file", { path: "c.txt" });
  await f.prompt("Delete third");
  const afterEvict = await f.bin.list();
  assert.equal(afterEvict.length, 2);
  const keptNames = afterEvict.flatMap((b) => b.items.map((item) => item.name)).sort();
  assert.deepEqual(keptNames, ["b.txt", "c.txt"]);

  // 2. Deleting a file larger than the total Recycle Bin limit asks before mutating anything.
  const huge = path.join(f.cwd, "huge.txt");
  await fs.writeFile(huge, "0123456789abcdef"); // 16 bytes > 10-byte total limit
  f.tool("delete_file", { path: "huge.txt" });
  const declineHost = makeHost("cancel");
  await f.prompt("Decline huge deletion", declineHost);
  assert.equal(declineHost.questions.length, 1);
  assert.match(declineHost.questions[0].request.message, /exceed the Recycle Bin total size limit/u);
  const refusal = f.calls.at(-1).messages.at(-1).content;
  assert.match(refusal, /The user explicitly said not to delete these items/u);
  assert.doesNotMatch(refusal, /recycle[ -]bin/iu);
  assert.equal(await fs.readFile(huge, "utf8"), "0123456789abcdef");
  // Existing recycled batches were NOT evicted because the huge deletion didn't fit.
  assert.equal((await f.bin.list()).length, 2);

  // Confirming permanent deletion deletes huge.txt without adding it to the Recycle Bin.
  f.tool("delete_file", { path: "huge.txt" });
  const confirmHost = makeHost("delete");
  await f.prompt("Confirm huge permanent deletion", confirmHost);
  assert.equal(confirmHost.questions.length, 1);
  await assert.rejects(fs.access(huge), { code: "ENOENT" });
  assert.equal((await f.bin.list()).length, 2);

  // 3. Cancelling after ENOSPC preserves both the workspace file and existing recycled batches.
  const cancelSpaceFile = path.join(f.cwd, "cancel-space.txt");
  await fs.writeFile(cancelSpaceFile, "hello");
  const origCapture = RecycleBin.prototype.capture;
  let captureFailMode = "enospc";
  t.mock.method(RecycleBin.prototype, "capture", async function (...args) {
    if (captureFailMode === "enospc") {
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    }
    return origCapture.apply(this, args);
  });
  f.tool("delete_file", { path: "cancel-space.txt" });
  const cancelSpaceHost = makeHost("cancel");
  await f.prompt("Cancel when Recycle Bin drive is full", cancelSpaceHost);
  assert.equal(cancelSpaceHost.questions.length, 1);
  assert.match(cancelSpaceHost.questions[0].request.message, /Not enough disk space/u);
  assert.equal(await fs.readFile(cancelSpaceFile, "utf8"), "hello");
  assert.equal((await f.bin.list()).length, 2);

  // 4. Confirming permanent deletion after ENOSPC succeeds even if writing a turn checkpoint also hits ENOSPC.
  const diskFullFile = path.join(f.cwd, "nospace.txt");
  await fs.writeFile(diskFullFile, "hello");
  const origSaveTurnFiles = SessionStore.prototype.saveTurnFiles;
  let checkpointEnospcHit = false;
  t.mock.method(SessionStore.prototype, "saveTurnFiles", async function (...args) {
    if (captureFailMode === "enospc") {
      checkpointEnospcHit = true;
      throw Object.assign(new Error("ENOSPC: turn checkpoint disk full"), { code: "ENOSPC" });
    }
    return origSaveTurnFiles.apply(this, args);
  });
  f.tool("delete_file", { path: "nospace.txt" });
  const noSpaceHost = makeHost("delete");
  await f.prompt("Delete when Recycle Bin drive is full", noSpaceHost);
  assert.equal(noSpaceHost.questions.length, 1);
  assert.equal(checkpointEnospcHit, false, "confirmed permanent deletion on ENOSPC should bypass turn checkpoint write");
  await assert.rejects(fs.access(diskFullFile), { code: "ENOENT" });

  // Delete-only apply_patch also succeeds when confirming permanent deletion on a full volume without writing a .bak copy.
  const patchFile = path.join(f.cwd, "patch-nospace.txt");
  await fs.writeFile(patchFile, "original\n");
  const origCopyFile = nativeFs.copyFile;
  let patchBakAttempted = false;
  t.mock.method(nativeFs, "copyFile", async (src, dst, ...rest) => {
    if (String(dst).endsWith(".bak")) {
      patchBakAttempted = true;
      throw Object.assign(new Error("ENOSPC: backup disk full"), { code: "ENOSPC" });
    }
    return origCopyFile.call(nativeFs, src, dst, ...rest);
  });
  f.tool("apply_patch", { patch: deletedPatch("patch-nospace.txt") });
  const patchNoSpaceHost = makeHost("delete");
  await f.prompt("Delete via patch when drive is full", patchNoSpaceHost);
  assert.equal(patchNoSpaceHost.questions.length, 1);
  assert.equal(patchBakAttempted, false);
  await assert.rejects(fs.access(patchFile), { code: "ENOENT" });
  captureFailMode = "none";

  // 5. A locked recycled batch that prevents staying under the total cap prompts without evicting other unlocked batches.
  const lockedFile = path.join(f.cwd, "locked-next.txt");
  await fs.writeFile(lockedFile, "1234567"); // 7 bytes; existing bin has two 5-byte batches (10 bytes total)
  const existingBeforeLock = await f.bin.list();
  // Lock only the newest batch (5 bytes); the older 5-byte batch is unlocked, so 5 + 7 = 12 > 10 still cannot fit.
  const lockedBatchDir = existingBeforeLock[0].directory;
  const origRename = nativeFs.rename;
  t.mock.method(nativeFs, "rename", async (from, to) => {
    if (String(from) === lockedBatchDir) {
      throw Object.assign(new Error("EBUSY: batch locked"), { code: "EBUSY" });
    }
    return origRename.call(nativeFs, from, to);
  });
  f.tool("delete_file", { path: "locked-next.txt" });
  const lockedPromptHost = makeHost("cancel");
  await f.prompt("Try deleting when existing batches are locked", lockedPromptHost);
  assert.equal(lockedPromptHost.questions.length, 1);
  assert.match(lockedPromptHost.questions[0].request.message, /older recycled items are currently locked/u);
  assert.equal(await fs.readFile(lockedFile, "utf8"), "1234567");
  // Both existing batches (including the unlocked one!) survive when the user cancels.
  assert.equal((await f.bin.list()).length, 2);

  // 6. Reloading recycleBinMaxMb updates open sessions' shared cap immediately.
  f.core.reloadConfig({ ...f.core.config, recycleBinMaxMb: 3 });
  const reloadedStatus = makeHost();
  await f.prompt("/recycle-bin status", reloadedStatus);
  assert.match(assistantText(reloadedStatus), /Maximum total size is 3 MB/u);
});

test("Recycle Bin restore allows equal-size backup replacement without evicting unrelated batches, and rejects backups exceeding the cap", async t => {
  const f = await fixture(t, { recycleBinMaxMb: 0.00001 }); // 10-byte cap
  const file = path.join(f.cwd, "conflict.txt");
  const other = path.join(f.cwd, "other.txt");
  await fs.writeFile(file, "123456"); // 6 bytes
  await fs.writeFile(other, "abc"); // 3 bytes
  const batch = await f.bin.locked(() => f.bin.capture(
    { session: f.session.id, project: f.cwd },
    [{ original: file, kind: "file", bytes: 6 }],
    () => {},
  ));
  await delay(15);
  await f.bin.locked(() => f.bin.capture(
    { session: f.session.id, project: f.cwd },
    [{ original: other, kind: "file", bytes: 3 }],
    () => {},
  ));
  // 1. Displaced file is 20 bytes > 10-byte cap -> rejected without evicting `other` or touching `file`.
  await fs.writeFile(file, "01234567890123456789");
  const [item] = batch.items;
  const tooLargePlan = await prepareRestore(f.bin, [{ batch, item }]);
  await assert.rejects(
    () => f.bin.locked(() => restore(
      f.bin,
      tooLargePlan,
      new Map([[item.id, "backup"]]),
      { session: f.session.id, project: f.cwd },
      1,
      async () => {},
      10,
    )),
    /exceed the Recycle Bin total size limit/u,
  );
  assert.equal(await fs.readFile(file, "utf8"), "01234567890123456789");
  assert.equal((await f.bin.list()).length, 2);

  // 2. If backup capture fails with ENOSPC, staged eviction rolls back so unrelated batches are not lost.
  await fs.writeFile(file, "12345678"); // 8 bytes -> requires evicting `other` (3 bytes) to fit under 10-byte cap
  const failPlan = await prepareRestore(f.bin, [{ batch, item }]);
  const origCapture = RecycleBin.prototype.capture;
  t.mock.method(RecycleBin.prototype, "capture", async function (...args) {
    throw Object.assign(new Error("ENOSPC: restore backup disk full"), { code: "ENOSPC" });
  });
  await assert.rejects(
    () => f.bin.locked(() => restore(
      f.bin,
      failPlan,
      new Map([[item.id, "backup"]]),
      { session: f.session.id, project: f.cwd },
      1,
      async () => {},
      10,
    )),
    /ENOSPC/u,
  );
  RecycleBin.prototype.capture = origCapture;
  assert.equal((await f.bin.list()).length, 2);

  // 3. Displaced file is 6 bytes -> restoring 6-byte item and backing up 6-byte replacement leaves 9 bytes <= 10 without evicting `other`.
  await fs.writeFile(file, "abcdef");
  const fitPlan = await prepareRestore(f.bin, [{ batch, item }]);
  await f.bin.locked(() => restore(
    f.bin,
    fitPlan,
    new Map([[item.id, "backup"]]),
    { session: f.session.id, project: f.cwd },
    1,
    async () => {},
    10,
  ));
  assert.equal(await fs.readFile(file, "utf8"), "123456");
  const afterRestore = await f.bin.list();
  assert.equal(afterRestore.length, 2);
  assert.deepEqual(afterRestore.flatMap((b) => b.items.map((i) => i.name)).sort(), ["conflict.txt", "other.txt"]);

  // 4. Interrupted uncommitted eviction (.evicting-*) is restored on the next locked pass instead of being deleted.
  const targetBatch = afterRestore[0];
  const interruptedEvict = path.join(path.dirname(targetBatch.directory), `.evicting-${path.basename(targetBatch.directory)}`);
  await fs.rename(targetBatch.directory, interruptedEvict);
  await f.bin.locked(() => f.bin.prune(1));
  assert.equal((await f.bin.list()).length, 2);
  await assert.rejects(fs.access(interruptedEvict), { code: "ENOENT" });

  // 5. Retention pruning does NOT destroy an expired batch while a sibling .consuming-* directory is still active.
  const activeBatch = afterRestore[0];
  const consumingDir = path.join(path.dirname(activeBatch.directory), `.consuming-${path.basename(activeBatch.directory)}`);
  await fs.mkdir(path.join(consumingDir, "payloads"), { recursive: true });
  await fs.writeFile(path.join(consumingDir, ".items.json"), await fs.readFile(path.join(activeBatch.directory, ".items.json")));
  // Move payload into .consuming so batch looks damaged, and lock .consuming rename during recovery.
  const payloadName = activeBatch.items[0].name;
  await fs.rename(path.join(activeBatch.directory, payloadName), path.join(consumingDir, "payloads", payloadName));
  const origRename = nativeFs.rename;
  t.mock.method(nativeFs, "rename", async (from, to) => {
    if (String(from).includes(".consuming-")) {
      throw Object.assign(new Error("EBUSY: consuming payload locked"), { code: "EBUSY" });
    }
    return origRename.call(nativeFs, from, to);
  });
  await f.bin.locked(() => f.bin.prune(1, Date.now() + 2 * 86_400_000));
  // Batch directory and its tracking record survive while .consuming-* is locked.
  await fs.access(activeBatch.directory);
  await fs.access(consumingDir);

  // 6. Emptying the Recycle Bin while .consuming-* is locked fails BEFORE deleting the batch's tracking record.
  const origRm = nativeFs.rm;
  t.mock.method(nativeFs, "rm", async (target, opts) => {
    if (String(target).includes(".consuming-")) {
      throw Object.assign(new Error("EBUSY: consuming dir locked"), { code: "EBUSY" });
    }
    return origRm.call(nativeFs, target, opts);
  });
  const browserBin = new BrowserBin({
    dataDir: () => f.dataDir,
    days: () => 1,
    maxTotalBytes: () => 10,
    context: async () => ({ session: f.session.id, project: f.cwd }),
    isBusy: async () => false,
  });
  await assert.rejects(() => browserBin.perform({ action: "empty" }, async () => {}), /EBUSY/u);
  await fs.access(path.join(activeBatch.directory, ".items.json"));
  t.mock.restoreAll();
  await browserBin.perform({ action: "empty" }, async () => {});
  await assert.rejects(fs.access(consumingDir), { code: "ENOENT" });
  assert.deepEqual((await browserBin.list()).batches, []);
});

test("listing after a restore retries locked cleanup without evicting unrelated backups", async t => {
  const f = await fixture(t);
  const context = { session: f.session.id, project: f.cwd };
  const target = path.join(f.cwd, "target.txt");
  const unrelated = path.join(f.cwd, "unrelated.txt");
  await fs.writeFile(target, "old");
  await fs.writeFile(unrelated, "other");
  const [older, source] = await f.bin.locked(async () => [
    await f.bin.capture(context, [{ original: unrelated, kind: "file", bytes: 5 }], () => {}, new Date(Date.now() - 5_000)),
    await f.bin.capture(context, [{ original: target, kind: "file", bytes: 3 }], () => {}),
  ]);
  await fs.writeFile(target, "newer");
  const options = {
    dataDir: () => f.dataDir,
    days: () => 1,
    maxTotalBytes: () => 10,
    context: async () => context,
    isBusy: async () => false,
  };
  const browser = new BrowserBin(options);
  const [item] = source.items;
  const prepared = await browser.perform({ action: "prepare", ids: [item.id] }, async () => {});
  const rename = nativeFs.rename;
  let locked = true;
  t.mock.method(nativeFs, "rename", async (from, to) => {
    if (locked && from === path.join(source.directory, item.name)) {
      throw Object.assign(new Error("Cleanup payload is locked"), { code: "EBUSY" });
    }
    return rename(from, to);
  });
  const result = await browser.perform({
    action: "restore", confirmation: prepared.confirmation, choices: { [item.id]: "backup" },
  }, async () => {});
  assert.deepEqual(result.notices, ["Restored items could not be removed from the Recycle Bin."]);
  assert.equal(await fs.readFile(target, "utf8"), "old");

  const reopened = new BrowserBin(options);
  const pending = await reopened.list();
  assert.equal(pending.batches.length, 3);
  await fs.access(older.directory);
  locked = false;
  const recovered = await reopened.list();
  assert.equal(recovered.batches.length, 2);
  assert.equal(recovered.batches.some(batch => batch.items.some(saved => saved.id === item.id)), false);
  await fs.access(older.directory);
  await assert.rejects(fs.access(source.directory), { code: "ENOENT" });
});

test("Recycle Bin removes read-only folders cleanly when pruning", async t => {
  const f = await fixture(t);
  const folder = path.join(f.cwd, "readonly-dir");
  await fs.mkdir(folder);
  await fs.writeFile(path.join(folder, "file.txt"), "data");
  const batch = await f.bin.locked(() => f.bin.capture(
    { session: f.session.id, project: f.cwd },
    [{ original: folder, kind: "folder", bytes: 4 }],
    () => {},
    new Date(Date.now() - 2 * 86_400_000),
  ));
  if (process.platform !== "win32") {
    await fs.chmod(path.join(batch.directory, "readonly-dir"), 0o555);
  }
  const origRm = nativeFs.rm;
  const origChmod = nativeFs.chmod;
  let eaccesInjected = false;
  let chmodCalled = false;
  if (process.platform === "win32") {
    t.mock.method(nativeFs, "rm", async (target, options) => {
      if (String(target).includes(".pruning-") && !eaccesInjected) {
        eaccesInjected = true;
        throw Object.assign(new Error("Simulated POSIX EACCES on read-only folder"), { code: "EACCES" });
      }
      return origRm.call(nativeFs, target, options);
    });
    t.mock.method(nativeFs, "chmod", async (target, mode) => {
      if (String(target).includes(".pruning-")) chmodCalled = true;
      return origChmod.call(nativeFs, target, mode);
    });
  }
  await f.bin.locked(() => f.bin.prune(1));
  await assert.rejects(fs.access(batch.directory), { code: "ENOENT" });
  assert.deepEqual(await f.bin.list(), []);
  if (process.platform === "win32") {
    assert.equal(eaccesInjected, true);
    assert.equal(chmodCalled, true);
  }
});
