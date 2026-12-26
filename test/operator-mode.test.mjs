import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { HarnessCore } from "../dist/agent.js";
import { loadConfig } from "../dist/config.js";
import { startConfigUiServer } from "../dist/configUi.js";
import {
  applyEfficientModeToPrompt,
  applyOperatorModeToPrompt,
  buildSystemPrompt,
  EFFICIENT_MODE_INSTRUCTION,
  OPERATOR_MODE_INSTRUCTION,
} from "../dist/prompt.js";
import { SessionStore } from "../dist/sessionStore.js";
import { Workspace } from "../dist/workspace.js";

function makeTempDir(prefix = "ph-operator-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeConfig(dataDir, overrides = {}) {
  return {
    baseUrl: "http://127.0.0.1:9999/v1",
    apiKey: "test-key",
    model: "test-model",
    apiStyle: "responses",
    requestRetries: 0,
    requestRetryDelayMs: 0,
    compactionModel: [],
    compactionModels: {},
    modelRoles: {},
    compactionEffort: "inherit",
    contextWindow: 128_000,
    autoCompact: false,
    precomputeCompaction: false,
    compactBuffer: undefined,
    archivedMessageLimit: 200,
    keepRecentTokens: undefined,
    summaryMaxTokens: undefined,
    maxTokens: undefined,
    temperature: undefined,
    requestTimeoutMs: 30_000,
    shellTimeoutMs: 30_000,
    webSearchUrl: "https://html.duckduckgo.com/html/?q={query}",
    dataDir,
    debug: false,
    sessionIdHeaders: [],
    extraHeaders: {},
    extraBody: {},
    apiKeyHeader: "Authorization",
    apiKeyPrefix: "Bearer ",
    includeStreamUsage: false,
    replayReasoningItems: true,
    ...overrides,
  };
}

function makeHost() {
  const texts = [];
  return {
    texts,
    async emit(event) {
      if (event.type === "message_delta") texts.push(event.text);
    },
    async requestPermission() {
      return { outcome: "approved" };
    },
  };
}

test("buildSystemPrompt places OPERATOR_MODE_INSTRUCTION 2nd after EFFICIENT_MODE_INSTRUCTION", () => {
  const tmp = makeTempDir();
  try {
    const workspace = new Workspace(tmp.dir);

    const normal = buildSystemPrompt(workspace);
    assert.ok(!normal.includes(OPERATOR_MODE_INSTRUCTION));

    const operatorOnly = buildSystemPrompt(workspace, undefined, { operatorMode: true });
    assert.equal(operatorOnly.split("\n")[0], OPERATOR_MODE_INSTRUCTION);
    assert.notEqual(operatorOnly.split("\n")[1], EFFICIENT_MODE_INSTRUCTION);

    const both = buildSystemPrompt(workspace, undefined, { efficientMode: true, operatorMode: true });
    const bothLines = both.split("\n");
    assert.equal(bothLines[0], EFFICIENT_MODE_INSTRUCTION);
    assert.equal(bothLines[1], OPERATOR_MODE_INSTRUCTION);
    assert.equal(bothLines.slice(2).join("\n"), normal);

    const overrideBoth = buildSystemPrompt(
      workspace,
      { mode: "override", text: "Custom client prompt." },
      { efficientMode: true, operatorMode: true },
    );
    const overrideLines = overrideBoth.split("\n");
    assert.equal(overrideLines[0], EFFICIENT_MODE_INSTRUCTION);
    assert.equal(overrideLines[1], OPERATOR_MODE_INSTRUCTION);
    assert.equal(overrideLines[2], "Custom client prompt.");
  } finally {
    tmp.cleanup();
  }
});

