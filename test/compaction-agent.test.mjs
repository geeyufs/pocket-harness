import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { HarnessCore } from "../dist/agent.js";
import { ModelCatalog } from "../dist/catalog.js";
import {
  clampCompactionEffort,
  resolveCompactionCandidates,
  resolveCompactionEffort,
  supportedEffortsForModel,
} from "../dist/compaction.js";
import { SessionStore } from "../dist/sessionStore.js";

function makeConfig(overrides = {}) {
  return {
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "test-key",
    model: "active/model",
    reasoningEffort: "high",
    compactionModel: [],
    compactionModels: {},
    modelRoles: {},
    compactionEffort: "inherit",
    modelEfforts: {},
    contextWindow: undefined,
    autoCompact: true,
    compactBuffer: undefined,
    keepRecentTokens: undefined,
    summaryMaxTokens: undefined,
    maxSteps: 8,
    maxTokens: undefined,
    temperature: undefined,
    requestTimeoutMs: 5000,
    shellTimeoutMs: 5000,
    dataDir: ".",
    debug: false,
    ...overrides,
  };
}

test("compaction effort resolves explicit, inherited, high default, and per-model clamping", async () => {
  assert.equal(
    resolveCompactionEffort({
      setting: "off",
      sessionThinkingLevel: "max",
      supportedEfforts: ["low", "high", "max"],
    }),
    "off",
  );
  assert.equal(
    resolveCompactionEffort({
      setting: "inherit",
      sessionThinkingLevel: "high",
      supportedEfforts: ["low", "high", "max"],
    }),
    "high",
  );
  assert.equal(
    resolveCompactionEffort({
      setting: undefined,
      sessionThinkingLevel: "off",
      supportedEfforts: ["low", "max"],
    }),
    "off",
  );
  assert.equal(
    resolveCompactionEffort({
      setting: "inherit",
      sessionThinkingLevel: undefined,
      supportedEfforts: ["low", "high", "max"],
    }),
    "high",
  );
  assert.equal(
    resolveCompactionEffort({
      setting: "inherit",
      sessionThinkingLevel: undefined,
      supportedEfforts: ["low", "max"],
    }),
    "low",
  );
  assert.equal(
    resolveCompactionEffort({
      setting: "inherit",
      sessionThinkingLevel: undefined,
      supportedEfforts: undefined,
    }),
    "high",
  );
  assert.equal(
    resolveCompactionEffort({
      setting: "max",
      sessionThinkingLevel: "low",
      supportedEfforts: ["low", "high"],
    }),
    "high",
  );
  assert.equal(
    resolveCompactionEffort({
      setting: "low",
      sessionThinkingLevel: "high",
      supportedEfforts: ["high", "max"],
    }),
    "high",
  );
  assert.equal(
    resolveCompactionEffort({
      setting: "inherit",
      sessionThinkingLevel: "medium",
      supportedEfforts: ["off"],
    }),
    "off",
  );
  assert.equal(clampCompactionEffort("xhigh", ["low", "high", "max"]), "high");
  assert.equal(clampCompactionEffort("medium", ["low", "high", "max"]), "low");
  assert.equal(clampCompactionEffort("max", ["low", "high", "max"]), "max");
  assert.equal(clampCompactionEffort("off", ["low", "max"]), "off");

  const config = makeConfig();
  assert.equal(supportedEffortsForModel("model/x", config, undefined), undefined);
  assert.deepEqual(
    supportedEffortsForModel("MODEL/X", config, { id: "MODEL/X", name: "X", supportedEfforts: ["max"] }),
    ["max"],
  );
  assert.deepEqual(
    supportedEffortsForModel("other", config, { id: "other", name: "Other", supportedEfforts: ["low", "high"] }),
    ["low", "high"],
  );
});

