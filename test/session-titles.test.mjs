import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { HarnessCore } from "../dist/agent.js";
import { loadConfig } from "../dist/config.js";
import { OPERATOR_MODE_INSTRUCTION } from "../dist/prompt.js";
import { SessionStore } from "../dist/sessionStore.js";

const execFileAsync = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const titleInstruction = /^Write a plain session title/u;

async function waitFor(read) {
  const deadline = Date.now() + 4_000;
  do {
    const value = read();
    if (value) return value;
    await delay(10);
  } while (Date.now() < deadline);
  assert.fail("Timed out waiting for the expected model request or title update");
}

async function harness(t, respond, overrides = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ph-session-titles-"));
  const dataDir = path.join(dir, "data");
  const calls = [];
  const server = http.createServer(async (request, response) => {
    if (request.method === "GET") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ data: [{ id: "primary" }] }));
      return;
    }
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    const isTitle = [body.instructions, body.messages?.[0]?.content]
      .some((value) => typeof value === "string" && value.split("\n").some((line) => titleInstruction.test(line)));
    const call = {
      body,
      isTitle,
      headers: request.headers,
      closed: false,
      send(content) {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify(body.input
          ? { status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: content }] }] }
          : { choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] }));
      },
      fail(status) {
        response.writeHead(status).end(JSON.stringify({ error: { message: "Model unavailable" } }));
      },
    };
    response.on("close", () => { call.closed = true; });
    calls.push(call);
    respond(call);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const config = {
    ...loadConfig({ noConfig: true }).config,
    baseUrl, apiKey: "test-key", model: "primary", dataDir,
    apiStyle: "chat", requestRetries: 0, requestTimeoutMs: 5_000,
    reasoningEffort: undefined, autoCompact: false, precomputeCompaction: false,
    automaticSessionTitles: true, titleModel: [],
    gitBackups: false, webSearchProviders: [], extraBody: {}, extraHeaders: {},
    ...overrides,
  };
  const store = new SessionStore(dataDir, { snapshotFsync: false });
  const core = new HarnessCore(config, store);
  const updates = [];
  const host = {
    emit() {},
    async requestPermission() { return "deny"; },
    sessionTitleChanged(title) { updates.push(title); },
  };
  const prompt = (session, content, signal = new AbortController().signal) => core.prompt(session, { generateTitle: true, ...content }, host, signal);
  return { dir, dataDir, baseUrl, store, core, host, calls, updates, prompt };
}

function cliEnvironment(h) {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("POCKET_HARNESS_"))),
    POCKET_HARNESS_NO_CONFIG: "1", POCKET_HARNESS_BASE_URL: h.baseUrl, POCKET_HARNESS_API_KEY: "test-key",
    POCKET_HARNESS_MODEL: "primary", POCKET_HARNESS_DATA_DIR: h.dataDir, POCKET_HARNESS_GIT_BACKUPS: "0",
  };
}

