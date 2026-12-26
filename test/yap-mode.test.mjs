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
  applyYapModeToPrompt,
  buildSystemPrompt,
  EFFICIENT_MODE_INSTRUCTION,
  OPERATOR_MODE_INSTRUCTION,
  YAP_MODE_INSTRUCTION,
} from "../dist/prompt.js";
import { SessionStore } from "../dist/sessionStore.js";
import { Workspace } from "../dist/workspace.js";

function makeTempDir(prefix = "ph-yap-") {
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

test("buildSystemPrompt places YAP_MODE_INSTRUCTION 3rd after EFFICIENT_MODE_INSTRUCTION and OPERATOR_MODE_INSTRUCTION", () => {
  const tmp = makeTempDir();
  try {
    const workspace = new Workspace(tmp.dir);

    const normal = buildSystemPrompt(workspace);
    assert.ok(!normal.includes(YAP_MODE_INSTRUCTION));

    const yapOnly = buildSystemPrompt(workspace, undefined, { yapMode: true });
    assert.equal(yapOnly.split("\n")[0], YAP_MODE_INSTRUCTION);
    assert.equal(yapOnly.split("\n").slice(1).join("\n"), normal);

    const effAndYap = buildSystemPrompt(workspace, undefined, { efficientMode: true, yapMode: true });
    assert.equal(effAndYap.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);
    assert.equal(effAndYap.split("\n")[1], YAP_MODE_INSTRUCTION);

    const opAndYap = buildSystemPrompt(workspace, undefined, { operatorMode: true, yapMode: true });
    assert.equal(opAndYap.split("\n")[0], OPERATOR_MODE_INSTRUCTION);
    assert.equal(opAndYap.split("\n")[1], YAP_MODE_INSTRUCTION);

    const allThree = buildSystemPrompt(workspace, undefined, {
      efficientMode: true,
      operatorMode: true,
      yapMode: true,
    });
    const allLines = allThree.split("\n");
    assert.equal(allLines[0], EFFICIENT_MODE_INSTRUCTION);
    assert.equal(allLines[1], OPERATOR_MODE_INSTRUCTION);
    assert.equal(allLines[2], YAP_MODE_INSTRUCTION);
    assert.equal(allLines.slice(3).join("\n"), normal);

    const overrideAll = buildSystemPrompt(
      workspace,
      { mode: "override", text: "Custom client prompt." },
      { efficientMode: true, operatorMode: true, yapMode: true },
    );
    const overrideLines = overrideAll.split("\n");
    assert.equal(overrideLines[0], EFFICIENT_MODE_INSTRUCTION);
    assert.equal(overrideLines[1], OPERATOR_MODE_INSTRUCTION);
    assert.equal(overrideLines[2], YAP_MODE_INSTRUCTION);
    assert.equal(overrideLines[3], "Custom client prompt.");
  } finally {
    tmp.cleanup();
  }
});

test("applyYapModeToPrompt preserves order across all toggle sequences and edge cases", () => {
  const base = "Base system prompt.";

  // Efficient on -> Operator on -> Yap on -> Operator off -> Efficient off -> Yap off
  const s1 = applyEfficientModeToPrompt(base, true, false);
  const s2 = applyOperatorModeToPrompt(s1.systemPrompt, true, false, s1.injected);
  const s3 = applyYapModeToPrompt(s2.systemPrompt, true, false, s1.injected, s2.injected);
  assert.equal(
    s3.systemPrompt,
    `${EFFICIENT_MODE_INSTRUCTION}\n${OPERATOR_MODE_INSTRUCTION}\n${YAP_MODE_INSTRUCTION}\n${base}`,
  );
  assert.equal(s3.injected, true);

  const s4 = applyOperatorModeToPrompt(s3.systemPrompt, false, s2.injected, s1.injected);
  assert.equal(s4.systemPrompt, `${EFFICIENT_MODE_INSTRUCTION}\n${YAP_MODE_INSTRUCTION}\n${base}`);

  const s5 = applyEfficientModeToPrompt(s4.systemPrompt, false, s1.injected);
  assert.equal(s5.systemPrompt, `${YAP_MODE_INSTRUCTION}\n${base}`);

  const s6 = applyYapModeToPrompt(s5.systemPrompt, false, s3.injected, s5.injected, s4.injected);
  assert.equal(s6.systemPrompt, base);
  assert.equal(s6.injected, false);

  // Yap on -> Operator on -> Efficient on -> Yap off -> Operator off -> Efficient off
  const t1 = applyYapModeToPrompt(base, true, false, false, false);
  assert.equal(t1.systemPrompt, `${YAP_MODE_INSTRUCTION}\n${base}`);
  const t2 = applyOperatorModeToPrompt(t1.systemPrompt, true, false, false);
  assert.equal(t2.systemPrompt, `${OPERATOR_MODE_INSTRUCTION}\n${YAP_MODE_INSTRUCTION}\n${base}`);
  const t3 = applyEfficientModeToPrompt(t2.systemPrompt, true, false);
  assert.equal(
    t3.systemPrompt,
    `${EFFICIENT_MODE_INSTRUCTION}\n${OPERATOR_MODE_INSTRUCTION}\n${YAP_MODE_INSTRUCTION}\n${base}`,
  );
  const t4 = applyYapModeToPrompt(t3.systemPrompt, false, t1.injected, t3.injected, t2.injected);
  assert.equal(t4.systemPrompt, `${EFFICIENT_MODE_INSTRUCTION}\n${OPERATOR_MODE_INSTRUCTION}\n${base}`);
  const t5 = applyOperatorModeToPrompt(t4.systemPrompt, false, t2.injected, t3.injected);
  assert.equal(t5.systemPrompt, `${EFFICIENT_MODE_INSTRUCTION}\n${base}`);
  const t6 = applyEfficientModeToPrompt(t5.systemPrompt, false, t3.injected);
  assert.equal(t6.systemPrompt, base);

  // Empty prompt round-trip with and without leading instructions
  const emptyAdd = applyYapModeToPrompt("", true, false, false, false);
  assert.equal(emptyAdd.systemPrompt, YAP_MODE_INSTRUCTION);
  assert.equal(applyYapModeToPrompt(emptyAdd.systemPrompt, false, true, false, false).systemPrompt, "");

  const effOpOnly = `${EFFICIENT_MODE_INSTRUCTION}\n${OPERATOR_MODE_INSTRUCTION}`;
  const effOpYap = applyYapModeToPrompt(effOpOnly, true, false, true, true);
  assert.equal(
    effOpYap.systemPrompt,
    `${EFFICIENT_MODE_INSTRUCTION}\n${OPERATOR_MODE_INSTRUCTION}\n${YAP_MODE_INSTRUCTION}`,
  );
  assert.equal(applyYapModeToPrompt(effOpYap.systemPrompt, false, true, true, true).systemPrompt, effOpOnly);

  // Never strips client-owned yap instruction when currentlyInjected is false
  const clientOwned = `${YAP_MODE_INSTRUCTION}\nClient rules.`;
  assert.deepEqual(applyYapModeToPrompt(clientOwned, false, false, false, false), {
    systemPrompt: clientOwned,
    injected: false,
  });
});

test("/yap-mode toggles, sets on/off/status, keeps 3rd order with /efficient-mode and /operator-mode, and persists", async () => {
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

    assert.equal(session.yapMode, undefined);
    assert.ok(!session.systemPrompt.includes(YAP_MODE_INSTRUCTION));

    // Status on inherited session
    await core.prompt(session, { text: "/yap-mode status" }, host, signal);
    assert.equal(host.texts.at(-1), "Yap mode is currently disabled.");
    assert.equal((await store.loadAsync(session.id)).yapMode, undefined);

    // Resumed session without explicit override inherits changed global config
    const coreGlobalOn = new HarnessCore(makeConfig(dataDir, { yapMode: true }), store);
    const inheritedReloaded = await coreGlobalOn.loadSessionAsync(session.id);
    assert.equal(inheritedReloaded.yapMode, undefined);
    assert.equal(inheritedReloaded.systemPrompt.split("\n")[0], YAP_MODE_INSTRUCTION);

    // Turn on efficient + operator first, then toggle yap -> yap goes 3rd
    await core.prompt(session, { text: "/efficient-mode on" }, host, signal);
    await core.prompt(session, { text: "/operator-mode on" }, host, signal);
    const stop1 = await core.prompt(session, { text: "/yap-mode" }, host, signal);
    assert.equal(stop1, "end_turn");
    assert.equal(session.yapMode, true);
    assert.equal(session.systemPrompt.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);
    assert.equal(session.systemPrompt.split("\n")[1], OPERATOR_MODE_INSTRUCTION);
    assert.equal(session.systemPrompt.split("\n")[2], YAP_MODE_INSTRUCTION);
    assert.equal(host.texts.at(-1), "Yap mode enabled.");

    // setSessionFullAccess rebuild on empty messages preserves all three prefixes in order
    core.setSessionFullAccess(session, true);
    assert.equal(session.systemPrompt.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);
    assert.equal(session.systemPrompt.split("\n")[1], OPERATOR_MODE_INSTRUCTION);
    assert.equal(session.systemPrompt.split("\n")[2], YAP_MODE_INSTRUCTION);

    // Persists across reload and fork
    const reloaded = await core.loadSessionAsync(session.id);
    assert.equal(reloaded.yapMode, true);
    assert.equal(reloaded.systemPrompt.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);
    assert.equal(reloaded.systemPrompt.split("\n")[1], OPERATOR_MODE_INSTRUCTION);
    assert.equal(reloaded.systemPrompt.split("\n")[2], YAP_MODE_INSTRUCTION);

    const forked = await core.forkSession(session);
    assert.equal(forked.yapMode, true);
    assert.equal(forked.systemPrompt.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);
    assert.equal(forked.systemPrompt.split("\n")[1], OPERATOR_MODE_INSTRUCTION);
    assert.equal(forked.systemPrompt.split("\n")[2], YAP_MODE_INSTRUCTION);

    // Child subagent propagates yapMode and preserves suffix
    const child = await core.newSession(cwd, [], undefined, {
      subagentParentSessionId: session.id,
      efficientMode: true,
      operatorMode: true,
      yapMode: true,
    });
    const suffix = "\n\nSkills enabled for this session (not yet loaded — load with the skill tool when needed for your task): demo-skill";
    child.systemPrompt += suffix;
    session.activeSubagents = new Set([child]);
    core.setSessionYapMode(session, false);
    assert.equal(child.yapMode, false);
    assert.equal(child.systemPrompt.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);
    assert.equal(child.systemPrompt.split("\n")[1], OPERATOR_MODE_INSTRUCTION);
    assert.notEqual(child.systemPrompt.split("\n")[2], YAP_MODE_INSTRUCTION);
    assert.ok(child.systemPrompt.endsWith(suffix));
    core.setSessionYapMode(session, true);
    assert.equal(child.systemPrompt.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);
    assert.equal(child.systemPrompt.split("\n")[1], OPERATOR_MODE_INSTRUCTION);
    assert.equal(child.systemPrompt.split("\n")[2], YAP_MODE_INSTRUCTION);
    assert.ok(child.systemPrompt.endsWith(suffix));
    session.activeSubagents.clear();

    // Status
    await core.prompt(session, { text: "/yap-mode status" }, host, signal);
    assert.equal(host.texts.at(-1), "Yap mode is currently enabled.");

    // Explicit off overrides global true on reload
    await core.prompt(session, { text: "/yap-mode off" }, host, signal);
    assert.equal(session.yapMode, false);
    assert.ok(!session.systemPrompt.includes(YAP_MODE_INSTRUCTION));
    assert.equal(host.texts.at(-1), "Yap mode disabled.");
    const overriddenReloaded = await coreGlobalOn.loadSessionAsync(session.id);
    assert.equal(overriddenReloaded.yapMode, false);
    assert.ok(!overriddenReloaded.systemPrompt.includes(YAP_MODE_INSTRUCTION));

    // Invalid arg
    await core.prompt(session, { text: "/yap-mode maybe" }, host, signal);
    assert.equal(host.texts.at(-1), "Usage: /yap-mode [on|off|status]");
    assert.equal(session.yapMode, false);

    // Client override prompt that already starts with YAP_MODE_INSTRUCTION is not stripped on /yap-mode off
    const clientPrompt = `${YAP_MODE_INSTRUCTION}\nClient custom rules.`;
    const customSession = await core.newSession(cwd, [], { mode: "override", text: clientPrompt });
    assert.equal(customSession.systemPrompt.split("\n")[0], YAP_MODE_INSTRUCTION);
    await core.prompt(customSession, { text: "/yap-mode off" }, host, signal);
    assert.equal(customSession.systemPrompt.split("\n")[0], YAP_MODE_INSTRUCTION);
    assert.equal(customSession.systemPrompt.split("\n")[1], "Client custom rules.");

    // Wrapped legacy T3 request recognizes /yap-mode
    const wrappedSession = await core.newSession(cwd);
    const wrappedRequestText =
      "<t3_code_instructions>instructions</t3_code_instructions>\n<user_request>/yap-mode on</user_request>";
    await core.prompt(
      wrappedSession,
      {
        text: `App context\n\n${wrappedRequestText}\n\n<runtime_info>info</runtime_info>`,
        wrappedRequestText,
      },
      host,
      signal,
    );
    assert.equal(wrappedSession.yapMode, true);
    assert.equal(wrappedSession.systemPrompt.split("\n")[0], YAP_MODE_INSTRUCTION);
    assert.equal(host.texts.at(-1), "Yap mode enabled.");
  } finally {
    tmp.cleanup();
  }
});

