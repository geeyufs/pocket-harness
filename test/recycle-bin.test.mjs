import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
  const saved = await save({ ...initial.scopes.personal.values, recycleBinDays: 30, recycleBinEnabled: false, recycleBinMaxFileMb: null });
  assert.equal(saved.status, 200);
  assert.equal((await save({ recycleBinDays: 3 })).status, 409);
  const savedGlobal = await fetch(new URL(settings, server.url), {
    method: "POST", headers, body: JSON.stringify({
      scope: "project", values: { recycleBinDays: 7 }, expectedRevision: initial.scopes.project.revision,
    }),
  });
  assert.equal(savedGlobal.status, 200);
  const configState = await (await get("/api/config")).json();
  assert.deepEqual(configState.scopes.personal.values, { model: "unrelated-model", recycleBinDays: 30, recycleBinEnabled: false });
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

test("damaged batches are flagged and preserved during new deletions and scoped empty", async t => {
  const f = await fixture(t);
  const original = path.join(f.cwd, "note");
  const context = { session: f.session.id, project: f.cwd };
  await fs.writeFile(original, "deleted content");
  const damaged = [];
  for (const badRecord of ["{", JSON.stringify({ context }), undefined]) {
    const batch = await f.bin.locked(() => f.bin.capture(context, [{ original, bytes: 15, kind: "file" }],
      () => {}, new Date(Date.now() - 2 * 86_400_000)));
    const record = path.join(batch.directory, ".items.json");
    if (badRecord === undefined) await fs.unlink(record);
    else await fs.writeFile(record, badRecord);
    damaged.push(batch.directory);
  }
  f.tool("delete_file", { path: "note" });
  await f.prompt("Delete note with damaged older batches");
  await assert.rejects(fs.access(original), { code: "ENOENT" });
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

test("renamed and unrecorded payloads are preserved through retention and scoped empty", async t => {
  const f = await fixture(t);
  const original = path.join(f.cwd, "note");
  const context = { session: f.session.id, project: f.cwd };
  await fs.writeFile(original, "archived");
  const capture = () => f.bin.capture(context, [{ original, bytes: 8, kind: "file" }],
    () => {}, new Date(Date.now() - 2 * 86_400_000));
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