test("first terminal turn keeps a saved placeholder while a bare title request tries its model roles", { timeout: 10_000 }, async (t) => {
  const h = await harness(t, (call) => {
    if (!call.isTitle) call.send("Main response finished.");
    else if (call.body.model === "unavailable") call.fail(404);
  }, {
    titleModel: ["@Fast", "titler"],
    modelRoles: { fast: ["@fast", "unavailable", "titler"] },
    titleEffort: "medium",
    modelCatalog: { titler: { supportedEfforts: ["low"] } },
    extraBody: { private_option: "main only" },
    extraHeaders: { "X-Provider-Key": "gateway-token", "X-Request-Model": "{model}", "X-Request-Session": "{sessionId}" },
    providerRouting: { order: ["{model}-route"], allow_fallbacks: false },
    serviceTier: "priority",
    maxTokens: 8_192,
    temperature: 0.5,
  });
  await fs.writeFile(path.join(h.dir, "AGENTS.md"), "WORKSPACE_INSTRUCTIONS_MARKER");
  const session = await h.core.newSession(h.dir);
  const text = `Fix the navigation cache\n${"details ".repeat(25_000)}TAIL_MUST_STAY_LOCAL`;
  assert.equal(await h.prompt(session, { text }), "end_turn");
  const request = await waitFor(() => h.calls.find((call) => call.body.model === "titler"));
  const primary = h.calls.find((call) => !call.isTitle);
  assert.ok(primary.body.tools.length > 0);
  assert.match(primary.body.messages[0].content, /WORKSPACE_INSTRUCTIONS_MARKER/u);
  assert.deepEqual(h.calls.filter((call) => call.isTitle).map((call) => call.body.model), ["unavailable", "titler"]);
  assert.deepEqual(Object.keys(request.body).sort(), ["messages", "model", "provider", "reasoning_effort", "stream"]);
  assert.equal(request.body.reasoning_effort, "low");
  assert.deepEqual(request.body.provider, { order: ["titler-route"], allow_fallbacks: false });
  assert.equal(request.headers["x-provider-key"], "gateway-token");
  assert.equal(request.headers["x-request-model"], "titler");
  assert.equal(request.headers["x-request-session"], session.id);
  assert.equal(request.headers["x-session-id"], session.id);
  assert.deepEqual(request.body.messages.map(({ role }) => role), ["system", "user"]);
  assert.match(request.body.messages[0].content, titleInstruction);
  assert.doesNotMatch(request.body.messages[0].content, /WORKSPACE_INSTRUCTIONS_MARKER|operator mode/iu);
  assert.equal(request.body.messages[1].content, text.slice(0, 1_000).trimEnd());
  assert.equal((await h.store.loadAsync(session.id)).title, "Fix the navigation cache");
  assert.deepEqual(h.updates, []);

  request.send('```text\n**"Repair Navigation Cache."** 🧭\n```\nUnwanted second line');
  assert.equal(await waitFor(() => h.updates[0]), "Repair Navigation Cache");
  const saved = await h.store.loadAsync(session.id);
  assert.equal(saved.title, "Repair Navigation Cache");
  assert.deepEqual(saved.transcript.filter((entry) => entry.role !== "event").map((entry) => entry.text), [text, "Main response finished."]);
  await h.prompt(session, { text: "And a second message" });
  assert.equal(h.calls.filter((call) => call.isTitle).length, 2);
});

test("attachment-only Responses prompt sends a brief first reply and operator mode to the titler", { timeout: 10_000 }, async (t) => {
  const h = await harness(t, () => {}, {
    apiStyle: "responses", operatorMode: true, efficientMode: true, yapMode: true,
    titleEffort: "off",
    responsesPreviousResponseId: true, replayReasoningItems: true,
    extraBody: { include: ["reasoning.encrypted_content"] },
  });
  const session = await h.core.newSession(h.dir, [], { mode: "override", text: "CLIENT_SYSTEM_MARKER" });
  const turn = h.prompt(session, { text: "", parts: [{
    type: "file", filename: "secret.pdf", uri: "file:///secret.pdf", mimeType: "application/pdf", data: "JVBERi0xLjQK",
  }] });
  const primary = await waitFor(() => h.calls[0]);
  assert.ok(JSON.stringify(primary.body).includes("secret.pdf"));
  assert.equal((await h.store.loadAsync(session.id)).title, "Attachment");
  assert.equal(h.calls.length, 1);
  const reply = `The attachment lists the quarterly sales breakdown. ${"Sales details. ".repeat(200)}HIDDEN_TAIL`;
  primary.send(reply);
  assert.equal(await turn, "end_turn");
  const { body } = await waitFor(() => h.calls.find((call) => call.isTitle));
  assert.deepEqual(Object.keys(body).sort(), ["input", "instructions", "model", "store", "stream"]);
  assert.ok(body.instructions.startsWith(`${OPERATOR_MODE_INSTRUCTION}\n`));
  assert.doesNotMatch(JSON.stringify(body), /CLIENT_SYSTEM_MARKER|secret\.pdf|JVBERi|HIDDEN_TAIL/u);
  assert.deepEqual(body.input, [{ role: "user", content: reply.slice(0, 500).trimEnd() }]);
  h.calls.at(-1).send("Quarterly Sales Breakdown");
  assert.equal(await waitFor(() => h.updates[0]), "Quarterly Sales Breakdown");
});