test("compaction model candidates use override, roles, @aliases, availability, and largest window", async () => {
  const catalog = [
    { id: "active/model", name: "Active", contextLength: 128_000 },
    { id: "cheap/model", name: "Cheap", contextLength: 64_000 },
    { id: "backup/model", name: "Backup", contextLength: 256_000 },
    { id: "role-default/model", name: "Default", contextLength: 32_000 },
    { id: "largest/model", name: "Largest", contextLength: 1_000_000 },
  ];
  const config = makeConfig({
    compactionModels: {
      "active/model": ["@fast", "missing/model"],
    },
    modelRoles: {
      fast: ["cheap/model", "backup/model"],
      default: ["role-default/model"],
    },
  });
  const candidates = resolveCompactionCandidates({
    activeModel: "active/model",
    config,
    catalogModels: catalog,
    catalogLive: true,
  });
  assert.deepEqual(candidates, [
    "cheap/model",
    "backup/model",
    "role-default/model",
    "largest/model",
  ]);

  const defaultConfig = makeConfig({
    modelRoles: {
      default: ["role-default/model"],
    },
  });
  assert.deepEqual(
    resolveCompactionCandidates({
      activeModel: "active/model",
      config: defaultConfig,
      catalogModels: catalog,
      catalogLive: true,
    }),
    ["active/model", "role-default/model", "largest/model"],
  );

  const globalConfig = makeConfig({
    compactionModel: ["global/model"],
    compactionModels: { "active/model": ["per/model"] },
    modelRoles: { compaction: ["role-compaction/model"] },
  });
  assert.deepEqual(
    resolveCompactionCandidates({
      activeModel: "active/model",
      config: globalConfig,
      catalogModels: catalog,
      catalogLive: false,
    }),
    [
      "per/model",
      "global/model",
      "role-compaction/model",
      "largest/model",
    ],
  );

  assert.deepEqual(
    resolveCompactionCandidates({
      activeModel: "active/model",
      config: makeConfig({ compactionModel: ["custom/model"] }),
      catalogModels: [{ id: "active/model", name: "Active", contextLength: 128_000 }],
      catalogLive: false,
    }),
    ["custom/model", "active/model"],
  );
  // Explicit single-model restriction still filters compaction candidates even when /models was skipped.
  assert.deepEqual(
    resolveCompactionCandidates({
      activeModel: "active/model",
      config: makeConfig({
        availableModels: ["active/model"],
        compactionModel: ["custom/model"],
        modelRoles: { compaction: ["other/model"] },
      }),
      catalogModels: [{ id: "active/model", name: "Active", contextLength: 128_000 }],
      catalogLive: false,
    }),
    ["active/model"],
  );
});

function sse(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

async function readRequestBody(request) {
  let text = "";
  for await (const chunk of request) text += chunk.toString();
  return text.length === 0 ? undefined : JSON.parse(text);
}

async function startCompactionAwareModel() {
  const sockets = new Set();
  const summarizerCalls = [];
  const state = {
    failIfModel: new Set(),
    failAbove: null,
    summary: "COMPACT SUMMARY",
  };
  const catalog = {
    data: [
      {
        id: "active/model",
        name: "Active",
        context_length: 100_000,
        max_output_tokens: 8192,
        supported_endpoints: ["/chat/completions"],
      },
      {
        id: "compactor/model",
        name: "Compactor",
        context_length: 200_000,
        max_output_tokens: 4096,
        thinking: { efforts: ["low", "high", "max"] },
        supported_endpoints: ["/chat/completions"],
      },
      {
        id: "limited/model",
        name: "Limited",
        context_length: 200_000,
        max_output_tokens: 4096,
        thinking: { efforts: ["low", "high"] },
        supported_endpoints: ["/chat/completions"],
      },
      {
        id: "broken/model",
        name: "Broken",
        context_length: 300_000,
        max_output_tokens: 4096,
        supported_endpoints: ["/chat/completions"],
      },
      {
        id: "other/model",
        name: "Other",
        context_length: 500_000,
        max_output_tokens: 8192,
        supported_endpoints: ["/chat/completions"],
      },
      {
        id: "largest/model",
        name: "Largest",
        context_length: 1_000_000,
        max_output_tokens: 8192,
        supported_endpoints: ["/chat/completions"],
      },
    ],
  };
  const server = http.createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify(catalog));
      return;
    }
    const body = await readRequestBody(request);
    if (body.tools === undefined) {
      summarizerCalls.push(body);
      if (state.failIfModel.has(body.model)) {
        response.writeHead(404, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({ error: { code: "model_not_found", message: "model not found" } }),
        );
        return;
      }
      if (state.failAbove !== null && body.max_tokens > state.failAbove) {
        response.writeHead(400, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({
            error: {
              type: "invalid_request_error",
              message: `max_tokens must be <= ${state.failAbove}`,
            },
          }),
        );
        return;
      }
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(sse({ choices: [{ index: 0, delta: { content: state.summary } }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      response.write(
        sse({
          choices: [],
          usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
        }),
      );
      response.end("data: [DONE]\n\n");
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ index: 0, delta: { content: "main ok" } }] }));
    response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    response.write(
      sse({
        choices: [],
        usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
      }),
    );
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    summarizerCalls,
    state,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function makeHost(events) {
  return {
    async emit(event) {
      events.push(event);
    },
    async requestPermission() {
      return "allow";
    },
    debug() {},
  };
}

