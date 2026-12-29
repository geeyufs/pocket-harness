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

test("automatic compaction on a small window waits until the conversation approaches the limit", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-small-window-"));
  const gateway = await startCompactionAwareModel();
  t.after(async () => {
    await gateway.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const dataDir = path.join(dir, "data");
  const config = makeConfig({
    baseUrl: gateway.baseUrl,
    dataDir,
    contextWindow: 16_384,
    maxTokens: 2_048,
    keepRecentTokens: 0,
    compactionModel: ["compactor/model"],
    precomputeCompaction: false,
    automaticSessionTitles: false,
  });
  const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
  const session = await core.newSession(dir);
  const host = makeHost([]);
  session.messages.push({ role: "user", content: "Earlier task" }, { role: "assistant", content: "x".repeat(8_000) });
  assert.equal(await core.prompt(session, { text: "Short follow-up" }, host, AbortSignal.timeout(5_000)), "end_turn");
  assert.equal(gateway.summarizerCalls.length, 0);
  assert.equal(session.historySummary, undefined);

  const longSession = await core.newSession(dir);
  longSession.messages.push({ role: "user", content: "More work" }, { role: "assistant", content: "y".repeat(60_000) });
  assert.equal(await core.prompt(longSession, { text: "Continue after the long reply" }, host, AbortSignal.timeout(5_000)), "end_turn");
  assert.equal(gateway.summarizerCalls.length, 1);
  assert.equal(longSession.historySummary, gateway.state.summary);
});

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

test("manual compaction preserves history when no candidate can receive the transcript", async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-cfit-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-cfit-data-"));
  const model = await startCompactionAwareModel();
  t.after(async () => {
    await model.close();
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const store = new SessionStore(dataDir);
  const config = makeConfig({
    baseUrl: model.baseUrl,
    dataDir,
    compactionModel: ["small/model"],
    modelCatalog: { "small/model": { contextLength: 4096, maxOutputTokens: 256 } },
    keepRecentTokens: 0,
    summaryMaxTokens: 128,
  });
  const history = Array.from({ length: 24 }, (_, index) => [
    { role: "user", content: `User constraint ${index}. ${"Keep this condition. ".repeat(160)}` },
    { role: "assistant", content: "Understood." },
  ]).flat();
  const priorSummary = "Preserve the earlier user approval.";
  const archive = [{ role: "assistant", content: "Already archived." }];
  const core = new HarnessCore(config, store);

  const imageHistory = [
    { role: "user", content: [
      { type: "image", mimeType: "image/jpeg", data: "AAAA" },
      { type: "text", text: "[Image note: converted PNG to JPEG.]" },
    ] },
    { role: "assistant", content: `The image shows ${"many unique details. ".repeat(1000)}` },
  ];
  for (const source of [history, imageHistory]) {
    const session = await prepareSession(core, { workspace });
    session.messages = structuredClone(source);
    session.historySummary = priorSummary;
    session.archivedMessages = structuredClone(archive);
    await core.persistSessionAsync(session);

    const events = [];
    await assert.rejects(
      core.prompt(session, { text: "/compact" }, makeHost(events), AbortSignal.timeout(5000)),
      /too large to summarize safely/,
    );
    assert.equal(model.summarizerCalls.length, 0);
    assert.deepEqual(
      events.filter((event) => event.type.startsWith("compaction_")).map((event) => event.type),
      ["compaction_started", "compaction_failed"],
    );
    for (const state of [session, await store.loadAsync(session.id)]) {
      assert.deepEqual(state.messages, source);
      assert.deepEqual(state.archivedMessages, archive);
      assert.equal(state.historySummary, priorSummary);
    }
  }

  const fallbackCore = new HarnessCore({
    ...config,
    compactionModel: ["small/model", "larger/model"],
    modelCatalog: { ...config.modelCatalog, "larger/model": { contextLength: 100_000 } },
  }, store);
  const fallbackSession = await prepareSession(fallbackCore, { workspace });
  fallbackSession.messages = structuredClone(history);
  const stop = await fallbackCore.prompt(
    fallbackSession, { text: "/compact" }, makeHost([]), AbortSignal.timeout(5000),
  );
  assert.equal(stop, "end_turn");
  assert.deepEqual(model.summarizerCalls.map((call) => call.model), ["larger/model"]);
  const submittedTranscript = model.summarizerCalls[0].messages.at(-1).content;
  assert.match(submittedTranscript, /User constraint 0[.]/);
  assert.match(submittedTranscript, /User constraint 23[.]/);
  assert.equal(fallbackSession.historySummary, "COMPACT SUMMARY");
  assert.deepEqual(fallbackSession.archivedMessages, history);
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

test("compaction candidate fallback ranks models by effective input limit", () => {
  const catalog = [
    { id: "active/model", name: "Active", contextLength: 150_000, inputLimit: 100_000 },
    { id: "big-total-smaller-input", name: "GPT5", contextLength: 400_000, inputLimit: 272_000 },
    { id: "larger-effective-input", name: "Shared300", contextLength: 300_000 },
  ];
  assert.deepEqual(
    resolveCompactionCandidates({
      activeModel: "active/model",
      config: makeConfig(),
      catalogModels: catalog,
      catalogLive: true,
    }),
    ["active/model", "larger-effective-input"],
  );

  // An inputLimit-only model also participates in largest-window fallback.
  assert.deepEqual(
    resolveCompactionCandidates({
      activeModel: "active/model",
      config: makeConfig(),
      catalogModels: [
        ...catalog,
        { id: "input-only-huge", name: "HugeInput", inputLimit: 500_000 },
      ],
      catalogLive: true,
    }),
    ["active/model", "input-only-huge"],
  );

  // When live catalog models are unavailable, saved modelCatalog entries still supply largest-input fallback
  // while respecting availableModels restrictions.
  assert.deepEqual(
    resolveCompactionCandidates({
      activeModel: "active/model",
      config: makeConfig({
        modelCatalog: {
          "active/model": { contextLength: 150_000, inputLimit: 100_000 },
          "saved-big-total": { contextLength: 400_000, inputLimit: 272_000 },
          "saved-largest-input": { contextLength: 300_000 },
        },
      }),
      catalogModels: [],
      catalogLive: false,
    }),
    ["active/model", "saved-largest-input"],
  );
  assert.deepEqual(
    resolveCompactionCandidates({
      activeModel: "active/model",
      config: makeConfig({
        availableModels: ["active/model"],
        modelCatalog: {
          "active/model": { contextLength: 150_000, inputLimit: 100_000 },
          "saved-largest-input": { contextLength: 300_000 },
        },
      }),
      catalogModels: [],
      catalogLive: false,
    }),
    ["active/model"],
  );
});

test("review fixes: extraBody output caps, unknown fallback shared budget, and cache-reuse input budget", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-revfix-ws-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-revfix-data-"));
  const sockets = new Set();
  const requests = [];
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    requests.push(body);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ index: 0, delta: { content: "COMPACT OK" } }] }));
    response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    response.write(sse({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }));
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  try {
    const config = makeConfig({
      baseUrl,
      dataDir,
      model: "split/model",
      reasoningEffort: "off",
      precomputeCompaction: false,
      extraBody: { max_tokens: 70_000, custom_flag: true },
      compactionModel: ["unknown/fallback"],
      modelCatalog: {
        "split/model": { contextLength: 150_000, inputLimit: 100_000, maxOutputTokens: 50_000 },
      },
    });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    const signal = new AbortController().signal;

    // 1. extraBody.max_tokens: 70_000 on 150k total / 100k input sets threshold to 80_000,
    // and summarizer strips extraBody.max_tokens while keeping unrelated extraBody keys.
    assert.equal(core.rt.context.compactionSettings(session).threshold, 80_000);
    session.messages = [
      { role: "user", content: "Old task" },
      { role: "assistant", content: "Old answer" },
    ];
    await core.prompt(session, { text: "/compact" }, makeHost([]), signal);
    const fallbackCall = requests.at(-1);
    assert.equal(fallbackCall.model, "unknown/fallback");
    assert.equal(fallbackCall.custom_flag, true);
    // Clamped to floor(100_000 / 4) = 25_000 (not 70_000 from extraBody, and not floor(150_000 / 4) = 37_500!).
    assert.equal(fallbackCall.max_tokens, 25_000);

    // 2. Cache-reusing compaction skips an oversized prefix near the input cap and goes straight to standalone.
    requests.length = 0;
    const cacheCore = new HarnessCore(
      makeConfig({
        baseUrl,
        dataDir,
        model: "split/model",
        reasoningEffort: "off",
        precomputeCompaction: false,
        modelCatalog: {
          "split/model": { contextLength: 150_000, inputLimit: 100_000, maxOutputTokens: 50_000 },
        },
      }),
      new SessionStore(dataDir, { snapshotFsync: false }),
    );
    const cacheSession = await cacheCore.newSession(workspace);
    const olderUser = { role: "user", content: "Big prefix " + "a".repeat(20_000) };
    const olderReply = { role: "assistant", content: "Big reply " + "b".repeat(20_000) };
    cacheSession.messages = [olderUser, olderReply];
    cacheSession.providerPromptTokens = 99_900;
    cacheSession.providerPromptMessageCount = 2;
    const dummyTools = [{ type: "function", function: { name: "noop", description: "noop", parameters: { type: "object" } } }];
    await cacheCore.rt.compaction.runCompaction(
      cacheSession,
      [olderUser, olderReply],
      makeHost([]),
      signal,
      cacheCore.rt.context.sessionConfig(cacheSession),
      undefined,
      { tools: dummyTools },
    );
    assert.equal(requests.length, 1);
    assert.equal(requests[0].tools, undefined, "oversized cache-reuse attempt should be skipped for standalone summarizer");
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("per-model inputLimit triggers compaction before input cap, honors global override, and surfaces irreducible overflow", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-input-e2e-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-input-e2e-data-"));
  const sockets = new Set();
  const requests = [];
  let reportedPromptTokens = 55_000;
  let rejectOverflow = false;
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    requests.push(body);
    if (rejectOverflow && body.tools !== undefined) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          error: {
            type: "invalid_request_error",
            code: "context_length_exceeded",
            message: "Input tokens exceed the model's maximum input limit of 100000.",
          },
        }),
      );
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (body.tools === undefined || body.messages.at(-1)?.content?.startsWith?.("Conversation compaction:")) {
      response.write(sse({ choices: [{ index: 0, delta: { content: "SUMMARY: Prior work preserved." } }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      response.write(sse({ choices: [], usage: { prompt_tokens: 1_000, completion_tokens: 20, total_tokens: 1_020 } }));
      response.end("data: [DONE]\n\n");
      return;
    }
    response.write(sse({ choices: [{ index: 0, delta: { content: "Ack " + "x".repeat(26_000) } }] }));
    response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    response.write(
      sse({
        choices: [],
        usage: { prompt_tokens: reportedPromptTokens, completion_tokens: 2_000, total_tokens: reportedPromptTokens + 2_000 },
      }),
    );
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  try {
    const modelCatalog = {
      "split/model": { contextLength: 150_000, inputLimit: 100_000, maxOutputTokens: 50_000 },
      "shared/model": { contextLength: 200_000, maxOutputTokens: 16_000 },
    };
    const config = makeConfig({
      baseUrl,
      dataDir,
      model: "split/model",
      reasoningEffort: "off",
      precomputeCompaction: false,
      maxTokens: 40_000,
      modelCatalog,
    });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    const events = [];
    const signal = new AbortController().signal;

    // Session budgets against the 100k input ceiling while exposing both 150k total context and 100k input limit for usage display.
    assert.equal(core.contextWindowSize(session), 100_000);
    assert.equal(session.totalContextWindow, 150_000);
    assert.deepEqual(core.usageWindow(session), { size: 150_000, inputLimit: 100_000 });

    // Turn 1 stays below the 85k threshold. The usage gauge reports 150k total context and a 100k input limit.
    reportedPromptTokens = 40_000;
    assert.equal(await core.prompt(session, { text: "Turn 1 task" }, makeHost(events), signal), "end_turn");
    assert.equal(events.some((event) => event.type === "compaction_started"), false);
    const usage1 = [...events].reverse().find((event) => event.type === "usage_update");
    assert.equal(usage1.size, 150_000);
    assert.equal(usage1.inputLimit, 100_000);

    // Turn 2 still fits. The provider's reported usage raises the estimate for the next turn.
    reportedPromptTokens = 65_000;
    assert.equal(await core.prompt(session, { text: "Turn 2 task" }, makeHost(events), signal), "end_turn");
    assert.equal(events.some((event) => event.type === "compaction_started"), false);

    // Turn 3 crosses the 85k threshold and triggers compaction before hitting 100k,
    // preserving system prompt, tools, and current user prompt.
    reportedPromptTokens = 12_000;
    assert.equal(await core.prompt(session, { text: "Turn 3 current prompt" }, makeHost(events), signal), "end_turn");
    assert.equal(events.some((event) => event.type === "compaction_completed"), true);
    assert.equal(session.historySummary, "SUMMARY: Prior work preserved.");
    const turn3Call = requests.at(-1);
    assert.ok(Array.isArray(turn3Call.tools) && turn3Call.tools.length > 0);
    assert.match(turn3Call.messages[0].content, /SUMMARY: Prior work preserved\./);
    const turn3Users = turn3Call.messages.filter((message) => message.role === "user").map((message) => message.content);
    assert.equal(turn3Users.at(-1), "Turn 3 current prompt");
    assert.equal(turn3Users.includes("Turn 1 task"), false);

    // Switching models updates inputLimit / totalContextWindow cleanly without leaking stale values.
    core.setSessionModel(session, "shared/model");
    assert.equal(core.contextWindowSize(session), 200_000);
    assert.equal(session.totalContextWindow, 200_000);
    assert.deepEqual(core.usageWindow(session), { size: 200_000 });
    core.setSessionModel(session, "unknown/model");
    assert.equal(core.contextWindowSize(session), 128_000);
    assert.equal(session.totalContextWindow, undefined);
    assert.deepEqual(core.usageWindow(session), { size: 128_000 });

    // Explicit global contextWindow override takes precedence over per-model inputLimit.
    const overrideCore = new HarnessCore(
      makeConfig({
        baseUrl,
        dataDir,
        model: "split/model",
        reasoningEffort: "off",
        precomputeCompaction: false,
        contextWindow: 140_000,
        maxTokens: 40_000,
        modelCatalog,
      }),
      new SessionStore(dataDir, { snapshotFsync: false }),
    );
    const overrideSession = await overrideCore.newSession(workspace);
    const overrideEvents = [];
    assert.equal(overrideCore.contextWindowSize(overrideSession), 140_000);
    reportedPromptTokens = 65_000;
    assert.equal(
      await overrideCore.prompt(overrideSession, { text: "Override turn 1" }, makeHost(overrideEvents), signal),
      "end_turn",
    );
    assert.equal(
      await overrideCore.prompt(overrideSession, { text: "Override turn 2" }, makeHost(overrideEvents), signal),
      "end_turn",
    );
    // At ~91k (> 85k model inputLimit threshold, < 140k - 40k = 100k override threshold),
    // global override must NOT trigger compaction at the 100k model inputLimit.
    assert.equal(overrideEvents.some((event) => event.type === "compaction_started"), false);
    const overrideUsage = [...overrideEvents].reverse().find((event) => event.type === "usage_update");
    assert.equal(overrideUsage.size, 140_000);
    assert.equal(overrideUsage.inputLimit, undefined);

    // Mandatory irreducible single-turn overflow surfaces the provider error cleanly without dropping the prompt.
    const overflowSession = await core.newSession(workspace);
    rejectOverflow = true;
    const hugePrompt = "Mandatory prompt " + "z".repeat(420_000);
    await assert.rejects(
      core.prompt(overflowSession, { text: hugePrompt }, makeHost([]), signal),
      /maximum input limit of 100000/i,
    );
    assert.equal(overflowSession.messages.at(-1)?.content, hugePrompt);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
