import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { HarnessCore } from "../dist/agent.js";
import { SessionStore } from "../dist/sessionStore.js";

function sse(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

async function readRequestBody(request) {
  let text = "";
  for await (const chunk of request) text += chunk.toString();
  return text.length === 0 ? undefined : JSON.parse(text);
}

async function startMockServer(handler) {
  const sockets = new Set();
  const requests = [];
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    requests.push({ url: request.url, body });
    await handler(request, body, response, requests.length);
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function sendResponsesOk(response, text = "ok") {
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  response.write(
    sse({
      type: "response.output_text.delta",
      delta: text,
    }),
  );
  response.write(
    sse({
      type: "response.completed",
      response: {
        id: "resp_1",
        status: "completed",
        output: [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text }],
          },
        ],
        usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
      },
    }),
  );
  response.end();
}

function sendChatOk(response, text = "ok") {
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  response.write(sse({ choices: [{ index: 0, delta: { content: text } }] }));
  response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
  response.write(
    sse({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }),
  );
  response.end("data: [DONE]\n\n");
}

function createHost() {
  return {
    async emit() {},
    async requestPermission() {
      return "allow";
    },
    debug() {},
  };
}

function makeTempDirs() {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-auto-out-ws-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-auto-out-data-"));
  return {
    workspace,
    dataDir,
    cleanup() {
      fs.rmSync(workspace, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test("normal turns send catalog maxOutputTokens when maxTokens is unset (Responses and Chat)", async () => {
  const dirs = makeTempDirs();
  const server = await startMockServer(async (request, _body, response) => {
    if (request.url?.includes("/responses")) {
      sendResponsesOk(response, "done");
    } else {
      sendChatOk(response, "done");
    }
  });
  try {
    const responsesConfig = {
      baseUrl: server.baseUrl,
      apiKey: "test-key",
      model: "deepseek/deepseek-v4.1-flash",
      apiStyle: "responses",
      requestTimeoutMs: 5000,
      shellTimeoutMs: 5000,
      requestRetries: 0,
      requestRetryDelayMs: 1,
      dataDir: dirs.dataDir,
      automaticSessionTitles: false,
      modelCatalog: {
        "deepseek/deepseek-v4.1-flash": {
          contextLength: 1_000_000,
          maxOutputTokens: 384_000,
        },
      },
    };
    const core1 = new HarnessCore(responsesConfig, new SessionStore(dirs.dataDir));
    const session1 = await core1.newSession(dirs.workspace);
    session1.contextWindow = 1_000_000;
    session1.maxOutputTokens = 384_000;
    await core1.prompt(session1, { text: "hello" }, createHost(), new AbortController().signal);
    assert.equal(server.requests[0].body.max_output_tokens, 384_000);

    const chatConfig = { ...responsesConfig, apiStyle: "chat" };
    const core2 = new HarnessCore(chatConfig, new SessionStore(dirs.dataDir));
    const session2 = await core2.newSession(dirs.workspace);
    session2.contextWindow = 1_000_000;
    session2.maxOutputTokens = 384_000;
    await core2.prompt(session2, { text: "hello" }, createHost(), new AbortController().signal);
    assert.equal(server.requests[1].body.max_tokens, 384_000);
  } finally {
    await server.close();
    dirs.cleanup();
  }
});

test("explicit maxTokens config takes precedence over catalog maxOutputTokens", async () => {
  const dirs = makeTempDirs();
  const server = await startMockServer(async (_request, _body, response) => {
    sendResponsesOk(response, "done");
  });
  try {
    const config = {
      baseUrl: server.baseUrl,
      apiKey: "test-key",
      model: "deepseek/deepseek-v4.1-flash",
      apiStyle: "responses",
      maxTokens: 16_384,
      requestTimeoutMs: 5000,
      shellTimeoutMs: 5000,
      requestRetries: 0,
      requestRetryDelayMs: 1,
      dataDir: dirs.dataDir,
      automaticSessionTitles: false,
      modelCatalog: {
        "deepseek/deepseek-v4.1-flash": {
          contextLength: 1_000_000,
          maxOutputTokens: 384_000,
        },
      },
    };
    const core = new HarnessCore(config, new SessionStore(dirs.dataDir));
    const session = await core.newSession(dirs.workspace);
    session.contextWindow = 1_000_000;
    session.maxOutputTokens = 384_000;
    await core.prompt(session, { text: "hello" }, createHost(), new AbortController().signal);
    assert.equal(server.requests[0].body.max_output_tokens, 16_384);
  } finally {
    await server.close();
    dirs.cleanup();
  }
});

test("auto maxOutputTokens clamps safely to remaining context window room", async () => {
  const dirs = makeTempDirs();
  const server = await startMockServer(async (_request, _body, response) => {
    sendResponsesOk(response, "done");
  });
  try {
    const config = {
      baseUrl: server.baseUrl,
      apiKey: "test-key",
      model: "tight/model",
      apiStyle: "responses",
      requestTimeoutMs: 5000,
      shellTimeoutMs: 5000,
      requestRetries: 0,
      requestRetryDelayMs: 1,
      dataDir: dirs.dataDir,
      automaticSessionTitles: false,
      modelCatalog: {
        "tight/model": {
          contextLength: 16_000,
          maxOutputTokens: 16_000,
        },
      },
    };
    const core = new HarnessCore(config, new SessionStore(dirs.dataDir));
    const session = await core.newSession(dirs.workspace);
    session.contextWindow = 16_000;
    session.maxOutputTokens = 16_000;
    await core.prompt(session, { text: "hello" }, createHost(), new AbortController().signal);
    const sent = server.requests[0].body.max_output_tokens;
    assert.equal(typeof sent, "number");
    assert.ok(sent > 256 && sent < 16_000, `expected clamped limit in (256, 16000), got ${sent}`);
  } finally {
    await server.close();
    dirs.cleanup();
  }
});

test("auto maxOutputTokens backs off to provider named limit and remembers it on later turns", async () => {
  const dirs = makeTempDirs();
  const server = await startMockServer(async (_request, body, response) => {
    if (body.max_output_tokens !== undefined && body.max_output_tokens > 65_536) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          error: {
            type: "invalid_request_error",
            message: "max_output_tokens must be at most 65536 tokens",
          },
        }),
      );
      return;
    }
    sendResponsesOk(response, "done");
  });
  try {
    const config = {
      baseUrl: server.baseUrl,
      apiKey: "test-key",
      model: "deepseek/deepseek-v4.1-flash",
      apiStyle: "responses",
      requestTimeoutMs: 5000,
      shellTimeoutMs: 5000,
      requestRetries: 0,
      requestRetryDelayMs: 1,
      dataDir: dirs.dataDir,
      automaticSessionTitles: false,
      modelCatalog: {
        "deepseek/deepseek-v4.1-flash": {
          contextLength: 1_000_000,
          maxOutputTokens: 384_000,
        },
      },
    };
    const core = new HarnessCore(config, new SessionStore(dirs.dataDir));
    const session = await core.newSession(dirs.workspace);
    session.contextWindow = 1_000_000;
    session.maxOutputTokens = 384_000;

    await core.prompt(session, { text: "turn 1" }, createHost(), new AbortController().signal);
    assert.equal(server.requests.length, 2);
    assert.equal(server.requests[0].body.max_output_tokens, 384_000);
    assert.equal(server.requests[1].body.max_output_tokens, 65_536);

    await core.prompt(session, { text: "turn 2" }, createHost(), new AbortController().signal);
    assert.equal(server.requests.length, 3);
    assert.equal(server.requests[2].body.max_output_tokens, 65_536);
  } finally {
    await server.close();
    dirs.cleanup();
  }
});

