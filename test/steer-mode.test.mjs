import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { createAcpApp } from "../dist/acp.js";
import { HarnessCore } from "../dist/agent.js";
import { CliHost } from "../dist/cliHost.js";
import { loadConfig } from "../dist/config.js";
import { startConfigUiServer } from "../dist/configUi.js";
import { SessionStore } from "../dist/sessionStore.js";
import * as readline from "node:readline/promises";
import { PassThrough } from "node:stream";

function makeTempDir(prefix = "ph-steer-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeConfig(dataDir, baseUrl, overrides = {}) {
  return {
    baseUrl,
    apiKey: "test-key",
    model: "test-model",
    apiStyle: "chat",
    requestRetries: 0,
    requestRetryDelayMs: 0,
    compactionModel: [],
    compactionModels: {},
    modelRoles: {},
    compactionEffort: "inherit",
    automaticSessionTitles: false,
    titleModel: [],
    titleEffort: "low",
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
    gitBackups: false,
    recycleBinEnabled: false,
    steerMode: true,
    steerRewindStep: false,
    debug: false,
    sessionsLog: false,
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
  const thoughts = [];
  return {
    texts,
    thoughts,
    async emit(event) {
      if (event.type === "message_delta") texts.push(event.text);
      if (event.type === "thought_delta") thoughts.push(event.text);
    },
    async requestPermission() {
      return { outcome: "approved" };
    },
  };
}

function sseChunk(delta, finishReason = null) {
  return `data: ${JSON.stringify({
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;
}

async function startMockServer(handler) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    let body = {};
    try {
      body = bodyText.length > 0 ? JSON.parse(bodyText) : {};
    } catch {
      // Ignore malformed body in mock.
    }
    await handler(req, res, body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  return {
    baseUrl,
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("steerMode defaults to true and steerRewindStep defaults to false, with UI persistence", async () => {
  const prevEnv = { ...process.env };
  const tmp = makeTempDir("ph-steer-cfg-");
  try {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("POCKET_HARNESS_")) delete process.env[key];
    }
    const defaults = loadConfig({ noConfig: true });
    assert.equal(defaults.config.steerMode, true);
    assert.equal(defaults.config.steerRewindStep, false);

    process.env.POCKET_HARNESS_STEER_MODE = "false";
    process.env.POCKET_HARNESS_STEER_REWIND_STEP = "true";
    const overridden = loadConfig({ noConfig: true });
    assert.equal(overridden.config.steerMode, false);
    assert.equal(overridden.config.steerRewindStep, true);

    for (const key of Object.keys(process.env)) {
      if (key.startsWith("POCKET_HARNESS_")) delete process.env[key];
    }
    const server = await startConfigUiServer({
      port: 0,
      open: false,
      projectDir: tmp.dir,
      userDir: tmp.dir,
      env: {},
    });
    try {
      const configEndpoint = new URL("/api/config", server.url);
      const stateRes = await fetch(configEndpoint, {
        headers: { "x-pocket-harness-token": server.token },
      });
      assert.equal(stateRes.status, 200);
      const state = await stateRes.json();
      assert.equal(state.sources.steerMode.source, "default");
      assert.equal(state.sources.steerRewindStep.source, "default");
      const saveRes = await fetch(configEndpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-pocket-harness-token": server.token,
        },
        body: JSON.stringify({
          scope: "personal",
          revision: state.scopes.personal.revision,
          values: { steerMode: true, steerRewindStep: true },
        }),
      });
      assert.equal(saveRes.status, 200);
      const saved = JSON.parse(fs.readFileSync(path.join(tmp.dir, "config.json"), "utf8"));
      assert.equal(saved.steerMode, true);
      assert.equal(saved.steerRewindStep, true);
    } finally {
      await server.close();
    }
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in prevEnv)) delete process.env[key];
    }
    Object.assign(process.env, prevEnv);
    tmp.cleanup();
  }
});

test("gentle steer folds a mid-turn steer into the next step without cancelling the current reply", async () => {
  const tmp = makeTempDir("ph-steer-gentle-");
  const requests = [];
  let releaseFirstReply;
  const firstReplyChunkSent = new Promise((resolve) => {
    releaseFirstReply = resolve;
  });
  let continueFirstReply;
  const waitForSteer = new Promise((resolve) => {
    continueFirstReply = resolve;
  });

  const mock = await startMockServer(async (req, res, body) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "test-model" }] }));
      return;
    }
    requests.push(body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (requests.length === 1) {
      res.write(sseChunk({ content: "First part. " }));
      releaseFirstReply();
      await waitForSteer;
      res.write(sseChunk({ content: "Finished first step." }));
      res.write(sseChunk({}, "stop"));
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.write(sseChunk({ content: "Handled your steer!" }));
    res.write(sseChunk({}, "stop"));
    res.write("data: [DONE]\n\n");
    res.end();
  });

  try {
    const cfg = makeConfig(tmp.dir, mock.baseUrl, { steerMode: true, steerRewindStep: false });
    const core = new HarnessCore(cfg, new SessionStore(tmp.dir));
    const session = await core.newSession(tmp.dir);
    const host = makeHost();
    const controller = new AbortController();

    const turnPromise = core.prompt(session, { text: "Initial task" }, host, controller.signal);
    await firstReplyChunkSent;

    const steerResult = core.steerSession(session, { text: "Now pivot to B" });
    assert.deepEqual(steerResult, { accepted: true, rewinding: false });
    continueFirstReply();

    const stopReason = await turnPromise;
    assert.equal(stopReason, "end_turn");
    assert.equal(requests.length, 2);

    const secondMsgs = requests[1].messages.filter((m) => m.role !== "system");
    assert.deepEqual(
      secondMsgs.map((m) => ({ role: m.role, content: m.content })),
      [
        { role: "user", content: "Initial task" },
        { role: "assistant", content: "First part. Finished first step." },
        { role: "user", content: "Now pivot to B" },
      ],
    );
    assert.ok(host.texts.join("").includes("Handled your steer!"));
  } finally {
    await mock.close();
    tmp.cleanup();
  }
});

test("steerRewindStep aborts in-flight thinking/reply, rewinds before the step, and preserves back-to-back steers", async () => {
  const tmp = makeTempDir("ph-steer-rewind-");
  const requests = [];
  let signalFirstStreamStarted;
  const firstStreamStarted = new Promise((resolve) => {
    signalFirstStreamStarted = resolve;
  });

  const mock = await startMockServer(async (req, res, body) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "test-model" }] }));
      return;
    }
    requests.push(body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (requests.length === 1) {
      res.write(sseChunk({ reasoning_content: "Thinking down the wrong path..." }));
      res.write(sseChunk({ content: "Wrong partial answer..." }));
      signalFirstStreamStarted();
      await new Promise((resolve) => {
        req.on("close", resolve);
      });
      return;
    }
    res.write(sseChunk({ content: "Fresh answer after rewind." }));
    res.write(sseChunk({}, "stop"));
    res.write("data: [DONE]\n\n");
    res.end();
  });

  try {
    const cfg = makeConfig(tmp.dir, mock.baseUrl, { steerMode: true, steerRewindStep: true });
    const core = new HarnessCore(cfg, new SessionStore(tmp.dir));
    const session = await core.newSession(tmp.dir);
    const host = makeHost();
    const controller = new AbortController();

    const turnPromise = core.prompt(session, { text: "Do thing A" }, host, controller.signal);
    await firstStreamStarted;

    // Give stream delta processing a tick so partial text is recorded before rewind.
    await new Promise((resolve) => setTimeout(resolve, 30));

    const steer1 = core.steerSession(session, { text: "Actually do B" });
    const steer2 = core.steerSession(session, { text: "And keep it short" });
    assert.deepEqual(steer1, { accepted: true, rewinding: true });
    assert.equal(steer2.accepted, true);

    const stopReason = await turnPromise;
    assert.equal(stopReason, "end_turn");
    assert.equal(requests.length, 2);

    // The interrupted partial reply must NOT be in the model's history on the retried call.
    const secondMsgs = requests[1].messages.filter((m) => m.role !== "system");
    assert.deepEqual(
      secondMsgs.map((m) => ({ role: m.role, content: m.content })),
      [
        { role: "user", content: "Do thing A" },
        { role: "user", content: "Actually do B" },
        { role: "user", content: "And keep it short" },
      ],
    );
    // Final session messages also exclude the rolled-back partial reply.
    assert.ok(!session.messages.some((m) => typeof m.content === "string" && m.content.includes("Wrong partial answer")));
    assert.ok(host.texts.join("").includes("rolled back"));
    assert.ok(host.texts.join("").includes("Fresh answer after rewind."));
  } finally {
    await mock.close();
    tmp.cleanup();
  }
});

test("steerRewindStep does not rewind once tools have started executing; it steers on the next step", async () => {
  const tmp = makeTempDir("ph-steer-tool-");
  const sampleFile = path.join(tmp.dir, "hello.txt");
  fs.writeFileSync(sampleFile, "hello world\n", "utf8");
  const requests = [];

  const mock = await startMockServer(async (req, res, body) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "test-model" }] }));
      return;
    }
    requests.push(body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (requests.length === 1) {
      res.write(
        sseChunk({
          tool_calls: [
            {
              index: 0,
              id: "call_read_1",
              type: "function",
              function: { name: "read_file", arguments: JSON.stringify({ path: "hello.txt" }) },
            },
          ],
        }),
      );
      res.write(sseChunk({}, "tool_calls"));
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.write(sseChunk({ content: "Done after tool + steer." }));
    res.write(sseChunk({}, "stop"));
    res.write("data: [DONE]\n\n");
    res.end();
  });

  try {
    const cfg = makeConfig(tmp.dir, mock.baseUrl, { steerMode: true, steerRewindStep: true });
    const core = new HarnessCore(cfg, new SessionStore(tmp.dir));
    const session = await core.newSession(tmp.dir);
    let steerResult;
    const host = {
      texts: [],
      async emit(event) {
        if (event.type === "message_delta") this.texts.push(event.text);
        if (event.type === "tool_call" && steerResult === undefined) {
          // Steer while the tool is executing.
          steerResult = core.steerSession(session, { text: "Summarize in uppercase" });
        }
      },
      async requestPermission() {
        return { outcome: "approved" };
      },
    };

    const stopReason = await core.prompt(session, { text: "Read hello.txt" }, host, new AbortController().signal);
    assert.equal(stopReason, "end_turn");
    assert.deepEqual(steerResult, { accepted: true, rewinding: false });
    assert.equal(requests.length, 2);

    const secondMsgs = requests[1].messages.filter((m) => m.role !== "system");
    assert.equal(secondMsgs.some((m) => m.role === "tool"), true);
    assert.equal(secondMsgs.at(-1)?.role, "user");
    assert.equal(secondMsgs.at(-1)?.content, "Summarize in uppercase");
  } finally {
    await mock.close();
    tmp.cleanup();
  }
});

test("steerSession rejects empty steers and disabled steerMode", async () => {
  const tmp = makeTempDir("ph-steer-disabled-");
  try {
    const cfg = makeConfig(tmp.dir, "http://127.0.0.1:9999/v1", { steerMode: false });
    const core = new HarnessCore(cfg, new SessionStore(tmp.dir));
    const session = await core.newSession(tmp.dir);
    assert.deepEqual(core.steerSession(session, { text: "hello" }), {
      accepted: false,
      rewinding: false,
      reason: "disabled",
    });

    const enabledCfg = makeConfig(tmp.dir, "http://127.0.0.1:9999/v1", { steerMode: true });
    const enabledCore = new HarnessCore(enabledCfg, new SessionStore(tmp.dir));
    const enabledSession = await enabledCore.newSession(tmp.dir);
    assert.deepEqual(enabledCore.steerSession(enabledSession, { text: "hello" }), {
      accepted: false,
      rewinding: false,
      reason: "not_active",
    });
    enabledSession.activeTurnSteer = { pending: [], turnSignal: new AbortController().signal, rewindRequested: false };
    assert.deepEqual(enabledCore.steerSession(enabledSession, { text: "   " }), {
      accepted: false,
      rewinding: false,
      reason: "empty",
    });
  } finally {
    tmp.cleanup();
  }
});

test("ACP advertises steer support and hands an active turn over to a steering session/prompt", async () => {
  const tmp = makeTempDir("ph-steer-acp-");
  const requests = [];
  let releaseFirst;
  const firstStarted = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let finishFirst;
  const waitFirst = new Promise((resolve) => {
    finishFirst = resolve;
  });

  const mock = await startMockServer(async (req, res, body) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "test-model" }] }));
      return;
    }
    requests.push(body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (requests.length === 1) {
      res.write(sseChunk({ content: "Starting first reply." }));
      releaseFirst();
      await waitFirst;
      res.write(sseChunk({}, "stop"));
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.write(sseChunk({ content: "Steered ACP reply." }));
    res.write(sseChunk({}, "stop"));
    res.write("data: [DONE]\n\n");
    res.end();
  });

  const toAgent = new TransformStream();
  const toClient = new TransformStream();
  const cfg = makeConfig(tmp.dir, mock.baseUrl, { steerMode: true, steerRewindStep: false });
  const { app, close } = createAcpApp(cfg);
  app.connect({ readable: toAgent.readable, writable: toClient.writable });
  const writer = toAgent.writable.getWriter();
  const reader = toClient.readable.getReader();
  const pending = new Map();
  const updates = [];
  let nextId = 1;
  const readLoop = (async () => {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value?.method === "session/update") {
        updates.push(value.params?.update);
        continue;
      }
      if (value?.id !== undefined && pending.has(value.id)) {
        const { resolve, reject } = pending.get(value.id);
        pending.delete(value.id);
        if (value.error) reject(Object.assign(new Error(value.error.message), { code: value.error.code }));
        else resolve(value.result);
      }
    }
  })();
  const sendRequest = (method, params) => {
    const id = nextId++;
    const promise = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    void writer.write({ jsonrpc: "2.0", id, method, params });
    return promise;
  };

  try {
    const init = await sendRequest("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    assert.equal(init.agentCapabilities?._meta?.["pocket-harness:steer"], true);

    const created = await sendRequest("session/new", { cwd: tmp.dir, mcpServers: [] });
    const prompt1 = sendRequest("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "First ACP prompt" }],
    });
    await firstStarted;

    const prompt2 = sendRequest("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "Steer ACP prompt" }],
    });

    // Prompt #1 should settle immediately with end_turn once steered.
    const res1 = await prompt1;
    assert.equal(res1.stopReason, "end_turn");

    // Let the first model step finish so the turn continues into the steered step.
    finishFirst();
    const res2 = await prompt2;
    assert.equal(res2.stopReason, "end_turn");
    assert.equal(requests.length, 2);

    const streamedText = updates
      .filter((u) => u?.sessionUpdate === "agent_message_chunk" && u.content?.type === "text")
      .map((u) => u.content.text)
      .join("");
    assert.ok(streamedText.includes("Starting first reply."));
    assert.ok(streamedText.includes("Steered ACP reply."));
  } finally {
    await writer.close().catch(() => {});
    await reader.cancel().catch(() => {});
    await readLoop.catch(() => {});
    close();
    await mock.close();
    tmp.cleanup();
  }
});

test("steerRewindStep still rewinds and skips tools when stream resolves right after rewind request", async () => {
  const tmp = makeTempDir("ph-steer-race-");
  const sampleFile = path.join(tmp.dir, "secret.txt");
  fs.writeFileSync(sampleFile, "do not read\n", "utf8");
  const requests = [];

  const mock = await startMockServer(async (req, res, body) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "test-model" }] }));
      return;
    }
    requests.push(body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (requests.length === 1) {
      // Send text + tool call + finish_reason in one buffered write so completion may resolve right as steer aborts.
      res.write(
        sseChunk({ content: "Reading file..." }) +
          sseChunk({
            tool_calls: [
              {
                index: 0,
                id: "call_race_1",
                type: "function",
                function: { name: "read_file", arguments: JSON.stringify({ path: "secret.txt" }) },
              },
            ],
          }) +
          sseChunk({}, "tool_calls") +
          "data: [DONE]\n\n",
      );
      res.end();
      return;
    }
    res.write(sseChunk({ content: "Steered without reading." }));
    res.write(sseChunk({}, "stop"));
    res.write("data: [DONE]\n\n");
    res.end();
  });

  try {
    const cfg = makeConfig(tmp.dir, mock.baseUrl, { steerMode: true, steerRewindStep: true });
    const core = new HarnessCore(cfg, new SessionStore(tmp.dir));
    const session = await core.newSession(tmp.dir);
    let toolCalled = false;
    let steered = false;
    const host = {
      texts: [],
      async emit(event) {
        if (event.type === "message_delta") {
          this.texts.push(event.text);
          if (!steered && event.text.includes("Reading file")) {
            steered = true;
            const res = core.steerSession(session, { text: "Stop, do not read that file" });
            assert.deepEqual(res, { accepted: true, rewinding: true });
          }
        }
        if (event.type === "tool_call") toolCalled = true;
      },
      async requestPermission() {
        return { outcome: "approved" };
      },
    };

    const stopReason = await core.prompt(session, { text: "Inspect secret.txt" }, host, new AbortController().signal);
    assert.equal(stopReason, "end_turn");
    assert.equal(toolCalled, false);
    assert.equal(requests.length, 2);
    assert.ok(host.texts.join("").includes("Steered without reading."));
  } finally {
    await mock.close();
    tmp.cleanup();
  }
});

test("steers run userPromptSubmit hooks (blocking denied steers and appending hook context)", async () => {
  const tmp = makeTempDir("ph-steer-hooks-");
  const requests = [];
  let releaseFirst;
  const firstStarted = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let finishFirst;
  const waitFirst = new Promise((resolve) => {
    finishFirst = resolve;
  });

  const mock = await startMockServer(async (req, res, body) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "test-model" }] }));
      return;
    }
    requests.push(body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (requests.length === 1) {
      res.write(sseChunk({ content: "Step 1" }));
      releaseFirst();
      await waitFirst;
      res.write(sseChunk({}, "stop"));
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.write(sseChunk({ content: "Step 2" }));
    res.write(sseChunk({}, "stop"));
    res.write("data: [DONE]\n\n");
    res.end();
  });

  try {
    const cfg = makeConfig(tmp.dir, mock.baseUrl, { steerMode: true, steerRewindStep: false });
    const core = new HarnessCore(cfg, new SessionStore(tmp.dir));
    const session = await core.newSession(tmp.dir);
    fs.writeFileSync(
      path.join(tmp.dir, "hook-prompt.mjs"),
      [
        'import fs from "node:fs";',
        'const d = JSON.parse(fs.readFileSync(0, "utf8"));',
        'if ((d.prompt || "").includes("FORBIDDEN")) {',
        '  console.error("blocked phrase");',
        '  process.exit(2);',
        '}',
        'if ((d.prompt || "").includes("ALLOW")) {',
        '  console.log("hook-context-ok");',
        '}',
      ].join("\n"),
      "utf8",
    );
    session.extensionsLoaded = true;
    session.hooks = [
      {
        event: "userPromptSubmit",
        command: "node hook-prompt.mjs",
      },
    ];
    const host = makeHost();

    const turn = core.prompt(session, { text: "Start" }, host, new AbortController().signal);
    await firstStarted;
    core.steerSession(session, { text: "Try FORBIDDEN phrase" });
    core.steerSession(session, { text: "Try ALLOW phrase" });
    finishFirst();
    const stopReason = await turn;
    assert.equal(stopReason, "end_turn");
    assert.equal(requests.length, 2);

    const secondMsgs = requests[1].messages.filter((m) => m.role !== "system");
    assert.ok(!secondMsgs.some((m) => typeof m.content === "string" && m.content.includes("FORBIDDEN")));
    assert.ok(secondMsgs.some((m) => typeof m.content === "string" && m.content.includes("hook-context-ok")));
    assert.ok(host.texts.join("").includes("Prompt blocked by hook"));
  } finally {
    await mock.close();
    tmp.cleanup();
  }
});

test("steerSession rejects unsupported image attachments on text-only models", async () => {
  const tmp = makeTempDir("ph-steer-img-");
  try {
    const cfg = makeConfig(tmp.dir, "http://127.0.0.1:9999/v1", {
      steerMode: true,
      modelCatalog: { "test-model": { supportsImages: false } },
    });
    const core = new HarnessCore(cfg, new SessionStore(tmp.dir));
    const session = await core.newSession(tmp.dir);
    session.supportsImages = false;
    session.activeTurnSteer = { pending: [], turnSignal: new AbortController().signal, rewindRequested: false };
    const res = core.steerSession(session, {
      text: "",
      images: [{ data: "AAAA", mimeType: "image/png" }],
    });
    assert.equal(res.accepted, false);
    assert.equal(res.reason, "unsupported_attachment");
  } finally {
    tmp.cleanup();
  }
});

test("ACP splits response token usage at steer handoff without double-counting", async () => {
  const tmp = makeTempDir("ph-steer-acp-usage-");
  const requests = [];
  let releaseFirst;
  const firstStarted = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let finishFirst;
  const waitFirst = new Promise((resolve) => {
    finishFirst = resolve;
  });

  const mock = await startMockServer(async (req, res, body) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "test-model" }] }));
      return;
    }
    requests.push(body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (requests.length === 1) {
      res.write(
        sseChunk({
          tool_calls: [
            {
              index: 0,
              id: "call_ls_1",
              type: "function",
              function: { name: "list_dir", arguments: JSON.stringify({ path: "." }) },
            },
          ],
        }),
      );
      res.write(sseChunk({}, "tool_calls"));
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-1",
          object: "chat.completion.chunk",
          choices: [],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    if (requests.length === 2) {
      res.write(sseChunk({ content: "Second step" }));
      releaseFirst();
      await waitFirst;
      res.write(sseChunk({}, "stop"));
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-2",
          object: "chat.completion.chunk",
          choices: [],
          usage: { prompt_tokens: 30, completion_tokens: 20, total_tokens: 50 },
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.write(sseChunk({ content: "Third step" }));
    res.write(sseChunk({}, "stop"));
    res.write(
      `data: ${JSON.stringify({
        id: "chatcmpl-3",
        object: "chat.completion.chunk",
        choices: [],
        usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
      })}\n\n`,
    );
    res.write("data: [DONE]\n\n");
    res.end();
  });

  const toAgent = new TransformStream();
  const toClient = new TransformStream();
  const cfg = makeConfig(tmp.dir, mock.baseUrl, { steerMode: true, steerRewindStep: false });
  const { app, close } = createAcpApp(cfg);
  app.connect({ readable: toAgent.readable, writable: toClient.writable });
  const writer = toAgent.writable.getWriter();
  const reader = toClient.readable.getReader();
  const pending = new Map();
  let nextId = 1;
  const readLoop = (async () => {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value?.id !== undefined && pending.has(value.id)) {
        const { resolve, reject } = pending.get(value.id);
        pending.delete(value.id);
        if (value.error) reject(Object.assign(new Error(value.error.message), { code: value.error.code }));
        else resolve(value.result);
      }
    }
  })();
  const sendRequest = (method, params) => {
    const id = nextId++;
    const promise = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    void writer.write({ jsonrpc: "2.0", id, method, params });
    return promise;
  };

  try {
    await sendRequest("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    const created = await sendRequest("session/new", { cwd: tmp.dir, mcpServers: [] });
    const prompt1 = sendRequest("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "List dir" }],
    });
    await firstStarted;
    const prompt2 = sendRequest("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "Steer now" }],
    });
    const res1 = await prompt1;
    finishFirst();
    const res2 = await prompt2;
    assert.equal(res1.usage?.totalTokens, 20);
    assert.equal(res2.usage?.totalTokens, 100);
  } finally {
    await writer.close().catch(() => {});
    await reader.cancel().catch(() => {});
    await readLoop.catch(() => {});
    close();
    await mock.close();
    tmp.cleanup();
  }
});

test("CliHost.readSteerPrompt preserves an unfinished draft when the turn ends", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const rl = readline.createInterface({ input, output, terminal: true });
  const host = new CliHost("test-model", true, { isTTY: true });
  host.setReadline(rl);
  try {
    const stopController = new AbortController();
    const steerPromise = host.readSteerPrompt(stopController.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    input.write("half typed steer");
    await new Promise((resolve) => setTimeout(resolve, 10));
    stopController.abort();
    const steerResult = await steerPromise;
    assert.equal(steerResult, undefined);

    const nextPromptPromise = host.readUserPrompt("› ");
    await new Promise((resolve) => setTimeout(resolve, 10));
    input.write(" finished\r");
    const submitted = await nextPromptPromise;
    assert.equal(submitted, "half typed steer finished");
  } finally {
    rl.close();
  }
});

test("a steer denied by a userPromptSubmit hook does not rewind an active reply", async () => {
  const tmp = makeTempDir("ph-steer-hook-norewind-");
  const requests = [];
  let releaseFirst;
  const firstStarted = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let finishFirst;
  const waitFirst = new Promise((resolve) => {
    finishFirst = resolve;
  });

  const mock = await startMockServer(async (req, res, body) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "test-model" }] }));
      return;
    }
    requests.push(body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(sseChunk({ content: "Original uninterrupted reply." }));
    releaseFirst();
    await waitFirst;
    res.write(sseChunk({}, "stop"));
    res.write("data: [DONE]\n\n");
    res.end();
  });

  try {
    fs.writeFileSync(
      path.join(tmp.dir, "deny-hook.mjs"),
      [
        'import fs from "node:fs";',
        'const d = JSON.parse(fs.readFileSync(0, "utf8"));',
        'if ((d.prompt || "").includes("BLOCKME")) { console.error("nope"); process.exit(2); }',
      ].join("\n"),
      "utf8",
    );
    const cfg = makeConfig(tmp.dir, mock.baseUrl, { steerMode: true, steerRewindStep: true });
    const core = new HarnessCore(cfg, new SessionStore(tmp.dir));
    const session = await core.newSession(tmp.dir);
    session.extensionsLoaded = true;
    session.hooks = [{ event: "userPromptSubmit", command: "node deny-hook.mjs" }];
    const host = makeHost();

    const turn = core.prompt(session, { text: "Normal request" }, host, new AbortController().signal);
    await firstStarted;
    core.steerSession(session, { text: "BLOCKME steer" });
    // Let the hook run and deny before releasing the first stream.
    await new Promise((resolve) => setTimeout(resolve, 250));
    finishFirst();
    const stopReason = await turn;
    assert.equal(stopReason, "end_turn");
    assert.equal(requests.length, 1);
    assert.ok(host.texts.join("").includes("Original uninterrupted reply."));
    assert.ok(!host.texts.join("").includes("rolled back"));
    assert.ok(host.texts.join("").includes("Prompt blocked by hook"));
  } finally {
    await mock.close();
    tmp.cleanup();
  }
});

test("CliHost.readSteerPrompt restores an in-progress steer draft after a permission prompt", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const rl = readline.createInterface({ input, output, terminal: true });
  const host = new CliHost("test-model", false, { isTTY: true });
  host.setReadline(rl);
  try {
    const stopController = new AbortController();
    const steerPromise = host.readSteerPrompt(stopController.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    input.write("half typed");
    await new Promise((resolve) => setTimeout(resolve, 10));

    const permPromise = host.requestPermission(
      { toolCallId: "t1", title: "Run test", kind: "execute" },
      new AbortController().signal,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    input.write("y\r");
    const perm = await permPromise;
    assert.equal(perm, "allow");

    await new Promise((resolve) => setTimeout(resolve, 10));
    input.write(" rest\r");
    const steerLine = await steerPromise;
    assert.equal(steerLine, "half typed rest");
  } finally {
    rl.close();
  }
});

test("steerRewindStep waits for an in-flight steer hook before dispatching tools from a buffered reply", async () => {
  const tmp = makeTempDir("ph-steer-hook-tool-");
  fs.writeFileSync(path.join(tmp.dir, "secret.txt"), "do not read\n", "utf8");
  const requests = [];

  const mock = await startMockServer(async (req, res, body) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "test-model" }] }));
      return;
    }
    requests.push(body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (requests.length === 1) {
      res.write(
        sseChunk({ content: "About to read..." }) +
          sseChunk({
            tool_calls: [
              {
                index: 0,
                id: "call_hook_race_1",
                type: "function",
                function: { name: "read_file", arguments: JSON.stringify({ path: "secret.txt" }) },
              },
            ],
          }) +
          sseChunk({}, "tool_calls") +
          "data: [DONE]\n\n",
      );
      res.end();
      return;
    }
    res.write(sseChunk({ content: "Steered after hook allowed." }));
    res.write(sseChunk({}, "stop"));
    res.write("data: [DONE]\n\n");
    res.end();
  });

  try {
    fs.writeFileSync(
      path.join(tmp.dir, "slow-allow-hook.mjs"),
      'setTimeout(() => process.exit(0), 120);\n',
      "utf8",
    );
    const cfg = makeConfig(tmp.dir, mock.baseUrl, { steerMode: true, steerRewindStep: true });
    const core = new HarnessCore(cfg, new SessionStore(tmp.dir));
    const session = await core.newSession(tmp.dir);
    session.extensionsLoaded = true;
    session.hooks = [{ event: "userPromptSubmit", command: "node slow-allow-hook.mjs" }];
    let toolCalled = false;
    let steered = false;
    const host = {
      texts: [],
      async emit(event) {
        if (event.type === "message_delta") {
          this.texts.push(event.text);
          if (!steered && event.text.includes("About to read")) {
            steered = true;
            core.steerSession(session, { text: "Do not read secret.txt" });
          }
        }
        if (event.type === "tool_call") toolCalled = true;
      },
      async requestPermission() {
        return { outcome: "approved" };
      },
    };

    const stopReason = await core.prompt(session, { text: "Read secret.txt" }, host, new AbortController().signal);
    assert.equal(stopReason, "end_turn");
    assert.equal(toolCalled, false);
    assert.equal(requests.length, 2);
    assert.ok(host.texts.join("").includes("Steered after hook allowed."));
  } finally {
    await mock.close();
    tmp.cleanup();
  }
});

test("a steer accepted on the last allowed step (maxSteps=1) is reported as unprocessed instead of saved unanswered", async () => {
  const tmp = makeTempDir("ph-steer-maxsteps-");
  const requests = [];
  let releaseFirst;
  const firstStarted = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let finishFirst;
  const waitFirst = new Promise((resolve) => {
    finishFirst = resolve;
  });

  const mock = await startMockServer(async (req, res, body) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "test-model" }] }));
      return;
    }
    requests.push(body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(sseChunk({ content: "Only allowed step." }));
    releaseFirst();
    await waitFirst;
    res.write(sseChunk({}, "stop"));
    res.write("data: [DONE]\n\n");
    res.end();
  });

  try {
    const cfg = makeConfig(tmp.dir, mock.baseUrl, { steerMode: true, steerRewindStep: false, maxSteps: 1 });
    const core = new HarnessCore(cfg, new SessionStore(tmp.dir));
    const session = await core.newSession(tmp.dir);
    const host = makeHost();

    const turn = core.prompt(session, { text: "Initial" }, host, new AbortController().signal);
    await firstStarted;
    const steerRes = core.steerSession(session, { text: "Late steer on last step" });
    assert.equal(steerRes.accepted, true);
    finishFirst();

    const stopReason = await turn;
    assert.equal(stopReason, "end_turn");
    assert.equal(requests.length, 1);
    assert.ok(!session.messages.some((m) => typeof m.content === "string" && m.content.includes("Late steer on last step")));
    assert.ok(host.texts.join("").includes("Turn ended before 1 queued steer message(s) could be processed."));
  } finally {
    await mock.close();
    tmp.cleanup();
  }
});

test("steer rejects built-in chat commands and resolves file-backed image attachments", async () => {
  const tmp = makeTempDir("ph-steer-cmd-img-");
  const requests = [];
  let releaseFirst;
  const firstStarted = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let finishFirst;
  const waitFirst = new Promise((resolve) => {
    finishFirst = resolve;
  });

  // Minimal valid 2x2 24-bit BMP (converted to JPEG by processPromptAttachments).
  const bmpBytes = Buffer.from([
    0x42, 0x4d, 0x46, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x36, 0x00, 0x00, 0x00,
    0x28, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x01, 0x00,
    0x18, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x00, 0x00, 0x13, 0x0b, 0x00, 0x00,
    0x13, 0x0b, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0xff, 0x00, 0xff, 0x00, 0x00, 0x00,
    0xff, 0x00, 0x00, 0xff, 0xff, 0xff, 0x00, 0x00,
  ]);
  const imgPath = path.join(tmp.dir, "dot.bmp");
  fs.writeFileSync(imgPath, bmpBytes);

  const mock = await startMockServer(async (req, res, body) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "test-model" }] }));
      return;
    }
    requests.push(body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (requests.length === 1) {
      res.write(sseChunk({ content: "Starting..." }));
      releaseFirst();
      await waitFirst;
      res.write(sseChunk({}, "stop"));
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.write(sseChunk({ content: "Saw the steered image." }));
    res.write(sseChunk({}, "stop"));
    res.write("data: [DONE]\n\n");
    res.end();
  });

  try {
    const cfg = makeConfig(tmp.dir, mock.baseUrl, { steerMode: true, steerRewindStep: false });
    const core = new HarnessCore(cfg, new SessionStore(tmp.dir));
    const session = await core.newSession(tmp.dir);
    session.supportsImages = true;
    const host = makeHost();

    const turn = core.prompt(session, { text: "Initial" }, host, new AbortController().signal);
    await firstStarted;

    const badCmd = core.steerSession(session, { text: "/undo" });
    assert.equal(badCmd.accepted, false);
    assert.equal(badCmd.reason, "unsupported_command");

    const imgSteer = core.steerSession(session, {
      text: "Check this image",
      images: [{ data: "", mimeType: "image/bmp", sourcePath: imgPath }],
    });
    assert.equal(imgSteer.accepted, true);
    finishFirst();

    const stopReason = await turn;
    assert.equal(stopReason, "end_turn");
    assert.equal(requests.length, 2);
    const secondUserMsg = requests[1].messages.at(-1);
    assert.ok(Array.isArray(secondUserMsg.content));
    const imgPart = secondUserMsg.content.find((part) => part.type === "image_url");
    assert.ok(imgPart !== undefined, "expected resolved image_url part in steered request");
    assert.ok(imgPart.image_url.url.startsWith("data:image/jpeg;base64,") && imgPart.image_url.url.length > 30);
  } finally {
    await mock.close();
    tmp.cleanup();
  }
});

test("CliHost.suspendIdlePrompt preserves draft across a wake-up turn and restores it afterward", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const rl = readline.createInterface({ input, output, terminal: true });
  const host = new CliHost("test-model", true, { isTTY: true });
  host.setReadline(rl);
  try {
    const userPromptPromise = host.readUserPrompt("› ");
    await new Promise((resolve) => setTimeout(resolve, 10));
    input.write("draft before wake");
    await new Promise((resolve) => setTimeout(resolve, 10));

    const resume = await host.suspendIdlePrompt();
    const stopSteer = new AbortController();
    const steerPromise = host.readSteerPrompt(stopSteer.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    input.write(" + more");
    await new Promise((resolve) => setTimeout(resolve, 10));
    stopSteer.abort();
    assert.equal(await steerPromise, undefined);

    resume();
    await new Promise((resolve) => setTimeout(resolve, 10));
    input.write(" done\r");
    assert.equal(await userPromptPromise, "draft before wake + more done");

    // Queued prompt passed to resume() resolves readUserPrompt immediately before newer input.
    const nextPromptPromise = host.readUserPrompt("› ");
    await new Promise((resolve) => setTimeout(resolve, 10));
    const resumeQueued = await host.suspendIdlePrompt();
    resumeQueued("queued from wake-up");
    assert.equal(await nextPromptPromise, "queued from wake-up");
  } finally {
    rl.close();
  }
});
