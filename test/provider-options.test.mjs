import test from "node:test";
import { PNG } from "pngjs";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { HarnessCore } from "../dist/agent.js";
import { createSuggestionService } from "../dist/acp/appServices.js";
import { ModelCatalog, applyModelMetadata } from "../dist/catalog.js";
import { modelReasoningEfforts, modelReasoningOptions } from "../dist/providerProfile.js";
import { LlmError, extractMaxOutputLimit, formatModelUsageLog, isContextOverflowError, isExplicitPreviousResponseIdError, isOutputLimitError, isPreviousResponseIdError, normalizeAudioMime, normalizeMimeType, streamChatCompletion, toTokenUsage, totalPromptTokens } from "../dist/llm.js";
import { SessionStore } from "../dist/sessionStore.js";
import { toolCallsToWire } from "../dist/llm.js";

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pocket-harness-${name}-`));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function sse(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

async function readRequestBody(request) {
  let text = "";
  for await (const chunk of request) text += chunk.toString();
  return text.length === 0 ? undefined : JSON.parse(text);
}

function makeConfig(baseUrl, dataDir, overrides = {}) {
  return {
    baseUrl,
    apiKey: "sk-test",
    model: "fake-model",
    apiStyle: "chat",
    reasoningEffort: "off",
    requestRetries: 0,
    requestRetryDelayMs: 1,
    compactionModel: [],
    compactionModels: {},
    modelRoles: {},
    compactionEffort: "inherit",
    modelEfforts: {},
    autoCompact: false,
    precomputeCompaction: false,
    maxSteps: 8,
    maxTokens: undefined,
    temperature: undefined,
    requestTimeoutMs: 5000,
    shellTimeoutMs: 5000,
    webSearchUrl: "",
    dataDir,
    debug: false,
    ...overrides,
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
    async elicit() {
      return { action: "decline" };
    },
    debug() {},
  };
}

async function startRecordingServer(handler) {
  const sockets = new Set();
  const requests = [];
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method === "GET" && url.pathname === "/v1/models") {
      requests.push({ method: "GET", url: request.url, headers: request.headers });
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          data: [
            {
              id: "fake-model",
              name: "Fake Model",
              context_length: 65536,
              supported_endpoints: ["/chat/completions", "/responses"],
            },
          ],
        }),
      );
      return;
    }
    const body = await readRequestBody(request);
    const record = { method: request.method, url: request.url, headers: request.headers, body };
    requests.push(record);
    await handler(record, response);
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function sendChatOk(response, text = "ok") {
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  response.write(sse({ choices: [{ index: 0, delta: { content: text } }] }));
  response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
  response.write(
    sse({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }),
  );
  response.end("data: [DONE]\n\n");
}

function sendResponsesJson(response, payload) {
  response.writeHead(200, { "Content-Type": "application/json" });
  response.end(JSON.stringify(payload));
}

function mockProviderTransport(t, baseUrl, server) {
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input, options) => {
    const url = String(input);
    return originalFetch(url.startsWith(baseUrl) ? server.baseUrl + url.slice(baseUrl.length) : input, options);
  });
}

test("DeepSeek replays a plain reply after session reload and remembers explicit Off", async (t) => {
  const workspace = tempDir("deepseek-ws");
  const dataDir = tempDir("deepseek-data");
  const baseUrl = "https://api.deepseek.com/v1";
  let calls = 0;
  const server = await startRecordingServer(({ body }, response) => {
    calls++;
    if (calls === 1) {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(sse({ choices: [{ delta: { reasoning_content: "Reasoning\n" } }] }));
      response.write(sse({ choices: [{ delta: { reasoning_content: " with spaces " } }] }));
      response.write(sse({ choices: [{ delta: { content: "First answer" }, finish_reason: "stop" }] }));
      response.end("data: [DONE]\n\n");
      return;
    }
    const prior = body.messages.find((message) => message.content === "First answer");
    if (calls === 2 && prior?.reasoning_content !== "Reasoning\n with spaces ") {
      response.writeHead(400).end("missing prior reasoning_content");
      return;
    }
    sendChatOk(response);
  });
  mockProviderTransport(t, baseUrl, server);
  try {
    const config = makeConfig(baseUrl, dataDir, {
      model: "deepseek-v4-pro", reasoningEffort: undefined,
      modelCatalog: { "deepseek-v4-pro": { supportedEfforts: ["low", "high", "max"] } },
    });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    const host = makeHost([]);
    const signal = new AbortController().signal;
    await core.prompt(session, { text: "First" }, host, signal);
    assert.ok(server.requests[0].body.tools.length > 0);
    assert.equal(server.requests[0].body.thinking, undefined);
    const reloaded = await core.loadSessionAsync(session.id);
    assert.equal(await core.prompt(reloaded, { text: "Second" }, host, signal), "end_turn");
    assert.equal(server.requests[1].body.thinking, undefined);
    reloaded.reasoningEffort = "off";
    await core.persistSessionAsync(reloaded);
    const offSession = await core.loadSessionAsync(session.id);
    await core.prompt(offSession, { text: "Third" }, host, signal);
    assert.deepEqual(server.requests[2].body.thinking, { type: "disabled" });
    const defaultSession = await core.newSession(workspace);
    defaultSession.messages = [
      { role: "user", content: "Earlier question" },
      { role: "assistant", content: "Earlier answer" },
    ];
    await core.prompt(defaultSession, { text: "/compact" }, host, signal);
    assert.equal(defaultSession.historySummary, "ok");
    assert.equal(server.requests[3].body.thinking, undefined);
    assert.equal(server.requests[3].body.max_tokens, undefined);
    const legacy = await core.store.loadAsync(defaultSession.id);
    legacy.reasoningEffort = "off";
    await core.store.saveAsync(legacy);
    const legacySession = await core.loadSessionAsync(defaultSession.id);
    await core.prompt(legacySession, { text: "Resume a pre-upgrade session" }, host, signal);
    assert.equal(server.requests[4].body.thinking, undefined);
  } finally {
    await server.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("Gemini preserves sparse parallel tool signatures without leaking them to another endpoint", async (t) => {
  const baseUrl = "https://generativelanguage.googleapis.com/v1beta/openai";
  const signature = (value) => ({ google: { thought_signature: value } });
  let calls = 0;
  const server = await startRecordingServer(({ body }, response) => {
    if (++calls === 1) {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(sse({ choices: [{ delta: { extra_content: signature("message-signature"), tool_calls: [
        { index: 0, id: "call_a", function: { name: "read", arguments: "{" } },
        { index: 1, id: "call_b", function: { name: "list", arguments: "{}" } },
      ] } }] }));
      response.write(sse({ choices: [{ delta: { tool_calls: [
        { index: 0, function: { arguments: "}" }, extra_content: signature("signed-first-call") },
      ] }, finish_reason: "tool_calls" }] }));
      response.end("data: [DONE]\n\n");
      return;
    }
    if (calls === 2 && body.messages[1].tool_calls[0].extra_content?.google.thought_signature !== "signed-first-call") {
      response.writeHead(400).end("missing tool signature");
      return;
    }
    sendChatOk(response);
  });
  mockProviderTransport(t, baseUrl, server);
  try {
    const config = makeConfig(baseUrl, ".", { model: "gemini-3-flash-preview" });
    const history = [{ role: "user", content: "Call both tools" }];
    const signal = new AbortController().signal;
    const tools = ["read", "list"].map((name) => ({
      type: "function", function: { name, parameters: { type: "object" } },
    }));
    const first = await streamChatCompletion(config, history, tools, signal, () => {});
    history.push({ role: "assistant", content: null, tool_calls: toolCallsToWire(first.toolCalls), chatContinuation: first.chatContinuation });
    history.push({ role: "tool", content: "found", tool_call_id: "call_a" }, { role: "tool", content: "listed", tool_call_id: "call_b" });
    await streamChatCompletion(config, history, tools, signal, () => {});
    const assistant = server.requests[1].body.messages[1];
    assert.deepEqual(assistant.extra_content, signature("message-signature"));
    assert.deepEqual(assistant.tool_calls.map(({ id, extra_content }) => [id, extra_content]), [
      ["call_a", signature("signed-first-call")], ["call_b", undefined],
    ]);
    assert.equal(server.requests[1].body.reasoning_effort, undefined);
    await streamChatCompletion({ ...config, baseUrl: server.baseUrl }, history, tools, signal, () => {});
    assert.equal(server.requests[2].body.messages[1].extra_content, undefined);
    assert.equal(server.requests[2].body.messages[1].tool_calls[0].extra_content, undefined);
    assert.equal(server.requests[2].body.messages[1].tool_calls[0].googleThoughtSignature, undefined);
  } finally {
    await server.close();
  }
});

test("OpenRouter enables Claude caching and preserves request overrides", async (t) => {
  const baseUrl = "https://openrouter.ai/api/v1";
  const server = await startRecordingServer((_, response) => sendChatOk(response));
  mockProviderTransport(t, baseUrl, server);
  try {
    const model = "anthropic/claude-opus-4.6";
    const config = makeConfig(baseUrl, ".", {
      model, maxTokens: 512, modelCatalog: { [model]: { supportedEfforts: ["low", "high"] } },
    });
    const send = (cfg) => streamChatCompletion(cfg, [{ role: "user", content: "Hi" }], [], new AbortController().signal, () => {});
    await send(config);
    await send({ ...config, extraBody: { cache_control: null }, modelCatalog: { [model]: { maxTokensField: "max_tokens" } } });
    await send({ ...config, model: "google/gemini-3-flash-preview" });
    await send({ ...config, model: "~anthropic/claude-opus-latest" });
    assert.deepEqual(server.requests[0].body.cache_control, { type: "ephemeral" });
    assert.deepEqual(server.requests[0].body.reasoning, { effort: "none" });
    assert.equal(server.requests[0].body.max_completion_tokens, 512);
    assert.equal(server.requests[0].body.max_tokens, undefined);
    assert.equal(server.requests[1].body.cache_control, null);
    assert.equal(server.requests[1].body.max_tokens, 512);
    assert.equal(server.requests[1].body.max_completion_tokens, undefined);
    assert.equal(server.requests[2].body.cache_control, undefined);
    assert.deepEqual(server.requests[3].body.cache_control, { type: "ephemeral" });
  } finally {
    await server.close();
  }
});

test("Command Code exposes Off for models that advertise it in both Chat Completions and Responses modes", async (t) => {
  const baseUrl = "https://api.commandcode.ai/provider/v1";
  const server = await startRecordingServer((request, response) => {
    if (request.url.endsWith("/responses")) {
      sendResponsesJson(response, {
        id: "resp_cc_1",
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
        usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
      });
      return;
    }
    sendChatOk(response);
  });
  mockProviderTransport(t, baseUrl, server);
  try {
    const modelCatalog = {
      "deepseek/deepseek-v4-pro": { supportedEfforts: ["off", "low", "high", "max"] },
      "deepseek/deepseek-v4-flash-fast": { supportedEfforts: ["low", "high", "max"] },
      "MiniMaxAI/MiniMax-M3": { supportedEfforts: ["off"] },
    };
    const baseConfig = makeConfig(baseUrl, ".", { model: "deepseek/deepseek-v4-pro", modelCatalog });
    const responsesConfig = { ...baseConfig, apiStyle: "responses" };

    assert.deepEqual(modelReasoningOptions(baseConfig, "deepseek/deepseek-v4-pro"), ["off", "low", "high", "max"]);
    assert.deepEqual(modelReasoningEfforts(baseConfig, "deepseek/deepseek-v4-pro"), ["off", "low", "high", "max"]);
    assert.deepEqual(modelReasoningOptions(baseConfig, "deepseek/deepseek-v4-flash-fast"), ["low", "high", "max"]);
    assert.deepEqual(modelReasoningOptions(baseConfig, "MiniMaxAI/MiniMax-M3"), ["off"]);
    assert.deepEqual(modelReasoningOptions(responsesConfig, "deepseek/deepseek-v4-pro"), ["off", "low", "high", "max"]);
    assert.deepEqual(modelReasoningEfforts(responsesConfig, "deepseek/deepseek-v4-pro"), ["off", "low", "high", "max"]);
    assert.deepEqual(modelReasoningOptions(responsesConfig, "deepseek/deepseek-v4-flash-fast"), ["low", "high", "max"]);
    assert.deepEqual(modelReasoningOptions(responsesConfig, "MiniMaxAI/MiniMax-M3"), ["off"]);
    assert.deepEqual(
      modelReasoningOptions({ ...baseConfig, baseUrl: "https://api.example.com/v1" }, "deepseek/deepseek-v4-pro"),
      ["low", "high", "max"],
    );
    assert.deepEqual(
      modelReasoningOptions({ ...responsesConfig, baseUrl: "https://api.example.com/v1" }, "deepseek/deepseek-v4-pro"),
      ["low", "high", "max"],
    );

    const send = (cfg) => streamChatCompletion(cfg, [{ role: "user", content: "Hi" }], [], new AbortController().signal, () => {});
    await send({ ...baseConfig, reasoningEffort: "off" });
    await send({ ...baseConfig, reasoningEffort: "high" });
    await send({ ...baseConfig, reasoningEffort: undefined });
    await send({ ...baseConfig, model: "deepseek/deepseek-v4-flash-fast", reasoningEffort: "off" });
    await send({ ...baseConfig, model: "MiniMaxAI/MiniMax-M3", reasoningEffort: "off" });
    await send({ ...responsesConfig, reasoningEffort: "off" });
    await send({ ...responsesConfig, reasoningEffort: "high" });
    await send({ ...responsesConfig, reasoningEffort: undefined });
    await send({ ...responsesConfig, model: "deepseek/deepseek-v4-flash-fast", reasoningEffort: "off" });
    await send({ ...responsesConfig, model: "MiniMaxAI/MiniMax-M3", reasoningEffort: "off" });

    assert.equal(server.requests[0].body.reasoning_effort, "off");
    assert.equal(server.requests[0].body.thinking, undefined);
    assert.equal(server.requests[0].body.reasoning, undefined);
    assert.equal(server.requests[1].body.reasoning_effort, "high");
    assert.equal(server.requests[2].body.reasoning_effort, undefined);
    assert.equal(server.requests[3].body.reasoning_effort, undefined);
    assert.equal(server.requests[4].body.reasoning_effort, "off");

    assert.deepEqual(server.requests[5].body.reasoning, { effort: "none" });
    assert.equal(server.requests[5].body.reasoning_effort, undefined);
    assert.equal(server.requests[5].body.thinking, undefined);
    assert.deepEqual(server.requests[6].body.reasoning, { effort: "high", summary: "auto" });
    assert.equal(server.requests[7].body.reasoning, undefined);
    assert.equal(server.requests[8].body.reasoning, undefined);
    assert.deepEqual(server.requests[9].body.reasoning, { effort: "none" });
  } finally {
    await server.close();
  }
});

test("Command Code does not expose or send Off for live catalog models with reasoning: false", async (t) => {
  const baseUrl = "https://api.commandcode.ai/provider/v1";
  const dataDir = tempDir("commandcode-noreasoning");
  const requests = [];
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method === "GET" && url.pathname === "/provider/v1/models") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({
        data: [
          { id: "non-reasoning-a", reasoning: false },
          { id: "non-reasoning-b", supports_reasoning: false },
          { id: "non-reasoning-c", capabilities: { reasoning: false } },
          { id: "non-reasoning-d", compat: { supportsReasoningEffort: false } },
        ],
      }));
      return;
    }
    const body = await readRequestBody(request);
    requests.push(body);
    sendChatOk(response);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const localBase = `http://127.0.0.1:${server.address().port}/provider/v1`;
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input, options) => {
    const url = String(input);
    return originalFetch(url.startsWith(baseUrl) ? localBase + url.slice(baseUrl.length) : input, options);
  });
  try {
    const config = makeConfig(baseUrl, dataDir, { model: "non-reasoning-a", reasoningEffort: "off" });
    const catalog = new ModelCatalog(config);
    const models = await catalog.ensureLoaded();
    for (const id of ["non-reasoning-a", "non-reasoning-b", "non-reasoning-c", "non-reasoning-d"]) {
      const model = models.find((m) => m.id === id);
      assert.equal(model?.reasoning, false);
      assert.deepEqual(modelReasoningOptions(config, id, model), []);
      const target = { model: id, reasoningEffort: "off" };
      applyModelMetadata(target, config, models);
      assert.deepEqual(target.supportedEfforts, []);
      assert.equal(target.reasoningEffort, "default");
      await streamChatCompletion(
        { ...config, model: id, reasoningEffort: "off", requestSupportedEfforts: target.supportedEfforts },
        [{ role: "user", content: "Hi" }],
        [],
        new AbortController().signal,
        () => {},
      );
    }
    assert.equal(requests.length, 4);
    for (const body of requests) {
      assert.equal(body.reasoning_effort, undefined);
      assert.equal(body.thinking, undefined);
      assert.equal(body.reasoning, undefined);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    removeDir(dataDir);
  }
});

