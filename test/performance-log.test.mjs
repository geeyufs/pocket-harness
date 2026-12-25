import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { HarnessCore } from "../dist/agent.js";
import { loadConfig } from "../dist/config.js";
import { writeSessionsLog } from "../dist/debugLog.js";
import { streamChatCompletion } from "../dist/llm.js";
import { SessionStore } from "../dist/sessionStore.js";

test("performance logging records model and tool timings without prompt or tool contents", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-perf-"));
  let requests = 0;
  let failNext = false;
  let retryNext = false;
  let disconnectNext = false;
  let stallNext = false;
  const server = http.createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      requests++;
      if (disconnectNext) {
        disconnectNext = false;
        request.socket.destroy();
        return;
      }
      if (stallNext) {
        stallNext = false;
        return;
      }
      if (failNext) {
        response.writeHead(400, {
          "Content-Type": "application/json",
          "Server-Timing": 'edge;desc="private metric, total;dur=999", total;dur=unavailable',
        });
        response.end(JSON.stringify({ error: { message: "provider rejected request" } }));
        return;
      }
      if (retryNext) {
        retryNext = false;
        response.writeHead(503, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: "retry" } }));
        return;
      }
      response.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Server-Timing": 'edge;desc="private metric, total;dur=999", total;desc="internal route";dur="123.5"',
      });
      response.flushHeaders();
      const chunk = requests % 2 === 1
        ? { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "missing-secret-file.txt" }) } }] }, finish_reason: null }] }
        : { choices: [{ index: 0, delta: { content: "answer" }, finish_reason: null }] };
      setTimeout(() => {
        response.write(`data: ${JSON.stringify(chunk)}\n\n`);
        response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: requests % 2 === 1 ? "tool_calls" : "stop" }], usage: { prompt_tokens: 123, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 100 } } })}\n\n`);
        response.end("data: [DONE]\n\n");
      }, 40);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const messages = [];
    const host = { emit: async () => {}, requestPermission: async () => "allow", debug: (message) => { messages.push(message); writeSessionsLog(dir, message, "test"); } };
    const config = { ...loadConfig({ noConfig: true }).config, baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "test", model: "fake", dataDir: dir, debug: false, sessionsLog: true, autoCompact: false, precomputeCompaction: false };
    const core = new HarnessCore(config, new SessionStore(dir));
    const session = await core.newSession(dir);
    assert.equal(await core.prompt(session, { text: "private prompt text" }, host, new AbortController().signal), "end_turn");
    const logs = messages.join("\n");
    assert.match(logs, /Performance: prompt started session=/u);
    assert.match(logs, /Performance: prompt finished .*status=end_turn duration_ms=\d+/u);
    assert.match(logs, /Performance: context preparation .*duration_ms=\d+/u);
    assert.match(logs, /Performance: model finished .*status=completed duration_ms=\d+ first_text_ms=none tool_calls=1/u);
    assert.match(logs, /Performance: model finished .*status=completed duration_ms=\d+ first_text_ms=\d+ tool_calls=0/u);
    assert.match(logs, /Performance: tool finished .*tool=read_file .*status=returned duration_ms=\d+/u);
    assert.doesNotMatch(logs, /Performance: model usage/u);
    assert.doesNotMatch(logs, /private prompt text|missing-secret-file/u);
    const sessionsLog = fs.readFileSync(path.join(dir, "sessions.log"), "utf8");
    assert.match(sessionsLog, /\[TOKENS\] Performance: model request fingerprints session=\S+ model=fake api=\/chat\/completions/u);
    assert.match(sessionsLog, /\[TOKENS\] hit=81\.3% in=123 cached=100 uncached=23 out=4 \| Performance: model usage session=\S+ scope=main model=fake step=1 prompt_tokens=123 cached_prompt_tokens=100 uncached_prompt_tokens=23 cache_hit_pct=81\.3 cache_creation_tokens=unknown completion_tokens=4 reasoning_tokens=unknown total_tokens=127/u);
    assert.match(sessionsLog, /Performance: tool finished .*tool=read_file/u);
    const headers = /Performance: model HTTP headers .*status=200 duration_ms=(\d+) server_total_ms=123\.5 request_id=([a-f0-9]+\.1) body_sent_ms=(\d+) after_send_ms=(\d+)$/mu.exec(sessionsLog);
    assert.ok(headers);
    assert.ok(Math.abs(Number(headers[1]) - Number(headers[3]) - Number(headers[4])) <= 1);
    assert.equal(/kind=tool after_headers_ms=\d+ request_id=(\S+)$/mu.exec(sessionsLog)?.[1], headers[2]);
    const streamMatch = /Performance: model stream .*status=completed duration_ms=(\d+) first_byte_after_headers_ms=(\d+) chunks=(\d+) bytes=(\d+)/u.exec(sessionsLog);
    assert.ok(streamMatch);
    assert.ok(Number(streamMatch[1]) >= 20);
    assert.ok(Number(streamMatch[2]) >= 20);
    assert.ok(Number(streamMatch[3]) > 0 && Number(streamMatch[4]) > 0);
    assert.doesNotMatch(sessionsLog, /private prompt text|missing-secret-file|private metric|internal route|server_total_ms=999/u);
    assert.equal(fs.existsSync(path.join(dir, "debug.log")), false);

    messages.length = 0;
    await assert.rejects(core.prompt(session, { text: "" }, host, new AbortController().signal), /empty/u);
    assert.match(messages.join("\n"), /prompt finished .*status=failed duration_ms=\d+/u);
    messages.length = 0;
    const aborted = new AbortController();
    aborted.abort();
    assert.equal(await core.prompt(session, { text: "cancel" }, host, aborted.signal), "cancelled");
    assert.match(messages.join("\n"), /prompt finished .*status=cancelled duration_ms=\d+/u);

    messages.length = 0;
    const disabledConfig = { ...config, debug: false, sessionsLog: false };
    const disabledCore = new HarnessCore(disabledConfig, new SessionStore(dir));
    const disabledSession = await disabledCore.newSession(dir);
    assert.equal(await disabledCore.prompt(disabledSession, { text: "private prompt text" }, host, new AbortController().signal), "end_turn");
    assert.doesNotMatch(messages.join("\n"), /Performance:/u);
    assert.doesNotMatch(fs.readFileSync(path.join(dir, "sessions.log"), "utf8"), new RegExp(disabledSession.id, "u"));

    messages.length = 0;
    failNext = true;
    await assert.rejects(core.prompt(session, { text: "provider failure" }, host, new AbortController().signal));
    assert.match(messages.join("\n"), /Performance: model finished .*status=failed duration_ms=\d+ first_text_ms=none/u);
    assert.match(messages.join("\n"), /Performance: prompt finished .*status=failed duration_ms=\d+/u);
    assert.match(fs.readFileSync(path.join(dir, "sessions.log"), "utf8"), /Performance: model HTTP headers .*status=400 duration_ms=\d+ request_id=/u);

    failNext = false;
    retryNext = true;
    const retryConfig = { ...config, requestRetries: 1, requestRetryDelayMs: 10 };
    const retryCore = new HarnessCore(retryConfig, new SessionStore(dir));
    const retrySession = await retryCore.newSession(dir);
    assert.equal(await retryCore.prompt(retrySession, { text: "retry" }, host, new AbortController().signal), "end_turn");
    const retryLog = fs.readFileSync(path.join(dir, "sessions.log"), "utf8");
    const retry = /Performance: model retry .*attempt=1 wait_ms=10 request_id=([a-f0-9]+)\.1$/mu.exec(retryLog);
    assert.ok(retry);
    assert.match(retryLog, new RegExp(`status=503 .*request_id=${retry[1]}\\.1 `, "u"));
    assert.match(retryLog, new RegExp(`status=200 .*request_id=${retry[1]}\\.2 `, "u"));

    const failureCore = new HarnessCore({ ...config, requestRetries: 0, requestTimeoutMs: 1_000 }, new SessionStore(dir));
    const failureSession = await failureCore.newSession(dir);
    disconnectNext = true;
    await assert.rejects(failureCore.prompt(failureSession, { text: "disconnect" }, host, new AbortController().signal), /Model request failed/u);
    stallNext = true;
    await assert.rejects(failureCore.prompt(failureSession, { text: "timeout" }, host, new AbortController().signal), /timed out/u);
    const failureLog = fs.readFileSync(path.join(dir, "sessions.log"), "utf8");
    assert.match(failureLog, /Performance: model HTTP headers .*status=failed duration_ms=\d+ failure=transport error_code=UND_ERR_SOCKET request_id=\S+ body_sent_ms=\d+ after_send_ms=\d+$/mu);
    assert.match(failureLog, /Performance: model HTTP headers .*status=failed duration_ms=\d+ failure=timeout request_id=\S+ body_sent_ms=\d+ after_send_ms=\d+$/mu);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("overlapping requests in the same session keep their own upload and stream timings", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-perf-overlap-"));
  const toolRequest = Promise.withResolvers();
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    if (JSON.parse(body).model === "tool") {
      toolRequest.resolve(response);
    } else {
      response.writeHead(200, { "Content-Type": "text/event-stream", "Server-Timing": "total;dur=20" });
      response.end('data: {"choices":[{"delta":{"content":"answer"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const config = { ...loadConfig({ noConfig: true }).config, baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "test", logSessionId: "shared-session", dataDir: dir, sessionsLog: true, requestRetries: 0, requestTimeoutMs: 5_000 };
    const run = (model) => streamChatCompletion({ ...config, model }, [{ role: "user", content: "test" }], [], new AbortController().signal, () => {});
    const toolResult = run("tool");
    const toolResponse = await Promise.race([
      toolRequest.promise,
      toolResult.then(() => assert.fail("Tool request completed before the server released it")),
    ]);
    const heldSince = performance.now();
    assert.equal((await run("text")).content, "answer");
    const heldMs = Math.round(performance.now() - heldSince);
    toolResponse.writeHead(200, { "Content-Type": "text/event-stream", "Server-Timing": "total;dur=10" });
    toolResponse.end('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"test-call","function":{"name":"read_file","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n');
    assert.equal((await toolResult).toolCalls[0]?.name, "read_file");

    const log = fs.readFileSync(path.join(dir, "sessions.log"), "utf8");
    const toolHeaders = /status=200 duration_ms=\d+ server_total_ms=10 request_id=(\S+) body_sent_ms=\d+ after_send_ms=(\d+)$/mu.exec(log);
    const textHeaders = /status=200 duration_ms=\d+ server_total_ms=20 request_id=(\S+) body_sent_ms=\d+ after_send_ms=\d+$/mu.exec(log);
    assert.ok(toolHeaders && textHeaders);
    assert.notEqual(toolHeaders[1], textHeaders[1]);
    assert.ok(Number(toolHeaders[2]) >= heldMs - 1);
    assert.equal(/kind=tool after_headers_ms=\d+ request_id=(\S+)$/mu.exec(log)?.[1], toolHeaders[1]);
    assert.equal(/kind=text after_headers_ms=\d+ request_id=(\S+)$/mu.exec(log)?.[1], textHeaders[1]);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("redirected model requests omit single-upload timings", async (t) => {
  const scenarios = [
    { name: "303 rewrites POST to GET", status: 303, finalMethod: "GET", disconnect: false },
    { name: "307 preserves POST and its body", status: 307, finalMethod: "POST", disconnect: false },
    { name: "307 followed by a transport failure", status: 307, finalMethod: "POST", disconnect: true },
  ];
  for (const { name, status, finalMethod, disconnect } of scenarios) {
    await t.test(name, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-perf-redirect-"));
      const requests = [];
      const server = http.createServer(async (request, response) => {
        let body = "";
        for await (const chunk of request) body += chunk;
        requests.push({ url: request.url, method: request.method, body });
        if (request.url === "/v1/chat/completions") {
          response.writeHead(status, { Location: "/redirected" });
          response.end();
          return;
        }
        if (disconnect) {
          request.socket.destroy();
          return;
        }
        response.writeHead(200, { "Content-Type": "text/event-stream", "Server-Timing": "total;dur=10" });
        response.end('data: {"choices":[{"delta":{"content":"answer"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      });
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const config = { ...loadConfig({ noConfig: true }).config, baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "test", model: "fake", dataDir: dir, sessionsLog: true, requestRetries: 0, requestTimeoutMs: 5_000 };
        const result = streamChatCompletion(config, [{ role: "user", content: "test" }], [], new AbortController().signal, () => {});
        if (disconnect) await assert.rejects(result, /Model request failed/u);
        else assert.equal((await result).content, "answer");
        assert.deepEqual(requests.map(({ url, method }) => [url, method]), [
          ["/v1/chat/completions", "POST"],
          ["/redirected", finalMethod],
        ]);
        assert.equal(JSON.parse(requests[0].body).model, "fake");
        assert.equal(requests[1].body, finalMethod === "GET" ? "" : requests[0].body);

        const log = fs.readFileSync(path.join(dir, "sessions.log"), "utf8");
        const headerLine = log.split("\n").find((line) => line.includes("Performance: model HTTP headers"));
        assert.ok(headerLine);
        assert.match(headerLine, disconnect
          ? /status=failed duration_ms=\d+ failure=transport .*request_id=\S+/u
          : /status=200 duration_ms=\d+ server_total_ms=10 request_id=\S+/u);
        assert.doesNotMatch(headerLine, /\b(?:body_sent_ms|after_send_ms)=/u);
      } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
