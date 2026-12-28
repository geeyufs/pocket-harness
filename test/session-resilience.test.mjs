import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { HarnessCore, repairWireMessages } from "../dist/agent.js";
import { loadConfig } from "../dist/config.js";
import { SessionStore } from "../dist/sessionStore.js";

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pocket-harness-${prefix}-`));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function makeConfig(dataDir, baseUrl) {
  return {
    ...loadConfig({ noConfig: true }).config,
    baseUrl,
    apiKey: "test-key",
    model: "test-model",
    apiStyle: "chat",
    dataDir,
    autoCompact: false,
    precomputeCompaction: false,
    requestRetries: 0,
    debug: false,
    sessionsLog: false,
  };
}

function sendSse(response, delta, finishReason = "stop") {
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finishReason }] })}\n\n`);
  response.write("data: [DONE]\n\n");
  response.end();
}

function appendJournalMessages(dataDir, sessionId, append, meta) {
  const base = path.join(dataDir, "sessions", sessionId);
  const { __pocketHarnessGeneration: g } = JSON.parse(fs.readFileSync(`${base}.json`, "utf8"));
  fs.appendFileSync(`${base}.jsonl`, JSON.stringify({ v: 1, g, meta, arrays: { messages: { append } } }) + "\n");
}

test("repairs malformed message shapes from a session journal", async () => {
  const root = tempDir("bad-journal-ws");
  const dataDir = tempDir("bad-journal-data");
  const store = new SessionStore(dataDir);
  const toolCall = (id) => ({ id, type: "function", function: { name: "write_file", arguments: "{}" } });
  const firstResult = { role: "tool", tool_call_id: "first", content: "first file was written" };
  const secondResult = { role: "tool", tool_call_id: "second", content: "second file was written" };
  let replayedResults;
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    replayedResults = JSON.parse(raw).messages.filter((message) => message.role === "tool");
    sendSse(response, { content: "recovered" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const config = makeConfig(dataDir, `http://127.0.0.1:${server.address().port}/v1`);
  const core = new HarnessCore(config, store);
  try {
    const session = await core.newSession(root);
    const prompt = { role: "user", content: "kept" };
    const callMessage = { role: "assistant", content: null, tool_calls: [toolCall("first"), toolCall("second")] };
    const append = [
      null,
      { role: "assistant", content: { invalid: true } },
      prompt,
      callMessage,
      firstResult,
      null,
      { role: ["tool"], tool_call_id: "second", content: "malformed lookalike" },
      { role: "assistant", content: "   " },
      { ...secondResult, loadedInstructionPaths: "invalid" },
    ];
    appendJournalMessages(dataDir, session.id, append, {
      providerResponseId: "stale",
      providerResponseNextInputIndex: append.length,
      providerPromptTokens: 100,
      providerPromptMessageCount: append.length,
    });
    const loaded = await new SessionStore(dataDir).loadAsync(session.id);
    const repaired = repairWireMessages(loaded.messages);
    assert.equal(repaired.repaired, true);
    assert.deepEqual(repaired.messages, [prompt, callMessage, firstResult, secondResult]);
    const reloadedCore = new HarnessCore(config, new SessionStore(dataDir));
    const reopened = await reloadedCore.loadSessionAsync(session.id);
    const persisted = await new SessionStore(dataDir).loadAsync(session.id);
    assert.deepEqual(persisted.messages, repaired.messages);
    assert.equal(persisted.providerResponseId, undefined);
    assert.equal(persisted.providerResponseNextInputIndex, undefined);
    assert.equal(persisted.providerPromptTokens, undefined);
    assert.equal(persisted.providerPromptMessageCount, undefined);
    assert.equal(await reloadedCore.prompt(reopened, { text: "continue" }, { emit: async () => {} }, new AbortController().signal), "end_turn");
    assert.deepEqual(replayedResults, [firstResult, secondResult]);
    assert.equal((await new SessionStore(dataDir).loadAsync(session.id)).messages.some((m) => m === null), false);
  } finally {
    server.closeAllConnections(); await new Promise((resolve) => server.close(resolve));
    removeDir(root); removeDir(dataDir);
  }
});

test("manual compaction and undo checkpoints consume repaired history", async () => {
  const root = tempDir("repair-commands-ws");
  const dataDir = tempDir("repair-commands-data");
  const requests = [];
  const events = [];
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    requests.push(JSON.parse(raw));
    sendSse(response, { content: "Recovered summary" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const config = makeConfig(dataDir, `http://127.0.0.1:${server.address().port}/v1`);
  const store = new SessionStore(dataDir);
  const core = new HarnessCore(config, store);
  const signal = new AbortController().signal;
  const preserved = { role: "user", content: "Keep this earlier request" };
  try {
    const compactSession = await core.newSession(root);
    appendJournalMessages(dataDir, compactSession.id, [null, preserved]);
    const reopenedCore = new HarnessCore(config, new SessionStore(dataDir));
    const reopened = await reopenedCore.loadSessionAsync(compactSession.id);
    assert.equal(await reopenedCore.prompt(reopened, { text: "/compact" }, { emit: (event) => events.push(event) }, signal), "end_turn");
    assert.ok(events.some((event) => event.type === "compaction_completed"));
    assert.equal(reopened.historySummary, "Recovered summary");
    assert.match(JSON.stringify(requests[0].messages), /Keep this earlier request/);

    const undoSession = await core.newSession(root);
    undoSession.messages.push(preserved, null, { role: "assistant", content: "  " });
    let cursorId;
    const host = { emit: async () => {}, cursorCreated: async (cursor) => { cursorId = cursor.id; } };
    assert.equal(await core.prompt(undoSession, { text: "new turn" }, host, signal), "end_turn");
    const cursor = await store.loadCursorAsync(undoSession.id, cursorId);
    assert.deepEqual(cursor.messages, [preserved]);
    assert.equal(await core.prompt(undoSession, { text: "/undo" }, host, signal), "end_turn");
    assert.deepEqual((await store.loadAsync(undoSession.id)).messages, [preserved]);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
    removeDir(dataDir);
  }
});

test("partial streamed text survives a blocked response and cancellation", async () => {
  const root = tempDir("stream-save-ws");
  const dataDir = tempDir("stream-save-data");
  const received = Promise.withResolvers();
  const server = http.createServer(async (request, response) => {
    for await (const _chunk of request) { /* consume request */ }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const content of ["partial", " answer"]) {
      response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`);
    }
    received.resolve();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const store = new SessionStore(dataDir);
  const core = new HarnessCore(makeConfig(dataDir, `http://127.0.0.1:${server.address().port}/v1`), store);
  const controller = new AbortController();
  let turn;
  try {
    const session = await core.newSession(root);
    let emitted = "";
    turn = core.prompt(session, { text: "hello" }, {
      emit: async (event) => { if (event.type === "message_delta") emitted += event.text; },
    }, controller.signal);
    await received.promise;
    for (let i = 0; i < 100 && emitted !== "partial answer"; i++) await delay(10);
    assert.equal(emitted, "partial answer");
    // No mid-stream disk write occurs while the response is still open.
    assert.equal((await store.loadAsync(session.id)).messages.at(-1).content, "hello");
    controller.abort();
    assert.equal(await turn, "cancelled");
    assert.equal((await store.loadAsync(session.id)).messages.at(-1).content, "partial answer");
  } finally {
    controller.abort(); await turn?.catch(() => {}); server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve)); removeDir(root); removeDir(dataDir);
  }
});

test("Stop during usage reporting preserves the reply in saved history", async () => {
  const root = tempDir("final-reply-ws");
  const dataDir = tempDir("final-reply-data");
  const server = http.createServer(async (request, response) => {
    for await (const _chunk of request) { /* consume request */ }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "visible reply" }, finish_reason: "stop" }] })}\n\n`);
    response.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 40, completion_tokens: 3, total_tokens: 43 } })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const store = new SessionStore(dataDir);
  const core = new HarnessCore(makeConfig(dataDir, `http://127.0.0.1:${server.address().port}/v1`), store);
  const controller = new AbortController();
  const emitted = [];
  try {
    const session = await core.newSession(root);
    const result = await core.prompt(session, { text: "hello" }, {
      emit(event) {
        if (event.type === "message_delta") emitted.push(event.text);
        if (event.type === "token_usage") controller.abort();
      },
    }, controller.signal);
    assert.equal(result, "cancelled");
    assert.deepEqual(emitted, ["visible reply"]);
    const saved = await store.loadAsync(session.id);
    assert.deepEqual(saved.messages.filter((message) => message.role === "assistant"), [
      { role: "assistant", content: "visible reply" },
    ]);
    assert.deepEqual(saved.transcript.filter((entry) => entry.role === "assistant").map((entry) => entry.text), ["visible reply"]);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
    removeDir(dataDir);
  }
});

