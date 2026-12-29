import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { HarnessCore } from "../dist/agent.js";
import { applyModelMetadata, ModelCatalog } from "../dist/catalog.js";
import { LlmError, extractMaxOutputLimit, isContextOverflowError, isOutputLimitError } from "../dist/llm.js";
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
    core.setSessionModel(hinted.session, "fake-model");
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
