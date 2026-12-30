import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { makeAcpHost } from "../dist/acp/host.js";
import { HarnessCore } from "../dist/agent.js";
import { applyModelMetadata, ModelCatalog, modelInputLimit, modelTotalContextWindow } from "../dist/catalog.js";
import { CliHost } from "../dist/cliHost.js";
import {
  compactionThreshold,
  effectiveInputBudget,
  resolveCompactionReserve,
  selectCompactionTranscript,
} from "../dist/context.js";
import {
  LlmError,
  effectiveRequestMaxOutputTokens,
  extractMaxOutputLimit,
  isContextOverflowError,
  isOutputLimitError,
  stripExtraBodyOutputLimits,
} from "../dist/llm.js";
import { SessionStore } from "../dist/sessionStore.js";

function sse(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

async function readRequestBody(request) {
  let text = "";
  for await (const chunk of request) text += chunk.toString();
  return text.length === 0 ? undefined : JSON.parse(text);
}

test("catalog parsing reads optional max output limits from several shapes", async () => {
  const sockets = new Set();
  const server = http.createServer((request, response) => {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(
      JSON.stringify({
        data: [
          {
            id: "configured-model",
            name: "Configured",
            context_length: 131072,
            max_output_tokens: 8192,
            supported_endpoints: ["/chat/completions"],
          },
          {
            id: "nested-model",
            name: "Nested",
            context_length: 200000,
            limits: { max_output: 4096 },
            supported_endpoints: ["/chat/completions"],
          },
          {
            id: "top-provider-model",
            name: "Top Provider",
            top_provider: { max_completion_tokens: 2048 },
            supported_endpoints: ["/chat/completions"],
          },
          {
            id: "efforts-model",
            name: "Efforts",
            context_length: 128000,
            thinking: { efforts: ["low", "high", "max"] },
            supported_endpoints: ["/chat/completions"],
          },
          {
            id: "no-reasoning-model",
            name: "No Reasoning",
            compat: { supportsReasoningEffort: false },
            supported_endpoints: ["/chat/completions"],
          },
          { id: "vllm", context_length: -1, max_model_len: 16384, modalities: { input: ["text", "image/png"] } },
          { id: "llama", meta: { n_ctx: 4096 }, supports_images: false },
          { id: "mistral", max_context_length: 32768 },
          { id: "deepseek", input_modalities: ["text"], effort: { supported_levels: ["low", "high", "max"] } },
        ],
      }),
    );
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const config = {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: "test-key",
      model: "configured-model",
    };
    const catalog = new ModelCatalog(config);
    const models = await catalog.ensureLoaded();
    const byId = new Map(models.map((model) => [model.id, model]));
    assert.equal(byId.get("configured-model").maxOutputTokens, 8192);
    assert.equal(byId.get("nested-model").maxOutputTokens, 4096);
    assert.equal(byId.get("top-provider-model").maxOutputTokens, 2048);
    assert.equal(byId.get("configured-model").contextLength, 131072);
    assert.deepEqual(byId.get("efforts-model").supportedEfforts, ["low", "high", "max"]);
    assert.deepEqual(byId.get("no-reasoning-model").supportedEfforts, ["off"]);
    assert.equal(byId.get("vllm").contextLength, 16384);
    assert.equal(byId.get("vllm").supportsImages, true);
    assert.equal(byId.get("llama").contextLength, 4096);
    assert.equal(byId.get("llama").supportsImages, false);
    assert.equal(byId.get("mistral").contextLength, 32768);
    assert.equal(byId.get("deepseek").supportsImages, false);
    assert.deepEqual(byId.get("deepseek").supportedEfforts, ["low", "high", "max"]);
    const resumed = { model: "efforts-model", reasoningEffort: "xhigh" };
    applyModelMetadata(resumed, config, models);
    assert.equal(resumed.reasoningEffort, "default");
    resumed.model = "configured-model";
    applyModelMetadata(resumed, config, models);
    assert.equal(resumed.reasoningEffort, "default");
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("output-limit errors are classified separately from context overflow", async () => {
  const numeric = new LlmError(
    'Model request failed with HTTP 400: {"error":{"type":"invalid_request_error","message":"max_tokens must be <= 4096"}}',
    { status: 400, code: "invalid_request_error" },
  );
  assert.equal(isOutputLimitError(numeric), true);
  assert.equal(isContextOverflowError(numeric), false);
  assert.equal(extractMaxOutputLimit(numeric), 4096);

  const noNumber = new LlmError("max_tokens is too large for this model", {
    status: 400,
    code: "invalid_request_error",
  });
  assert.equal(isOutputLimitError(noNumber), true);
  assert.equal(extractMaxOutputLimit(noNumber), undefined);

  const nested = new LlmError('{"error":{"message":"maximum output tokens is 2048"}}', {
    status: 422,
    code: "invalid_request_error",
  });
  assert.equal(isOutputLimitError(nested), true);
  assert.equal(extractMaxOutputLimit(nested), 2048);

  const overflow = new LlmError("maximum context length exceeded", {
    status: 400,
    code: "context_length_exceeded",
  });
  assert.equal(isContextOverflowError(overflow), true);
  assert.equal(isOutputLimitError(overflow), false);

  const auth = new LlmError("HTTP 401 invalid API key", { status: 401 });
  assert.equal(isOutputLimitError(auth), false);
  assert.equal(isContextOverflowError(auth), false);

  const authToken = new LlmError("Invalid token", { status: 401, code: "invalid_token" });
  assert.equal(isContextOverflowError(authToken), false);
  assert.equal(isOutputLimitError(authToken), false);

  const expiredToken = new LlmError("Token expired", { status: 400, code: "token_expired" });
  assert.equal(isContextOverflowError(expiredToken), false);

  const outputCode = new LlmError("max_tokens must be <= 4096", {
    status: 400,
    code: "max_tokens_exceeded",
  });
  assert.equal(isContextOverflowError(outputCode), false);
  assert.equal(isOutputLimitError(outputCode), true);

  const outputCodeWithContextMessage = new LlmError(
    "The requested max_tokens exceeds the model context window for this prompt",
    {
      status: 400,
      code: "max_tokens_exceeded",
    },
  );
  assert.equal(isContextOverflowError(outputCodeWithContextMessage), true);
  assert.equal(isOutputLimitError(outputCodeWithContextMessage), false);

  const tokenLimitWithMaxTokens = new LlmError("max_tokens must be <= 4096", {
    status: 400,
    code: "token_limit_exceeded",
  });
  assert.equal(isContextOverflowError(tokenLimitWithMaxTokens), false);
  assert.equal(isOutputLimitError(tokenLimitWithMaxTokens), true);
  assert.equal(extractMaxOutputLimit(tokenLimitWithMaxTokens), 4096);

  const outputTokenLimit = new LlmError("Output token limit exceeded: max_tokens must be <= 2048", {
    status: 400,
    code: "invalid_request_error",
  });
  assert.equal(isContextOverflowError(outputTokenLimit), false);
  assert.equal(isOutputLimitError(outputTokenLimit), true);
  assert.equal(extractMaxOutputLimit(outputTokenLimit), 2048);

  const completionExceed = new LlmError("Requested 8000 completion tokens, exceeding the limit of 4096", {
    status: 400,
    code: "invalid_request_error",
  });
  assert.equal(isContextOverflowError(completionExceed), false);
  assert.equal(isOutputLimitError(completionExceed), true);

  const promptPlusCompletion = new LlmError(
    "Prompt tokens (5000) + completion tokens (4000) exceed 8192",
    { status: 400, code: "invalid_request_error" },
  );
  assert.equal(isContextOverflowError(promptPlusCompletion), true);
  assert.equal(isOutputLimitError(promptPlusCompletion), false);

  const promptTokenLimit = new LlmError("Prompt token limit exceeded", {
    status: 400,
    code: "token_limit_exceeded",
  });
  assert.equal(isContextOverflowError(promptTokenLimit), true);

  const payloadTooLarge = new LlmError("Payload too large", { status: 413 });
  assert.equal(isContextOverflowError(payloadTooLarge), true);
});

test("compaction clamps by the catalog output limit and retries with smaller budgets", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-limit-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-limit-data-"));
  const sockets = new Set();
  const state = { failAbove: null, requests: [] };
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    assert.equal(body.tools, undefined);
    state.requests.push(body.max_tokens);
    if (state.failAbove !== null && body.max_tokens > state.failAbove) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(state.message);
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ index: 0, delta: { content: "SUMMARY OK" } }] }));
    response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    response.write(
      sse({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }),
    );
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  try {
    const config = {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: "test-key",
      model: "fake-model",
      reasoningEffort: "off",
      contextWindow: 65536,
      autoCompact: true,
      compactBuffer: undefined,
      keepRecentTokens: undefined,
      summaryMaxTokens: undefined,
      maxSteps: 8,
      maxTokens: undefined,
      temperature: undefined,
      requestTimeoutMs: 5000,
      shellTimeoutMs: 5000,
      dataDir,
      debug: false,
    };
    const core = new HarnessCore(config, new SessionStore(dataDir));
    const runCompactOnSession = async (session) => {
      const events = [];
      const host = {
        async emit(event) {
          events.push(event);
        },
        async requestPermission() {
          return "allow";
        },
        debug() {},
      };
      const stop = await core.prompt(
        session,
        { text: "/compact" },
        host,
        new AbortController().signal,
      );
      return { stop, events, session };
    };
    const runManualCompact = async (maxOutputTokens) => {
      const session = await core.newSession(workspace);
      session.messages = [
        { role: "user", content: "Do work" },
        { role: "assistant", content: "Work done" },
      ];
      if (maxOutputTokens !== undefined) session.maxOutputTokens = maxOutputTokens;
      return await runCompactOnSession(session);
    };

    state.requests = [];
    state.failAbove = null;
    const clamped = await runManualCompact(512);
    assert.equal(clamped.stop, "end_turn");
    assert.deepEqual(state.requests, [512]);
    assert.equal(clamped.session.historySummary, "SUMMARY OK");
    assert.ok(clamped.events.some((event) => event.type === "compaction_completed"));
    for (const event of clamped.events) {
      if ("compactionId" in event) assert.ok(event.compactionId.length > 0);
    }

    state.requests = [];
    state.failAbove = 1024;
    state.message = JSON.stringify({
      error: { type: "invalid_request_error", message: "max_tokens must be <= 1024" },
    });
    const hinted = await runManualCompact(2048);
    assert.equal(hinted.stop, "end_turn");
    assert.deepEqual(state.requests, [2048, 1024]);
    assert.equal(hinted.session.historySummary, "SUMMARY OK");
    assert.equal(hinted.events.some((event) => event.type === "compaction_failed"), false);
    assert.deepEqual(hinted.session.compactionOutputCap, {
      model: "fake-model",
      tokens: 1024,
    });

    state.requests = [];
    state.failAbove = 1024;
    hinted.session.messages = [
      { role: "user", content: "More work" },
      { role: "assistant", content: "More done" },
    ];
    const reused = await runCompactOnSession(hinted.session);
    assert.equal(reused.stop, "end_turn");
    assert.deepEqual(state.requests, [1024]);
    assert.equal(reused.events.some((event) => event.type === "compaction_failed"), false);
    assert.deepEqual(hinted.session.compactionOutputCap, {
      model: "fake-model",
      tokens: 1024,
    });

    state.requests = [];
    state.failAbove = null;
    const fresh = await runManualCompact(undefined);
    assert.deepEqual(state.requests, [undefined]);
    assert.equal(fresh.session.compactionOutputCap, undefined);

    state.requests = [];
    const reloaded = await core.loadSessionAsync(hinted.session.id);
    assert.equal(reloaded.compactionOutputCap, undefined);
    reloaded.messages = [
      { role: "user", content: "Reloaded work" },
      { role: "assistant", content: "Reloaded done" },
    ];
    const reloadedResult = await runCompactOnSession(reloaded);
    assert.equal(reloadedResult.stop, "end_turn");
    assert.deepEqual(state.requests, [undefined]);
    assert.equal(reloaded.compactionOutputCap, undefined);

    state.requests = [];
    core.setSessionModel(hinted.session, "other-model");
    assert.equal(hinted.session.compactionOutputCap, undefined);
    assert.equal(hinted.session.maxOutputTokens, undefined);
    core.setSessionModel(hinted.session, "fake-model");
    hinted.session.maxOutputTokens = 2048;
    hinted.session.messages = [
      { role: "user", content: "Switched work" },
      { role: "assistant", content: "Switched done" },
    ];
    const switched = await runCompactOnSession(hinted.session);
    assert.equal(switched.stop, "end_turn");
    assert.deepEqual(state.requests, [2048]);
    assert.equal(hinted.session.compactionOutputCap, undefined);

    state.requests = [];
    state.failAbove = 512;
    state.message = JSON.stringify({
      error: { type: "invalid_request_error", message: "max_tokens is too large for this model" },
    });
    const halved = await runManualCompact(2048);
    assert.equal(halved.stop, "end_turn");
    assert.deepEqual(state.requests, [2048, 1024, 512]);
    assert.equal(halved.session.historySummary, "SUMMARY OK");
    assert.equal(halved.events.some((event) => event.type === "compaction_failed"), false);

    state.requests = [];
    state.failAbove = 64;
    state.message = JSON.stringify({
      error: { type: "invalid_request_error", message: "max_tokens is too large for this model" },
    });
    await assert.rejects(runManualCompact(2048), /Could not compact context|max_tokens/);
    assert.deepEqual(state.requests, [2048, 1024, 512]);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("catalog parses, caches, and applies per-model inputLimit with global override precedence", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-input-limit-"));
  const sockets = new Set();
  let modelFetches = 0;
  const server = http.createServer((request, response) => {
    modelFetches += 1;
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(
      JSON.stringify({
        data: [
          {
            id: "split-model",
            name: "Split",
            context_length: 150_000,
            input_limit: 100_000,
            max_output_tokens: 50_000,
          },
          {
            id: "gpt5-shape",
            name: "GPT5 Shape",
            context_length: 400_000,
            max_input_tokens: 272_000,
            max_output_tokens: 128_000,
          },
          {
            id: "nested-input",
            name: "Nested Input",
            context_length: 128_000,
            limits: { input: 90_000, max_output: 16_000 },
          },
          {
            id: "input-only",
            name: "Input Only",
            input_token_limit: 64_000,
          },
          {
            id: "hostile-input",
            name: "Hostile Input",
            context_length: 50_000,
            input_limit: 200_000,
          },
          {
            id: "invalid-input",
            name: "Invalid Input",
            context_length: 80_000,
            input_limit: -500,
          },
          {
            id: "shared-pool",
            name: "Shared Pool",
            context_length: 150_000,
            max_output_tokens: 40_000,
          },
          {
            id: "saved-input-only",
            name: "Saved Input Only",
            context_length: 128_000,
          },
        ],
      }),
    );
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const config = {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: "test-key",
      model: "split-model",
      dataDir,
    };
    const catalog = new ModelCatalog(config);
    const models = await catalog.ensureLoaded();
    const byId = new Map(models.map((model) => [model.id, model]));

    assert.equal(byId.get("split-model").contextLength, 150_000);
    assert.equal(byId.get("split-model").inputLimit, 100_000);
    assert.equal(byId.get("gpt5-shape").inputLimit, 272_000);
    assert.equal(byId.get("nested-input").inputLimit, 90_000);
    assert.equal(byId.get("input-only").contextLength, undefined);
    assert.equal(byId.get("input-only").inputLimit, 64_000);
    assert.equal(byId.get("invalid-input").inputLimit, undefined);

    // Effective helpers clamp hostile inputLimit > contextLength and handle input-only models.
    assert.equal(modelInputLimit(byId.get("split-model")), 100_000);
    assert.equal(modelTotalContextWindow(byId.get("split-model")), 150_000);
    assert.equal(modelInputLimit(byId.get("input-only")), 64_000);
    assert.equal(modelTotalContextWindow(byId.get("input-only")), 64_000);
    assert.equal(modelInputLimit(byId.get("hostile-input")), 50_000);
    assert.equal(modelTotalContextWindow(byId.get("hostile-input")), 50_000);
    assert.equal(modelInputLimit(byId.get("shared-pool")), 150_000);
    assert.equal(modelTotalContextWindow(byId.get("shared-pool")), 150_000);

    // applyModelMetadata populates both input cap and total window, and honors global contextWindow.
    const target = { model: "split-model" };
    applyModelMetadata(target, config, models);
    assert.equal(target.contextWindow, 100_000);
    assert.equal(target.totalContextWindow, 150_000);

    target.model = "input-only";
    applyModelMetadata(target, config, models);
    assert.equal(target.contextWindow, 64_000);
    assert.equal(target.totalContextWindow, 64_000);

    target.model = "hostile-input";
    applyModelMetadata(target, config, models);
    assert.equal(target.contextWindow, 50_000);
    assert.equal(target.totalContextWindow, 50_000);

    target.model = "split-model";
    applyModelMetadata(target, { ...config, contextWindow: 80_000 }, models);
    assert.equal(target.contextWindow, 80_000);
    assert.equal(target.totalContextWindow, 80_000);

    target.model = "missing-model";
    applyModelMetadata(target, config, models);
    assert.equal(target.contextWindow, undefined);
    assert.equal(target.totalContextWindow, undefined);

    // Legacy pre-upgrade disk cache (without inputLimitParsed) refreshes once in single-model mode so it learns inputLimit.
    const cacheFilePath = path.join(dataDir, "model-catalog-cache.json");
    const legacyCache = JSON.parse(fs.readFileSync(cacheFilePath, "utf8"));
    for (const entry of Object.values(legacyCache.entries)) {
      delete entry.inputLimitParsed;
      for (const model of entry.models) delete model.inputLimit;
    }
    fs.writeFileSync(cacheFilePath, JSON.stringify(legacyCache), "utf8");
    const fetchesBeforeLegacy = modelFetches;
    const legacyCatalog = new ModelCatalog({
      ...config,
      availableModels: ["split-model"],
    });
    const refreshedFromLegacy = await legacyCatalog.ensureLoaded();
    assert.equal(modelFetches, fetchesBeforeLegacy + 1);
    assert.equal(refreshedFromLegacy[0].contextLength, 150_000);
    assert.equal(refreshedFromLegacy[0].inputLimit, 100_000);

    // Upgraded disk cache now skips /models in single-model mode and preserves inputLimit.
    const fetchesBeforeCacheCheck = modelFetches;
    const cachedCatalog = new ModelCatalog({
      ...config,
      availableModels: ["split-model"],
    });
    const cachedModels = await cachedCatalog.ensureLoaded();
    assert.equal(cachedModels.length, 1);
    assert.equal(cachedModels[0].inputLimit, 100_000);
    assert.equal(cachedModels[0].contextLength, 150_000);
    assert.equal(modelFetches, fetchesBeforeCacheCheck);

    // Saved inputLimit alone (without contextLength) fetches /models once to discover total contextLength,
    // then skips /models on subsequent runs using the upgraded disk cache.
    const savedOnlyDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-input-only-cache-"));
    try {
      const savedOnlyCfg = {
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: "test-key",
        model: "saved-input-only",
        availableModels: ["saved-input-only"],
        modelCatalog: { "saved-input-only": { inputLimit: 64_000 } },
        dataDir: savedOnlyDataDir,
      };
      const firstSavedOnly = new ModelCatalog(savedOnlyCfg);
      const discovered = await firstSavedOnly.ensureLoaded();
      assert.equal(modelFetches, fetchesBeforeCacheCheck + 1);
      assert.equal(discovered[0].inputLimit, 64_000);
      assert.equal(discovered[0].contextLength, 128_000);

      const secondSavedOnly = new ModelCatalog(savedOnlyCfg);
      const cachedSavedOnly = await secondSavedOnly.ensureLoaded();
      assert.equal(modelFetches, fetchesBeforeCacheCheck + 1);
      assert.equal(cachedSavedOnly[0].inputLimit, 64_000);
      assert.equal(cachedSavedOnly[0].contextLength, 128_000);
    } finally {
      fs.rmSync(savedOnlyDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("separate input limit avoids double-reserving output headroom while honoring both caps", () => {
  // 150k total / 100k input -> 50k dedicated output room. 40k output fits inside dedicated room.
  const splitReserve = resolveCompactionReserve(100_000, undefined, 40_000, 150_000);
  assert.equal(splitReserve, 15_000);
  assert.equal(compactionThreshold(100_000, splitReserve), 85_000);

  // GPT-5 shape: 400k total / 272k input -> 128k dedicated output room.
  const gpt5Reserve = resolveCompactionReserve(272_000, undefined, 128_000, 400_000);
  assert.equal(gpt5Reserve, 40_800);
  assert.equal(compactionThreshold(272_000, gpt5Reserve), 231_200);

  // Overlapping case: 150k total / 100k input, 70k required output exceeds 50k dedicated room by 20k.
  const overlapReserve = resolveCompactionReserve(100_000, undefined, 70_000, 150_000);
  assert.equal(overlapReserve, 20_000);
  assert.equal(compactionThreshold(100_000, overlapReserve), 80_000);

  // Explicit buffer respects both buffer and uncovered output overlap.
  assert.equal(resolveCompactionReserve(100_000, 5_000, 40_000, 150_000), 5_000);
  assert.equal(resolveCompactionReserve(100_000, 5_000, 70_000, 150_000), 20_000);

  // Shared-pool model (no separate input cap): preserves existing 40k output reservation.
  const sharedReserve = resolveCompactionReserve(150_000, undefined, 40_000, 150_000);
  assert.equal(sharedReserve, 40_000);
  assert.equal(compactionThreshold(150_000, sharedReserve), 110_000);

  // Boundary clamp: huge output request never yields zero or negative threshold.
  const tinyReserve = resolveCompactionReserve(1_000, undefined, 5_000, 1_500);
  assert.equal(tinyReserve, 999);
  assert.equal(compactionThreshold(1_000, tinyReserve), 1);

  // effectiveInputBudget honors min(inputLimit, totalContext - requiredOutput).
  assert.equal(effectiveInputBudget(100_000, 40_000, 150_000), 100_000);
  assert.equal(effectiveInputBudget(100_000, 70_000, 150_000), 80_000);
  assert.equal(effectiveInputBudget(150_000, 40_000, 150_000), 110_000);
  assert.equal(effectiveInputBudget(100_000, 200_000, 150_000), 1);

  // Summarizer transcript budgeting does not double-subtract dedicated output room.
  const mediumHistory = [
    { role: "user", content: "Request " + "a".repeat(45_000) },
    { role: "assistant", content: "Answer " + "b".repeat(45_000) },
  ];
  // ~22.5k tokens of conversation: fits full inside 30k input / 40k total with 10k output reserve,
  // but must downgrade inside a 30k shared pool (only 20k input left after 10k output reserve).
  const splitTranscript = selectCompactionTranscript(
    mediumHistory,
    undefined,
    undefined,
    30_000,
    10_000,
    undefined,
    [],
    40_000,
  );
  assert.equal(splitTranscript.level, "full");

  const sharedTranscript = selectCompactionTranscript(
    mediumHistory,
    undefined,
    undefined,
    30_000,
    10_000,
    undefined,
    [],
    30_000,
  );
  assert.notEqual(sharedTranscript.level, "full");

  // extraBody output limits override maxTokens for reserve math and are stripped from summarizer requests.
  assert.equal(
    effectiveRequestMaxOutputTokens({
      apiStyle: "chat",
      maxTokens: 16_000,
      extraBody: { max_tokens: 70_000, foo: "bar" },
    }),
    70_000,
  );
  assert.equal(
    effectiveRequestMaxOutputTokens({
      apiStyle: "responses",
      maxTokens: 16_000,
      extraBody: { max_output_tokens: 70_000 },
    }),
    70_000,
  );
  assert.deepEqual(
    stripExtraBodyOutputLimits({
      max_tokens: 70_000,
      max_completion_tokens: 60_000,
      max_output_tokens: 50_000,
      temperature: 0.2,
    }),
    { temperature: 0.2 },
  );
  assert.equal(
    compactionThreshold(
      100_000,
      resolveCompactionReserve(
        100_000,
        undefined,
        effectiveRequestMaxOutputTokens({ apiStyle: "chat", extraBody: { max_tokens: 70_000 } }),
        150_000,
      ),
    ),
    80_000,
  );
});

test("decoupled summaryMaxTokens succeeds with small keepRecentTokens and logs transparent warning on impossible budget", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-sum-decouple-ws-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-sum-decouple-data-"));
  const sockets = new Set();
  const mediumSummary = "## Summary\n" + "detail ".repeat(1_200); // ~2,100 tokens
  const server = http.createServer(async (request, response) => {
    for await (const _chunk of request) {
      // drain
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ index: 0, delta: { content: mediumSummary } }] }));
    response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    response.write(
      sse({ choices: [], usage: { prompt_tokens: 500, completion_tokens: 2_100, total_tokens: 2_600 } }),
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
    // Small keepRecentTokens (500) + 10% summary preset on 128k window (12,800 summary target, not crushed to 250).
    const config = {
      baseUrl,
      apiKey: "test-key",
      model: "fake-model",
      reasoningEffort: "off",
      contextWindow: 128_000,
      autoCompact: true,
      keepRecentTokens: 500,
      summaryMaxTokens: "10%",
      maxSteps: 8,
      requestTimeoutMs: 5000,
      shellTimeoutMs: 5000,
      dataDir,
      debug: false,
    };
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    assert.equal(core.rt.context.compactionSettings(session).keepRecentTokens, 500);
    assert.equal(core.rt.context.compactionSettings(session).summaryMaxTokens, 12_800);
    session.messages = [
      { role: "user", content: "Earlier work " + "x".repeat(4_000) },
      { role: "assistant", content: "Earlier result " + "y".repeat(4_000) },
    ];
    const debugLogs = [];
    const host = {
      async emit() {},
      async requestPermission() {
        return "allow";
      },
      debug(msg) {
        debugLogs.push(msg);
      },
    };
    const stop = await core.prompt(session, { text: "/compact" }, host, new AbortController().signal);
    assert.equal(stop, "end_turn");
    assert.equal(session.historySummary, mediumSummary.trim());

    // Zero vs tiny (1) vs large (25%) keepRecentTokens all keep default 3.125% (4,000) summary target on 128k.
    for (const keepCfg of [0, 1, "25%"]) {
      const checkCore = new HarnessCore(
        { ...config, keepRecentTokens: keepCfg, summaryMaxTokens: undefined },
        new SessionStore(dataDir, { snapshotFsync: false }),
      );
      const checkSession = await checkCore.newSession(workspace, [], undefined, { persist: false });
      assert.equal(checkCore.rt.context.compactionSettings(checkSession).summaryMaxTokens, 4_000);
    }

    // Impossible summaryMaxTokens (200k on 100k input-limited model) emits visible warning event with original 200000 value.
    const impossibleCore = new HarnessCore(
      {
        ...config,
        contextWindow: undefined,
        model: "split-100k",
        compactBuffer: 1,
        keepRecentTokens: 6_250,
        summaryMaxTokens: 200_000,
        modelCatalog: { "split-100k": { contextLength: 150_000, inputLimit: 100_000 } },
      },
      new SessionStore(dataDir, { snapshotFsync: false }),
    );
    const impossibleSession = await impossibleCore.newSession(workspace);
    assert.match(
      impossibleCore.rt.context.compactionSettings(impossibleSession).budgetWarning ?? "",
      /summaryMaxTokens \(200000\)/i,
    );
    impossibleSession.messages = [
      { role: "user", content: "Old task" },
      { role: "assistant", content: "Old result" },
    ];
    const impossibleEvents = [];
    const impossibleLogs = [];
    const impossibleStop = await impossibleCore.prompt(
      impossibleSession,
      { text: "/compact" },
      {
        async emit(event) {
          impossibleEvents.push(event);
        },
        async requestPermission() {
          return "allow";
        },
        debug(msg) {
          impossibleLogs.push(msg);
        },
      },
      new AbortController().signal,
    );
    assert.equal(impossibleStop, "end_turn");
    const warningEvents = impossibleEvents.filter((event) => event.type === "warning");
    assert.equal(warningEvents.length, 1, "runtime budget warning must be emitted once visibly");
    assert.match(warningEvents[0].message, /summaryMaxTokens \(200000\).*capping summary target/i);
    assert.ok(
      impossibleLogs.some((line) => /summaryMaxTokens \(200000\).*capping summary target/i.test(line)),
      `expected transparent budget warning in debug logs, got: ${impossibleLogs.join(" | ")}`,
    );

    // Default ACP host (sessionsLog: false, debug: false) delivers runtime warnings visibly without polluting transcript.
    const acpNotifications = [];
    const acpHost = makeAcpHost(
      {
        async notify(method, params) {
          acpNotifications.push({ method, params });
        },
      },
      impossibleSession.id,
      { ...config, sessionsLog: false, debug: false },
      {
        supportsCompaction: true,
        supportsElicitationForm: false,
        supportsElicitationUrl: false,
        supportsSubagents: false,
        supportsCursors: false,
        supportsRewind: false,
        supportsEndCursorRewind: false,
        supportsMcpAttribution: false,
        supportsTokenUsage: false,
      },
      impossibleSession,
    );
    const transcriptCountBefore = impossibleSession.transcript.length;
    await acpHost.emit({ type: "warning", message: warningEvents[0].message });
    assert.equal(impossibleSession.transcript.length, transcriptCountBefore, "warning must not pollute saved transcript");
    assert.ok(
      acpNotifications.some(
        (entry) =>
          entry.params?.update?.sessionUpdate === "agent_message_chunk" &&
          /Warning: .*summaryMaxTokens \(200000\)/.test(entry.params?.update?.content?.text ?? ""),
      ),
      "ACP host must surface runtime budget warning with default logging disabled",
    );

    // Default CLI host (debug: false) writes runtime warnings to stderr.
    const cliHost = new CliHost("split-100k", true, { isTTY: false, debug: false });
    const stderrChunks = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    };
    try {
      cliHost.emit({ type: "warning", message: warningEvents[0].message });
    } finally {
      process.stderr.write = originalWrite;
    }
    assert.ok(
      stderrChunks.some((line) => /\[warning\] .*summaryMaxTokens \(200000\)/.test(line)),
      "CLI host must print runtime budget warning to stderr by default",
    );
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("automatic compaction enforces combined keep+summary ceiling and counts active prompt in summary sizing", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-sum-enforce-ws-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-sum-enforce-data-"));
  const sockets = new Set();
  const capturedSummaryPrompts = [];
  let replySummary = "## Summary\nCompact summary.";
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    const messages = body?.messages ?? [];
    const isSummaryCall = messages.some(
      (m) =>
        typeof m?.content === "string" &&
        m.content.includes("working summary of an agent conversation"),
    );
    if (isSummaryCall) {
      capturedSummaryPrompts.push(messages.map((m) => String(m.content ?? "")).join("\n"));
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const text = isSummaryCall ? replySummary : "Done.";
    response.write(sse({ choices: [{ index: 0, delta: { content: text } }] }));
    response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    const completionTokens = Math.max(1, Math.ceil(text.length / 4));
    response.write(
      sse({ choices: [], usage: { prompt_tokens: 1_000, completion_tokens: completionTokens, total_tokens: 1_000 + completionTokens } }),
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
    // Combined keepRecentTokens (60k) + summaryMaxTokens (25k) plus overhead exceeds the 85k threshold.
    const config = {
      baseUrl,
      apiKey: "test-key",
      model: "fake-model",
      reasoningEffort: "off",
      contextWindow: 100_000,
      autoCompact: true,
      precomputeCompaction: false,
      keepRecentTokens: 60_000,
      summaryMaxTokens: 25_000,
      maxSteps: 4,
      requestTimeoutMs: 5000,
      shellTimeoutMs: 5000,
      dataDir,
      debug: false,
    };
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    // Four completed turns plus the current turn use about 90k tokens, above the 85k threshold.
    session.messages = [
      { role: "user", content: "turn-1 " + "a".repeat(40_000) },
      { role: "assistant", content: "resp-1 " + "b".repeat(40_000) },
      { role: "user", content: "turn-2 " + "c".repeat(40_000) },
      { role: "assistant", content: "resp-2 " + "d".repeat(40_000) },
      { role: "user", content: "turn-3 " + "e".repeat(40_000) },
      { role: "assistant", content: "resp-3 " + "f".repeat(40_000) },
      { role: "user", content: "turn-4 " + "g".repeat(40_000) },
      { role: "assistant", content: "resp-4 " + "h".repeat(40_000) },
      { role: "user", content: "current " + "z".repeat(40_000) },
    ];
    const events = [];
    const host = {
      async emit(event) {
        events.push(event);
      },
      async requestPermission() {
        return "allow";
      },
    };
    await core.rt.autoCompaction.autoCompactIfNeeded(session, host, new AbortController().signal, config, []);
    // Enforced compactionKeepRecentTokens must fold older turns so the compacted session fits below threshold.
    const postTokens = core.rt.context.estimatedContextTokens(session, []);
    assert.ok(
      postTokens <= 85_000,
      `expected post-compaction tokens (${postTokens}) to stay within the 85000-token threshold`,
    );
    assert.ok(
      events.some((e) => e.type === "warning" && /capping kept recent history/i.test(e.message)),
      "expected visible warning when kept recent history is capped to enforce combined budget",
    );

    // Large active prompt (~65k tokens on 100k window, threshold 85k) must shrink the summary ceiling inside
    // runCompaction AND reject reusing a larger precomputed summary.
    capturedSummaryPrompts.length = 0;
    const promptSizedSession = await core.newSession(workspace, [], undefined, {
      persist: false,
      config: { ...config, keepRecentTokens: 0, summaryMaxTokens: 30_000 },
    });
    const olderTurn = [
      { role: "user", content: "old " + "q".repeat(50_000) },
      { role: "assistant", content: "ans " + "r".repeat(50_000) },
    ];
    promptSizedSession.messages = [
      ...olderTurn,
      { role: "user", content: "huge active prompt " + "p".repeat(260_000) }, // ~65k tokens -> ~16k room left
    ];
    // Pre-seed a precomputed summary of ~20k tokens that exceeds the active-prompt-adjusted ceiling (~16k),
    // even though it would have fit the unadjusted 30k summaryMaxTokens.
    promptSizedSession.precomputedCompaction = {
      messages: [...olderTurn],
      historySummary: undefined,
      summary: "## Summary\n" + "stale ".repeat(14_000),
    };
    // First test: server returns a ~20k-token summary (smaller than unadjusted 30k, larger than active-prompt-adjusted ~16k).
    // runCompaction must reject it rather than storing an oversized summary.
    replySummary = "## Summary\n" + "oversized ".repeat(8_200);
    await core.rt.autoCompaction.autoCompactIfNeeded(
      promptSizedSession,
      host,
      new AbortController().signal,
      { ...config, keepRecentTokens: 0, summaryMaxTokens: 30_000 },
      [],
    );
    assert.ok(capturedSummaryPrompts.length >= 1, "oversized precomputed summary must be discarded in favor of fresh summary");
    assert.equal(
      promptSizedSession.historySummary,
      undefined,
      "summary exceeding active-prompt-adjusted ceiling must be rejected inside runCompaction",
    );

    // Second test: a compact summary that fits the active-prompt-adjusted ceiling succeeds cleanly.
    promptSizedSession.automaticCompactionAttempts = undefined;
    replySummary = "## Summary\nFresh compact summary sized for large active prompt.";
    await core.rt.autoCompaction.autoCompactIfNeeded(
      promptSizedSession,
      host,
      new AbortController().signal,
      { ...config, keepRecentTokens: 0, summaryMaxTokens: 30_000 },
      [],
    );
    assert.equal(promptSizedSession.historySummary, replySummary);

    // 1. Shared-window output reserve (maxTokens = 20k on 100k window -> 80k max input) must not be consumed.
    const outputReservedSession = await core.newSession(workspace, [], undefined, {
      persist: false,
      config: { ...config, contextWindow: 100_000, maxTokens: 20_000, keepRecentTokens: 6_250, summaryMaxTokens: 10_000 },
    });
    outputReservedSession.messages = [
      { role: "user", content: "x".repeat(340_000) }, // ~85k tokens > 80k input budget (< 100k window)
    ];
    const outputReservedPolicy = core.rt.context.compactionSettings(outputReservedSession, {
      tools: [],
      includeActivePrompt: true,
    });
    assert.equal(outputReservedPolicy.usableHistoryBudget, 0);
    assert.equal(outputReservedPolicy.compactionKeepRecentTokens, 0);
    assert.match(outputReservedPolicy.budgetWarning ?? "", /80000-token input budget/i);

    // 2. Active-turn compaction counts existing historySummary + retained completed turns as mandatory overhead.
    const activeTurnSession = await core.newSession(workspace, [], undefined, {
      persist: false,
      config: { ...config, contextWindow: 100_000, keepRecentTokens: 6_250, summaryMaxTokens: 30_000 },
    });
    activeTurnSession.historySummary = "h".repeat(120_000); // ~30k tokens
    activeTurnSession.lastCompaction = {
      trigger: "auto",
      compactedAt: new Date().toISOString(),
      compactedMessageCount: 2,
      keptMessageCount: 2,
      keptTurnCount: 1,
      compactionCount: 1,
    };
    activeTurnSession.messages = [
      { role: "user", content: "prev " + "a".repeat(80_000) }, // ~20k tokens
      { role: "assistant", content: "prev-ans " + "b".repeat(80_000) }, // ~20k tokens
      { role: "user", content: "active " + "c".repeat(24_000) }, // ~6k tokens -> ~76k+ preserved before active tool steps
    ];
    const activeTurnPolicy = core.rt.context.compactionSettings(activeTurnSession, {
      tools: [],
      includeActivePrompt: true,
      includePreservedHistory: true,
    });
    assert.ok(
      activeTurnPolicy.usableHistoryBudget < 10_000,
      `expected preserved historySummary + completed turns to shrink usableHistoryBudget (${activeTurnPolicy.usableHistoryBudget}) below 10k`,
    );
    assert.ok(
      activeTurnPolicy.summaryMaxTokens < 10_000,
      `expected active-turn summaryMaxTokens (${activeTurnPolicy.summaryMaxTokens}) to shrink below 10k`,
    );
    assert.equal(activeTurnPolicy.compactionKeepRecentTokens, 0);

    // 3. Learned tokenEstimateRatio scales retained completed turns in olderCompletedTurns.
    const ratioSession = await core.newSession(workspace, [], undefined, { persist: false });
    ratioSession.messages = [
      { role: "user", content: "turn1 " + "u".repeat(2_000) },
      { role: "assistant", content: "ans1 " + "v".repeat(2_000) },
      { role: "user", content: "turn2 " + "w".repeat(2_000) },
      { role: "assistant", content: "ans2 " + "x".repeat(2_000) },
      { role: "user", content: "active" },
    ];
    // Unscaled turn2 is ~1,040 tokens; with keepRecentTokens = 1,500 it is kept at ratio 1, but folded at ratio 2 (~2,080 tokens).
    ratioSession.tokenEstimateRatio = 1;
    const unscaledSplit = core.rt.compaction.olderCompletedTurns(ratioSession, 1_500);
    assert.equal(unscaledSplit.recent.length, 2, "turn2 should be kept verbatim at ratio 1");
    ratioSession.tokenEstimateRatio = 2;
    const scaledSplit = core.rt.compaction.olderCompletedTurns(ratioSession, 1_500);
    assert.equal(scaledSplit.recent.length, 0, "turn2 must be folded into older when learned tokenEstimateRatio doubles its size");
    assert.equal(scaledSplit.older.length, 4);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