test("Command Code prompt suggestions send literal reasoning_effort off instead of none", async (t) => {
  const baseUrl = "https://api.commandcode.ai/provider/v1";
  const server = await startRecordingServer((_, response) => sendChatOk(response, '["Next step"]'));
  mockProviderTransport(t, baseUrl, server);
  try {
    const model = "deepseek/deepseek-v4-pro";
    const config = makeConfig(baseUrl, ".", { model, reasoningEffort: "high" });
    const session = {
      id: "sess-cc-suggest",
      model,
      config,
      transcript: [
        { role: "user", text: "Explain this" },
        { role: "assistant", text: "Here is the explanation." },
      ],
    };
    let resolveNotified;
    const notified = new Promise((resolve, reject) => {
      resolveNotified = resolve;
      setTimeout(() => reject(new Error("Timed out waiting for prompt_suggestions_update")), 5000).unref();
    });
    const service = createSuggestionService({
      config,
      core: { recordTokenUsage() {}, async persistSessionAsync() {} },
      sessions: new Map([[session.id, session]]),
      activePrompts: new Map(),
      async modelsForSession() {
        return [{ id: model, name: model, supportedEfforts: ["off", "low", "high", "max"] }];
      },
      async notifyDuringPrompt() {},
      clientSupportsPromptSuggestions: () => true,
      clientSupportsTokenUsage: () => false,
    });
    const fakeClient = {
      async notify(_method, params) {
        if (params?.update?.sessionUpdate === "prompt_suggestions_update") resolveNotified(params.update);
      },
    };
    service.publishSuggestions(session, fakeClient);
    const update = await notified;
    assert.deepEqual(update.suggestions.map((s) => s.prompt[0].text), ["Next step"]);
    assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0].body.reasoning_effort, "off");
    assert.equal(server.requests[0].body.thinking, undefined);
    assert.equal(server.requests[0].body.reasoning, undefined);
  } finally {
    await server.close();
  }
});