test("title effort defaults to low and falls back to the lowest supported reasoning level", { timeout: 10_000 }, async (t) => {
  const h = await harness(t, (call) => {
    if (!call.isTitle) call.send("Main answer.");
    else if (call.body.model === "no-reasoning") call.send("Review Model Settings");
    else call.fail(503);
  }, {
    titleModel: ["supports-low", "supports-medium", "no-reasoning"],
    modelCatalog: {
      "supports-low": { supportedEfforts: ["high", "low"] },
      "supports-medium": { supportedEfforts: ["high", "medium"] },
      "no-reasoning": { reasoning: false },
    },
  });
  const session = await h.core.newSession(h.dir);
  await h.prompt(session, { text: "Review model settings" });
  assert.equal(await waitFor(() => h.updates[0]), "Review Model Settings");
  assert.deepEqual(h.calls.filter((call) => call.isTitle).map(({ body }) => [body.model, body.reasoning_effort]), [
    ["supports-low", "low"], ["supports-medium", "medium"], ["no-reasoning", undefined],
  ]);
});

test("manual, named branch, and closed sessions cancel or exclude automatic titles", { timeout: 10_000 }, async (t) => {
  const h = await harness(t, (call) => { if (!call.isTitle) call.send("Main answer."); });
  const session = await h.core.newSession(h.dir);
  await h.prompt(session, { text: "/undo" });
  assert.deepEqual(h.calls, []);
  assert.equal(session.title, undefined);
  await h.prompt(session, { text: "Name this manually later" });
  const pending = await waitFor(() => h.calls.find((call) => call.isTitle));
  h.core.markSessionTitleManual(session, "User's chosen title");
  await h.core.persistSessionAsync(session);
  await waitFor(() => pending.closed);
  await h.core.undoSession(session);
  assert.equal((await h.store.loadAsync(session.id)).title, "User's chosen title");
  assert.ok((await h.store.loadAsync(session.id)).titleManuallySet);
  assert.deepEqual(h.updates, []);

  const branch = await h.core.branchSessionAsync(await h.core.newSession(h.dir), "Named branch");
  const child = await h.core.newSession(h.dir, [], undefined, { subagentParentSessionId: branch.id });
  await h.prompt(branch, { text: "First prompt in branch" });
  await h.prompt(child, { text: "Delegate task to child" });
  assert.equal(h.calls.filter((call) => call.isTitle).length, 1);
  assert.equal((await h.store.loadAsync(branch.id)).title, "Named branch");
  assert.ok((await h.store.loadAsync(branch.id)).titleManuallySet);

  const closing = await h.core.newSession(h.dir);
  await h.prompt(closing, { text: "Cancel the pending title" });
  const cancelled = await waitFor(() => h.calls.filter((call) => call.isTitle)[1]);
  closing.deleted = true;
  h.core.cancelBackgroundWork(closing);
  await h.store.deleteAsync(closing.id);
  await waitFor(() => cancelled.closed);
  await assert.rejects(h.store.loadAsync(closing.id), { name: "SessionNotFoundError" });
});