test("a burst of streamed fragments does not repeatedly compact a large session", async () => {
  const root = tempDir("stream-checkpoint-ws");
  const dataDir = tempDir("stream-checkpoint-data");
  const fragments = 24;
  const server = http.createServer(async (request, response) => {
    for await (const _chunk of request) { /* consume request */ }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    for (let index = 0; index < fragments; index++) {
      response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "x" }, finish_reason: null }] })}\n\n`);
    }
    response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const store = new SessionStore(dataDir);
  const core = new HarnessCore(makeConfig(dataDir, `http://127.0.0.1:${server.address().port}/v1`), store);
  try {
    const session = await core.newSession(root);
    for (let index = 0; index < 12; index++) {
      session.messages.push(
        { role: "user", content: `request ${index}` },
        { role: "assistant", content: String(index % 10).repeat(26_000) },
      );
    }
    await core.persistSessionAsync(session);
    const snapshotPath = path.join(dataDir, "sessions", `${session.id}.json`);
    const generation = () => JSON.parse(fs.readFileSync(snapshotPath, "utf8")).__pocketHarnessGeneration;
    const before = generation();
    let emitted = "";
    const result = await core.prompt(session, { text: "stream" }, {
      emit(event) { if (event.type === "message_delta") emitted += event.text; },
    }, new AbortController().signal);
    assert.equal(result, "end_turn");
    assert.equal(emitted, "x".repeat(fragments));
    const rewrites = generation() - before;
    assert.ok(rewrites <= 4, `expected few snapshot rewrites, saw ${rewrites}`);
    const saved = await store.loadAsync(session.id);
    assert.equal(saved.messages.length, 26);
    assert.deepEqual(saved.messages.at(-1), { role: "assistant", content: emitted });
    assert.deepEqual(saved.transcript.filter((entry) => entry.role === "assistant").map((entry) => entry.text), [emitted]);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
    removeDir(dataDir);
  }
});

