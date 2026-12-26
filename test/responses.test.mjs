import test from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";

import { LlmError, streamChatCompletion } from "../dist/llm.js";
import { TOOL_DEFINITIONS } from "../dist/tools.js";

function makeConfig(baseUrl, overrides = {}) {
  return {
    baseUrl,
    apiKey: "sk-test",
    model: "fake-model",
    apiStyle: "chat",
    requestRetries: 0,
    requestRetryDelayMs: 1,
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

async function withServer(handler, run) {
  const sockets = new Set();
  const server = http.createServer(handler);
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    return await run(url);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function readRequestBody(request) {
  let text = "";
  for await (const chunk of request) text += chunk.toString();
  return text.length === 0 ? undefined : JSON.parse(text);
}

function sse(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function finish(response) {
  response.write(
    sse({
      choices: [],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    }),
  );
  response.end("data: [DONE]\n\n");
}

test("responses completion emits final-only or missing text without duplicating deltas", async () => {
  let count = 0;
  await withServer(
    async (request, response) => {
      await readRequestBody(request);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      if (count === 1) response.write(sse({ type: "response.output_text.delta", delta: "Final " }));
      if (count === 2) response.write(sse({ type: "response.output_text.delta", delta: "Final answer" }));
      const type = count === 1 ? "response.incomplete" : "response.completed";
      count++;
      response.end(sse({ type, response: { status: type === "response.incomplete" ? "incomplete" : "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Final answer" }] }] } }));
    },
    async (baseUrl) => {
      for (let index = 0; index < 3; index++) {
        const deltas = [];
        const result = await streamChatCompletion(makeConfig(`${baseUrl}/v1`, { apiStyle: "responses" }), [{ role: "user", content: "hi" }], [], new AbortController().signal, (delta) => deltas.push(delta));
        assert.equal(result.content, "Final answer");
        assert.equal(deltas.map((delta) => delta.text).join(""), "Final answer");
      }
    },
  );
});

test("chat requests map prompt image parts to image_url and retry transient failures", async () => {
  const requests = [];
  let failures = 1;
  await withServer(
    async (request, response) => {
      const body = await readRequestBody(request);
      requests.push(body);
      if (failures > 0) {
        failures -= 1;
        response.writeHead(503, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: "try again" } }));
        return;
      }
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(sse({ choices: [{ index: 0, delta: { content: "seen" } }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      finish(response);
    },
    async (baseUrl) => {
      const result = await streamChatCompletion(
        makeConfig(`${baseUrl}/v1`, { requestRetries: 2 }),
        [
          { role: "system", content: "sys" },
          {
            role: "user",
            content: [
              { type: "text", text: "look" },
              { type: "image", mimeType: "image/png", data: "AAAA" },
            ],
          },
        ],
        [TOOL_DEFINITIONS[0]],
        new AbortController().signal,
        () => {},
      );
      assert.equal(result.content, "seen");
      assert.equal(requests.length, 2);
      const user = requests[1].messages[1];
      assert.deepEqual(user.content, [
        { type: "text", text: "look" },
        {
          type: "image_url",
          image_url: { url: "data:image/png;base64,AAAA" },
        },
      ]);
    },
  );
});

test("non transient chat errors and partial stream failures are not retried", async () => {
  let calls = 0;
  await withServer(
    async (request, response) => {
      calls += 1;
      await readRequestBody(request);
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "bad request" } }));
    },
    async (baseUrl) => {
      await assert.rejects(
        streamChatCompletion(
          makeConfig(`${baseUrl}/v1`, { requestRetries: 3 }),
          [{ role: "user", content: "hi" }],
          [],
          new AbortController().signal,
          () => {},
        ),
        (error) => error instanceof LlmError && error.status === 400,
      );
      assert.equal(calls, 1);
    },
  );

  calls = 0;
  await withServer(
    async (request, response) => {
      calls += 1;
      await readRequestBody(request);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(sse({ choices: [{ index: 0, delta: { content: "partial" } }] }));
      setTimeout(() => response.destroy(new Error("connection reset")), 10);
    },
    async (baseUrl) => {
      await assert.rejects(
        streamChatCompletion(
          makeConfig(`${baseUrl}/v1`, { requestRetries: 3 }),
          [{ role: "user", content: "hi" }],
          [],
          new AbortController().signal,
          () => {},
        ),
        (error) => error instanceof LlmError,
      );
      assert.equal(calls, 1);
    },
  );
});