test("applyOperatorModeToPrompt preserves order across all toggle sequences and edge cases", () => {
  const base = "Base system prompt.";

  // Efficient on -> Operator on -> Efficient off -> Operator off
  const s1 = applyEfficientModeToPrompt(base, true, false);
  const s2 = applyOperatorModeToPrompt(s1.systemPrompt, true, false, s1.injected);
  assert.equal(s2.systemPrompt, `${EFFICIENT_MODE_INSTRUCTION}\n${OPERATOR_MODE_INSTRUCTION}\n${base}`);
  assert.equal(s2.injected, true);

  const s3 = applyEfficientModeToPrompt(s2.systemPrompt, false, s1.injected);
  assert.equal(s3.systemPrompt, `${OPERATOR_MODE_INSTRUCTION}\n${base}`);
  assert.equal(s3.injected, false);

  const s4 = applyOperatorModeToPrompt(s3.systemPrompt, false, s2.injected, s3.injected);
  assert.equal(s4.systemPrompt, base);
  assert.equal(s4.injected, false);

  // Operator on -> Efficient on -> Operator off -> Efficient off
  const t1 = applyOperatorModeToPrompt(base, true, false, false);
  assert.equal(t1.systemPrompt, `${OPERATOR_MODE_INSTRUCTION}\n${base}`);
  const t2 = applyEfficientModeToPrompt(t1.systemPrompt, true, false);
  assert.equal(t2.systemPrompt, `${EFFICIENT_MODE_INSTRUCTION}\n${OPERATOR_MODE_INSTRUCTION}\n${base}`);
  const t3 = applyOperatorModeToPrompt(t2.systemPrompt, false, t1.injected, t2.injected);
  assert.equal(t3.systemPrompt, `${EFFICIENT_MODE_INSTRUCTION}\n${base}`);
  const t4 = applyEfficientModeToPrompt(t3.systemPrompt, false, t2.injected);
  assert.equal(t4.systemPrompt, base);

  // Empty prompt round-trip with and without leading efficient instruction
  const emptyAdd = applyOperatorModeToPrompt("", true, false, false);
  assert.equal(emptyAdd.systemPrompt, `${OPERATOR_MODE_INSTRUCTION}\n`);
  assert.equal(applyOperatorModeToPrompt(emptyAdd.systemPrompt, false, true, false).systemPrompt, "");

  const onlyEffAdd = applyOperatorModeToPrompt(EFFICIENT_MODE_INSTRUCTION, true, false, true);
  assert.equal(onlyEffAdd.systemPrompt, `${EFFICIENT_MODE_INSTRUCTION}\n${OPERATOR_MODE_INSTRUCTION}`);
  assert.equal(
    applyOperatorModeToPrompt(onlyEffAdd.systemPrompt, false, true, true).systemPrompt,
    EFFICIENT_MODE_INSTRUCTION,
  );

  // Never strips client-owned operator instruction when currentlyInjected is false
  const clientOwned = `${OPERATOR_MODE_INSTRUCTION}\nClient rules.`;
  assert.deepEqual(applyOperatorModeToPrompt(clientOwned, false, false, false), {
    systemPrompt: clientOwned,
    injected: false,
  });
});