test("a completed parallel image result is checkpointed while another call blocks", async () => {
  const root = tempDir("image-checkpoint-ws");
  const dataDir = tempDir("image-checkpoint-data");
  const blocked = Promise.withResolvers();
  const release = Promise.withResolvers();
  const server = http.createServer(async (request, response) => {
    let raw = ""; for await (const chunk of request) raw += chunk;
    const messages = JSON.parse(raw).messages;
    if (messages.at(-1).role === "user" && messages.at(-1).content === "go") {
      sendSse(response, { tool_calls: ["blocked", "picture"].map((name, index) => ({ index, id: name, type: "function", function: { name, arguments: "{}" } })) }, "tool_calls");
    } else sendSse(response, { content: "done" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const store = new SessionStore(dataDir);
  const core = new HarnessCore(makeConfig(dataDir, `http://127.0.0.1:${server.address().port}/v1`), store);
  let turn;
  try {
    const session = await core.newSession(root);
    session.mcpTools = ["blocked", "picture"].map((name) => ({
      modelName: name, mcpName: name, serverName: "mock", title: name, kind: "read", readOnly: true,
      definition: { type: "function", function: { name, description: name, parameters: { type: "object" } } },
      call: async () => {
        if (name === "blocked") { blocked.resolve(); await release.promise; return { text: "done" }; }
        return { text: "image ready", images: [{ mimeType: "image/png", data: "aGVsbG8=" }] };
      },
    }));
    turn = core.prompt(session, { text: "go" }, { emit: async () => {} }, new AbortController().signal);
    await blocked.promise;
    let saved;
    for (let i = 0; i < 150; i++) {
      saved = await store.loadAsync(session.id);
      if (saved.messages.some((m) => m.origin === "tool")) break;
      await delay(20);
    }
    assert.equal(saved.messages.find((m) => m.tool_call_id === "picture").content, "image ready");
    assert.equal(saved.messages.find((m) => m.origin === "tool").content[1].data, "aGVsbG8=");
    const repaired = repairWireMessages(saved.messages).messages;
    assert.match(repaired.find((m) => m.tool_call_id === "blocked").content, /interrupted/);
    release.resolve(); assert.equal(await turn, "end_turn");
  } finally {
    release.resolve(); await turn?.catch(() => {}); server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve)); removeDir(root); removeDir(dataDir);
  }
});

test("quick reads share a checkpoint while another read is blocked", async () => {
  const root = tempDir("coalesced-read-checkpoint-ws");
  const dataDir = tempDir("coalesced-read-checkpoint-data");
  const blocked = Promise.withResolvers();
  const release = Promise.withResolvers();
  const names = ["blocked_read", "first_read", "second_read", "third_read"];
  const checkpoints = [];
  let checkpointsAtNextRequest;
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const { messages } = JSON.parse(raw);
    if (messages.at(-1).role === "user") {
      sendSse(response, { tool_calls: names.map((name, index) => ({
        index, id: name, type: "function", function: { name, arguments: "{}" },
      })) }, "tool_calls");
    } else {
      checkpointsAtNextRequest = [...checkpoints];
      sendSse(response, { content: "done" });
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const store = new SessionStore(dataDir);
  const save = store.saveAsync.bind(store);
  store.saveAsync = (session, options) => {
    const results = session.messages.filter((message) => message.role === "tool");
    if (results.length > 0) checkpoints.push(results.map((message) => message.tool_call_id));
    return save(session, options);
  };
  const core = new HarnessCore(makeConfig(dataDir, `http://127.0.0.1:${server.address().port}/v1`), store);
  let turn;
  try {
    const session = await core.newSession(root);
    session.mcpTools = names.map((name) => ({
      modelName: name, mcpName: name, serverName: "mock", title: name, kind: "read", readOnly: true,
      definition: { type: "function", function: { name, description: name, parameters: { type: "object" } } },
      call: async () => {
        if (name === names[0]) {
          blocked.resolve();
          await release.promise;
        }
        return { text: name };
      },
    }));
    turn = core.prompt(session, { text: "go" }, { emit: async () => {} }, new AbortController().signal);
    await blocked.promise;
    let savedIds;
    for (let i = 0; i < 150; i++) {
      const saved = await store.loadAsync(session.id);
      savedIds = saved.messages.filter((message) => message.role === "tool").map((message) => message.tool_call_id);
      if (savedIds.length === names.length - 1) break;
      await delay(20);
    }
    assert.deepEqual(savedIds, names.slice(1));
    assert.deepEqual(checkpoints, [names.slice(1)]);
    release.resolve();
    assert.equal(await turn, "end_turn");
    assert.deepEqual(checkpointsAtNextRequest, [names.slice(1), names]);
  } finally {
    release.resolve();
    await turn?.catch(() => {});
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
    removeDir(dataDir);
  }
});

test("a parallel read checkpoint includes nested instructions", async () => {
  const root = tempDir("instruction-checkpoint-ws");
  const dataDir = tempDir("instruction-checkpoint-data");
  fs.mkdirSync(path.join(root, "nested"));
  fs.writeFileSync(path.join(root, "nested", "AGENTS.md"), "Nested guidance for checkpoint test.");
  fs.writeFileSync(path.join(root, "nested", "file.txt"), "file content");
  const blocked = Promise.withResolvers();
  const release = Promise.withResolvers();
  const server = http.createServer(async (request, response) => {
    let raw = ""; for await (const chunk of request) raw += chunk;
    if (JSON.parse(raw).messages.at(-1).role === "user") {
      sendSse(response, { tool_calls: [
        { index: 0, id: "block", type: "function", function: { name: "block", arguments: "{}" } },
        { index: 1, id: "read", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "nested/file.txt" }) } },
      ] }, "tool_calls");
    } else sendSse(response, { content: "done" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const store = new SessionStore(dataDir);
  const core = new HarnessCore(makeConfig(dataDir, `http://127.0.0.1:${server.address().port}/v1`), store);
  let turn;
  try {
    const session = await core.newSession(root);
    session.mcpTools = [{ modelName: "block", mcpName: "block", serverName: "mock", title: "block", kind: "read", readOnly: true,
      definition: { type: "function", function: { name: "block", description: "block", parameters: { type: "object" } } },
      call: async () => { blocked.resolve(); await release.promise; return { text: "done" }; },
    }];
    turn = core.prompt(session, { text: "go" }, { emit: async () => {}, approve: async () => true }, new AbortController().signal);
    await blocked.promise;
    let savedMessages;
    let result;
    for (let i = 0; i < 150; i++) {
      savedMessages = (await store.loadAsync(session.id)).messages;
      result = savedMessages.find((m) => m.tool_call_id === "read");
      if (result) break;
      await delay(20);
    }
    assert.match(result.content, /file content/);
    assert.doesNotMatch(result.content, /Nested guidance for checkpoint test/);
    const instructionMsg = savedMessages.find(
      (m) => m.role === "user" && m.origin === "tool" && Array.isArray(m.loadedInstructionPaths),
    );
    assert.ok(instructionMsg);
    assert.match(instructionMsg.content, /Nested guidance for checkpoint test/);
    assert.ok(instructionMsg.loadedInstructionPaths.some((p) => p.endsWith("AGENTS.md")));
    release.resolve(); assert.equal(await turn, "end_turn");
  } finally {
    release.resolve(); await turn?.catch(() => {}); server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve)); removeDir(root); removeDir(dataDir);
  }
});

test("Stop cancels the worker and reports running jobs while a tool ignores abort", async () => {
  const root = tempDir("cancel-blocked-ws");
  const dataDir = tempDir("cancel-blocked-data");
  const blocked = Promise.withResolvers();
  const release = Promise.withResolvers();
  const server = http.createServer(async (request, response) => {
    let raw = ""; for await (const chunk of request) raw += chunk;
    const messages = JSON.parse(raw).messages;
    const first = messages.find((m) => m.role === "user")?.content;
    if (first === "worker") { await release.promise; if (!response.destroyed) sendSse(response, { content: "done" }); return; }
    if (messages.at(-1).role === "user") {
      const command = process.platform === "win32" ? "Start-Sleep -Seconds 30" : "sleep 30";
      sendSse(response, { tool_calls: [
        { index: 0, id: "worker", type: "function", function: { name: "subagent", arguments: JSON.stringify({ description: "Worker", prompt: "worker", background: true }) } },
        { index: 1, id: "job", type: "function", function: { name: "shell", arguments: JSON.stringify({ command, background: true }) } },
        { index: 2, id: "block", type: "function", function: { name: "block", arguments: "{}" } },
      ] }, "tool_calls");
    } else sendSse(response, { content: "done" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const core = new HarnessCore(makeConfig(dataDir, `http://127.0.0.1:${server.address().port}/v1`), new SessionStore(dataDir));
  const controller = new AbortController();
  const notices = [];
  let session;
  let turn;
  try {
    session = await core.newSession(root, [], undefined, { fullAccess: true });
    session.mcpTools = [{ modelName: "block", mcpName: "block", serverName: "mock", title: "block", kind: "edit", readOnly: false,
      definition: { type: "function", function: { name: "block", description: "block", parameters: { type: "object" } } },
      call: async () => { blocked.resolve(); await release.promise; return { text: "done" }; },
    }];
    turn = core.prompt(session, { text: "go" }, {
      emit(event) { if (event.type === "message_delta") notices.push(event.text); },
    }, controller.signal);
    await blocked.promise;
    const worker = [...session.subagents.values()][0];
    assert.equal(worker.status, "running");
    controller.abort();
    assert.equal(worker.status, "cancelled");
    assert.equal(worker.cancelRequested, true);
    assert.equal(session.shellJobs.list()[0]?.status, "running");
    assert.match(notices.join("\n"), /Background shell jobs still running:.*job_1/);
    release.resolve(); assert.equal(await turn, "cancelled");
    assert.equal(notices.filter((notice) => notice.includes("Background shell jobs still running")).length, 1);
    const blockedResult = session.messages.find((message) => message.tool_call_id === "block");
    assert.match(blockedResult.content, /may have taken effect.*Check the current state before retrying/);
  } finally {
    controller.abort(); release.resolve(); await turn?.catch(() => {});
    if (session !== undefined) {
      const workers = [...(session.subagents?.values() ?? [])].map((entry) => entry.runPromise);
      core.cancelBackgroundWork(session);
      await Promise.allSettled(workers);
    }
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve)); removeDir(root); removeDir(dataDir);
  }
});

test("repairWireMessages fixes empty replies, broken tool args, unanswered tool calls, and orphan tool results", () => {
  const dirty = [
    { role: "user", content: "hi" },
    { role: "assistant", content: "   " },
    { role: "tool", tool_call_id: "orphan_1", content: "stale" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "call_1", type: "function", function: { name: "update_todos", arguments: "{broken json" } },
        { id: "call_2", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } },
        { id: "", type: "function", function: { name: "bad_call", arguments: "{}" } },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: "ok" },
    // call_2 was interrupted before its tool result was written
    { role: "user", content: "continue" },
    { role: "tool", tool_call_id: "call_2", content: "orphan after turn boundary" },
  ];

  const { messages, repaired } = repairWireMessages(dirty);
  assert.equal(repaired, true);
  assert.equal(messages.length, 5);
  assert.deepEqual(messages[0], { role: "user", content: "hi" });
  assert.equal(messages[1].role, "assistant");
  assert.equal(messages[1].tool_calls.length, 2);
  assert.equal(messages[1].tool_calls[0].function.arguments, "{}");
  assert.equal(messages[1].tool_calls[1].function.arguments, '{"path":"a.txt"}');
  assert.equal(messages[2].role, "tool");
  assert.equal(messages[2].tool_call_id, "call_1");
  assert.equal(messages[3].role, "tool");
  assert.equal(messages[3].tool_call_id, "call_2");
  assert.match(messages[3].content, /result was not saved.*may have taken effect.*Check the current state before retrying/);
  assert.deepEqual(messages[4], { role: "user", content: "continue" });

  // Running repair again on clean history is a no-op.
  const second = repairWireMessages(messages);
  assert.equal(second.repaired, false);
});

test("HarnessCore repairs broken stored history before sending the next request", async () => {
  const root = tempDir("repair-e2e-ws");
  const dataDir = tempDir("repair-e2e-data");
  const receivedRequests = [];
  const reasoning = { type: "reasoning", id: "rs_earlier", summary: [] };
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    receivedRequests.push(body.messages);
    if (body.messages.some((message) => message.role === "assistant" && !message.content?.trim() && !message.tool_calls?.length)) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Assistant messages require content or tool calls." } }));
      return;
    }
    sendSse(response, { content: "recovered cleanly" }, "stop");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const store = new SessionStore(dataDir);
    const core = new HarnessCore(makeConfig(dataDir, `http://127.0.0.1:${port}/v1`), store);
    const session = await core.newSession(root);
    // Simulate a session left with an empty reply, broken args, and an unanswered tool call.
    session.messages.push(
      { role: "user", content: "first" },
      { role: "assistant", content: "" },
      { role: "assistant", content: null, reasoning_items: [reasoning] },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "c1", type: "function", function: { name: "update_todos", arguments: "[not-an-object]" } },
          { id: "c2", type: "function", function: { name: "write_file", arguments: '{"path":"a.txt","content":"x"}' } },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: "updated" },
    );
    await core.persistSessionAsync(session);
    const reopened = await core.loadSessionAsync(session.id);

    const stopReason = await core.prompt(
      reopened,
      { text: "keep going" },
      { emit: async () => {} },
      new AbortController().signal,
    );
    assert.equal(stopReason, "end_turn");
    assert.equal(receivedRequests.length, 1);
    const nonSystem = receivedRequests[0].filter((m) => m.role !== "system");
    assert.equal(nonSystem[0].role, "user");
    assert.equal(nonSystem[1].role, "assistant");
    assert.equal(nonSystem[1].tool_calls[0].function.arguments, "{}");
    assert.equal(nonSystem[2].role, "tool");
    assert.equal(nonSystem[2].tool_call_id, "c1");
    assert.equal(nonSystem[3].role, "tool");
    assert.equal(nonSystem[3].tool_call_id, "c2");
    assert.match(nonSystem[3].content, /interrupted/i);
    assert.equal(nonSystem[4].role, "user");
    assert.equal(nonSystem[4].content, "keep going");
    const saved = await store.loadAsync(session.id);
    assert.deepEqual(saved.messages.find((message) => message.reasoning_items)?.reasoning_items, [reasoning]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
    removeDir(dataDir);
  }
});