test("title failure, hostile output, and timeout quietly leave the placeholder", { timeout: 10_000 }, async (t) => {
  const h = await harness(t, (call) => {
    if (!call.isTitle) call.send("Main answer.");
    else if (call.body.model === "unavailable") call.fail(503);
    else if (call.body.model === "empty") call.send("\"***  🥸🇭🇷 ....\"");
  }, { titleModel: ["unavailable", "empty", "hanging"], requestTimeoutMs: 1_000 });
  const session = await h.core.newSession(h.dir);
  assert.equal(await h.prompt(session, { text: "Keep the original placeholder" }), "end_turn");
  const hanging = await waitFor(() => h.calls.find((call) => call.body.model === "hanging"));
  await waitFor(() => hanging.closed);
  assert.deepEqual(h.updates, []);
  assert.equal((await h.store.loadAsync(session.id)).title, "Keep the original placeholder");
});

test("regenerating from a legacy transcript excludes inline attachment content", { timeout: 10_000 }, async (t) => {
  const h = await harness(t, (call) => call.send("Review the Report"));
  const session = await h.core.newSession(h.dir);
  session.transcript.push({
    role: "user", id: "legacy-user",
    text: "<t3_code_instructions>APP INSTRUCTIONS</t3_code_instructions>\n<user_request>Review the report</user_request>\n\n[Embedded resource: file:///private.txt]\nPRIVATE ATTACHMENT TEXT",
  }, { role: "assistant", id: "legacy-reply", text: "I reviewed the report." });
  assert.equal(await h.core.regenerateSessionTitle(session, h.host), "updated");
  assert.deepEqual(h.calls[0].body.messages[1], {
    role: "user", content: "User request:\nReview the report\n\nAssistant reply:\nI reviewed the report.",
  });
});

test("undo preserves a title generated while a later turn was already underway", { timeout: 10_000 }, async (t) => {
  const h = await harness(t, (call) => { if (!call.isTitle) call.send("Main answer."); });
  const session = await h.core.newSession(h.dir);
  await h.prompt(session, { text: "Review the report" });
  const pending = await waitFor(() => h.calls.find((call) => call.isTitle));
  await h.prompt(session, { text: "Follow up on the details" });
  pending.send("Review Quarterly Report");
  await waitFor(() => h.updates.length === 1);

  await h.core.undoSession(session);
  assert.equal((await h.store.loadAsync(session.id)).title, "Review Quarterly Report");
  await h.core.undoSession(session);
  assert.equal((await h.store.loadAsync(session.id)).title, undefined);
  await h.core.redoSession(session);
  assert.equal((await h.store.loadAsync(session.id)).title, "Review Quarterly Report");
});

test("cancelling the first turn aborts its pending automatic title", { timeout: 10_000 }, async (t) => {
  const h = await harness(t, () => {});
  const session = await h.core.newSession(h.dir);
  const controller = new AbortController();
  const turn = h.prompt(session, { text: "Keep the placeholder" }, controller.signal);
  const pending = await waitFor(() => h.calls.find((call) => call.isTitle));
  controller.abort();

  assert.equal(await turn, "cancelled");
  await waitFor(() => pending.closed);
  assert.deepEqual(h.updates, []);
  assert.equal((await h.store.loadAsync(session.id)).title, "Keep the placeholder");
});