test("/operator-mode toggles, sets on/off/status, keeps order with /efficient-mode, and persists", async () => {
  const tmp = makeTempDir();
  const dataDir = path.join(tmp.dir, "data");
  const cwd = path.join(tmp.dir, "repo");
  fs.mkdirSync(cwd, { recursive: true });
  try {
    const store = new SessionStore(dataDir);
    const core = new HarnessCore(makeConfig(dataDir), store);
    const session = await core.newSession(cwd);
    const host = makeHost();
    const signal = new AbortController().signal;

    assert.equal(session.operatorMode, undefined);
    assert.ok(!session.systemPrompt.includes(OPERATOR_MODE_INSTRUCTION));

    // Status on inherited session
    await core.prompt(session, { text: "/operator-mode status" }, host, signal);
    assert.equal(host.texts.at(-1), "Operator mode is currently disabled.");
    assert.equal((await store.loadAsync(session.id)).operatorMode, undefined);

    // Resumed session without explicit override inherits changed global config
    const coreGlobalOn = new HarnessCore(makeConfig(dataDir, { operatorMode: true }), store);
    const inheritedReloaded = await coreGlobalOn.loadSessionAsync(session.id);
    assert.equal(inheritedReloaded.operatorMode, undefined);
    assert.equal(inheritedReloaded.systemPrompt.split("\n")[0], OPERATOR_MODE_INSTRUCTION);

    // Turn on efficient mode first, then toggle operator mode -> operator goes 2nd
    await core.prompt(session, { text: "/efficient-mode on" }, host, signal);
    const stop1 = await core.prompt(session, { text: "/operator-mode" }, host, signal);
    assert.equal(stop1, "end_turn");
    assert.equal(session.operatorMode, true);
    assert.equal(session.systemPrompt.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);
    assert.equal(session.systemPrompt.split("\n")[1], OPERATOR_MODE_INSTRUCTION);
    assert.equal(host.texts.at(-1), "Operator mode enabled.");

    // setSessionFullAccess rebuild on empty messages preserves both prefixes in order
    core.setSessionFullAccess(session, true);
    assert.equal(session.systemPrompt.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);
    assert.equal(session.systemPrompt.split("\n")[1], OPERATOR_MODE_INSTRUCTION);

    // Persists across reload and fork
    const reloaded = await core.loadSessionAsync(session.id);
    assert.equal(reloaded.operatorMode, true);
    assert.equal(reloaded.systemPrompt.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);
    assert.equal(reloaded.systemPrompt.split("\n")[1], OPERATOR_MODE_INSTRUCTION);

    const forked = await core.forkSession(session);
    assert.equal(forked.operatorMode, true);
    assert.equal(forked.systemPrompt.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);
    assert.equal(forked.systemPrompt.split("\n")[1], OPERATOR_MODE_INSTRUCTION);

    // Child subagent propagates operatorMode and preserves suffix
    const child = await core.newSession(cwd, [], undefined, {
      subagentParentSessionId: session.id,
      efficientMode: true,
      operatorMode: true,
    });
    const suffix = "\n\nSkills enabled for this session (not yet loaded — load with the skill tool when needed for your task): demo-skill";
    child.systemPrompt += suffix;
    session.activeSubagents = new Set([child]);
    core.setSessionOperatorMode(session, false);
    assert.equal(child.operatorMode, false);
    assert.equal(child.systemPrompt.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);
    assert.notEqual(child.systemPrompt.split("\n")[1], OPERATOR_MODE_INSTRUCTION);
    assert.ok(child.systemPrompt.endsWith(suffix));
    core.setSessionOperatorMode(session, true);
    assert.equal(child.systemPrompt.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);
    assert.equal(child.systemPrompt.split("\n")[1], OPERATOR_MODE_INSTRUCTION);
    assert.ok(child.systemPrompt.endsWith(suffix));
    session.activeSubagents.clear();

    // Status
    await core.prompt(session, { text: "/operator-mode status" }, host, signal);
    assert.equal(host.texts.at(-1), "Operator mode is currently enabled.");

    // Explicit off overrides global true on reload
    await core.prompt(session, { text: "/operator-mode off" }, host, signal);
    assert.equal(session.operatorMode, false);
    assert.ok(!session.systemPrompt.includes(OPERATOR_MODE_INSTRUCTION));
    assert.equal(host.texts.at(-1), "Operator mode disabled.");
    const overriddenReloaded = await coreGlobalOn.loadSessionAsync(session.id);
    assert.equal(overriddenReloaded.operatorMode, false);
    assert.ok(!overriddenReloaded.systemPrompt.includes(OPERATOR_MODE_INSTRUCTION));

    // Invalid arg
    await core.prompt(session, { text: "/operator-mode maybe" }, host, signal);
    assert.equal(host.texts.at(-1), "Usage: /operator-mode [on|off|status]");
    assert.equal(session.operatorMode, false);

    // Client override prompt that already starts with OPERATOR_MODE_INSTRUCTION is not stripped on /operator-mode off
    const clientPrompt = `${OPERATOR_MODE_INSTRUCTION}\nClient custom rules.`;
    const customSession = await core.newSession(cwd, [], { mode: "override", text: clientPrompt });
    assert.equal(customSession.systemPrompt.split("\n")[0], OPERATOR_MODE_INSTRUCTION);
    await core.prompt(customSession, { text: "/operator-mode off" }, host, signal);
    assert.equal(customSession.systemPrompt.split("\n")[0], OPERATOR_MODE_INSTRUCTION);
    assert.equal(customSession.systemPrompt.split("\n")[1], "Client custom rules.");

    // Wrapped legacy T3 request recognizes /operator-mode
    const wrappedSession = await core.newSession(cwd);
    const wrappedRequestText =
      "<t3_code_instructions>instructions</t3_code_instructions>\n<user_request>/operator-mode on</user_request>";
    await core.prompt(
      wrappedSession,
      {
        text: `App context\n\n${wrappedRequestText}\n\n<runtime_info>info</runtime_info>`,
        wrappedRequestText,
      },
      host,
      signal,
    );
    assert.equal(wrappedSession.operatorMode, true);
    assert.equal(wrappedSession.systemPrompt.split("\n")[0], OPERATOR_MODE_INSTRUCTION);
    assert.equal(host.texts.at(-1), "Operator mode enabled.");
  } finally {
    tmp.cleanup();
  }
});