test("HarnessCore persists prompt arrival, assistant tool-call reply, and intermediate tool batches incrementally", async () => {
  const root = tempDir("incremental-save-ws");
  const dataDir = tempDir("incremental-save-data");
  fs.writeFileSync(path.join(root, "a.txt"), "alpha\n", "utf8");

  const store = new SessionStore(dataDir);
  let sessionId = "";
  let savedOnFirstModelCall = null;
  let savedDuringSecondTool = null;

  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    const nonSystem = body.messages.filter((m) => m.role !== "system");
    const last = nonSystem.at(-1);

    if (last.role === "user" && last.content === "run two tools") {
      // At the moment the first model request arrives, the user prompt must already be on disk.
      savedOnFirstModelCall = await store.loadAsync(sessionId);
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_step_1",
              type: "function",
              function: { name: "step_one", arguments: "{}" },
            },
            {
              index: 1,
              id: "call_step_2",
              type: "function",
              function: { name: "step_two", arguments: "{}" },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }

    sendSse(response, { content: "all done" }, "stop");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const core = new HarnessCore(makeConfig(dataDir, `http://127.0.0.1:${port}/v1`), store);
    const session = await core.newSession(root);
    sessionId = session.id;
    let savedDuringFirstTool = null;
    session.mcpTools = [
      {
        modelName: "step_one",
        mcpName: "step_one",
        serverName: "mock",
        title: "step_one",
        kind: "edit",
        readOnly: false,
        definition: {
          type: "function",
          function: { name: "step_one", description: "First sequential tool", parameters: { type: "object" } },
        },
        call: async () => {
          savedDuringFirstTool = await store.loadAsync(sessionId);
          return { text: "step 1 ok", isError: false };
        },
      },
      {
        modelName: "step_two",
        mcpName: "step_two",
        serverName: "mock",
        title: "step_two",
        kind: "edit",
        readOnly: false,
        definition: {
          type: "function",
          function: { name: "step_two", description: "Second sequential tool", parameters: { type: "object" } },
        },
        call: async () => {
          savedDuringSecondTool = await store.loadAsync(sessionId);
          return { text: "step 2 ok", isError: false };
        },
      },
    ];

    const stopReason = await core.prompt(
      session,
      { text: "run two tools" },
      { emit: async () => {}, approve: async () => true },
      new AbortController().signal,
    );
    assert.equal(stopReason, "end_turn");

    assert.ok(savedOnFirstModelCall);
    assert.equal(savedOnFirstModelCall.messages.some((m) => m.role === "user" && m.content === "run two tools"), true);

    assert.ok(savedDuringFirstTool);
    assert.equal(
      savedDuringFirstTool.messages.some((m) => m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length === 2),
      true,
    );

    assert.ok(savedDuringSecondTool);
    assert.equal(
      savedDuringSecondTool.messages.some((m) => m.role === "tool" && m.tool_call_id === "call_step_1"),
      true,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
    removeDir(dataDir);
  }
});