test("auto maxOutputTokens halves and eventually omits when provider rejects without naming a limit", async () => {
  const dirs = makeTempDirs();
  const server = await startMockServer(async (_request, body, response) => {
    if (body.max_output_tokens !== undefined) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          error: {
            type: "invalid_request_error",
            code: "max_output_tokens_exceeded",
            message: "max_output_tokens is too large for this endpoint",
          },
        }),
      );
      return;
    }
    sendResponsesOk(response, "done");
  });
  try {
    const config = {
      baseUrl: server.baseUrl,
      apiKey: "test-key",
      model: "picky/model",
      apiStyle: "responses",
      requestTimeoutMs: 5000,
      shellTimeoutMs: 5000,
      requestRetries: 0,
      requestRetryDelayMs: 1,
      dataDir: dirs.dataDir,
      automaticSessionTitles: false,
      modelCatalog: {
        "picky/model": {
          contextLength: 1_000_000,
          maxOutputTokens: 384_000,
        },
      },
    };
    const core = new HarnessCore(config, new SessionStore(dirs.dataDir));
    const session = await core.newSession(dirs.workspace);
    session.contextWindow = 1_000_000;
    session.maxOutputTokens = 384_000;

    await core.prompt(session, { text: "turn 1" }, createHost(), new AbortController().signal);
    assert.deepEqual(
      server.requests.map((r) => r.body.max_output_tokens),
      [384_000, 192_000, 96_000, 48_000, undefined],
    );

    // Retry exhaustion without field rejection is request-scoped, not a permanent session disable.
    assert.equal(session.learnedMaxOutputTokens, undefined);
  } finally {
    await server.close();
    dirs.cleanup();
  }
});