test("responses API maps input, images, tools, reasoning, streams output, and handles tool calls", async () => {
  const bodies = [];
  await withServer(
    async (request, response) => {
      assert.equal(request.url, "/v1/responses");
      const body = await readRequestBody(request);
      bodies.push(body);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      if (bodies.length === 1) {
        response.write(
          sse({
            type: "response.reasoning_summary_text.delta",
            delta: "checking",
          }),
        );
        response.write(
          sse({
            type: "response.output_item.added",
            output_index: 0,
            item: {
              type: "function_call",
              id: "fc_1",
              call_id: "call_abc",
              name: "read_file",
              arguments: "",
            },
          }),
        );
        response.write(
          sse({
            type: "response.function_call_arguments.delta",
            item_id: "fc_1",
            output_index: 0,
            delta: '{"path":"a',
          }),
        );
        response.write(
          sse({
            type: "response.function_call_arguments.delta",
            item_id: "fc_1",
            output_index: 0,
            delta: 'b.txt"}',
          }),
        );
        response.write(
          sse({
            type: "response.output_item.done",
            output_index: 0,
            item: {
              type: "function_call",
              id: "fc_1",
              call_id: "call_abc",
              name: "read_file",
              arguments: '{"path":"ab.txt"}',
            },
          }),
        );
        response.write(
          sse({
            type: "response.completed",
            response: {
              status: "completed",
              output: [
                {
                  type: "function_call",
                  id: "fc_1",
                  call_id: "call_abc",
                  name: "read_file",
                  arguments: '{"path":"ab.txt"}',
                },
              ],
              usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105 },
            },
          }),
        );
        response.write("data: [DONE]\n\n");
        response.end();
        return;
      }
      response.write(sse({ type: "response.output_text.delta", delta: "Final " }));
      response.write(sse({ type: "response.output_text.delta", delta: "answer" }));
      response.write(
        sse({
          type: "response.reasoning_summary_text.delta",
          delta: "thought",
        }),
      );
      response.write(
        sse({
          type: "response.output_item.added",
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_2",
            call_id: "call_second",
            name: "shell",
            arguments: "",
          },
        }),
      );
      response.write(
        sse({
          type: "response.function_call_arguments.delta",
          item_id: "fc_2",
          output_index: 0,
          delta: '{"command":"echo hi"}',
        }),
      );
      response.write(
        sse({
          type: "response.completed",
          response: {
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "Final answer" }],
              },
              {
                type: "function_call",
                id: "fc_2",
                call_id: "call_second",
                name: "shell",
                arguments: '{"command":"echo hi"}',
              },
            ],
          },
        }),
      );
      response.write("data: [DONE]\n\n");
      response.end();
    },
    async (baseUrl) => {
      const deltas = [];
      const first = await streamChatCompletion(
        makeConfig(`${baseUrl}/v1`, { apiStyle: "responses", maxTokens: 321 }),
        [
          { role: "system", content: "system instructions" },
          {
            role: "user",
            content: [
              { type: "text", text: "inspect" },
              { type: "image", mimeType: "image/jpeg", data: "BBBB" },
            ],
          },
        ],
        [TOOL_DEFINITIONS[0]],
        new AbortController().signal,
        (delta) => deltas.push(delta),
      );
      assert.equal(first.content, "");
      assert.equal(first.finishReason, "tool_calls");
      assert.deepEqual(first.toolCalls, [
        { id: "call_abc", name: "read_file", arguments: '{"path":"ab.txt"}' },
      ]);
      assert.equal(first.usage.totalTokens, 105);
      assert.deepEqual(deltas, [{ type: "thought", text: "checking" }]);

      const body = bodies[0];
      assert.equal(body.model, "fake-model");
      assert.equal(body.instructions, "system instructions");
      assert.equal(body.max_output_tokens, 321);
      assert.equal(body.store, false);
      assert.deepEqual(body.reasoning, { effort: "high", summary: "auto" });
      assert.equal(body.tools.length, 1);
      assert.equal(body.tools[0].type, "function");
      assert.equal(body.tools[0].name, "read_file");
      assert.equal(body.tools[0].strict, false);
      assert.deepEqual(body.input[0], {
        role: "user",
        content: [
          { type: "input_text", text: "inspect" },
          { type: "input_image", image_url: "data:image/jpeg;base64,BBBB" },
        ],
      });

      deltas.length = 0;
      const second = await streamChatCompletion(
        makeConfig(`${baseUrl}/v1`, { apiStyle: "responses" }),
        [
          { role: "system", content: "system instructions" },
          { role: "user", content: "go" },
          {
            role: "assistant",
            content: "calling",
            tool_calls: [
              {
                id: "call_abc",
                type: "function",
                function: { name: "read_file", arguments: '{"path":"ab.txt"}' },
              },
            ],
          },
          { role: "tool", tool_call_id: "call_abc", content: "file text" },
        ],
        [TOOL_DEFINITIONS[0]],
        new AbortController().signal,
        (delta) => deltas.push(delta),
      );
      assert.equal(second.content, "Final answer");
      assert.deepEqual(second.toolCalls, [
        { id: "call_second", name: "shell", arguments: '{"command":"echo hi"}' },
      ]);
      assert.deepEqual(
        deltas.filter((delta) => delta.type === "text").map((delta) => delta.text),
        ["Final ", "answer"],
      );
      assert.deepEqual(
        deltas.filter((delta) => delta.type === "thought").map((delta) => delta.text),
        ["thought"],
      );
      assert.deepEqual(bodies[1].input, [
        { role: "user", content: "go" },
        { role: "assistant", content: "calling" },
        {
          type: "function_call",
          call_id: "call_abc",
          name: "read_file",
          arguments: '{"path":"ab.txt"}',
        },
        { type: "function_call_output", call_id: "call_abc", output: "file text" },
      ]);
    },
  );
});

