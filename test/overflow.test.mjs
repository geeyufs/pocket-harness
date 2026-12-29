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

function lastUserText(body) {
  for (let index = body.messages.length - 1; index >= 0; index--) {
    if (body.messages[index].role === "user") return body.messages[index].content;
  }
  return "";
}

async function startOverflowModel() {
  const sockets = new Set();
  const mainCalls = [];
  const summarizerCalls = [];
  let overflowed = false;
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    if (body.tools === undefined) {
      summarizerCalls.push(body);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(sse({ choices: [{ index: 0, delta: { content: "OVERFLOW SUMMARY" } }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      response.write(
        sse({ choices: [], usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 } }),
      );
      response.end("data: [DONE]\n\n");
      return;
    }
    mainCalls.push(body);
    const userText = lastUserText(body);
    if (userText === "Trigger overflow" && !overflowed) {
      overflowed = true;
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          error: {
            type: "invalid_request_error",
            code: "context_length_exceeded",
            message: "maximum context length exceeded",
          },
        }),
      );
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(
      sse({ choices: [{ index: 0, delta: { content: `${userText} done` } }] }),
    );
    response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    response.write(
      sse({ choices: [], usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 } }),
    );
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    mainCalls,
    summarizerCalls,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("provider context overflow compacts harder and retries once", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-overflow-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-overflow-data-"));
  const model = await startOverflowModel();
  try {
    const config = {
      baseUrl: model.baseUrl,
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
    const session = await core.newSession(workspace);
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
    const signal = new AbortController().signal;

    assert.equal(await core.prompt(session, { text: "Warm up" }, host, signal), "end_turn");
    assert.equal(model.mainCalls.length, 1);
    assert.equal(events.filter((event) => event.type === "compaction_started").length, 0);

    const eventStart = events.length;
    assert.equal(
      await core.prompt(session, { text: "Trigger overflow" }, host, signal),
      "end_turn",
    );
    assert.equal(model.mainCalls.length, 3);
    assert.equal(model.summarizerCalls.length, 1);
    assert.equal(model.summarizerCalls[0].max_tokens, undefined);
    const overflowEvents = events.slice(eventStart);
    assert.ok(overflowEvents.some((event) => event.type === "compaction_started"));
    const completed = overflowEvents.find((event) => event.type === "compaction_completed");
    assert.equal(completed.summary, "OVERFLOW SUMMARY");
    assert.ok(overflowEvents.some((event) => event.type === "usage_update"));
    const retriedCall = model.mainCalls.at(-1);
    assert.match(
      retriedCall.messages.find((message) => message.role === "system").content,
      /OVERFLOW SUMMARY/,
    );
    assert.deepEqual(
      retriedCall.messages.filter((message) => message.role === "user").map((message) => message.content),
      ["Trigger overflow"],
    );
    assert.ok(
      !retriedCall.messages.some(
        (message) => message.role === "assistant" && message.content === "Warm up done",
      ),
    );
    assert.equal(session.historySummary, "OVERFLOW SUMMARY");
    assert.equal(session.lastCompaction?.trigger, "overflow");
    assert.equal(session.lastCompaction?.compactionCount, 1);
    assert.match(
      retriedCall.messages[0].content,
      /overflow recovery compaction #1 at .+ \(ISO-8601 UTC\):/,
    );
    assert.equal(session.messages.length, 2);
    assert.equal(session.archivedMessages.length, 2);
  } finally {
    await model.close();
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