test("context overflow caused by auto maxOutputTokens retries once without it before compacting", async () => {
  const dirs = makeTempDirs();
  let sawSummarizer = false;
  const server = await startMockServer(async (_request, body, response) => {
    if (body.tools === undefined) {
      sawSummarizer = true;
      sendResponsesOk(response, "SUMMARY");
      return;
    }
    if (body.max_output_tokens !== undefined) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          error: {
            type: "invalid_request_error",
            code: "context_length_exceeded",
            message: "This model's maximum context length is 128000 tokens.",
          },
        }),
      );
      return;
    }
    sendResponsesOk(response, "done");
  });
  try {
    const config = {
      baseUrl: server.baseUrl,
      apiKey: "test-key",
      model: "deepseek/deepseek-v4.1-flash",
      apiStyle: "responses",
      requestTimeoutMs: 5000,
      shellTimeoutMs: 5000,
      requestRetries: 0,
      requestRetryDelayMs: 1,
      dataDir: dirs.dataDir,
      automaticSessionTitles: false,
      modelCatalog: {
        "deepseek/deepseek-v4.1-flash": {
          contextLength: 1_000_000,
          maxOutputTokens: 384_000,
        },
      },
    };
    const core = new HarnessCore(config, new SessionStore(dirs.dataDir));
    const session = await core.newSession(dirs.workspace);
    session.contextWindow = 1_000_000;
    session.maxOutputTokens = 384_000;

    await core.prompt(session, { text: "hello" }, createHost(), new AbortController().signal);
    assert.equal(sawSummarizer, false);
    assert.deepEqual(
      server.requests.map((r) => r.body.max_output_tokens),
      [384_000, undefined],
    );
  } finally {
    await server.close();
    dirs.cleanup();
  }
});

test("OpenRouter HTTP 402 credit limit backs off for that request without persisting a model cap", async () => {
  const dirs = makeTempDirs();
  let rejectedOnce = false;
  const server = await startMockServer(async (_request, body, response) => {
    if (!rejectedOnce && body.max_output_tokens > 12_345) {
      rejectedOnce = true;
      response.writeHead(402, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          error: {
            code: 402,
            message:
              "This request requires more credits, or fewer max_tokens. You requested up to 384000 tokens, but can only afford 12345.",
          },
        }),
      );
      return;
    }
    sendResponsesOk(response, "done");
  });
  try {
    const config = {
      baseUrl: server.baseUrl,
      apiKey: "test-key",
      model: "deepseek/deepseek-v4.1-flash",
      apiStyle: "responses",
      requestTimeoutMs: 5000,
      shellTimeoutMs: 5000,
      requestRetries: 0,
      requestRetryDelayMs: 1,
      dataDir: dirs.dataDir,
      automaticSessionTitles: false,
      modelCatalog: {
        "deepseek/deepseek-v4.1-flash": {
          contextLength: 1_000_000,
          maxOutputTokens: 384_000,
        },
      },
    };
    const core = new HarnessCore(config, new SessionStore(dirs.dataDir));
    const session = await core.newSession(dirs.workspace);
    session.contextWindow = 1_000_000;
    session.maxOutputTokens = 384_000;

    await core.prompt(session, { text: "turn 1" }, createHost(), new AbortController().signal);
    assert.deepEqual(
      server.requests.map((r) => r.body.max_output_tokens),
      [384_000, 12_345],
    );
    assert.equal(session.learnedMaxOutputTokens, undefined);

    await core.prompt(session, { text: "turn 2" }, createHost(), new AbortController().signal);
    assert.equal(server.requests[2].body.max_output_tokens, 384_000);
  } finally {
    await server.close();
    dirs.cleanup();
  }
});