test("a parallel write is saved while an earlier write waits for approval", async () => {
  const root = tempDir("parallel-save-ws");
  const dataDir = tempDir("parallel-save-data");
  const approvalPending = Promise.withResolvers();
  const approval = Promise.withResolvers();
  let receivedToolIds;
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const { messages } = JSON.parse(raw);
    if (messages.at(-1).role === "user") {
      const tool_calls = ["waiting", "completed"].map((name, index) => ({
        index,
        id: name,
        type: "function",
        function: { name: "write_file", arguments: JSON.stringify({ path: `${name}.txt`, content: name }) },
      }));
      sendSse(response, { tool_calls }, "tool_calls");
    } else {
      receivedToolIds = messages.filter((message) => message.role === "tool").map((message) => message.tool_call_id);
      sendSse(response, { content: "done" });
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const store = new SessionStore(dataDir);
  const core = new HarnessCore(makeConfig(dataDir, `http://127.0.0.1:${server.address().port}/v1`), store);
  let turn;

  try {
    const session = await core.newSession(root, [], undefined, { fullAccess: false });
    turn = core.prompt(session, { text: "write both files" }, {
      emit: async () => {},
      requestPermission: async ({ toolCallId }) => {
        if (toolCallId !== "waiting") return "allow";
        approvalPending.resolve();
        return approval.promise;
      },
    }, new AbortController().signal);
    await Promise.race([approvalPending.promise, turn]);

    const deadline = performance.now() + 3_000;
    let savedResults;
    do {
      const saved = await store.loadAsync(session.id);
      savedResults = saved.messages.filter((message) => message.role === "tool");
      if (savedResults.length > 0) break;
      await delay(20);
    } while (performance.now() < deadline);

    assert.equal(fs.readFileSync(path.join(root, "completed.txt"), "utf8"), "completed");
    assert.deepEqual(savedResults.map((message) => message.tool_call_id), ["completed"]);
    assert.match(savedResults[0].content, /completed\.txt/);
    approval.resolve("deny");
    assert.equal(await turn, "end_turn");
    assert.equal(fs.existsSync(path.join(root, "waiting.txt")), false);
    assert.deepEqual(receivedToolIds, ["waiting", "completed"]);
  } finally {
    approval.resolve("deny");
    await turn?.catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
    removeDir(dataDir);
  }
});

test("stopping a turn cancels its parallel background subagents and lists jobs with unconfirmed exits", async (t) => {
  const root = tempDir("stop-turn-bg-ws");
  const dataDir = tempDir("stop-turn-bg-data");

  let resolveEarlierStarted;
  const earlierStarted = new Promise((resolve) => {
    resolveEarlierStarted = resolve;
  });
  const turnSubagentsStarted = Promise.withResolvers();
  const secondModelRequest = Promise.withResolvers();
  let resumedMessages;
  const turnWorkerPrompts = new Set();
  let releaseHold;
  const holdPromise = new Promise((resolve) => {
    releaseHold = resolve;
  });

  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    const nonSystem = body.messages.filter((m) => m.role !== "system");
    const firstUser = nonSystem.find((m) => m.role === "user")?.content ?? "";
    const last = nonSystem.at(-1);

    if (firstUser === "Earlier worker prompt") {
      resolveEarlierStarted();
      await new Promise((resolve) => {
        request.on("close", resolve);
        holdPromise.then(resolve);
      });
      if (!response.writableEnded) sendSse(response, { content: "earlier done" }, "stop");
      return;
    }

    if (typeof firstUser === "string" && firstUser.startsWith("Current turn worker ")) {
      turnWorkerPrompts.add(firstUser);
      if (turnWorkerPrompts.size === 2) turnSubagentsStarted.resolve();
      await holdPromise;
      if (!response.destroyed) sendSse(response, { content: "turn worker done" }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "turn 1") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_sub_1",
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({
                  description: "Earlier Worker",
                  prompt: "Earlier worker prompt",
                  background: true,
                }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }

    if (last.role === "tool" && last.tool_call_id === "call_sub_1") {
      sendSse(response, { content: "started earlier worker" }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "turn 2") {
      const sleepCmd = process.platform === "win32" ? "Start-Sleep -Seconds 30" : "sleep 30";
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_job_2",
              type: "function",
              function: {
                name: "shell",
                arguments: JSON.stringify({ command: sleepCmd, background: true }),
              },
            },
            {
              index: 1,
              id: "call_sub_2",
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({
                  description: "Turn 2 Worker A",
                  prompt: "Current turn worker A",
                  background: true,
                }),
              },
            },
            {
              index: 2,
              id: "call_sub_3",
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({
                  description: "Turn 2 Worker B",
                  prompt: "Current turn worker B",
                  background: true,
                }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }

    if (last.role === "tool" && last.tool_call_id === "call_sub_3") {
      secondModelRequest.resolve();
      await holdPromise;
      if (!response.destroyed) sendSse(response, { content: "never reached" }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "continue after stop") resumedMessages = body.messages;
    sendSse(response, { content: "ok" }, "stop");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  const store = new SessionStore(dataDir);
  const core = new HarnessCore(makeConfig(dataDir, `http://127.0.0.1:${port}/v1`), store);
  const session = await core.newSession(root, [], undefined, { fullAccess: true });

  try {
    // Turn 1 starts an earlier background subagent and finishes normally.
    const stop1 = await core.prompt(
      session,
      { text: "turn 1" },
      { emit: async () => {} },
      new AbortController().signal,
    );
    assert.equal(stop1, "end_turn");
    await earlierStarted;

    const turn2Controller = new AbortController();
    const emittedText = [];
    const turn2Promise = core.prompt(
      session,
      { text: "turn 2" },
      {
        emit: async (event) => {
          if (event.type === "message_delta") emittedText.push(event.text);
        },
        approve: async () => true,
      },
      turn2Controller.signal,
    );

    await Promise.race([Promise.all([turnSubagentsStarted.promise, secondModelRequest.promise]), turn2Promise]);
    const jobs = session.shellJobs;
    const listJobs = jobs.list.bind(jobs);
    assert.equal(listJobs()[0]?.status, "running");
    // Inject the job manager's unconfirmed state without leaving a detached process behind.
    t.mock.method(jobs, "list", () => listJobs().map((job) => ({ ...job, terminationUnconfirmed: true })));
    turn2Controller.abort();
    const stop2 = await turn2Promise;
    assert.equal(stop2, "cancelled");

    const entries = [...(session.subagents?.values() ?? [])];
    const earlierEntry = entries.find((e) => e.title === "Earlier Worker");
    assert.ok(earlierEntry);
    assert.equal(earlierEntry.status, "running");
    const turnEntries = entries.filter((entry) => entry.title.startsWith("Turn 2 Worker "));
    assert.deepEqual(turnEntries.map((entry) => entry.status), ["cancelled", "cancelled"]);
    await Promise.all(turnEntries.map((entry) => entry.runPromise));

    const combinedNotice = emittedText.join("");
    assert.match(combinedNotice, /Cancelled subagents started by this turn:/);
    assert.match(combinedNotice, /Turn 2 Worker A/);
    assert.match(combinedNotice, /Turn 2 Worker B/);
    assert.doesNotMatch(combinedNotice, /Earlier Worker/);
    assert.match(combinedNotice, /Background shell jobs still running:.*job_1.*exit unconfirmed/);

    await core.prompt(session, { text: "continue after stop" }, { emit: async () => {} }, new AbortController().signal);
    const stopNotices = resumedMessages.filter((message) => typeof message.content === "string" &&
      message.content.startsWith("Status when the user stopped the turn."));
    assert.equal(stopNotices.length, 1);
    assert.equal(stopNotices[0].content, `Status when the user stopped the turn.\n${combinedNotice}`);
  } finally {
    releaseHold();
    const childRuns = [...(session.subagents?.values() ?? [])].map((entry) => entry.runPromise);
    core.cancelBackgroundWork(session);
    await Promise.allSettled(childRuns);
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
    removeDir(dataDir);
  }
});

test("streaming thoughts and text do not trigger mid-stream saves until the step finishes or is cancelled", async () => {
  const root = tempDir("no-midstream-save-ws");
  const dataDir = tempDir("no-midstream-save-data");
  let mode = "complete";
  const midStreamStarted = Promise.withResolvers();
  const server = http.createServer(async (request, response) => {
    for await (const _chunk of request) { /* consume request */ }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (mode === "complete") {
      for (let i = 0; i < 4; i++) {
        response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: `thought-${i} ` }, finish_reason: null }] })}\n\n`);
        await delay(220);
      }
      for (let i = 0; i < 4; i++) {
        response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `part-${i} ` }, finish_reason: null }] })}\n\n`);
        await delay(280);
      }
      response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      response.end("data: [DONE]\n\n");
    } else {
      response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "partial before cancel" }, finish_reason: null }] })}\n\n`);
      midStreamStarted.resolve();
      await delay(5_000);
      if (!response.destroyed) response.end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const store = new SessionStore(dataDir);
  let savesDuringStream = 0;
  let streaming = false;
  const realSave = store.saveAsync.bind(store);
  store.saveAsync = (...args) => {
    if (streaming) savesDuringStream += 1;
    return realSave(...args);
  };
  const core = new HarnessCore(makeConfig(dataDir, `http://127.0.0.1:${server.address().port}/v1`), store);
  try {
    const session = await core.newSession(root);
    const stop = await core.prompt(session, { text: "think then answer" }, {
      emit(event) {
        if (event.type === "thought_delta" || event.type === "message_delta") streaming = true;
      },
    }, new AbortController().signal);
    streaming = false;
    assert.equal(stop, "end_turn");
    // Only the final end-of-turn save runs after streaming starts (no mid-stream or thought-only saves).
    assert.equal(savesDuringStream, 1, `expected only 1 save after streaming began, saw ${savesDuringStream}`);
    const saved = await store.loadAsync(session.id);
    assert.equal(saved.messages.at(-1).content, "part-0 part-1 part-2 part-3 ");

    // Mid-stream cancellation still persists the partial reply cleanly.
    mode = "cancel";
    const controller = new AbortController();
    const cancelledTurn = core.prompt(session, { text: "cancel mid-stream" }, {
      emit(event) {
        if (event.type === "message_delta") controller.abort();
      },
    }, controller.signal);
    await midStreamStarted.promise;
    assert.equal(await cancelledTurn, "cancelled");
    const afterCancel = await store.loadAsync(session.id);
    assert.equal(afterCancel.messages.at(-1).content, "partial before cancel");
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
    removeDir(dataDir);
  }
});