test("responses API supports non streaming JSON responses and max output completion", async () => {
  await withServer(
    async (request, response) => {
      await readRequestBody(request);
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          id: "resp_1",
          object: "response",
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          output: [
            {
              type: "reasoning",
              summary: [{ type: "summary_text", text: "plan" }],
            },
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "partial answer" }],
            },
          ],
        }),
      );
    },
    async (baseUrl) => {
      const deltas = [];
      const result = await streamChatCompletion(
        makeConfig(`${baseUrl}/v1`, { apiStyle: "responses" }),
        [
          { role: "system", content: "sys" },
          { role: "user", content: "hi" },
        ],
        [],
        new AbortController().signal,
        (delta) => deltas.push(delta),
      );
      assert.equal(result.content, "partial answer");
      assert.equal(result.finishReason, "length");
      assert.equal(result.toolCalls.length, 0);
      assert.deepEqual(deltas, [
        { type: "thought", text: "plan" },
        { type: "text", text: "partial answer" },
      ]);
    },
  );
});

test("incomplete Responses replies use the provider's reason for streamed and JSON replies", async () => {
  for (const streaming of [false, true]) {
    for (const [reason, expected] of [["content_filter", "content_filter"], ["max_output_tokens", "length"], ["unexpected\nreason", null]]) {
      await withServer(async (request, response) => {
        await readRequestBody(request);
        const body = { status: "incomplete", incomplete_details: { reason }, output: [] };
        response.writeHead(200, { "Content-Type": streaming ? "text/event-stream" : "application/json" });
        response.end(streaming ? sse({ type: "response.incomplete", response: body }) : JSON.stringify(body));
      }, async (baseUrl) => {
        const result = streamChatCompletion(
          makeConfig(`${baseUrl}/v1`, { apiStyle: "responses" }),
          [{ role: "user", content: "hi" }],
          [],
          new AbortController().signal,
          () => {},
        );
        if (expected === null) {
          await assert.rejects(result, {
            code: "response_incomplete",
            message: "The provider ended the response with an unrecognized incomplete reason.",
          });
        } else {
          assert.equal((await result).finishReason, expected);
        }
      });
    }
  }
});

test("responses refusals set the finish reason even when partial text was emitted", async () => {
  let count = 0;
  await withServer(
    async (request, response) => {
      await readRequestBody(request);
      if (count++ === 0) {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "partial" }, { type: "refusal", refusal: "cannot complete" }] }] }));
      } else {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.write(sse({ type: "response.output_text.delta", delta: "partial" }));
        response.write(sse({ type: "response.refusal.delta", delta: "cannot complete" }));
        response.end(sse({ type: "response.completed" }));
      }
    },
    async (baseUrl) => {
      for (let index = 0; index < 2; index++) {
        const result = await streamChatCompletion(makeConfig(`${baseUrl}/v1`, { apiStyle: "responses" }), [{ role: "user", content: "hi" }], [], new AbortController().signal, () => {});
        assert.equal(result.content, "partial");
        assert.equal(result.finishReason, "content_filter");
      }
    },
  );
});