test("toggling /yap-mode updates wire instructions on Responses API with /efficient-mode and /operator-mode", async () => {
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
    assert.ok(!requests[0].instructions.includes(YAP_MODE_INSTRUCTION));

    await core.prompt(session, { text: "/yap-mode on" }, host, signal);
    await core.prompt(session, { text: "/operator-mode on" }, host, signal);
    await core.prompt(session, { text: "/efficient-mode on" }, host, signal);
    await core.prompt(session, { text: "Second turn" }, host, signal);
    assert.equal(requests[1].instructions.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);
    assert.equal(requests[1].instructions.split("\n")[1], OPERATOR_MODE_INSTRUCTION);
    assert.equal(requests[1].instructions.split("\n")[2], YAP_MODE_INSTRUCTION);

    await core.prompt(session, { text: "/yap-mode off" }, host, signal);
    await core.prompt(session, { text: "Third turn" }, host, signal);
    assert.equal(requests[2].instructions.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);
    assert.equal(requests[2].instructions.split("\n")[1], OPERATOR_MODE_INSTRUCTION);
    assert.notEqual(requests[2].instructions.split("\n")[2], YAP_MODE_INSTRUCTION);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    tmp.cleanup();
  }
});

test("config.yapMode defaults false, loads from env, and appears 3rd under Operator Mode in Config UI", async () => {
  const tmp = makeTempDir();
  const projectDir = path.join(tmp.dir, "project");
  const userDir = path.join(tmp.dir, "user");
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(userDir, { recursive: true });

  const prevEnv = process.env.POCKET_HARNESS_YAP_MODE;
  delete process.env.POCKET_HARNESS_YAP_MODE;
  try {
    const defaultLoaded = loadConfig({ noConfig: true });
    assert.equal(defaultLoaded.config.yapMode, false);

    process.env.POCKET_HARNESS_YAP_MODE = "true";
    const envLoaded = loadConfig({ noConfig: true });
    assert.equal(envLoaded.config.yapMode, true);
  } finally {
    if (prevEnv === undefined) delete process.env.POCKET_HARNESS_YAP_MODE;
    else process.env.POCKET_HARNESS_YAP_MODE = prevEnv;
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
    const yapIndex = html.indexOf("Yap Mode");
    assert.ok(efficientIndex > 0, "Expected Efficient Mode label in Config UI");
    assert.ok(operatorIndex > efficientIndex, "Expected Operator Mode after Efficient Mode in Config UI");
    assert.ok(yapIndex > operatorIndex, "Expected Yap Mode 3rd after Operator Mode in Config UI");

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
        values: { yapMode: true },
      }),
    });
    assert.equal(saveRes.status, 200);
    const savedBody = await saveRes.json();
    assert.equal(savedBody.effective.yapMode, true);

    const savedFile = JSON.parse(fs.readFileSync(path.join(userDir, "config.json"), "utf8"));
    assert.equal(savedFile.yapMode, true);

    const store = new SessionStore(path.join(tmp.dir, "data"));
    const core = new HarnessCore(
      makeConfig(path.join(tmp.dir, "data"), { efficientMode: true, operatorMode: true, yapMode: true }),
      store,
    );
    const session = await core.newSession(projectDir);
    assert.equal(session.yapMode, undefined);
    assert.equal(session.systemPrompt.split("\n")[0], EFFICIENT_MODE_INSTRUCTION);
    assert.equal(session.systemPrompt.split("\n")[1], OPERATOR_MODE_INSTRUCTION);
    assert.equal(session.systemPrompt.split("\n")[2], YAP_MODE_INSTRUCTION);
  } finally {
    await server.close();
    tmp.cleanup();
  }
});