test("a text-only model rejects new images and can continue a session with earlier images", async () => {
  const workspace = tempDir("image-compat-ws");
  const dataDir = tempDir("image-compat-data");
  let rejectTextRequest = false;
  const server = await startRecordingServer((_, response) => {
    if (rejectTextRequest) {
      response.writeHead(413, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Payload too large" } }));
      return;
    }
    sendChatOk(response);
  });
  try {
    const config = makeConfig(server.baseUrl, dataDir, {
      model: "vision", modelCatalog: { vision: { supportsImages: true }, text: { supportsImages: false } },
    });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    const events = [];
    const host = makeHost(events);
    const signal = new AbortController().signal;
    const png = PNG.sync.write({ width: 1, height: 1, data: Buffer.alloc(4, 255) });
    const image = { mimeType: "image/png", data: png.toString("base64") };
    await core.prompt(session, { text: "Remember this image", images: [image] }, host, signal);
    core.setSessionModel(session, "text");
    const count = session.messages.length;
    await assert.rejects(core.prompt(session, { text: "Another image", images: [image] }, host, signal), /does not support image input/);
    assert.equal(session.messages.length, count);
    assert.equal(server.requests.length, 1);
    await core.prompt(session, { text: "Continue with text" }, host, signal);
    assert.match(JSON.stringify(server.requests[0].body.messages), /image_url/);
    assert.doesNotMatch(JSON.stringify(server.requests[1].body.messages), /image_url|Another image/);
    assert.match(JSON.stringify(server.requests[1].body.messages), /An image was omitted/);
    assert.ok(session.transcript.some((entry) => entry.parts?.some((part) => part.type === "image")));
    assert.ok(events.some((event) => event.type === "message_delta" && event.text.includes("Earlier images will be omitted")));

    const originalImageMessage = structuredClone(session.messages.find((message) =>
      Array.isArray(message.content) && message.content.some((part) => part.type === "image")));
    assert.ok(originalImageMessage);
    rejectTextRequest = true;
    await assert.rejects(
      core.prompt(session, { text: "Continue with a large text request. ".repeat(1000) }, host, signal),
      (error) => error.status === 413,
    );
    const rejectedRequests = server.requests.slice(2);
    assert.ok(rejectedRequests.length > 0);
    for (const { body } of rejectedRequests) {
      const messages = JSON.stringify(body.messages);
      assert.match(messages, /An image was omitted because the selected model does not support image input/);
      assert.doesNotMatch(messages, /image_url|This image was dropped because of size limits/);
    }
    const retainedImageMessage = session.messages.find((message) =>
      Array.isArray(message.content) && message.content.some((part) => part.type === "image"));
    assert.deepEqual(retainedImageMessage, originalImageMessage);
    assert.equal(session.learnedRequestByteLimit, undefined);

    rejectTextRequest = false;
    core.setSessionModel(session, "vision");
    await core.prompt(session, { text: "Look at the earlier image" }, host, signal);
    assert.match(JSON.stringify(server.requests.at(-1).body.messages), /image_url/);
  } finally {
    await server.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("read_file returns a text error for a PNG when the active model is text-only", async () => {
  const workspace = tempDir("image-tool-ws");
  const dataDir = tempDir("image-tool-data");
  const server = await startRecordingServer(({ body }, response) => {
    if (body.messages.at(-1).content !== "Read the PNG") {
      sendChatOk(response);
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ delta: { tool_calls: [{
      index: 0, id: "read_png", type: "function",
      function: { name: "read_file", arguments: '{"path":"shot.png"}' },
    }] }, finish_reason: "tool_calls" }] }));
    response.end("data: [DONE]\n\n");
  });
  try {
    fs.writeFileSync(path.join(workspace, "shot.png"), Buffer.from("89504e470d0a1a0a00000000", "hex"));
    const core = new HarnessCore(makeConfig(server.baseUrl, dataDir, {
      model: "text", modelCatalog: { text: { supportsImages: false } },
    }), new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    const outcome = await core.prompt(session, { text: "Read the PNG" }, makeHost([]), new AbortController().signal);
    assert.equal(outcome, "end_turn");
    const followup = server.requests[1].body.messages;
    assert.match(followup.find((message) => message.tool_call_id === "read_png").content, /does not support image input/);
    assert.doesNotMatch(JSON.stringify(followup), /image_url|An image was omitted/);
    assert.ok(session.messages.every((message) => !Array.isArray(message.content)));
  } finally {
    await server.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("per-call token usage includes measured cache and reasoning details", async () => {
  assert.deepEqual(toTokenUsage({ promptTokens: 100, completionTokens: 20, totalTokens: 999, cachedPromptTokens: 60, cacheCreationTokens: 5, reasoningTokens: 7 }), {
    totalTokens: 120, inputTokens: 100, outputTokens: 20, cachedReadTokens: 60, cachedWriteTokens: 5, thoughtTokens: 7,
  });
  assert.deepEqual(toTokenUsage({ totalTokens: 42, cachedPromptTokens: -1 }), { totalTokens: 42 });
  assert.equal(toTokenUsage({ promptTokens: 2 }), undefined);

  // Anthropic-style usage where promptTokens excludes cached read/write tokens.
  const anthropicWarm = {
    promptTokens: 100,
    completionTokens: 50,
    totalTokens: 150,
    cachedPromptTokens: 80_000,
    cacheCreationTokens: 500,
    cachedTokensExcludedFromPrompt: true,
  };
  assert.equal(totalPromptTokens(anthropicWarm), 80_600);
  assert.deepEqual(toTokenUsage(anthropicWarm), {
    totalTokens: 80_650,
    inputTokens: 80_600,
    outputTokens: 50,
    cachedReadTokens: 80_000,
    cachedWriteTokens: 500,
  });
  assert.match(
    formatModelUsageLog({ sessionId: "s1", scope: "main", model: "claude", usage: anthropicWarm }),
    /^hit=99\.3% in=80600 cached=80000 uncached=600 out=50 \|.*total_tokens=80650$/u,
  );

  // Provider-supplied undercounted total_tokens with omitted completionTokens must stay >= corrected input.
  const anthropicMissingOutput = {
    promptTokens: 100,
    cachedPromptTokens: 80_000,
    totalTokens: 100,
    cachedTokensExcludedFromPrompt: true,
  };
  assert.deepEqual(toTokenUsage(anthropicMissingOutput), {
    totalTokens: 80_100,
    inputTokens: 80_100,
    cachedReadTokens: 80_000,
  });
  assert.match(
    formatModelUsageLog({ sessionId: "s1", scope: "main", model: "claude", usage: anthropicMissingOutput }),
    /^hit=99\.9% in=80100 cached=80000 uncached=100 out=unknown \|.*total_tokens=80100$/u,
  );

  // Omitted cacheCreationTokens on a warm cache read must still compute total input and hit rate.
  const anthropicNoCreation = {
    promptTokens: 100,
    completionTokens: 50,
    cachedPromptTokens: 80_000,
    cachedTokensExcludedFromPrompt: true,
  };
  assert.equal(totalPromptTokens(anthropicNoCreation), 80_100);
  assert.deepEqual(toTokenUsage(anthropicNoCreation), {
    totalTokens: 80_150,
    inputTokens: 80_100,
    outputTokens: 50,
    cachedReadTokens: 80_000,
  });
  assert.match(
    formatModelUsageLog({ sessionId: "s1", scope: "main", model: "claude", usage: anthropicNoCreation }),
    /^hit=99\.9% in=80100 cached=80000 uncached=100 out=50 \|/u,
  );

  // Hostile / boundary inputs: negative components ignored, missing prompt returns undefined, overflow rejected.
  assert.equal(totalPromptTokens({ promptTokens: 10, cachedPromptTokens: -5, cacheCreationTokens: -3, cachedTokensExcludedFromPrompt: true }), 10);
  assert.equal(totalPromptTokens({ cachedPromptTokens: 500, cachedTokensExcludedFromPrompt: true }), undefined);
  assert.equal(toTokenUsage({
    promptTokens: Number.MAX_SAFE_INTEGER,
    cachedPromptTokens: 100,
    completionTokens: 5,
    cachedTokensExcludedFromPrompt: true,
  }), undefined);
});

test("provider requests encode audio and file attachments for each API style", async () => {
  const server = await startRecordingServer(async (record, response) => {
    if (record.url.includes("/responses")) {
      sendResponsesJson(response, { id: "resp_media", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }] });
    } else {
      sendChatOk(response);
    }
  });
  try {
    const config = makeConfig(server.baseUrl, ".");
    const parts = [
      { type: "text", text: "Inspect" },
      { type: "audio", data: "AQID", mimeType: "audio/mp3" },
      { type: "file", data: "BAUG", mimeType: "application/pdf", filename: "report.pdf", uri: "file:///report.pdf" },
    ];
    await streamChatCompletion(config, [{ role: "user", content: parts }], [], new AbortController().signal, () => {});
    assert.deepEqual(server.requests.at(-1).body.messages[0].content, [
      { type: "text", text: "Inspect" },
      { type: "input_audio", input_audio: { data: "AQID", format: "mp3" } },
      { type: "file", file: { filename: "report.pdf", file_data: "data:application/pdf;base64,BAUG" } },
    ]);
    const responseParts = [
      { type: "audio", data: "AQID", mimeType: "audio/webm" },
      { type: "file", data: "BAUG", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", filename: "report.docx", uri: "file:///report.docx" },
    ];
    await streamChatCompletion({ ...config, apiStyle: "responses" }, [{ role: "user", content: responseParts }], [], new AbortController().signal, () => {});
    assert.deepEqual(server.requests.at(-1).body.input[0].content, [
      { type: "input_audio", audio_url: "data:audio/webm;base64,AQID" },
      { type: "input_file", filename: "report.docx", file_data: "data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,BAUG" },
    ]);
    await assert.rejects(streamChatCompletion(config, [{ role: "user", content: responseParts }], [], new AbortController().signal, () => {}), /WAV and MP3/);
    assert.equal(normalizeMimeType(" APPLICATION/PDF ; charset=utf-8 "), "application/pdf");
    assert.equal(normalizeAudioMime("AUDIO/OGG; codecs=opus"), "audio/ogg");
    assert.equal(normalizeAudioMime("audio/x-wav; codecs=1"), "audio/wav");
    await streamChatCompletion(config, [{ role: "user", content: [
      { type: "image", data: "AAEC", mimeType: "IMAGE/PNG; name=shot.png" },
      { type: "audio", data: "AQID", mimeType: "AUDIO/WAV; codecs=1" },
      { type: "file", data: "BAUG", mimeType: "APPLICATION/PDF; charset=utf-8", filename: "doc.pdf", uri: "file:///doc.pdf" },
    ] }], [], new AbortController().signal, () => {});
    assert.deepEqual(server.requests.at(-1).body.messages[0].content, [
      { type: "image_url", image_url: { url: "data:image/png;base64,AAEC" } },
      { type: "input_audio", input_audio: { data: "AQID", format: "wav" } },
      { type: "file", file: { filename: "doc.pdf", file_data: "data:application/pdf;base64,BAUG" } },
    ]);
    await streamChatCompletion({ ...config, apiStyle: "responses" }, [{ role: "user", content: [
      { type: "image", data: "AAEC", mimeType: "IMAGE/PNG; name=shot.png" },
      { type: "audio", data: "AQID", mimeType: "AUDIO/OGG; codecs=opus" },
      { type: "file", data: "BAUG", mimeType: "APPLICATION/PDF; charset=utf-8", filename: "doc.pdf", uri: "file:///doc.pdf" },
      { type: "file", data: "BAUG", mimeType: 'text/csv; name="file;charset=utf-8;notes.csv"; charset=windows-1250', filename: "a.csv", uri: "file:///a.csv" },
      { type: "file", data: "BAUG", mimeType: 'text/csv; charset="ISO_8859-1:1987"', filename: "b.csv", uri: "file:///b.csv" },
      { type: "file", data: "6A==", mimeType: 'text/csv; charset="x-custom#1"', filename: "c.csv", uri: "file:///c.csv" },
    ] }], [], new AbortController().signal, () => {});
    const encodedContent = server.requests.at(-1).body.input[0].content;
    assert.deepEqual(encodedContent, [
      { type: "input_image", image_url: "data:image/png;base64,AAEC" },
      { type: "input_audio", audio_url: "data:audio/ogg;base64,AQID" },
      { type: "input_file", filename: "doc.pdf", file_data: "data:application/pdf;base64,BAUG" },
      { type: "input_file", filename: "a.csv", file_data: "data:text/csv;charset=windows-1250;base64,BAUG" },
      { type: "input_file", filename: "b.csv", file_data: "data:text/csv;charset=iso_8859-1:1987;base64,BAUG" },
      { type: "input_file", filename: "c.csv", file_data: "data:text/csv;charset=x-custom%231;base64,6A==" },
    ]);
    const decoded = new Uint8Array(await (await fetch(encodedContent.at(-1).file_data)).arrayBuffer());
    assert.deepEqual([...decoded], [0xe8]);
    const decodedUrl = new URL(encodedContent.at(-1).file_data);
    assert.equal(decodedUrl.hash, "");
  } finally {
    await server.close();
  }
});

test("provider headers, auth, query keys, body fields, max token field, and stream usage are configurable", async () => {
  const server = await startRecordingServer(async (record, response) => {
    if (record.url.startsWith("/v1/responses")) {
      sendResponsesJson(response, {
        id: "resp_direct",
        status: "completed",
        output: [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "responses ok" }],
          },
        ],
        usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
      });
      return;
    }
    sendChatOk(response, "chat ok");
  });
  try {
    const config = makeConfig(server.baseUrl, ".", {
      apiStyle: "chat",
      sessionId: "ph_provider123",
      apiKeyHeader: "x-api-key",
      apiKeyPrefix: "",
      apiKeyQueryParam: "key",
      sessionIdHeaders: ["x-session-id", "x-affinity"],
      extraHeaders: {
        "X-Account": "acct-42",
        "X-Session": "{sessionId}",
        "X-Model": "{model}",
      },
      serviceTier: "flex",
      providerRouting: { order: ["provider-a"], allow_fallbacks: false },
      extraBody: { global_extra: "yes", nested: { session: "{sessionId}" } },
      modelCatalog: { "fake-model": { maxTokensField: "max_completion_tokens" } },
      maxTokens: 777,
      includeStreamUsage: true,
    });
    const result = await streamChatCompletion(
      config,
      [{ role: "user", content: "hello" }],
      [],
      new AbortController().signal,
      () => {},
    );
    assert.equal(result.content, "chat ok");

    const chatRequest = server.requests.find((request) => request.url.includes("/chat/completions"));
    const chatUrl = new URL(chatRequest.url, server.baseUrl);
    assert.equal(chatUrl.searchParams.get("key"), "sk-test");
    assert.equal(chatRequest.headers["x-api-key"], "sk-test");
    assert.equal(chatRequest.headers.authorization, undefined);
    assert.equal(chatRequest.headers["x-session-id"], "ph_provider123");
    assert.equal(chatRequest.headers["x-affinity"], "ph_provider123");
    assert.equal(chatRequest.headers["x-account"], "acct-42");
    assert.equal(chatRequest.headers["x-session"], "ph_provider123");
    assert.equal(chatRequest.headers["x-model"], "fake-model");
    assert.equal(chatRequest.body.service_tier, "flex");
    assert.deepEqual(chatRequest.body.provider, {
      order: ["provider-a"],
      allow_fallbacks: false,
    });
    assert.equal(chatRequest.body.global_extra, "yes");
    assert.deepEqual(chatRequest.body.nested, { session: "ph_provider123" });
    assert.equal(chatRequest.body.max_completion_tokens, 777);
    assert.equal(chatRequest.body.max_tokens, undefined);
    assert.deepEqual(chatRequest.body.stream_options, { include_usage: true });

    const responsesConfig = {
      ...config,
      apiStyle: "responses",
      responsesPreviousResponseId: true,
      previousResponseId: "resp_previous",
      extraHeaders: { "X-Session": "{sessionId}" },
    };
    const responsesResult = await streamChatCompletion(
      responsesConfig,
      [
        { role: "user", content: "prior" },
        {
          role: "assistant",
          content: "old answer",
          reasoning_items: [
            { type: "reasoning", id: "rs_replay", encrypted_content: "enc-replay" },
          ],
        },
        { role: "user", content: "next" },
      ],
      [],
      new AbortController().signal,
      () => {},
    );
    assert.equal(responsesResult.content, "responses ok");
    assert.equal(responsesResult.responseId, "resp_direct");
    assert.equal(responsesResult.outputItems.length, 1);
    const responsesRequest = server.requests.find((request) => request.url.includes("/responses"));
    assert.equal(responsesRequest.body.store, true);
    assert.equal(responsesRequest.body.previous_response_id, "resp_previous");
    assert.equal(responsesRequest.body.max_output_tokens, 777);
    assert.equal(responsesRequest.body.global_extra, "yes");
    assert.equal(responsesRequest.body.service_tier, "flex");
    assert.ok(
      responsesRequest.body.input.some(
        (item) => item.type === "reasoning" && item.encrypted_content === "enc-replay",
      ),
    );

    const noReplayConfig = { ...responsesConfig, replayReasoningItems: false };
    await streamChatCompletion(
      noReplayConfig,
      [
        { role: "user", content: "prior" },
        {
          role: "assistant",
          content: "old answer",
          reasoning_items: [
            { type: "reasoning", id: "rs_replay", encrypted_content: "enc-replay" },
          ],
        },
        { role: "user", content: "next" },
      ],
      [],
      new AbortController().signal,
      () => {},
    );
    const noReplayRequest = server.requests
      .filter((request) => request.url.includes("/responses"))
      .at(-1);
    assert.equal(
      noReplayRequest.body.input.some((item) => item.type === "reasoning"),
      false,
    );

    const catalog = new ModelCatalog({
      ...config,
      apiStyle: "chat",
    });
    const models = await catalog.ensureLoaded();
    assert.equal(models.some((model) => model.id === "fake-model"), true);
    const modelsRequest = server.requests.find((request) => request.method === "GET");
    assert.ok(modelsRequest);
    assert.equal(modelsRequest.headers["x-api-key"], "sk-test");
    assert.equal(new URL(modelsRequest.url, server.baseUrl).searchParams.get("key"), "sk-test");
    assert.equal(modelsRequest.headers["x-account"], "acct-42");
  } finally {
    await server.close();
  }
});