test("toggling /operator-mode updates wire instructions on Responses API with /efficient-mode", async () => {
  const tmp = makeTempDir();
  const dataDir = path.join(tmp.dir, "data");
  const cwd = path.join(tmp.dir, "repo");
  fs.mkdirSync(cwd, { recursive: true });
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok" })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: "response.completed", response: { id: `resp_${requests.length}`, output: [] } })}\n\n`);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const store = new SessionStore(dataDir);
    const core = new HarnessCore(
      makeConfig(dataDir, { baseUrl: `http://127.0.0.1:${port}/v1`, apiStyle: "responses" }),
      store,
    );
    const session = await core.newSession(cwd);
    const host = makeHost();
    const signal = new AbortController().signal;

    await core.prompt(session, { text: "First turn" }, host, signal);
    assert.ok(!requests[0].instructions.includes(OPERATOR_MODE_INSTRUCTION));

    await core.prompt(session, { text: "/operator-mode on" }, host, signal);
    await core.prompt(session, { text: "/efficient-mode on" }, host, signal);
    await core.prompt(session, { text: "Second turn" }, host, signal);
    assert.equal(requests[1].instructions.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);
    assert.equal(requests[1].instructions.split("\n")[1], OPERATOR_MODE_INSTRUCTION);

    await core.prompt(session, { text: "/operator-mode off" }, host, signal);
    await core.prompt(session, { text: "Third turn" }, host, signal);
    assert.equal(requests[2].instructions.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);
    assert.notEqual(requests[2].instructions.split("\n")[1], OPERATOR_MODE_INSTRUCTION);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    tmp.cleanup();
  }
});

test("config.operatorMode defaults false, loads from env, and appears under Efficient Mode in Config UI", async () => {
  const tmp = makeTempDir();
  const projectDir = path.join(tmp.dir, "project");
  const userDir = path.join(tmp.dir, "user");
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(userDir, { recursive: true });

  const prevEnv = process.env.POCKET_HARNESS_OPERATOR_MODE;
  delete process.env.POCKET_HARNESS_OPERATOR_MODE;
  try {
    const defaultLoaded = loadConfig({ noConfig: true });
    assert.equal(defaultLoaded.config.operatorMode, false);

    process.env.POCKET_HARNESS_OPERATOR_MODE = "true";
    const envLoaded = loadConfig({ noConfig: true });
    assert.equal(envLoaded.config.operatorMode, true);
  } finally {
    if (prevEnv === undefined) delete process.env.POCKET_HARNESS_OPERATOR_MODE;
    else process.env.POCKET_HARNESS_OPERATOR_MODE = prevEnv;
  }

  const server = await startConfigUiServer({
    projectDir,
    userDir,
    env: {},
  });

  try {
    const htmlRes = await fetch(server.url);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    const efficientIndex = html.indexOf("Efficient Mode");
    const operatorIndex = html.indexOf("Operator Mode");
    assert.ok(efficientIndex > 0, "Expected Efficient Mode label in Config UI");
    assert.ok(operatorIndex > efficientIndex, "Expected Operator Mode right under Efficient Mode in Config UI");

    const scriptMatch = /<script>([\s\S]*?)<\/script>/u.exec(html);
    assert.ok(scriptMatch, "Expected inline script block");
    assert.doesNotThrow(() => new Function(scriptMatch[1]));

    const saveRes = await fetch(`${server.url}api/config`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Pocket-Harness-Token": server.token,
      },
      body: JSON.stringify({
        scope: "personal",
        values: { operatorMode: true },
      }),
    });
    assert.equal(saveRes.status, 200);
    const savedBody = await saveRes.json();
    assert.equal(savedBody.effective.operatorMode, true);

    const savedFile = JSON.parse(fs.readFileSync(path.join(userDir, "config.json"), "utf8"));
    assert.equal(savedFile.operatorMode, true);

    const store = new SessionStore(path.join(tmp.dir, "data"));
    const core = new HarnessCore(
      makeConfig(path.join(tmp.dir, "data"), { efficientMode: true, operatorMode: true }),
      store,
    );
    const session = await core.newSession(projectDir);
    assert.equal(session.operatorMode, undefined);
    assert.equal(session.systemPrompt.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);
    assert.equal(session.systemPrompt.split("\n")[1], OPERATOR_MODE_INSTRUCTION);
  } finally {
    await server.close();
    tmp.cleanup();
  }
});