test("extraBody.model and setSessionModel use the target model's output limit", async () => {
  const dirs = makeTempDirs();
  const server = await startMockServer(async (_request, _body, response) => {
    sendResponsesOk(response, "done");
  });
  try {
    const config = {
      baseUrl: server.baseUrl,
      apiKey: "test-key",
      model: "big/model",
      apiStyle: "responses",
      requestTimeoutMs: 5000,
      shellTimeoutMs: 5000,
      requestRetries: 0,
      requestRetryDelayMs: 1,
      dataDir: dirs.dataDir,
      automaticSessionTitles: false,
      extraBody: { model: "small/model" },
      modelCatalog: {
        "big/model": { contextLength: 1_000_000, maxOutputTokens: 384_000 },
        "small/model": { contextLength: 128_000, maxOutputTokens: 12_000 },
      },
    };
    const core = new HarnessCore(config, new SessionStore(dirs.dataDir));
    const session = await core.newSession(dirs.workspace);
    session.contextWindow = 1_000_000;
    session.maxOutputTokens = 384_000;

    await core.prompt(session, { text: "routed" }, createHost(), new AbortController().signal);
    assert.equal(server.requests[0].body.max_output_tokens, 12_000);

    // Direct setSessionModel switch refreshes maxOutputTokens and clears learned cap.
    const config2 = { ...config, extraBody: undefined };
    const core2 = new HarnessCore(config2, new SessionStore(dirs.dataDir));
    const session2 = await core2.newSession(dirs.workspace);
    session2.contextWindow = 1_000_000;
    session2.maxOutputTokens = 384_000;
    session2.learnedMaxOutputTokens = { model: "big/model", tokens: 65_536 };
    core2.setSessionModel(session2, "small/model");
    assert.equal(session2.maxOutputTokens, 12_000);
    assert.equal(session2.learnedMaxOutputTokens, undefined);
    await core2.prompt(session2, { text: "switched" }, createHost(), new AbortController().signal);
    assert.equal(server.requests[1].body.max_output_tokens, 12_000);
  } finally {
    await server.close();
    dirs.cleanup();
  }
});

test("extracts upper-bound limit even when requested value appears first", async () => {
  const dirs = makeTempDirs();
  const server = await startMockServer(async (_request, body, response) => {
    if (body.max_output_tokens !== undefined && body.max_output_tokens > 32_768) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          error: {
            type: "invalid_request_error",
            message: "max_output_tokens 384000 is greater than the maximum of 32768 tokens",
          },
        }),
      );
      return;
    }
    sendResponsesOk(response, "done");
  });
  try {
    const config = {
      baseUrl: server.baseUrl,
      apiKey: "test-key",
      model: "deepseek/deepseek-v4.1-flash",
      apiStyle: "responses",
      requestTimeoutMs: 5000,
      shellTimeoutMs: 5000,
      requestRetries: 0,
      requestRetryDelayMs: 1,
      dataDir: dirs.dataDir,
      automaticSessionTitles: false,
      modelCatalog: {
        "deepseek/deepseek-v4.1-flash": {
          contextLength: 1_000_000,
          maxOutputTokens: 384_000,
        },
      },
    };
    const core = new HarnessCore(config, new SessionStore(dirs.dataDir));
    const session = await core.newSession(dirs.workspace);
    session.contextWindow = 1_000_000;
    session.maxOutputTokens = 384_000;

    await core.prompt(session, { text: "turn 1" }, createHost(), new AbortController().signal);
    assert.deepEqual(
      server.requests.map((r) => r.body.max_output_tokens),
      [384_000, 32_768],
    );
  } finally {
    await server.close();
    dirs.cleanup();
  }
});