test("responses refusal-only replies retain refusal text and stream it", async () => {
  let count = 0;
  await withServer(
    async (request, response) => {
      await readRequestBody(request);
      if (count++ === 0) {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({
          status: "completed",
          output: [{ type: "message", role: "assistant", content: [{ type: "refusal", refusal: "Cannot share that." }] }],
        }));
      } else {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.write(sse({ type: "response.refusal.delta", delta: "Cannot " }));
        response.write(sse({ type: "response.refusal.delta", delta: "comply." }));
        response.end(sse({ type: "response.completed" }));
      }
    },
    async (baseUrl) => {
      const jsonDeltas = [];
      const jsonResult = await streamChatCompletion(
        makeConfig(`${baseUrl}/v1`, { apiStyle: "responses" }),
        [{ role: "user", content: "hi" }],
        [],
        new AbortController().signal,
        (delta) => { if (delta.type === "text") jsonDeltas.push(delta.text); },
      );
      assert.equal(jsonResult.content, "Cannot share that.");
      assert.equal(jsonResult.refusal, "Cannot share that.");
      assert.equal(jsonResult.finishReason, "content_filter");
      assert.equal(jsonDeltas.join(""), "Cannot share that.");

      const sseDeltas = [];
      const sseResult = await streamChatCompletion(
        makeConfig(`${baseUrl}/v1`, { apiStyle: "responses" }),
        [{ role: "user", content: "hi" }],
        [],
        new AbortController().signal,
        (delta) => { if (delta.type === "text") sseDeltas.push(delta.text); },
      );
      assert.equal(sseResult.content, "Cannot comply.");
      assert.equal(sseResult.refusal, "Cannot comply.");
      assert.equal(sseResult.finishReason, "content_filter");
      assert.equal(sseDeltas.join(""), "Cannot comply.");
    },
  );

  // Refusal deltas stream immediately even if the stream ends without response.completed or drops.
  await withServer(
    async (request, response) => {
      await readRequestBody(request);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(sse({ type: "response.refusal.delta", delta: "Denied " }));
      response.write(sse({ type: "response.refusal.delta", delta: "early." }));
      response.end("data: [DONE]\n\n");
    },
    async (baseUrl) => {
      const deltas = [];
      const result = await streamChatCompletion(
        makeConfig(`${baseUrl}/v1`, { apiStyle: "responses" }),
        [{ role: "user", content: "hi" }],
        [],
        new AbortController().signal,
        (delta) => { if (delta.type === "text") deltas.push(delta.text); },
      );
      assert.equal(result.content, "Denied early.");
      assert.equal(result.refusal, "Denied early.");
      assert.equal(result.finishReason, "content_filter");
      assert.equal(deltas.join(""), "Denied early.");
    },
  );

  let dropCalls = 0;
  await withServer(
    async (request, response) => {
      dropCalls += 1;
      await readRequestBody(request);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(sse({ type: "response.refusal.delta", delta: "Denied before drop." }));
      setTimeout(() => response.destroy(new Error("connection reset")), 10);
    },
    async (baseUrl) => {
      const deltas = [];
      await assert.rejects(
        streamChatCompletion(
          makeConfig(`${baseUrl}/v1`, { apiStyle: "responses", requestRetries: 2 }),
          [{ role: "user", content: "hi" }],
          [],
          new AbortController().signal,
          (delta) => { if (delta.type === "text") deltas.push(delta.text); },
        ),
        (error) => error instanceof LlmError,
      );
      assert.equal(dropCalls, 1);
      assert.equal(deltas.join(""), "Denied before drop.");
    },
  );

  // Partial text followed by refusal delta still emits the refusal live if the connection drops.
  let partialDropCalls = 0;
  await withServer(
    async (request, response) => {
      partialDropCalls += 1;
      await readRequestBody(request);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(sse({ type: "response.output_text.delta", delta: "partial" }));
      response.write(sse({ type: "response.refusal.delta", delta: "cannot " }));
      response.write(sse({ type: "response.refusal.delta", delta: "complete" }));
      setTimeout(() => response.destroy(new Error("connection reset")), 10);
    },
    async (baseUrl) => {
      const deltas = [];
      await assert.rejects(
        streamChatCompletion(
          makeConfig(`${baseUrl}/v1`, { apiStyle: "responses", requestRetries: 2 }),
          [{ role: "user", content: "hi" }],
          [],
          new AbortController().signal,
          (delta) => { if (delta.type === "text") deltas.push(delta.text); },
        ),
        (error) => error instanceof LlmError,
      );
      assert.equal(partialDropCalls, 1);
      assert.equal(deltas.join(""), "partial\n\ncannot complete");
    },
  );

  // Partial text followed by refusal delta and response.completed emits refusal once without altering content.
  await withServer(
    async (request, response) => {
      await readRequestBody(request);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(sse({ type: "response.output_text.delta", delta: "partial" }));
      response.write(sse({ type: "response.refusal.delta", delta: "cannot complete" }));
      response.end(sse({ type: "response.completed" }));
    },
    async (baseUrl) => {
      const deltas = [];
      const result = await streamChatCompletion(
        makeConfig(`${baseUrl}/v1`, { apiStyle: "responses" }),
        [{ role: "user", content: "hi" }],
        [],
        new AbortController().signal,
        (delta) => { if (delta.type === "text") deltas.push(delta.text); },
      );
      assert.equal(result.content, "partial");
      assert.equal(result.refusal, "cannot complete");
      assert.equal(result.refusalEmitted, true);
      assert.equal(result.finishReason, "content_filter");
      assert.equal(deltas.join(""), "partial\n\ncannot complete");
    },
  );
});