async function prepareSession(core, overrides = {}) {
  const session = await core.newSession(overrides.workspace);
  session.contextWindow = 100_000;
  session.maxOutputTokens = 8192;
  session.reasoningEffort = overrides.reasoningEffort ?? "high";
  session.messages = [
    { role: "user", content: "Do the work" },
    { role: "assistant", content: "Work done" },
  ];
  return session;
}

test("compaction uses per-model compactionModel and session effort without changing the session model", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-cagent-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-cagent-data-"));
  const model = await startCompactionAwareModel();
  try {
    const config = makeConfig({
      baseUrl: model.baseUrl,
      dataDir,
      compactionModels: { "active/model": "compactor/model" },
      compactionEffort: "inherit",
    });
    const catalog = new ModelCatalog(config, () => {});
    const core = new HarnessCore(config, new SessionStore(dataDir), catalog);
    const session = await prepareSession(core, { workspace });
    const events = [];
    const stop = await core.prompt(
      session,
      { text: "/compact" },
      makeHost(events),
      new AbortController().signal,
    );
    assert.equal(stop, "end_turn");
    assert.equal(session.model, "active/model");
    assert.equal(session.historySummary, "COMPACT SUMMARY");
    assert.ok(events.some((event) => event.type === "compaction_completed"));
    const call = model.summarizerCalls.at(-1);
    assert.equal(call.model, "compactor/model");
    assert.equal(call.reasoning_effort, "high");
    // With reasoning enabled, request max_tokens gets headroom above the 3,125-token summary target so thinking tokens don't cut off the summary.
    assert.ok(call.max_tokens > 3125, `expected reasoning headroom above 3125, got ${call.max_tokens}`);

    const offConfig = makeConfig({
      baseUrl: model.baseUrl,
      dataDir,
      compactionModels: { "active/model": "compactor/model" },
      compactionEffort: "off",
    });
    const offCore = new HarnessCore(offConfig, new SessionStore(dataDir), new ModelCatalog(offConfig, () => {}));
    const offSession = await prepareSession(offCore, { workspace });
    const offEvents = [];
    await offCore.prompt(
      offSession,
      { text: "/compact" },
      makeHost(offEvents),
      new AbortController().signal,
    );
    const offCall = model.summarizerCalls.at(-1);
    assert.equal(offCall.model, "compactor/model");
    assert.equal(Object.hasOwn(offCall, "reasoning_effort"), false);
    // Request max_tokens uses the same generous headroom regardless of reasoning_effort;
    // the summary target (+15% tolerance) is enforced on the written summary text only.
    assert.equal(offCall.max_tokens, call.max_tokens);

    const limitedConfig = makeConfig({
      baseUrl: model.baseUrl,
      dataDir,
      compactionModels: { "active/model": "limited/model" },
      compactionEffort: "max",
    });
    const limitedCore = new HarnessCore(
      limitedConfig,
      new SessionStore(dataDir),
      new ModelCatalog(limitedConfig, () => {}),
    );
    const limitedSession = await prepareSession(limitedCore, { workspace });
    const limitedEvents = [];
    await limitedCore.prompt(
      limitedSession,
      { text: "/compact" },
      makeHost(limitedEvents),
      new AbortController().signal,
    );
    const limitedCall = model.summarizerCalls.at(-1);
    assert.equal(limitedCall.model, "limited/model");
    assert.equal(limitedCall.reasoning_effort, "high");
  } finally {
    await model.close();
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("compaction falls back to the next candidate when a configured model is unavailable", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-cfallback-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-cfallback-data-"));
  const model = await startCompactionAwareModel();
  try {
    model.state.failIfModel.add("broken/model");
    const config = makeConfig({
      baseUrl: model.baseUrl,
      dataDir,
      compactionModel: ["broken/model", "compactor/model"],
      compactionEffort: "inherit",
    });
    const core = new HarnessCore(config, new SessionStore(dataDir), new ModelCatalog(config, () => {}));
    const session = await prepareSession(core, { workspace });
    const events = [];
    const stop = await core.prompt(
      session,
      { text: "/compact" },
      makeHost(events),
      new AbortController().signal,
    );
    assert.equal(stop, "end_turn");
    assert.deepEqual(
      model.summarizerCalls.map((call) => call.model),
      ["broken/model", "compactor/model"],
    );
    assert.equal(session.historySummary, "COMPACT SUMMARY");
    assert.equal(events.some((event) => event.type === "compaction_failed"), false);
    assert.ok(events.some((event) => event.type === "compaction_completed"));
  } finally {
    await model.close();
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("compaction output cap is remembered per compaction model and cleared on active model switch", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-ccap-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-ccap-data-"));
  const model = await startCompactionAwareModel();
  try {
    model.state.failAbove = 1024;
    const config = makeConfig({
      baseUrl: model.baseUrl,
      dataDir,
      compactionModels: { "active/model": "compactor/model" },
      compactionEffort: "inherit",
    });
    const core = new HarnessCore(config, new SessionStore(dataDir), new ModelCatalog(config, () => {}));
    const session = await prepareSession(core, { workspace });
    const events = [];
    const signal = new AbortController().signal;
    await core.prompt(session, { text: "/compact" }, makeHost(events), signal);
    assert.equal(model.summarizerCalls.length, 2);
    assert.ok(model.summarizerCalls[0].max_tokens > 1024);
    assert.equal(model.summarizerCalls[1].max_tokens, 1024);
    assert.deepEqual(session.compactionOutputCap, {
      model: "compactor/model",
      tokens: 1024,
    });
    session.messages = [
      { role: "user", content: "More work" },
      { role: "assistant", content: "More done" },
    ];
    await core.prompt(session, { text: "/compact" }, makeHost(events), signal);
    assert.equal(model.summarizerCalls.at(-1).max_tokens, 1024);
    model.state.failAbove = null;
    core.setSessionModel(session, "other/model");
    assert.equal(session.compactionOutputCap, undefined);
    session.messages = [
      { role: "user", content: "Other work" },
      { role: "assistant", content: "Other done" },
    ];
    await core.prompt(session, { text: "/compact" }, makeHost(events), signal);
    assert.equal(session.compactionOutputCap, undefined);
    assert.equal(model.summarizerCalls.at(-1).model, "other/model");
    assert.equal(model.summarizerCalls.at(-1).max_tokens, 8192);

    const lastUsage = [...events].reverse().find((event) => event.type === "usage_update");
    assert.ok(lastUsage);
    const reloaded = await core.loadSessionAsync(session.id);
    assert.equal(reloaded.contextUsedTokens, lastUsage.used);
  } finally {
    await model.close();
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("manual compaction persists updated post-compaction contextUsedTokens", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-cusage-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-cusage-data-"));
  const model = await startCompactionAwareModel();
  try {
    const config = makeConfig({ baseUrl: model.baseUrl, dataDir });
    const core = new HarnessCore(config, new SessionStore(dataDir));
    const session = await prepareSession(core, { workspace });
    session.messages = Array.from({ length: 12 }, (_, index) => ({
      role: index % 2 === 0 ? "user" : "assistant",
      content: `Turn ${index} ${"detail ".repeat(120)}`,
    }));
    session.contextUsedTokens = 99_999;
    await core.persistSessionAsync(session);
    const events = [];
    await core.prompt(session, { text: "/compact" }, makeHost(events), new AbortController().signal);
    const usageEvent = [...events].reverse().find((event) => event.type === "usage_update");
    assert.ok(usageEvent);
    assert.ok(usageEvent.used < 99_999);
    const reloaded = await core.loadSessionAsync(session.id);
    assert.equal(reloaded.contextUsedTokens, usageEvent.used);
  } finally {
    await model.close();
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