test("agent sends session affinity headers and chains previous_response_id with delta input", async () => {
  const workspace = tempDir("provider-chain-ws");
  const dataDir = tempDir("provider-chain-data");
  let responseCounter = 0;
  const handler = async (record, response) => {
    if (record.body.previous_response_id === undefined) {
      responseCounter += 1;
      sendResponsesJson(response, {
        id: `resp_${responseCounter}`,
        status: "completed",
        output: [
          {
            type: "reasoning",
            id: "rs_first",
            encrypted_content: "enc-first",
            summary: [],
          },
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "First reply" }],
          },
        ],
        usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105 },
      });
      return;
    }
    sendResponsesJson(response, {
      id: `resp_${responseCounter + 1}`,
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Second reply" }],
        },
      ],
      usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105 },
    });
  };
  const server = await startRecordingServer(handler);
  try {
    const config = makeConfig(server.baseUrl, dataDir, {
      apiStyle: "responses",
      sessionIdHeaders: undefined,
      extraHeaders: undefined,
      responsesPreviousResponseId: true,
      replayReasoningItems: true,
    });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    const events = [];
    const signal = new AbortController().signal;
    assert.equal(
      await core.prompt(session, { text: "First" }, makeHost(events), signal),
      "end_turn",
    );
    const firstRequest = server.requests.at(-1);
    assert.equal(firstRequest.headers["commandcode-session-id"], session.id);
    assert.equal(firstRequest.headers["x-session-id"], session.id);
    assert.equal(firstRequest.headers["x-opencode-session"], session.id);
    assert.equal(firstRequest.body.previous_response_id, undefined);
    assert.equal(firstRequest.body.store, true);
    const persistedAfterFirst = await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync(session.id);
    assert.equal(persistedAfterFirst.providerResponseId, "resp_1");
    assert.equal(persistedAfterFirst.providerResponseNextInputIndex, 2);

    assert.equal(
      await core.prompt(session, { text: "Second" }, makeHost(events), signal),
      "end_turn",
    );
    const secondRequest = server.requests.at(-1);
    assert.equal(secondRequest.body.previous_response_id, "resp_1");
    assert.equal(secondRequest.body.store, true);
    assert.deepEqual(secondRequest.body.input, [
      { role: "user", content: "Second" },
    ]);
    assert.equal(secondRequest.headers["x-session-id"], session.id);
    const persistedAfterSecond = await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync(session.id);
    assert.equal(persistedAfterSecond.providerResponseId, "resp_2");
  } finally {
    await server.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("agent replays encrypted reasoning items with stateless Responses requests", async () => {
  const workspace = tempDir("provider-replay-ws");
  const dataDir = tempDir("provider-replay-data");
  const handler = async (record, response) => {
    sendResponsesJson(response, {
      id: `resp_${server.requests.length}`,
      status: "completed",
      output: [
        {
          type: "reasoning",
          id: "rs_stateless",
          encrypted_content: "enc-stateless",
          summary: [],
        },
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Stateless reply" }],
        },
      ],
      usage: { input_tokens: 50, output_tokens: 5, total_tokens: 55 },
    });
  };
  const server = await startRecordingServer(handler);
  try {
    const config = makeConfig(server.baseUrl, dataDir, {
      apiStyle: "responses",
      responsesPreviousResponseId: false,
      replayReasoningItems: true,
    });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    const events = [];
    const signal = new AbortController().signal;
    await core.prompt(session, { text: "First" }, makeHost(events), signal);
    assert.equal(session.messages[1].reasoning_items[0].encrypted_content, "enc-stateless");
    await core.prompt(session, { text: "Follow up" }, makeHost(events), signal);
    const secondRequest = server.requests.at(-1);
    assert.equal(secondRequest.body.store, false);
    assert.equal(secondRequest.body.previous_response_id, undefined);
    const reasoningIndex = secondRequest.body.input.findIndex(
      (item) => item.type === "reasoning" && item.encrypted_content === "enc-stateless",
    );
    assert.ok(reasoningIndex >= 0);
    const assistantIndex = secondRequest.body.input.findIndex(
      (item) => item.role === "assistant" && item.content === "Stateless reply",
    );
    assert.ok(reasoningIndex < assistantIndex);
  } finally {
    await server.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("agent omits replayed reasoning items when replayReasoningItems is false", async () => {
  const workspace = tempDir("provider-noreplay-ws");
  const dataDir = tempDir("provider-noreplay-data");
  let calls = 0;
  const handler = async (_record, response) => {
    calls += 1;
    sendResponsesJson(response, {
      id: `resp_${calls}`,
      status: "completed",
      output: [
        { type: "reasoning", id: "rs_x", encrypted_content: "enc-x", summary: [] },
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Reply" }],
        },
      ],
      usage: { input_tokens: 50, output_tokens: 5, total_tokens: 55 },
    });
  };
  const server = await startRecordingServer(handler);
  try {
    const config = makeConfig(server.baseUrl, dataDir, {
      apiStyle: "responses",
      responsesPreviousResponseId: false,
      replayReasoningItems: false,
    });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    const host = makeHost([]);
    const signal = new AbortController().signal;
    await core.prompt(session, { text: "First" }, host, signal);
    assert.equal(session.messages[1].reasoning_items, undefined);
    await core.prompt(session, { text: "Second" }, host, signal);
    const secondRequest = server.requests.at(-1);
    assert.equal(
      secondRequest.body.input.some((item) => item.type === "reasoning"),
      false,
    );
  } finally {
    await server.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("previous response id errors are classified narrowly", async () => {
  assert.equal(
    isPreviousResponseIdError(
      new LlmError(
        'Model request failed with HTTP 400: {"error":{"code":"previous_response_not_found","message":"Previous response not found."}}',
        { status: 400, code: "previous_response_not_found" },
      ),
    ),
    true,
  );
  assert.equal(
    isPreviousResponseIdError(
      new LlmError("Previous response with id 'resp_1' was not stored or has expired.", {
        status: 404,
        code: "invalid_request_error",
      }),
    ),
    true,
  );
  assert.equal(
    isExplicitPreviousResponseIdError(
      new LlmError("Unsupported parameter: 'previous_response_id'", {
        status: 400,
        code: "invalid_request_error",
      }),
    ),
    true,
  );
  assert.equal(
    isPreviousResponseIdError(
      new LlmError("The previous_response.id does not exist for this project.", {
        status: 400,
      }),
    ),
    true,
  );
  assert.equal(
    isPreviousResponseIdError(
      new LlmError(
        'Model request failed with HTTP 400: {"error":{"message":"The provider rejected this request (type: invalid_request_error).","type":"invalid_request_error"}}',
        { status: 400, code: "invalid_request_error" },
      ),
    ),
    true,
  );
  assert.equal(
    isExplicitPreviousResponseIdError(
      new LlmError(
        'Model request failed with HTTP 400: {"error":{"code":"previous_response_not_found","message":"Previous response not found."}}',
        { status: 400, code: "previous_response_not_found" },
      ),
    ),
    true,
  );
  assert.equal(
    isExplicitPreviousResponseIdError(
      new LlmError(
        'Model request failed with HTTP 400: {"error":{"message":"The provider rejected this request (type: invalid_request_error).","type":"invalid_request_error"}}',
        { status: 400, code: "invalid_request_error" },
      ),
    ),
    false,
  );
  assert.equal(
    isPreviousResponseIdError(
      new LlmError("Invalid model parameter", { status: 400, code: "invalid_request_error" }),
    ),
    false,
  );
  assert.equal(
    isPreviousResponseIdError(new LlmError("Rate limited", { status: 429 })),
    false,
  );
});

test("agent falls back to full history when previous_response_id is rejected", async () => {
  const workspace = tempDir("provider-fallback-ws");
  const dataDir = tempDir("provider-fallback-data");
  const state = { rejectNextChain: true };
  const handler = async (record, response) => {
    if (record.body.previous_response_id !== undefined) {
      if (state.rejectNextChain) {
        state.rejectNextChain = false;
        response.writeHead(400, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({
            error: {
              code: "previous_response_not_found",
              message: "Previous response not found or expired.",
            },
          }),
        );
        return;
      }
      sendResponsesJson(response, {
        id: "resp_unexpected_chain",
        status: "completed",
        output: [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Unexpected chain." }],
          },
        ],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      });
      return;
    }
    const userText = Array.isArray(record.body.input)
      ? record.body.input
          .filter((item) => item.role === "user")
          .map((item) => (typeof item.content === "string" ? item.content : ""))
          .at(-1)
      : "";
    sendResponsesJson(response, {
      id: `resp_${server.requests.length}`,
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: `${userText || "First"} reply` }],
        },
      ],
      usage: { input_tokens: 30, output_tokens: 5, total_tokens: 35 },
    });
  };
  const server = await startRecordingServer(handler);
  try {
    const config = makeConfig(server.baseUrl, dataDir, {
      apiStyle: "responses",
      responsesPreviousResponseId: true,
      replayReasoningItems: true,
    });
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore(config, store);
    const session = await core.newSession(workspace);
    const events = [];
    const debug = [];
    const host = {
      async emit(event) {
        events.push(event);
      },
      async requestPermission() {
        return "allow";
      },
      debug(message) {
        debug.push(message);
      },
    };
    const signal = new AbortController().signal;
    assert.equal(
      await core.prompt(session, { text: "First" }, host, signal),
      "end_turn",
    );
    assert.equal(session.providerResponseState.responseId.startsWith("resp_"), true);

    assert.equal(
      await core.prompt(session, { text: "Second" }, host, signal),
      "end_turn",
    );
    assert.equal(server.requests.length, 3);
    const chainAttempt = server.requests[1];
    assert.equal(chainAttempt.body.previous_response_id, "resp_1");
    const fallbackRequest = server.requests[2];
    assert.equal(fallbackRequest.body.previous_response_id, undefined);
    assert.ok(
      fallbackRequest.body.input.some(
        (item) => item.role === "assistant" && item.content === "First reply",
      ),
    );
    assert.ok(
      fallbackRequest.body.input.some(
        (item) => item.role === "user" && item.content === "Second",
      ),
    );
    assert.equal(session.responsesChainingDisabled, true);
    assert.equal(session.providerResponseState, undefined);
    assert.ok(debug.some((message) => message.includes("previous_response_id was rejected")));
    const persisted = await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync(session.id);
    assert.equal(persisted.providerResponseId, undefined);

    assert.equal(
      await core.prompt(session, { text: "Third" }, host, signal),
      "end_turn",
    );
    assert.equal(server.requests.length, 4);
    assert.equal(server.requests[3].body.previous_response_id, undefined);
    assert.ok(
      server.requests[3].body.input.some(
        (item) => item.role === "assistant" && item.content === "Second reply",
      ),
    );
  } finally {
    await server.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("provider cache usage fields are parsed and exposed in usage events", async () => {
  let call = 0;
  const handler = async (record, response) => {
    call += 1;
    if (record.url.includes("/responses")) {
      sendResponsesJson(response, {
        id: `resp_cache_${call}`,
        status: "completed",
        output: [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "responses cache" }],
          },
        ],
        usage: {
          input_tokens: 100,
          output_tokens: 5,
          total_tokens: 105,
          input_tokens_details: { cached_tokens: 55 },
          cache_creation_input_tokens: 11,
        },
      });
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (call === 1) {
      response.write(sse({ choices: [{ index: 0, delta: { content: "openai cache" } }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      response.write(
        sse({
          choices: [],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 5,
            total_tokens: 105,
            prompt_tokens_details: { cached_tokens: 60 },
          },
        }),
      );
    } else {
      response.write(sse({ choices: [{ index: 0, delta: { content: "deepseek cache" } }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      response.write(
        sse({
          choices: [],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 5,
            total_tokens: 105,
            prompt_cache_hit_tokens: 70,
            prompt_cache_miss_tokens: 30,
            cache_creation_input_tokens: 12,
          },
        }),
      );
    }
    response.end("data: [DONE]\n\n");
  };
  const server = await startRecordingServer(handler);
  try {
    const baseConfig = makeConfig(server.baseUrl, ".");
    const openAi = await streamChatCompletion(
      { ...baseConfig, apiStyle: "chat" },
      [{ role: "user", content: "hi" }],
      [],
      new AbortController().signal,
      () => {},
    );
    assert.equal(openAi.usage.cachedPromptTokens, 60);
    assert.equal(openAi.usage.cacheCreationTokens, undefined);

    const deepSeek = await streamChatCompletion(
      { ...baseConfig, apiStyle: "chat" },
      [{ role: "user", content: "hi" }],
      [],
      new AbortController().signal,
      () => {},
    );
    assert.equal(deepSeek.usage.cachedPromptTokens, 70);
    assert.equal(deepSeek.usage.promptCacheHitTokens, 70);
    assert.equal(deepSeek.usage.promptCacheMissTokens, 30);
    assert.equal(deepSeek.usage.cacheCreationTokens, 12);

    const responses = await streamChatCompletion(
      { ...baseConfig, apiStyle: "responses" },
      [{ role: "user", content: "hi" }],
      [],
      new AbortController().signal,
      () => {},
    );
    assert.equal(responses.usage.cachedPromptTokens, 55);
    assert.equal(responses.usage.cacheCreationTokens, 11);
  } finally {
    await server.close();
  }
});

test("agent usage events and debug output include cache hit fields", async () => {
  const workspace = tempDir("provider-cache-ws");
  const dataDir = tempDir("provider-cache-data");
  const handler = async (_record, response) => {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ index: 0, delta: { content: "cached reply" } }] }));
    response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    response.write(
      sse({
        choices: [],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 5,
          total_tokens: 105,
          prompt_tokens_details: { cached_tokens: 64 },
        },
      }),
    );
    response.end("data: [DONE]\n\n");
  };
  const server = await startRecordingServer(handler);
  try {
    const config = makeConfig(server.baseUrl, dataDir, { apiStyle: "chat", sessionsLog: true });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    const events = [];
    const debug = [];
    const host = {
      async emit(event) {
        events.push(event);
      },
      async requestPermission() {
        return "allow";
      },
      debug(message) {
        debug.push(message);
      },
    };
    await core.prompt(session, { text: "Hi" }, host, new AbortController().signal);
    const usageEvent = events.filter((event) => event.type === "usage_update").at(-1);
    assert.equal(usageEvent.cachedPromptTokens, 64);
    assert.equal(session.lastCacheUsage.cachedPromptTokens, 64);
    const sessionsLog = fs.readFileSync(path.join(dataDir, "sessions.log"), "utf8");
    assert.match(sessionsLog, /\[TOKENS\].*cached_prompt_tokens=64/u);
    assert.equal(debug.some((message) => message.includes("Model cache usage")), false);
  } finally {
    await server.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("Anthropic-style cached token usage tracks full context and triggers automatic compaction", async () => {
  const workspace = tempDir("anthropic-cache-compact-ws");
  const dataDir = tempDir("anthropic-cache-compact-data");
  let mainCalls = 0;
  let summaryCalls = 0;
  const handler = async (record, response) => {
    const messages = record.body?.messages ?? [];
    const firstSystem = messages[0]?.content ?? "";
    const lastUser = messages.at(-1)?.content ?? "";
    const isSummaryRequest =
      (typeof firstSystem === "string" && firstSystem.includes("concise but complete working summary")) ||
      (typeof lastUser === "string" && lastUser.includes("## User requests, follow-ups, goals, constraints"));
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (isSummaryRequest) {
      summaryCalls += 1;
      response.write(sse({ choices: [{ index: 0, delta: { content: "## User requests, follow-ups, goals, constraints\n- Keep tracking cached context." } }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      response.write(sse({ choices: [], usage: { input_tokens: 400, output_tokens: 30 } }));
      response.end("data: [DONE]\n\n");
      return;
    }
    mainCalls += 1;
    response.write(sse({ choices: [{ index: 0, delta: { content: `reply ${mainCalls} ${"detail ".repeat(80)}` } }] }));
    response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    if (mainCalls === 1) {
      // Cold cache write using prompt_tokens > cache_creation_input_tokens and no cache_read_input_tokens.
      response.write(
        sse({
          choices: [],
          usage: {
            prompt_tokens: 25_000,
            cache_creation_input_tokens: 15_000,
            completion_tokens: 20,
            total_tokens: 25_020,
          },
        }),
      );
    } else if (mainCalls === 2) {
      // High cache-hit turn over the 80,000-token compaction threshold (contextWindow 100k - compactBuffer 20k)
      // with an undercounted proxy total_tokens.
      response.write(
        sse({
          choices: [],
          usage: {
            input_tokens: 120,
            cache_read_input_tokens: 84_500,
            cache_creation_input_tokens: 380,
            output_tokens: 50,
            total_tokens: 170,
          },
        }),
      );
    } else {
      // Missing completion count with an undercounted total_tokens.
      response.write(
        sse({
          choices: [],
          usage: {
            input_tokens: 200,
            cache_read_input_tokens: 4_800,
            total_tokens: 200,
          },
        }),
      );
    }
    response.end("data: [DONE]\n\n");
  };
  const server = await startRecordingServer(handler);
  try {
    const config = makeConfig(server.baseUrl, dataDir, {
      apiStyle: "chat",
      contextWindow: 100_000,
      compactBuffer: 20_000,
      keepRecentTokens: 100,
      autoCompact: true,
      precomputeCompaction: false,
      sessionsLog: true,
    });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    const events = [];
    const host = {
      async emit(event) {
        events.push(event);
      },
      async requestPermission() {
        return "allow";
      },
    };

    // Turn 1: cold cache write reports 40,000 total input tokens.
    await core.prompt(session, { text: `First turn ${"context ".repeat(120)}` }, host, new AbortController().signal);
    assert.equal(session.providerPromptTokens, 40_000);
    assert.equal(session.tokenUsage.inputTokens, 40_000);
    assert.equal(session.tokenUsage.totalTokens, 40_020);
    assert.equal(summaryCalls, 0);

    // Turn 2: warm cache read reports 85,000 total input tokens without slamming tokenEstimateRatio to 0.25.
    await core.prompt(session, { text: "Second turn" }, host, new AbortController().signal);
    assert.equal(session.providerPromptTokens, 85_000);
    assert.ok(session.tokenEstimateRatio > 0.25, `expected healthy ratio, got ${session.tokenEstimateRatio}`);
    const turn2Usage = events.filter((event) => event.type === "usage_update").at(-1);
    assert.ok(turn2Usage.used >= 85_000, `expected used >= 85000, got ${turn2Usage.used}`);
    const turn2TokenEvent = events.filter((event) => event.type === "token_usage").at(-1);
    assert.deepEqual(turn2TokenEvent.usage, {
      totalTokens: 85_050,
      inputTokens: 85_000,
      outputTokens: 50,
      cachedReadTokens: 84_500,
      cachedWriteTokens: 380,
    });

    // Turn 3: because full cached context (85,000+) exceeded the 80,000 threshold, auto-compaction triggers.
    await core.prompt(session, { text: "Third turn" }, host, new AbortController().signal);
    assert.equal(summaryCalls, 1, "automatic compaction must trigger once cached+uncached prompt exceeds threshold");
    assert.ok(events.some((event) => event.type === "compaction_started"));
    assert.ok(events.some((event) => event.type === "compaction_completed"));
    assert.ok(session.historySummary && session.historySummary.includes("Keep tracking cached context"));

    const turn3TokenEvent = events.filter((event) => event.type === "token_usage").at(-1);
    assert.deepEqual(turn3TokenEvent.usage, {
      totalTokens: 5_000,
      inputTokens: 5_000,
      cachedReadTokens: 4_800,
    });

    const sessionsLog = fs.readFileSync(path.join(dataDir, "sessions.log"), "utf8");
    assert.match(sessionsLog, /\[TOKENS\] hit=unknown in=40000 cached=unknown uncached=40000 out=20 \|.*total_tokens=40020$/mu);
    assert.match(sessionsLog, /\[TOKENS\] hit=99\.4% in=85000 cached=84500 uncached=500 out=50 \|.*total_tokens=85050$/mu);
    assert.match(sessionsLog, /\[TOKENS\] hit=96\.0% in=5000 cached=4800 uncached=200 out=unknown \|.*total_tokens=5000$/mu);
  } finally {
    await server.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("extraHeaders override auth headers case-insensitively and chat omits Responses-only fields", async () => {
  const server = await startRecordingServer(async (_record, response) => {
    sendChatOk(response, "ok");
  });
  try {
    const config = makeConfig(server.baseUrl, ".", {
      apiKey: "sk-test",
      apiStyle: "chat",
      extraHeaders: { authorization: "Token custom" },
    });
    const result = await streamChatCompletion(
      config,
      [
        {
          role: "assistant",
          content: "prior",
          reasoning_items: [{ type: "reasoning", id: "rs_1", encrypted_content: "secret" }],
        },
        { role: "user", content: "hi" },
      ],
      [],
      new AbortController().signal,
      () => {},
    );
    assert.equal(result.content, "ok");
    const request = server.requests.find((entry) => entry.url.includes("/chat/completions"));
    assert.equal(request.headers.authorization, "Token custom");
    assert.equal(
      request.body.messages.some((message) => Object.hasOwn(message, "reasoning_items")),
      false,
    );
  } finally {
    await server.close();
  }
});

test("streaming requests use an idle timeout instead of killing active long streams, and catalog retries after cooldown", async () => {
  let modelsAttempts = 0;
  const server = http.createServer(async (request, response) => {
    if (request.url === "/v1/models") {
      modelsAttempts += 1;
      if (modelsAttempts === 1) {
        response.writeHead(503, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: "booting" } }));
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "live-model", name: "Live Model" }] }));
      return;
    }
    const body = await readRequestBody(request);
    if (body?.messages?.[0]?.content === "slow-error") {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.write('{"error":{"message":');
      await new Promise((resolve) => setTimeout(resolve, 120));
      response.write('"slow ');
      await new Promise((resolve) => setTimeout(resolve, 120));
      response.end('bad request"}}');
      return;
    }
    if (body?.messages?.[0]?.content === "slow-json") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.write('{"choices":[{"finish_reason":"stop","message":{"role":"assistant",');
      await new Promise((resolve) => setTimeout(resolve, 120));
      response.write('"content":"chunked ');
      await new Promise((resolve) => setTimeout(resolve, 120));
      response.end('json"}}]}');
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ index: 0, delta: { content: "one " } }] }));
    await new Promise((resolve) => setTimeout(resolve, 250));
    response.write(sse({ choices: [{ index: 0, delta: { content: "two " } }] }));
    await new Promise((resolve) => setTimeout(resolve, 250));
    response.write(sse({ choices: [{ index: 0, delta: { content: "three" } }] }));
    response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    response.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const realNow = Date.now;
  try {
    const result = await streamChatCompletion(
      makeConfig(baseUrl, ".", { requestTimeoutMs: 400 }),
      [{ role: "user", content: "stream" }],
      [],
      new AbortController().signal,
      () => {},
    );
    assert.equal(result.content, "one two three");

    assert.equal(
      isPreviousResponseIdError(
        new LlmError("The provider rejected this request", { status: 400, code: "context_length_exceeded" }),
      ),
      false,
    );
    assert.equal(
      isPreviousResponseIdError(
        new LlmError("The provider rejected this request: maximum context length exceeded", { status: 400, code: "invalid_request_error" }),
      ),
      false,
    );
    assert.equal(
      isPreviousResponseIdError(
        new LlmError("The provider rejected this request: invalid tool schema", { status: 400, code: "invalid_request_error" }),
      ),
      false,
    );
    assert.equal(
      isPreviousResponseIdError(
        new LlmError('HTTP 400: {"error":{"message":"The provider rejected this request","param":"tools","details":"invalid tool schema"}}', { status: 400, code: "invalid_request_error" }),
      ),
      false,
    );
    assert.equal(
      isPreviousResponseIdError(
        new LlmError('HTTP 400: {"error":{"message":"The provider rejected this request","param":null}}', { status: 400, code: "invalid_request_error" }),
      ),
      true,
    );
    await assert.rejects(
      streamChatCompletion(
        makeConfig(baseUrl, ".", { requestTimeoutMs: 250 }),
        [{ role: "user", content: "slow-error" }],
        [],
        new AbortController().signal,
        () => {},
      ),
      /slow bad request/,
    );

    const slowJsonResult = await streamChatCompletion(
      makeConfig(baseUrl, ".", { requestTimeoutMs: 250 }),
      [{ role: "user", content: "slow-json" }],
      [],
      new AbortController().signal,
      () => {},
    );
    assert.equal(slowJsonResult.content, "chunked json");

    const slowCallbackResult = await streamChatCompletion(
      makeConfig(baseUrl, ".", { requestTimeoutMs: 250 }),
      [{ role: "user", content: "stream" }],
      [],
      new AbortController().signal,
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 320));
      },
    );
    assert.equal(slowCallbackResult.content, "one two three");

    const catalog = new ModelCatalog(makeConfig(baseUrl, "."));
    await catalog.ensureLoaded();
    assert.equal(catalog.hasLiveModels(), false);
    const nowValue = realNow();
    Date.now = () => nowValue + 11_000;
    const immediateFallback = await catalog.ensureLoaded();
    assert.ok(immediateFallback.some((model) => model.id === "fake-model"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const recovered = await catalog.ensureLoaded();
    assert.equal(catalog.hasLiveModels(), true);
    assert.ok(recovered.some((model) => model.id === "live-model"));
  } finally {
    Date.now = realNow;
    await new Promise((resolve) => server.close(resolve));
  }
});