test("terminal --no-title skips generation and /title renames, reports failures, or uses the latest exchange", { timeout: 15_000 }, async (t) => {
  let failTitle = false;
  const h = await harness(t, (call) => {
    if (!call.isTitle) call.send("Main answer.");
    else if (failTitle) call.fail(503);
    else call.send("Regenerated Navigation Title");
  });
  const env = cliEnvironment(h);
  const run = (...args) => execFileAsync(process.execPath, [cli, "run", "--cwd", h.dir, ...args], { env, timeout: 5_000 });
  await run("-no-title", "Fix the navigation title");
  const [initial] = await h.store.listAsync();
  assert.equal(initial.title, "Fix the navigation title");
  assert.equal(h.calls.filter((call) => call.isTitle).length, 0);
  assert.match((await run("--resume", initial.id, "/title User selected title")).stderr, /\[title\] User selected title/u);
  assert.ok((await h.store.loadAsync(initial.id)).titleManuallySet);
  await run("--resume", initial.id, "--no-title", "/title auto");
  assert.equal(h.calls.filter((call) => call.isTitle).length, 0);
  env.POCKET_HARNESS_AUTOMATIC_SESSION_TITLES = "0";
  await run("--resume", initial.id, "Focus on keyboard accessibility");
  failTitle = true;
  assert.match((await run("--resume", initial.id, "/title auto")).stderr, /\[title\] Could not generate a session title/u);
  assert.equal((await h.store.loadAsync(initial.id)).title, "User selected title");
  failTitle = false;
  assert.match((await run("--resume", initial.id, "/title")).stderr, /\[title\] Regenerated Navigation Title/u);
  const titleCalls = h.calls.filter((call) => call.isTitle);
  assert.equal(titleCalls.length, 2);
  for (const request of titleCalls) {
    assert.deepEqual(request.body.messages.map(({ role }) => role), ["system", "user"]);
    assert.equal(request.body.messages[1].content, "User request:\nFocus on keyboard accessibility\n\nAssistant reply:\nMain answer.");
  }
  const regenerated = await h.store.loadAsync(initial.id);
  assert.equal(regenerated.title, "Regenerated Navigation Title");
  assert.equal(regenerated.titleManuallySet, undefined);
  assert.equal(regenerated.transcript.filter((entry) => entry.role === "user").length, 2);
});

test("one-shot prints its main answer before waiting for a slow automatic title", { timeout: 10_000 }, async (t) => {
  const h = await harness(t, (call) => { if (!call.isTitle) call.send("Main answer finished."); });
  const cliRun = execFileAsync(process.execPath, [cli, "run", "--cwd", h.dir, "Title this by default"], {
    env: cliEnvironment(h), timeout: 8_000,
  });
  let output = "";
  cliRun.child.stdout.on("data", (chunk) => { output += chunk; });
  const title = await waitFor(() => output.includes("Main answer finished.") && h.calls.find((call) => call.isTitle));
  await delay(150);
  assert.equal(cliRun.child.exitCode, null);
  assert.equal(title.closed, false);
  assert.equal((await h.store.listAsync())[0].title, "Title this by default");
  title.send("A Delayed Session Title");
  assert.match((await cliRun).stderr, /\[title\] A Delayed Session Title/u);
  assert.equal((await h.store.listAsync())[0].title, "A Delayed Session Title");
});

test("title generation sends configured sessionIdHeaders, omits max_tokens, and rejects runaway overlong output", { timeout: 10_000 }, async (t) => {
  const h = await harness(t, (call) => {
    if (!call.isTitle) {
      call.send("Main answer.");
      return;
    }
    if (!call.headers["commandcode-session-id"]) {
      call.fail(400);
      return;
    }
    if (call.body.model === "runaway") {
      // Runaway output (> 512 chars) must be aborted and rejected so the next candidate runs.
      call.send(`Runaway Title\n${"extra ".repeat(120)}`);
      return;
    }
    call.send("Fix Title Header Bug");
  }, {
    titleModel: ["runaway", "good-titler"],
    sessionIdHeaders: ["CommandCode-Session-Id"],
    titleEffort: "low",
  });
  const session = await h.core.newSession(h.dir);
  assert.equal(await h.prompt(session, { text: "Fix the broken title request" }), "end_turn");
  assert.equal(await waitFor(() => h.updates[0]), "Fix Title Header Bug");
  const titleCalls = h.calls.filter((call) => call.isTitle);
  assert.deepEqual(titleCalls.map((call) => call.body.model), ["runaway", "good-titler"]);
  for (const titleCall of titleCalls) {
    assert.equal(titleCall.headers["commandcode-session-id"], session.id);
    assert.equal(titleCall.body.max_tokens, undefined);
  }
});