test("structured 422 extra_forbidden on output limit field disables auto limit for the session", async () => {
  const dirs = makeTempDirs();
  const server = await startMockServer(async (_request, body, response) => {
    if (body.max_output_tokens !== undefined) {
      response.writeHead(422, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          detail: [
            {
              type: "extra_forbidden",
              loc: ["body", "max_output_tokens"],
              msg: "Extra inputs are not permitted",
              input: body.max_output_tokens,
            },
          ],
        }),
      );
      return;
    }
    sendResponsesOk(response, "done");
  });
  try {
    const config = {
      baseUrl: server.baseUrl,
      apiKey: "test-key",
      model: "strict/model",
      apiStyle: "responses",
      requestTimeoutMs: 5000,
      shellTimeoutMs: 5000,
      requestRetries: 0,
      requestRetryDelayMs: 1,
      dataDir: dirs.dataDir,
      automaticSessionTitles: false,
      modelCatalog: {
        "strict/model": { contextLength: 1_000_000, maxOutputTokens: 384_000 },
      },
    };
    const core = new HarnessCore(config, new SessionStore(dirs.dataDir));
    const session = await core.newSession(dirs.workspace);
    session.contextWindow = 1_000_000;
    session.maxOutputTokens = 384_000;

    await core.prompt(session, { text: "turn 1" }, createHost(), new AbortController().signal);
    assert.deepEqual(
      server.requests.map((r) => r.body.max_output_tokens),
      [384_000, undefined],
    );

    await core.prompt(session, { text: "turn 2" }, createHost(), new AbortController().signal);
    assert.equal(server.requests.length, 3);
    assert.equal(server.requests[2].body.max_output_tokens, undefined);
  } finally {
    await server.close();
    dirs.cleanup();
  }
});

test("HTTP 413 with explicit context_length_exceeded falls back by omitting auto output limit", async () => {
  const dirs = makeTempDirs();
  const server = await startMockServer(async (_request, body, response) => {
    if (body.max_output_tokens !== undefined) {
      response.writeHead(413, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          error: {
            code: "context_length_exceeded",
            message: "This model's maximum context length is 128000 tokens.",
          },
        }),
      );
      return;
    }
    sendResponsesOk(response, "done");
  });
  try {
    const config = {
      baseUrl: server.baseUrl,
      apiKey: "test-key",
      model: "deepseek/deepseek-v4.1-flash",
      apiStyle: "responses",
      requestTimeoutMs: 5000,
      shellTimeoutMs: 5000,
      requestRetries: 0,
      requestRetryDelayMs: 1,
      dataDir: dirs.dataDir,
      automaticSessionTitles: false,
      modelCatalog: {
        "deepseek/deepseek-v4.1-flash": { contextLength: 1_000_000, maxOutputTokens: 384_000 },
      },
    };
    const core = new HarnessCore(config, new SessionStore(dirs.dataDir));
    const session = await core.newSession(dirs.workspace);
    session.contextWindow = 1_000_000;
    session.maxOutputTokens = 384_000;

    await core.prompt(session, { text: "hello" }, createHost(), new AbortController().signal);
    assert.deepEqual(
      server.requests.map((r) => r.body.max_output_tokens),
      [384_000, undefined],
    );
  } finally {
    await server.close();
    dirs.cleanup();
  }
});

test("string extraBody output limit prevents injecting a second max_output_tokens field", async () => {
  const dirs = makeTempDirs();
  const server = await startMockServer(async (_request, _body, response) => {
    sendResponsesOk(response, "done");
  });
  try {
    const config = {
      baseUrl: server.baseUrl,
      apiKey: "test-key",
      model: "deepseek/deepseek-v4.1-flash",
      apiStyle: "responses",
      requestTimeoutMs: 5000,
      shellTimeoutMs: 5000,
      requestRetries: 0,
      requestRetryDelayMs: 1,
      dataDir: dirs.dataDir,
      automaticSessionTitles: false,
      extraBody: { max_tokens: "12000" },
      modelCatalog: {
        "deepseek/deepseek-v4.1-flash": { contextLength: 1_000_000, maxOutputTokens: 384_000 },
      },
    };
    const core = new HarnessCore(config, new SessionStore(dirs.dataDir));
    const session = await core.newSession(dirs.workspace);
    session.contextWindow = 1_000_000;
    session.maxOutputTokens = 384_000;

    await core.prompt(session, { text: "hello" }, createHost(), new AbortController().signal);
    assert.equal(server.requests[0].body.max_tokens, "12000");
    assert.equal(server.requests[0].body.max_output_tokens, undefined);
  } finally {
    await server.close();
    dirs.cleanup();
  }
});