test("streamed transient errors retry safely after hidden reasoning but never after visible text or tool calls", async () => {
  // Chat: reasoning-only followed by transient SSE error retries and succeeds.
  let calls = 0;
  await withServer(
    async (request, response) => {
      calls += 1;
      await readRequestBody(request);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      if (calls === 1) {
        response.write(sse({ choices: [{ index: 0, delta: { reasoning_content: "thinking..." } }] }));
        response.end(sse({ error: { code: "rate_limit_exceeded", message: "Rate limit reached" } }));
        return;
      }
      response.write(sse({ choices: [{ index: 0, delta: { content: "recovered" }, finish_reason: "stop" }] }));
      response.end("data: [DONE]\n\n");
    },
    async (baseUrl) => {
      const result = await streamChatCompletion(
        makeConfig(`${baseUrl}/v1`, { requestRetries: 2 }),
        [{ role: "user", content: "hi" }],
        [],
        new AbortController().signal,
        () => {},
      );
      assert.equal(calls, 2);
      assert.equal(result.content, "recovered");
    },
  );

  // Chat: reasoning-only followed by dropped socket retries and succeeds.
  calls = 0;
  await withServer(
    async (request, response) => {
      calls += 1;
      await readRequestBody(request);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      if (calls === 1) {
        response.write(sse({ choices: [{ index: 0, delta: { reasoning_content: "still thinking" } }] }));
        setTimeout(() => response.destroy(new Error("connection reset")), 10);
        return;
      }
      response.write(sse({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }));
      response.end("data: [DONE]\n\n");
    },
    async (baseUrl) => {
      const result = await streamChatCompletion(
        makeConfig(`${baseUrl}/v1`, { requestRetries: 2 }),
        [{ role: "user", content: "hi" }],
        [],
        new AbortController().signal,
        () => {},
      );
      assert.equal(calls, 2);
      assert.equal(result.content, "ok");
    },
  );

  // Chat: visible text followed by transient SSE error must NOT retry.
  calls = 0;
  await withServer(
    async (request, response) => {
      calls += 1;
      await readRequestBody(request);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(sse({ choices: [{ index: 0, delta: { content: "partial" } }] }));
      response.end(sse({ error: { code: "rate_limit_exceeded", message: "Rate limit reached" } }));
    },
    async (baseUrl) => {
      await assert.rejects(
        streamChatCompletion(
          makeConfig(`${baseUrl}/v1`, { requestRetries: 2 }),
          [{ role: "user", content: "hi" }],
          [],
          new AbortController().signal,
          () => {},
        ),
        (error) => error instanceof LlmError,
      );
      assert.equal(calls, 1);
    },
  );

  // Chat: tool call delta followed by socket drop must NOT retry.
  calls = 0;
  await withServer(
    async (request, response) => {
      calls += 1;
      await readRequestBody(request);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "shell", arguments: "" } }] } }] }));
      setTimeout(() => response.destroy(new Error("connection reset")), 10);
    },
    async (baseUrl) => {
      await assert.rejects(
        streamChatCompletion(
          makeConfig(`${baseUrl}/v1`, { requestRetries: 2 }),
          [{ role: "user", content: "hi" }],
          [],
          new AbortController().signal,
          () => {},
        ),
        (error) => error instanceof LlmError,
      );
      assert.equal(calls, 1);
    },
  );

  // Chat: non-transient quota error inside stream must NOT retry (even with status 429).
  calls = 0;
  await withServer(
    async (request, response) => {
      calls += 1;
      await readRequestBody(request);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(sse({ error: { status: 429, code: "insufficient_quota", message: "You exceeded your current quota" } }));
    },
    async (baseUrl) => {
      await assert.rejects(
        streamChatCompletion(
          makeConfig(`${baseUrl}/v1`, { requestRetries: 2 }),
          [{ role: "user", content: "hi" }],
          [],
          new AbortController().signal,
          () => {},
        ),
        (error) => error instanceof LlmError,
      );
      assert.equal(calls, 1);
    },
  );

  // Chat: HTTP 429 quota error must NOT retry.
  calls = 0;
  await withServer(
    async (request, response) => {
      calls += 1;
      await readRequestBody(request);
      response.writeHead(429, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { code: "insufficient_quota", message: "You exceeded your current quota" } }));
    },
    async (baseUrl) => {
      await assert.rejects(
        streamChatCompletion(
          makeConfig(`${baseUrl}/v1`, { requestRetries: 2 }),
          [{ role: "user", content: "hi" }],
          [],
          new AbortController().signal,
          () => {},
        ),
        (error) => error instanceof LlmError && error.status === 429,
      );
      assert.equal(calls, 1);
    },
  );

  // Responses: reasoning summary delta followed by response.failed(server_error) retries.
  calls = 0;
  await withServer(
    async (request, response) => {
      calls += 1;
      await readRequestBody(request);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      if (calls === 1) {
        response.write(sse({ type: "response.reasoning_summary_text.delta", delta: "planning..." }));
        response.end(sse({ type: "response.failed", response: { error: { code: "server_error", message: "Temporary failure" } } }));
        return;
      }
      response.write(sse({ type: "response.output_text.delta", delta: "done" }));
      response.end(sse({ type: "response.completed" }));
    },
    async (baseUrl) => {
      const result = await streamChatCompletion(
        makeConfig(`${baseUrl}/v1`, { apiStyle: "responses", requestRetries: 2 }),
        [{ role: "user", content: "hi" }],
        [],
        new AbortController().signal,
        () => {},
      );
      assert.equal(calls, 2);
      assert.equal(result.content, "done");
    },
  );

  // Responses: function_call added followed by transient error must NOT retry.
  calls = 0;
  await withServer(
    async (request, response) => {
      calls += 1;
      await readRequestBody(request);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(sse({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "shell", arguments: "" } }));
      response.end(sse({ type: "error", error: { code: "server_error", message: "Temporary failure" } }));
    },
    async (baseUrl) => {
      await assert.rejects(
        streamChatCompletion(
          makeConfig(`${baseUrl}/v1`, { apiStyle: "responses", requestRetries: 2 }),
          [{ role: "user", content: "hi" }],
          [],
          new AbortController().signal,
          () => {},
        ),
        (error) => error instanceof LlmError,
      );
      assert.equal(calls, 1);
    },
  );
});

test("responses API keeps opening system in instructions and maps trailing system to developer input", async () => {
  const bodies = [];
  await withServer(
    async (request, response) => {
      bodies.push(await readRequestBody(request));
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(sse({ type: "response.output_text.delta", delta: "ok" }));
      response.end(sse({ type: "response.completed" }));
    },
    async (baseUrl) => {
      const result = await streamChatCompletion(
        makeConfig(`${baseUrl}/v1`, { apiStyle: "responses" }),
        [
          { role: "system", content: "Stable opening instructions" },
          { role: "user", content: "Continue work" },
          { role: "system", content: "Latest authoritative session state" },
        ],
        [],
        new AbortController().signal,
        () => {},
      );
      assert.equal(result.content, "ok");
      assert.equal(bodies.length, 1);
      assert.equal(bodies[0].instructions, "Stable opening instructions");
      assert.deepEqual(bodies[0].input, [
        { role: "user", content: "Continue work" },
        { role: "developer", content: "Latest authoritative session state" },
      ]);
    },
  );
});