test("large model catalogs preserve metadata for configured and allowed models past position 256", async () => {
  const models = Array.from({ length: 300 }, (_, index) =>
    index === 280
      ? {
          id: "target-model",
          context_length: 999999,
          max_output_tokens: 12345,
          supported_reasoning_efforts: ["low", "high"],
        }
      : index === 295
        ? { id: "allowed-late", context_length: 555555 }
        : { id: `m-${index}`, context_length: 10000 },
  );
  const server = http.createServer((request, response) => {
    if (request.url === "/v1/models") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ data: models }));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  try {
    const fullCatalog = new ModelCatalog(makeConfig(baseUrl, ".", { model: "target-model" }));
    const loaded = await fullCatalog.ensureLoaded();
    assert.equal(fullCatalog.hasLiveModels(), true);
    assert.equal(loaded.length, 256);
    assert.equal(loaded[0].id, "target-model");
    assert.equal(loaded[0].contextLength, 999999);
    assert.equal(loaded[0].maxOutputTokens, 12345);
    assert.deepEqual(loaded[0].supportedEfforts, ["low", "high"]);

    const restrictedCatalog = new ModelCatalog(
      makeConfig(baseUrl, ".", {
        model: "target-model",
        availableModels: ["target-model", "allowed-late"],
      }),
    );
    const restricted = await restrictedCatalog.ensureLoaded();
    assert.equal(restricted.length, 2);
    assert.equal(restricted[0].contextLength, 999999);
    assert.equal(restricted[1].id, "allowed-late");
    assert.equal(restricted[1].contextLength, 555555);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("single selected model skips /models at startup while keeping model metadata separate", async () => {
  let modelRequests = 0;
  const server = http.createServer((request, response) => {
    if (request.url === "/v1/models") {
      modelRequests += 1;
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          data: [
            { id: "only-model", context_length: 64000 },
            { id: "other-model", context_length: 32000 },
          ],
        }),
      );
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const realNow = Date.now;
  try {
    const logs = [];
    const single = new ModelCatalog(
      makeConfig(baseUrl, ".", {
        model: "only-model",
        availableModels: [" only-model ", "only-model"],
        modelCatalog: {
          "only-model": {
            name: "Only Model",
            contextLength: 200000,
            maxOutputTokens: 16384,
            supportedEfforts: ["off", "high"],
          },
        },
      }),
      (line) => logs.push(line),
    );
    const first = await single.ensureLoaded();
    assert.equal(modelRequests, 0);
    assert.equal(single.hasLiveModels(), false);
    assert.equal(first.length, 1);
    assert.equal(first[0].id, "only-model");
    assert.equal(first[0].name, "Only Model");
    assert.equal(first[0].contextLength, 200000);
    assert.equal(first[0].maxOutputTokens, 16384);
    assert.deepEqual(first[0].supportedEfforts, ["off", "high"]);
    assert.ok(logs.some((line) => line.includes("source=single_model")));

    // Repeated calls even after the retry cooldown never hit /models.
    const nowValue = realNow();
    Date.now = () => nowValue + 60_000;
    const second = await single.ensureLoaded();
    assert.equal(modelRequests, 0);
    assert.deepEqual(second, first);

    // Having only model metadata (modelCatalog) without availableModels is still "all models" default -> fetches /models.
    const metadataOnly = new ModelCatalog(
      makeConfig(baseUrl, ".", {
        model: "only-model",
        modelCatalog: {
          "only-model": { contextLength: 200000 },
        },
      }),
    );
    const loadedDefault = await metadataOnly.ensureLoaded();
    assert.equal(modelRequests, 1);
    assert.equal(metadataOnly.hasLiveModels(), true);
    assert.deepEqual(
      loadedDefault.map((m) => m.id),
      ["only-model", "other-model"],
    );
    assert.equal(loadedDefault[0].contextLength, 200000);

    // Whitespace-only availableModels is treated as unset (all models) -> fetches /models.
    const blankList = new ModelCatalog(
      makeConfig(baseUrl, ".", {
        model: "only-model",
        availableModels: ["   "],
      }),
    );
    await blankList.ensureLoaded();
    assert.equal(modelRequests, 2);

    // Distinct configured model + availableModels entry means 2 models -> fetches /models.
    const twoModels = new ModelCatalog(
      makeConfig(baseUrl, ".", {
        model: "only-model",
        availableModels: ["other-model"],
      }),
    );
    const loadedTwo = await twoModels.ensureLoaded();
    assert.equal(modelRequests, 3);
    assert.deepEqual(
      loadedTwo.map((m) => m.id),
      ["only-model", "other-model"],
    );
  } finally {
    Date.now = realNow;
    await new Promise((resolve) => server.close(resolve));
  }
});

test("single selected model fetches /models when context window is unknown, then skips once known", async () => {
  const dataDir = tempDir("single-model-ctx");
  let modelRequests = 0;
  let failModels = false;
  let omitContextLength = false;
  const server = http.createServer((request, response) => {
    if (request.url === "/v1/models") {
      modelRequests += 1;
      if (failModels) {
        response.writeHead(503, { "Content-Type": "text/plain" });
        response.end("unavailable");
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          data: [
            omitContextLength
              ? { id: "only-model" }
              : { id: "only-model", context_length: 32000 },
            { id: "other-model", context_length: 200000 },
          ],
        }),
      );
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const realNow = Date.now;
  try {
    // 1. Global contextWindow override already determines the limit -> skips /models.
    const withGlobalWindow = new ModelCatalog(
      makeConfig(baseUrl, dataDir, {
        model: "only-model",
        availableModels: ["only-model"],
        contextWindow: 65536,
      }),
    );
    const globalModels = await withGlobalWindow.ensureLoaded();
    assert.equal(modelRequests, 0);
    assert.equal(globalModels.length, 1);

    // 2. Single model with saved non-limit metadata only (no contextLength, no contextWindow) -> fetches /models,
    // learns context_length: 32000, merges saved name, applies to session instead of 128k default, and caches to disk.
    const cfgMissingCtx = makeConfig(baseUrl, dataDir, {
      model: "only-model",
      availableModels: ["only-model"],
      modelCatalog: {
        "only-model": { name: "Small Local Model", supportsImages: false },
      },
    });
    const catalog = new ModelCatalog(cfgMissingCtx);
    const fetched = await catalog.ensureLoaded();
    assert.equal(modelRequests, 1);
    assert.equal(catalog.hasLiveModels(), true);
    assert.equal(fetched.length, 1);
    assert.equal(fetched[0].id, "only-model");
    assert.equal(fetched[0].name, "Small Local Model");
    assert.equal(fetched[0].contextLength, 32000);
    assert.equal(fetched[0].supportsImages, false);

    const sessionTarget = { model: "only-model" };
    applyModelMetadata(sessionTarget, cfgMissingCtx, fetched);
    assert.equal(sessionTarget.contextWindow, 32000);

    // Subsequent calls do not refetch.
    await catalog.ensureLoaded();
    assert.equal(modelRequests, 1);

    // 3. A fresh catalog with the same dataDir now finds contextLength in disk cache and skips /models.
    const fromCache = new ModelCatalog(
      makeConfig(baseUrl, dataDir, {
        model: "only-model",
        availableModels: ["only-model"],
      }),
    );
    const cachedModels = await fromCache.ensureLoaded();
    assert.equal(modelRequests, 1);
    assert.equal(fromCache.hasLiveModels(), false);
    assert.equal(cachedModels[0].contextLength, 32000);

    // 4. Temporary /models failure retries after cooldown and learns contextLength on recovery.
    const emptyDataDir = tempDir("single-model-retry");
    try {
      failModels = true;
      const retryCatalog = new ModelCatalog(
        makeConfig(baseUrl, emptyDataDir, {
          model: "only-model",
          availableModels: ["only-model"],
        }),
      );
      const firstAttempt = await retryCatalog.ensureLoaded();
      assert.equal(modelRequests, 2);
      assert.equal(firstAttempt[0].contextLength, undefined);

      failModels = false;
      let refreshed;
      retryCatalog.setUpdatedListener((models) => { refreshed = models; });
      const nowValue = realNow();
      Date.now = () => nowValue + 60_000;
      await retryCatalog.ensureLoaded();
      const deadline = realNow() + 2000;
      while (refreshed === undefined && realNow() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(modelRequests, 3);
      assert.equal(refreshed?.[0]?.contextLength, 32000);
      retryCatalog.dispose();

      // 5. If /models succeeds without reporting context_length, do not spam /models on subsequent calls.
      const noCtxDataDir = tempDir("single-model-no-ctx");
      try {
        omitContextLength = true;
        Date.now = realNow;
        const noCtxCatalog = new ModelCatalog(
          makeConfig(baseUrl, noCtxDataDir, {
            model: "only-model",
            availableModels: ["only-model"],
          }),
        );
        const firstNoCtx = await noCtxCatalog.ensureLoaded();
        assert.equal(modelRequests, 4);
        assert.equal(noCtxCatalog.hasLiveModels(), true);
        assert.equal(firstNoCtx[0].contextLength, undefined);
        await noCtxCatalog.ensureLoaded();
        assert.equal(modelRequests, 4);
      } finally {
        removeDir(noCtxDataDir);
      }
    } finally {
      removeDir(emptyDataDir);
    }
  } finally {
    Date.now = realNow;
    await new Promise((resolve) => server.close(resolve));
    removeDir(dataDir);
  }
});

test("model catalog honors wait limits with or without cache and notifies on background refresh", async () => {
  const dataDir = tempDir("catalog-cache");
  let delayMs = 0;
  let servedModels = [
    { id: "model-a", context_length: 128000 },
    { id: "model-b", context_length: 64000 },
  ];
  let failModels = false;
  let requests = 0;
  const server = http.createServer((request, response) => {
    if (request.url === "/v1/models") {
      requests += 1;
      const snapshot = servedModels;
      const shouldFail = failModels;
      const wait = delayMs;
      setTimeout(() => {
        if (shouldFail) {
          response.writeHead(503, { "Content-Type": "text/plain" });
          response.end("unavailable");
          return;
        }
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ data: snapshot }));
      }, wait);
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  try {
    // A bounded cold read can return configured models while an unbounded read waits for the same fetch.
    delayMs = 120;
    const cold = new ModelCatalog(makeConfig(baseUrl, dataDir, { model: "model-a" }));
    let coldUpdates = 0;
    cold.setUpdatedListener(() => {
      coldUpdates += 1;
    });
    const fallbackModels = await cold.ensureLoaded({ maxWaitMs: 0 });
    assert.equal(cold.hasLiveModels(), false);
    assert.deepEqual(fallbackModels.map((m) => m.id), ["model-a"]);
    const coldModels = await cold.ensureLoaded();
    assert.equal(requests, 1);
    assert.equal(cold.hasLiveModels(), true);
    assert.equal(coldUpdates, 1);
    assert.deepEqual(
      coldModels.map((m) => m.id),
      ["model-a", "model-b"],
    );
    assert.ok(fs.existsSync(path.join(dataDir, "model-catalog-cache.json")));

    // 2. Warm start (disk cache exists) with slow /models: returns cached list after grace window,
    //    then pushes updated live list via updatedListener when /models finishes in background.
    delayMs = 250;
    servedModels = [
      { id: "model-a", context_length: 256000 },
      { id: "model-b", context_length: 64000 },
      { id: "model-c", context_length: 32000 },
    ];
    const warm = new ModelCatalog(makeConfig(baseUrl, dataDir, { model: "model-a" }));
    const pushed = [];
    const pushedDone = new Promise((resolve) => {
      warm.setUpdatedListener((models) => {
        pushed.push(models);
        resolve(models);
      });
    });
    const started = performance.now();
    const immediate = await warm.ensureLoaded({ maxWaitMs: 40 });
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 200, `expected early return from cache, took ${elapsed}ms`);
    assert.equal(warm.hasLiveModels(), false);
    assert.deepEqual(
      immediate.map((m) => m.id),
      ["model-a", "model-b"],
    );
    assert.equal(immediate[0].contextLength, 128000);

    // Subsequent ensureLoaded({ maxWaitMs }) calls while the same refresh is pending do not repeat the grace wait.
    const secondStarted = performance.now();
    const secondImmediate = await warm.ensureLoaded({ maxWaitMs: 300 });
    const secondElapsed = performance.now() - secondStarted;
    assert.ok(secondElapsed < 100, `expected 0ms wait after cache already served, took ${secondElapsed}ms`);
    assert.deepEqual(
      secondImmediate.map((m) => m.id),
      ["model-a", "model-b"],
    );

    const refreshed = await pushedDone;
    assert.equal(pushed.length, 1);
    assert.equal(warm.hasLiveModels(), true);
    assert.deepEqual(
      refreshed.map((m) => m.id),
      ["model-a", "model-b", "model-c"],
    );
    assert.equal(refreshed[0].contextLength, 256000);

    // Single selected model skips /models but still reuses cached live metadata when modelCatalog omits it.
    const requestsBeforeSingle = requests;
    const singleFromCache = new ModelCatalog(
      makeConfig(baseUrl, dataDir, {
        model: "model-a",
        availableModels: ["model-a"],
      }),
    );
    const singleLoaded = await singleFromCache.ensureLoaded();
    assert.equal(requests, requestsBeforeSingle);
    assert.equal(singleLoaded.length, 1);
    assert.equal(singleLoaded[0].id, "model-a");
    assert.equal(singleLoaded[0].contextLength, 256000);

    // 3. Fast /models finishing within grace window returns fresh live list directly with no extra notification.
    delayMs = 10;
    const fast = new ModelCatalog(makeConfig(baseUrl, dataDir, { model: "model-a" }));
    let fastUpdates = 0;
    fast.setUpdatedListener(() => {
      fastUpdates += 1;
    });
    const fastModels = await fast.ensureLoaded({ maxWaitMs: 300 });
    assert.equal(fast.hasLiveModels(), true);
    assert.equal(fastUpdates, 0);
    assert.deepEqual(
      fastModels.map((m) => m.id),
      ["model-a", "model-b", "model-c"],
    );

    // 4. Different apiStyle does not reuse chat cache (cache is keyed by apiStyle + baseUrl).
    delayMs = 100;
    const responsesCatalog = new ModelCatalog(
      makeConfig(baseUrl, dataDir, { model: "model-a", apiStyle: "responses" }),
    );
    assert.deepEqual((await responsesCatalog.ensureLoaded({ maxWaitMs: 0 })).map((m) => m.id), ["model-a"]);
    const responsesModels = await responsesCatalog.ensureLoaded();
    assert.equal(responsesCatalog.hasLiveModels(), true);
    assert.deepEqual(
      responsesModels.map((m) => m.id),
      ["model-a", "model-b", "model-c"],
    );

    // 5. Offline provider with warm disk cache falls back to cached models instead of 1-model fallback.
    delayMs = 0;
    failModels = true;
    const offline = new ModelCatalog(makeConfig(baseUrl, dataDir, { model: "model-a" }));
    const offlineModels = await offline.ensureLoaded();
    assert.equal(offline.hasLiveModels(), false);
    assert.deepEqual(
      offlineModels.map((m) => m.id),
      ["model-a", "model-b", "model-c"],
    );

    // 6. Corrupt cache file is ignored safely without throwing.
    fs.writeFileSync(path.join(dataDir, "model-catalog-cache.json"), "{not valid json", "utf8");
    failModels = false;
    const afterCorrupt = new ModelCatalog(makeConfig(baseUrl, dataDir, { model: "model-a" }));
    assert.deepEqual((await afterCorrupt.ensureLoaded({ maxWaitMs: 0 })).map((m) => m.id), ["model-a"]);
    const recoveredModels = await afterCorrupt.ensureLoaded();
    assert.equal(afterCorrupt.hasLiveModels(), true);
    assert.deepEqual(
      recoveredModels.map((m) => m.id),
      ["model-a", "model-b", "model-c"],
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    removeDir(dataDir);
  }
});

test("generic provider rejection retries with full history and persists chaining disabled per session", async () => {
  const workspace = tempDir("provider-generic-reject-ws");
  const dataDir = tempDir("provider-generic-reject-data");
  let rejectNextChain = true;
  const server = await startRecordingServer(async (record, response) => {
    if (record.body.previous_response_id !== undefined && rejectNextChain) {
      rejectNextChain = false;
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          error: {
            type: "invalid_request_error",
            message: "The provider rejected this request (type: invalid_request_error).",
          },
        }),
      );
      return;
    }
    sendResponsesJson(response, {
      id: `resp_${server.requests.length}`,
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: `Reply ${server.requests.length}` }],
        },
      ],
      usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25 },
    });
  });
  try {
    const config = makeConfig(server.baseUrl, dataDir, {
      apiStyle: "responses",
      responsesPreviousResponseId: true,
    });
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore(config, store);
    const session = await core.newSession(workspace);
    const debug = [];
    const host = {
      async emit() {},
      async requestPermission() {
        return "allow";
      },
      debug(message) {
        debug.push(message);
      },
    };
    const signal = new AbortController().signal;

    assert.equal(await core.prompt(session, { text: "First" }, host, signal), "end_turn");
    assert.equal(session.providerResponseState.responseId, "resp_1");

    assert.equal(await core.prompt(session, { text: "Second" }, host, signal), "end_turn");
    assert.equal(server.requests.length, 3);
    assert.equal(server.requests[1].body.previous_response_id, "resp_1");
    assert.equal(server.requests[2].body.previous_response_id, undefined);
    assert.equal(server.requests[2].body.store, false);
    assert.equal(session.responsesChainingDisabled, true);
    assert.equal(session.providerResponseState, undefined);
    assert.ok(debug.some((message) => message.includes("retrying with full history")));

    // Persisted across session reload so subsequent turns do not retry chaining
    const reloaded = await core.loadSessionAsync(session.id);
    assert.equal(reloaded.responsesChainingDisabled, true);
    assert.equal(reloaded.providerResponseState, undefined);

    assert.equal(await core.prompt(reloaded, { text: "Third" }, host, signal), "end_turn");
    assert.equal(server.requests.length, 4);
    assert.equal(server.requests[3].body.previous_response_id, undefined);
    assert.equal(server.requests[3].body.store, false);
  } finally {
    await server.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("large error bodies past 4000 characters still parse structured codes and preserve diagnostics", async () => {
  let mode = "json-overflow";
  const server = http.createServer((_request, response) => {
    if (mode === "json-overflow") {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          padding: "x".repeat(6_000),
          error: {
            code: "context_length_exceeded",
            message: "Your input exceeds the context window of this model.",
          },
        }),
      );
      return;
    }
    if (mode === "json-output-limit") {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          padding: "y".repeat(6_000),
          error: {
            type: "invalid_request_error",
            message: "max_tokens is too large: 8192. This model supports at most 4096 completion tokens.",
          },
        }),
      );
      return;
    }
    if (mode === "truncated-json") {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(
        `{"padding":"${"z".repeat(5_000)}","error":{"code":"previous_response_not_found","message":"Previous response not found."}`,
      );
      return;
    }
    if (mode === "json-middle-overflow") {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          error: {
            type: "invalid_request_error",
            message: `${"a".repeat(6_000)} maximum context length exceeded ${"b".repeat(6_000)}`,
          },
        }),
      );
      return;
    }
    if (mode === "plain-middle-overflow") {
      response.writeHead(400, { "Content-Type": "text/plain" });
      response.end(`${"a".repeat(6_000)} maximum context length exceeded ${"b".repeat(6_000)}`);
      return;
    }
    if (mode === "json-middle-output-limit") {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          error: {
            type: "invalid_request_error",
            message: `${"c".repeat(6_000)} max_tokens must be <= 4096 ${"d".repeat(6_000)}`,
          },
        }),
      );
      return;
    }
    if (mode === "json-middle-prev-response") {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          error: {
            type: "invalid_request_error",
            message: `${"e".repeat(6_000)} previous_response_id was not found ${"f".repeat(6_000)}`,
          },
        }),
      );
      return;
    }
    if (mode === "json-details-overflow") {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          padding: "q".repeat(6_000),
          error: {
            type: "invalid_request_error",
            message: "The provider rejected this request (type: invalid_request_error).",
            details: `${"m".repeat(5_000)} maximum context length exceeded ${"n".repeat(5_000)}`,
          },
        }),
      );
      return;
    }
    if (mode === "json-errors-array-overflow") {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          padding: "r".repeat(6_000),
          error: {
            type: "invalid_request_error",
            message: "The provider rejected this request (type: invalid_request_error).",
          },
          errors: [
            {
              message: `${"s".repeat(5_000)} maximum context length exceeded ${"t".repeat(5_000)}`,
            },
          ],
        }),
      );
      return;
    }
    response.writeHead(400, { "Content-Type": "text/plain" });
    response.end(`${"p".repeat(6_000)} maximum context length exceeded`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const callModel = () =>
    streamChatCompletion(
      makeConfig(baseUrl, ".", { requestTimeoutMs: 5_000 }),
      [{ role: "user", content: "hi" }],
      [],
      new AbortController().signal,
      () => {},
    );
  try {
    let overflowError;
    await assert.rejects(callModel, (error) => {
      overflowError = error;
      return true;
    });
    assert.equal(overflowError.code, "context_length_exceeded");
    assert.equal(isContextOverflowError(overflowError), true);
    assert.match(overflowError.message, /exceeds the context window/);
    assert.ok(overflowError.message.length <= 4_100);

    mode = "json-output-limit";
    let outputError;
    await assert.rejects(callModel, (error) => {
      outputError = error;
      return true;
    });
    assert.equal(isOutputLimitError(outputError), true);
    assert.match(outputError.message, /at most 4096 completion tokens/);
    assert.ok(outputError.message.length <= 4_100);

    mode = "truncated-json";
    let truncatedJsonError;
    await assert.rejects(callModel, (error) => {
      truncatedJsonError = error;
      return true;
    });
    assert.equal(truncatedJsonError.code, "previous_response_not_found");
    assert.equal(isExplicitPreviousResponseIdError(truncatedJsonError), true);
    assert.match(truncatedJsonError.message, /Previous response not found/);

    mode = "plain-text";
    let plainError;
    await assert.rejects(callModel, (error) => {
      plainError = error;
      return true;
    });
    assert.equal(isContextOverflowError(plainError), true);
    assert.match(plainError.message, /maximum context length exceeded/);
    assert.match(plainError.message, /\.\.\. \(truncated\) \.\.\./);
    assert.ok(plainError.message.length <= 4_100);

    mode = "json-middle-overflow";
    let jsonMiddleOverflow;
    await assert.rejects(callModel, (error) => {
      jsonMiddleOverflow = error;
      return true;
    });
    assert.equal(isContextOverflowError(jsonMiddleOverflow), true);
    assert.doesNotMatch(jsonMiddleOverflow.message, /maximum context length exceeded/);
    assert.ok(jsonMiddleOverflow.message.length <= 4_100);

    mode = "plain-middle-overflow";
    let plainMiddleOverflow;
    await assert.rejects(callModel, (error) => {
      plainMiddleOverflow = error;
      return true;
    });
    assert.equal(isContextOverflowError(plainMiddleOverflow), true);
    assert.doesNotMatch(plainMiddleOverflow.message, /maximum context length exceeded/);
    assert.ok(plainMiddleOverflow.message.length <= 4_100);

    mode = "json-middle-output-limit";
    let jsonMiddleOutputLimit;
    await assert.rejects(callModel, (error) => {
      jsonMiddleOutputLimit = error;
      return true;
    });
    assert.equal(isOutputLimitError(jsonMiddleOutputLimit), true);
    assert.equal(extractMaxOutputLimit(jsonMiddleOutputLimit), 4096);
    assert.ok(jsonMiddleOutputLimit.message.length <= 4_100);

    mode = "json-middle-prev-response";
    let jsonMiddlePrevResponse;
    await assert.rejects(callModel, (error) => {
      jsonMiddlePrevResponse = error;
      return true;
    });
    assert.equal(isExplicitPreviousResponseIdError(jsonMiddlePrevResponse), true);
    assert.ok(jsonMiddlePrevResponse.message.length <= 4_100);

    mode = "json-details-overflow";
    let jsonDetailsOverflow;
    await assert.rejects(callModel, (error) => {
      jsonDetailsOverflow = error;
      return true;
    });
    assert.equal(isContextOverflowError(jsonDetailsOverflow), true);
    assert.equal(isPreviousResponseIdError(jsonDetailsOverflow), false);
    assert.ok(jsonDetailsOverflow.message.length <= 4_100);

    mode = "json-errors-array-overflow";
    let jsonErrorsArrayOverflow;
    await assert.rejects(callModel, (error) => {
      jsonErrorsArrayOverflow = error;
      return true;
    });
    assert.equal(isContextOverflowError(jsonErrorsArrayOverflow), true);
    assert.equal(isPreviousResponseIdError(jsonErrorsArrayOverflow), false);
    assert.ok(jsonErrorsArrayOverflow.message.length <= 4_100);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("automatic session prompt_cache_key is sent by default, respects overrides, and falls back if rejected", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-cache-key-ws-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-cache-key-data-"));
  let rejectCacheKey = false;
  const server = await startRecordingServer((request, response) => {
    if (rejectCacheKey && request.body.prompt_cache_key !== undefined) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          error: {
            type: "invalid_request_error",
            message: "Unknown parameter: 'prompt_cache_key'.",
          },
        }),
      );
      return;
    }
    sendChatOk(response, "ok");
  });
  try {
    const config = makeConfig(server.baseUrl, dataDir, {
      apiStyle: "chat",
      model: "model-a",
      extraBody: {},
    });
    const core = new HarnessCore(config, new SessionStore(dataDir));
    const session = await core.newSession(workspace);
    const host = {
      async emit() {},
      async requestPermission() {
        return "allow";
      },
      debug() {},
    };
    const signal = new AbortController().signal;

    // Sent automatically using the session id.
    assert.equal(await core.prompt(session, { text: "First" }, host, signal), "end_turn");
    assert.equal(server.requests.at(-1).body.prompt_cache_key, session.id);

    // Explicit extraBody override wins over the automatic session id.
    await streamChatCompletion(
      { ...config, sessionId: session.id, extraBody: { prompt_cache_key: "custom-key" } },
      [{ role: "user", content: "Override check" }],
      [],
      signal,
      () => {},
    );
    assert.equal(server.requests.at(-1).body.prompt_cache_key, "custom-key");

    // When a strict provider rejects prompt_cache_key, retry without it and remember for the session.
    rejectCacheKey = true;
    const beforeReject = server.requests.length;
    assert.equal(await core.prompt(session, { text: "Second" }, host, signal), "end_turn");
    assert.equal(server.requests.length - beforeReject, 2);
    assert.equal(server.requests[beforeReject].body.prompt_cache_key, session.id);
    assert.equal(server.requests[beforeReject + 1].body.prompt_cache_key, undefined);
    assert.equal(session.promptCacheKeyDisabled, true);

    // Subsequent turns do not trigger another 400.
    const beforeThird = server.requests.length;
    assert.equal(await core.prompt(session, { text: "Third" }, host, signal), "end_turn");
    assert.equal(server.requests.length - beforeThird, 1);
    assert.equal(server.requests[beforeThird].body.prompt_cache_key, undefined);

    // Switching models re-enables automatic prompt_cache_key for the new model.
    rejectCacheKey = false;
    core.setSessionModel(session, "model-b");
    assert.equal(session.promptCacheKeyDisabled, false);
    assert.equal(await core.prompt(session, { text: "Fourth" }, host, signal), "end_turn");
    assert.equal(server.requests.at(-1).body.prompt_cache_key, session.id);

    // Non-rejection errors (like 401 unauthorized) must not trigger a retry or disable prompt_cache_key.
    const authServer = await startRecordingServer((_request, response) => {
      response.writeHead(401, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Invalid API key." } }));
    });
    try {
      const authCore = new HarnessCore(
        makeConfig(authServer.baseUrl, dataDir, { apiStyle: "chat", model: "model-c", extraBody: {} }),
        new SessionStore(dataDir),
      );
      const authSession = await authCore.newSession(workspace);
      await assert.rejects(
        () => authCore.prompt(authSession, { text: "Auth fail" }, host, signal),
        /HTTP 401/,
      );
      assert.equal(authServer.requests.length, 1);
      assert.equal(authSession.promptCacheKeyDisabled, undefined);
    } finally {
      await authServer.close();
    }

    // Generic rejection caused by trailing system message must not permanently disable a supported prompt_cache_key.
    const genericTrailingServer = await startRecordingServer((request, response) => {
      const hasTrailingSystem = request.body.messages.slice(1).some((m) => m.role === "system");
      if (hasTrailingSystem) {
        response.writeHead(400, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({
            error: {
              type: "invalid_request_error",
              message: "The provider rejected this request (type: invalid_request_error).",
            },
          }),
        );
        return;
      }
      sendChatOk(response, "ok");
    });
    try {
      const genericCore = new HarnessCore(
        makeConfig(genericTrailingServer.baseUrl, dataDir, { apiStyle: "chat", model: "model-d", extraBody: {} }),
        new SessionStore(dataDir),
      );
      const genericSession = await genericCore.newSession(workspace);
      genericSession.historySummary = "Earlier summary.";
      genericSession.todos = [{ content: "Generic check", status: "in_progress", priority: "high" }];
      assert.equal(await genericCore.prompt(genericSession, { text: "Turn 1" }, host, signal), "end_turn");
      assert.equal(genericSession.trailingSystemDisabled, true);
      assert.notEqual(genericSession.promptCacheKeyDisabled, true);
      // Next turn should still send the supported prompt_cache_key.
      assert.equal(await genericCore.prompt(genericSession, { text: "Turn 2" }, host, signal), "end_turn");
      assert.equal(genericTrailingServer.requests.at(-1).body.prompt_cache_key, genericSession.id);
    } finally {
      await genericTrailingServer.close();
    }
  } finally {
    await server.close();
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("Responses API server storage and turn chaining default to off and are tied to one setting", async () => {
  const workspace = tempDir("provider-default-stateless-ws");
  const dataDir = tempDir("provider-default-stateless-data");
  let counter = 0;
  const server = await startRecordingServer(async (_record, response) => {
    counter += 1;
    sendResponsesJson(response, {
      id: `resp_${counter}`,
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: `Reply ${counter}` }],
        },
      ],
      usage: { input_tokens: 40, output_tokens: 5, total_tokens: 45 },
    });
  });
  try {
    // Default (unset): stateless, store=false, no previous_response_id chaining
    const defaultConfig = makeConfig(server.baseUrl, dataDir, {
      apiStyle: "responses",
      reasoningEffort: "low",
      responsesPreviousResponseId: undefined,
    });
    const core = new HarnessCore(defaultConfig, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    const signal = new AbortController().signal;
    assert.equal(await core.prompt(session, { text: "First" }, makeHost([]), signal), "end_turn");
    assert.equal(await core.prompt(session, { text: "Second" }, makeHost([]), signal), "end_turn");
    assert.equal(server.requests.length, 2);
    assert.equal(server.requests[0].body.store, false);
    assert.equal(server.requests[0].body.previous_response_id, undefined);
    assert.deepEqual(server.requests[0].body.include, ["reasoning.encrypted_content"]);
    assert.equal(server.requests[1].body.store, false);
    assert.equal(server.requests[1].body.previous_response_id, undefined);
    assert.deepEqual(server.requests[1].body.include, ["reasoning.encrypted_content"]);
    assert.ok(
      server.requests[1].body.input.some(
        (item) => item.role === "assistant" && item.content === "Reply 1",
      ),
    );
  } finally {
    await server.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("Responses API retries without include when rejected and does not falsely disable chaining on unrelated generic errors", async () => {
  const workspace = tempDir("provider-include-fallback-ws");
  const dataDir = tempDir("provider-include-fallback-data");
  const server = await startRecordingServer(async (record, response) => {
    if (Array.isArray(record.body.include)) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          error: {
            type: "invalid_request_error",
            message: "Unsupported parameter: 'include'",
          },
        }),
      );
      return;
    }
    sendResponsesJson(response, {
      id: `resp_${server.requests.length}`,
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: `Reply ${server.requests.length}` }],
        },
      ],
      usage: { input_tokens: 30, output_tokens: 5, total_tokens: 35 },
    });
  });
  try {
    const config = makeConfig(server.baseUrl, dataDir, {
      apiStyle: "responses",
      reasoningEffort: "off",
    });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    const signal = new AbortController().signal;
    assert.equal(await core.prompt(session, { text: "First" }, makeHost([]), signal), "end_turn");
    assert.equal(server.requests.length, 2);
    assert.deepEqual(server.requests[0].body.include, ["reasoning.encrypted_content"]);
    assert.equal(server.requests[1].body.include, undefined);
    assert.equal(session.reasoningIncludeDisabled, true);

    // Subsequent turn skips include without another rejected request
    assert.equal(await core.prompt(session, { text: "Second" }, makeHost([]), signal), "end_turn");
    assert.equal(server.requests.length, 3);
    assert.equal(server.requests[2].body.include, undefined);

    // Switching models resets reasoningIncludeDisabled so a new model gets encrypted reasoning
    core.setSessionModel(session, "new-model");
    assert.equal(session.reasoningIncludeDisabled, false);
  } finally {
    await server.close();
  }

  // Generic error caused by prompt_cache_key (not chaining) must not disable chaining or save an unstored response ID
  let turn = 0;
  const genericServer = await startRecordingServer(async (record, response) => {
    if (turn >= 2 && record.body.prompt_cache_key !== undefined) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          error: {
            type: "invalid_request_error",
            message: "The provider rejected this request (type: invalid_request_error).",
          },
        }),
      );
      return;
    }
    sendResponsesJson(response, {
      id: `resp_g_${genericServer.requests.length}`,
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: `Generic ${genericServer.requests.length}` }],
        },
      ],
      usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25 },
    });
  });
  try {
    const config = makeConfig(genericServer.baseUrl, dataDir, {
      apiStyle: "responses",
      responsesPreviousResponseId: true,
      replayReasoningItems: false,
    });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    const signal = new AbortController().signal;
    turn = 1;
    assert.equal(await core.prompt(session, { text: "First" }, makeHost([]), signal), "end_turn");
    turn = 2;
    assert.equal(await core.prompt(session, { text: "Second" }, makeHost([]), signal), "end_turn");
    assert.notEqual(session.responsesChainingDisabled, true);
    assert.equal(session.promptCacheKeyDisabled, true);
    assert.equal(session.providerResponseState, undefined);
  } finally {
    await genericServer.close();
  }

  // Generic cache-key rejection must restore include on the winning retry so encrypted reasoning is still requested
  const includePreservedServer = await startRecordingServer(async (record, response) => {
    if (record.body.prompt_cache_key !== undefined) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          error: {
            type: "invalid_request_error",
            message: "The provider rejected this request (type: invalid_request_error).",
          },
        }),
      );
      return;
    }
    sendResponsesJson(response, {
      id: `resp_ip_${includePreservedServer.requests.length}`,
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "ok" }],
        },
      ],
      usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25 },
    });
  });
  try {
    const config = makeConfig(includePreservedServer.baseUrl, dataDir, {
      apiStyle: "responses",
      replayReasoningItems: true,
    });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    const signal = new AbortController().signal;
    assert.equal(await core.prompt(session, { text: "Hi" }, makeHost([]), signal), "end_turn");
    const winning = includePreservedServer.requests.at(-1);
    assert.equal(winning.body.prompt_cache_key, undefined);
    assert.deepEqual(winning.body.include, ["reasoning.encrypted_content"]);
    assert.equal(session.promptCacheKeyDisabled, true);
    assert.notEqual(session.reasoningIncludeDisabled, true);
  } finally {
    await includePreservedServer.close();
  }

  // Provider that generically rejects BOTH include and prompt_cache_key succeeds by dropping both and remembers both
  const rejectBothServer = await startRecordingServer(async (record, response) => {
    if (record.body.prompt_cache_key !== undefined || Array.isArray(record.body.include)) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          error: {
            type: "invalid_request_error",
            message: "The provider rejected this request (type: invalid_request_error).",
          },
        }),
      );
      return;
    }
    sendResponsesJson(response, {
      id: `resp_both_${rejectBothServer.requests.length}`,
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "both ok" }],
        },
      ],
      usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25 },
    });
  });
  try {
    const config = makeConfig(rejectBothServer.baseUrl, dataDir, {
      apiStyle: "responses",
      replayReasoningItems: true,
    });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    const signal = new AbortController().signal;
    assert.equal(await core.prompt(session, { text: "Both" }, makeHost([]), signal), "end_turn");
    const winning = rejectBothServer.requests.at(-1);
    assert.equal(winning.body.prompt_cache_key, undefined);
    assert.equal(winning.body.include, undefined);
    assert.equal(session.promptCacheKeyDisabled, true);
    assert.equal(session.reasoningIncludeDisabled, true);
  } finally {
    await rejectBothServer.close();
  }

  // Provider that generically rejects BOTH include and trailing system messages succeeds without both
  const rejectIncludeAndTrailingServer = await startRecordingServer(async (record, response) => {
    const hasDeveloper = Array.isArray(record.body.input) && record.body.input.some((item) => item.role === "developer");
    if (hasDeveloper || Array.isArray(record.body.include)) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          error: {
            type: "invalid_request_error",
            message: "The provider rejected this request (type: invalid_request_error).",
          },
        }),
      );
      return;
    }
    sendResponsesJson(response, {
      id: `resp_it_${rejectIncludeAndTrailingServer.requests.length}`,
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "both trailing ok" }],
        },
      ],
      usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25 },
    });
  });
  try {
    const config = makeConfig(rejectIncludeAndTrailingServer.baseUrl, dataDir, {
      apiStyle: "responses",
      replayReasoningItems: true,
    });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    session.historySummary = "Earlier summary.";
    session.todos = [{ content: "Check", status: "in_progress", priority: "high" }];
    const signal = new AbortController().signal;
    assert.equal(await core.prompt(session, { text: "Trailing" }, makeHost([]), signal), "end_turn");
    const winning = rejectIncludeAndTrailingServer.requests.at(-1);
    assert.equal(winning.body.include, undefined);
    assert.equal(session.trailingSystemDisabled, true);
    assert.equal(session.reasoningIncludeDisabled, true);
  } finally {
    await rejectIncludeAndTrailingServer.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});