test("retry after successful compaction re-enables the automatic output limit", async () => {
  const dirs = makeTempDirs();
  let mainAttempts = 0;
  const server = await startMockServer(async (_request, body, response) => {
    if (body.tools === undefined) {
      sendResponsesOk(response, "COMPACTED SUMMARY");
      return;
    }
    mainAttempts += 1;
    if (mainAttempts <= 2) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          error: {
            code: "context_length_exceeded",
            message: "maximum context length exceeded",
          },
        }),
      );
      return;
    }
    sendResponsesOk(response, "done");
  });
  try {
    const config = {
      baseUrl: server.baseUrl,
      apiKey: "test-key",
      model: "deepseek/deepseek-v4.1-flash",
      apiStyle: "responses",
      requestTimeoutMs: 5000,
      shellTimeoutMs: 5000,
      requestRetries: 0,
      requestRetryDelayMs: 1,
      dataDir: dirs.dataDir,
      automaticSessionTitles: false,
      modelCatalog: {
        "deepseek/deepseek-v4.1-flash": { contextLength: 1_000_000, maxOutputTokens: 384_000 },
      },
    };
    const core = new HarnessCore(config, new SessionStore(dirs.dataDir));
    const session = await core.newSession(dirs.workspace);
    session.contextWindow = 1_000_000;
    session.maxOutputTokens = 384_000;
    // Seed enough prior turns for compaction to have something to reduce.
    session.messages.push(
      { role: "user", content: "earlier question ".repeat(200) },
      { role: "assistant", content: "earlier answer ".repeat(200) },
    );

    await core.prompt(session, { text: "current turn" }, createHost(), new AbortController().signal);
    const mainRequests = server.requests.filter((r) => r.body.tools !== undefined);
    assert.deepEqual(
      mainRequests.map((r) => r.body.max_output_tokens),
      [384_000, undefined, 384_000],
    );
  } finally {
    await server.close();
    dirs.cleanup();
  }
});

test("second HTTP 413 with explicit context overflow routes through compaction and allows uncapped fallback after compaction", async () => {
  const dirs = makeTempDirs();
  let mainAttempts = 0;
  let sawSummarizer = false;
  const server = await startMockServer(async (_request, body, response) => {
    if (body.tools === undefined) {
      sawSummarizer = true;
      sendResponsesOk(response, "COMPACTED SUMMARY");
      return;
    }
    mainAttempts += 1;
    if (mainAttempts <= 2 || body.max_output_tokens !== undefined) {
      response.writeHead(413, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          error: {
            code: "context_length_exceeded",
            message: "This model's maximum context length is 128000 tokens.",
          },
        }),
      );
      return;
    }
    sendResponsesOk(response, "done");
  });
  try {
    const config = {
      baseUrl: server.baseUrl,
      apiKey: "test-key",
      model: "deepseek/deepseek-v4.1-flash",
      apiStyle: "responses",
      requestTimeoutMs: 5000,
      shellTimeoutMs: 5000,
      requestRetries: 0,
      requestRetryDelayMs: 1,
      dataDir: dirs.dataDir,
      automaticSessionTitles: false,
      modelCatalog: {
        "deepseek/deepseek-v4.1-flash": { contextLength: 1_000_000, maxOutputTokens: 384_000 },
      },
    };
    const core = new HarnessCore(config, new SessionStore(dirs.dataDir));
    const session = await core.newSession(dirs.workspace);
    session.contextWindow = 1_000_000;
    session.maxOutputTokens = 384_000;
    session.messages.push(
      { role: "user", content: "earlier question ".repeat(200) },
      { role: "assistant", content: "earlier answer ".repeat(200) },
    );

    await core.prompt(session, { text: "current turn" }, createHost(), new AbortController().signal);
    assert.equal(sawSummarizer, true);
    const mainRequests = server.requests.filter((r) => r.body.tools !== undefined);
    assert.deepEqual(
      mainRequests.map((r) => r.body.max_output_tokens),
      [384_000, undefined, 384_000, undefined],
    );
  } finally {
    await server.close();
    dirs.cleanup();
  }
});

test("model cap followed by 402 credit cap does not persist the credit cap as the model cap", async () => {
  const dirs = makeTempDirs();
  let creditFailedOnce = false;
  const server = await startMockServer(async (_request, body, response) => {
    if (body.max_output_tokens > 16_000) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          error: { message: "max_tokens=384000; value must be <= 16000" },
        }),
      );
      return;
    }
    if (!creditFailedOnce && body.max_output_tokens > 1_000) {
      creditFailedOnce = true;
      response.writeHead(402, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          error: {
            code: 402,
            message: "This request requires more credits, or fewer max_tokens. You requested up to 16000 tokens, but can only afford 1000.",
          },
        }),
      );
      return;
    }
    sendResponsesOk(response, "done");
  });
  try {
    const config = {
      baseUrl: server.baseUrl,
      apiKey: "test-key",
      model: "deepseek/deepseek-v4.1-flash",
      apiStyle: "responses",
      requestTimeoutMs: 5000,
      shellTimeoutMs: 5000,
      requestRetries: 0,
      requestRetryDelayMs: 1,
      dataDir: dirs.dataDir,
      automaticSessionTitles: false,
      modelCatalog: {
        "deepseek/deepseek-v4.1-flash": { contextLength: 1_000_000, maxOutputTokens: 384_000 },
      },
    };
    const core = new HarnessCore(config, new SessionStore(dirs.dataDir));
    const session = await core.newSession(dirs.workspace);
    session.contextWindow = 1_000_000;
    session.maxOutputTokens = 384_000;

    await core.prompt(session, { text: "turn 1" }, createHost(), new AbortController().signal);
    assert.deepEqual(
      server.requests.map((r) => r.body.max_output_tokens),
      [384_000, 16_000, 1_000],
    );
    assert.deepEqual(session.learnedMaxOutputTokens, {
      model: "deepseek/deepseek-v4.1-flash",
      tokens: 16_000,
    });

    await core.prompt(session, { text: "turn 2" }, createHost(), new AbortController().signal);
    assert.equal(server.requests[3].body.max_output_tokens, 16_000);
  } finally {
    await server.close();
    dirs.cleanup();
  }
});

test("value rejection with 'not allowed' backs off to the stated limit instead of disabling the field", async () => {
  const dirs = makeTempDirs();
  const server = await startMockServer(async (_request, body, response) => {
    if (body.max_output_tokens !== undefined && body.max_output_tokens > 8_192) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          error: { message: "Values above 8192 are not allowed for max_tokens" },
        }),
      );
      return;
    }
    sendResponsesOk(response, "done");
  });
  try {
    const config = {
      baseUrl: server.baseUrl,
      apiKey: "test-key",
      model: "capped/model",
      apiStyle: "responses",
      requestTimeoutMs: 5000,
      shellTimeoutMs: 5000,
      requestRetries: 0,
      requestRetryDelayMs: 1,
      dataDir: dirs.dataDir,
      automaticSessionTitles: false,
      modelCatalog: {
        "capped/model": { contextLength: 1_000_000, maxOutputTokens: 384_000 },
      },
    };
    const core = new HarnessCore(config, new SessionStore(dirs.dataDir));
    const session = await core.newSession(dirs.workspace);
    session.contextWindow = 1_000_000;
    session.maxOutputTokens = 384_000;

    await core.prompt(session, { text: "turn 1" }, createHost(), new AbortController().signal);
    assert.deepEqual(
      server.requests.map((r) => r.body.max_output_tokens),
      [384_000, 8_192],
    );
    await core.prompt(session, { text: "turn 2" }, createHost(), new AbortController().signal);
    assert.equal(server.requests[2].body.max_output_tokens, 8_192);
  } finally {
    await server.close();
    dirs.cleanup();
  }
});

test("byte-size HTTP 413 saying 'Input too large' is not misclassified as explicit context overflow", async () => {
  const { LlmError, isExplicitContextOverflowError } = await import("../dist/llm.js");
  const byteLimit413 = new LlmError(
    "Input too large. Request body exceeds the 80 KiB byte limit",
    { status: 413 },
  );
  assert.equal(isExplicitContextOverflowError(byteLimit413), false);
  const context413 = new LlmError("context_length_exceeded: maximum context length is 128000", {
    status: 413,
    code: "context_length_exceeded",
  });
  assert.equal(isExplicitContextOverflowError(context413), true);
});
