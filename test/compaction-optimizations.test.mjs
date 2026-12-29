import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { HarnessCore } from "../dist/agent.js";
import { LlmError } from "../dist/llm.js";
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
    const message = body.messages[index];
    if (message.role === "user") {
      return typeof message.content === "string" ? message.content : "";
    }
  }
  return "";
}

function makeConfig(baseUrl, dataDir, overrides = {}) {
  return {
    baseUrl,
    apiKey: "test-key",
    model: "fake-model",
    reasoningEffort: "off",
    compactionModel: [],
    compactionModels: {},
    modelRoles: {},
    compactionEffort: "inherit",
    modelEfforts: {},
    contextWindow: 65_536,
    autoCompact: true,
    precomputeCompaction: true,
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
    ...overrides,
  };
}

test("compaction supplies audio and files to the summarizer and retains history on provider failure", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-media-compact-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-media-compact-data-"));
  const calls = [];
  let failSummary = false;
  const sockets = new Set();
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    calls.push(body);
    if (body.tools === undefined && failSummary && Array.isArray(body.messages.at(-1).content) && body.messages.at(-1).content.some((part) => part.type === "input_audio")) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "media unsupported" } }));
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ delta: { content: body.tools === undefined ? "The report describes a blue bridge and the recording says turn left." : "done" } }] }));
    response.write(sse({ choices: [{ delta: {}, finish_reason: "stop" }] }));
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const config = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dataDir, { apiStyle: "chat", autoCompact: false, precomputeCompaction: false, requestRetries: 0 });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    const parts = [
      { type: "text", text: "Read the report and recording" },
      { type: "file", mimeType: "application/pdf", filename: "report.pdf", uri: "file:///report.pdf", data: "AQID" },
      { type: "audio", mimeType: "audio/wav", data: "BAUG" },
    ];
    session.messages.push({ role: "user", content: parts }, { role: "assistant", content: "Acknowledged." });
    session.transcript.push({ id: "media", role: "user", text: "Read the report and recording", parts });
    const events = [];
    const host = { emit: async (event) => { events.push(event); }, requestPermission: async () => "allow" };
    const signal = new AbortController().signal;
    failSummary = true;
    await assert.rejects(core.prompt(session, { text: "/compact" }, host, signal), /media unsupported/);
    assert.deepEqual(session.messages[0].content, parts);
    assert.equal(events.some((event) => event.type === "compaction_summary_delta"), false);
    failSummary = false;
    assert.equal(await core.prompt(session, { text: "/compact" }, host, signal), "end_turn");
    const summaries = calls.filter((body) => body.tools === undefined).slice(-2).map((body) => body.messages.at(-1).content);
    assert.ok(summaries[0].some((part) => part.type === "file" && part.file.file_data === "data:application/pdf;base64,AQID"));
    assert.ok(summaries[1].some((part) => part.type === "input_audio" && part.input_audio.data === "BAUG"));
    assert.ok(summaries[1][0].text.includes("The report describes a blue bridge"));
    assert.ok(summaries.every((parts) => parts.filter((part) => part.type === "file" || part.type === "input_audio").length === 1));
    assert.match(session.historySummary, /blue bridge/);
    assert.equal(session.messages.length, 0);
    assert.equal(await core.prompt(session, { text: "What was in the report?" }, host, signal), "end_turn");
    assert.ok(calls.at(-1).messages.some((message) => message.role === "system" && message.content.includes("blue bridge")));
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("media compaction retries a compatible model and avoids aggregate file limits", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-media-fallback-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-media-fallback-data-"));
  const calls = [];
  const sockets = new Set();
  let completed = 0;
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    calls.push(body);
    const parts = body.input.at(-1).content;
    const media = Array.isArray(parts) ? parts.filter((part) => part.type === "input_file" || part.type === "input_audio") : [];
    if ((body.model === "text-only" && media.length > 0) || (body.model === "audio-only" && media[0]?.type === "input_file") || media.length > 1) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: media.length > 1 ? "Combined file size exceeded" : "This model does not support the attachment" } }));
      return;
    }
    completed++;
    const summary = body.model === "audio-only" ? "Discarded candidate summary." : media.length === 0 ? "Conversation summary." : media[0]?.type === "input_audio" ? "Audio says turn left." : "Audio says turn left. The report says blue bridge.";
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ id: `summary_${completed}`, status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: summary }] }] }));
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const config = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dataDir, {
      apiStyle: "responses", compactionModel: ["text-only", "audio-only", "fake-model"], autoCompact: false, precomputeCompaction: false, requestRetries: 0,
    });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    const parts = [
      { type: "text", text: "Compare these" },
      { type: "audio", mimeType: "audio/wav", data: "AQID" },
      { type: "file", mimeType: "application/pdf", filename: "report.pdf", uri: "file:///report.pdf", data: "BAUG" },
    ];
    session.messages.push({ role: "user", content: parts }, { role: "assistant", content: "Acknowledged." });
    session.transcript.push({ id: "media", role: "user", text: "Compare these", parts });
    const events = [];
    const host = { emit: async (event) => { events.push(event); }, requestPermission: async () => "allow" };
    assert.equal(await core.prompt(session, { text: "/compact" }, host, new AbortController().signal), "end_turn");
    assert.deepEqual(calls.map((body) => body.model), ["text-only", "text-only", "audio-only", "audio-only", "audio-only", "fake-model", "fake-model", "fake-model"]);
    assert.ok(calls.every((body) => !Array.isArray(body.input.at(-1).content) || body.input.at(-1).content.filter((part) => part.type === "input_file" || part.type === "input_audio").length === 1));
    assert.doesNotMatch(calls[6].input.at(-1).content[0].text, /Discarded candidate summary/);
    assert.match(calls.at(-1).input.at(-1).content[0].text, /Audio says turn left/);
    assert.match(session.historySummary, /Audio says turn left.*blue bridge/);
    assert.deepEqual(events.filter((event) => event.type === "compaction_summary_delta").map((event) => event.text), [session.historySummary]);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("truncated media summaries do not replace history for either API", async () => {
  for (const apiStyle of ["chat", "responses"]) {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-media-truncated-"));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-media-truncated-data-"));
    const sockets = new Set();
    let truncate = "media";
    const server = http.createServer(async (request, response) => {
      const body = await readRequestBody(request);
      const content = apiStyle === "chat" ? body.messages.at(-1).content : body.input.at(-1).content;
      const media = Array.isArray(content);
      const shouldTruncate = truncate === "all" || (media && truncate === "media");
      const shouldRefuse = media && truncate === "refusal";
      const text = shouldTruncate ? "partial summary" : "complete summary";
      if (apiStyle === "chat") {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.write(sse({ choices: [{ delta: { content: text } }] }));
        response.write(sse({ choices: [{ delta: {}, finish_reason: shouldTruncate ? "length" : "stop" }] }));
        response.end("data: [DONE]\n\n");
      } else {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ id: "summary", status: shouldTruncate ? "incomplete" : "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }, ...(shouldRefuse ? [{ type: "refusal", refusal: "cannot complete" }] : [])] }] }));
      }
    });
    server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const config = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dataDir, { apiStyle, autoCompact: false, precomputeCompaction: false, requestRetries: 0 });
      const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
      const session = await core.newSession(workspace);
      const parts = [
        { type: "text", text: "Read this" },
        { type: "file", mimeType: "application/pdf", filename: "report.pdf", uri: "file:///report.pdf", data: "AQID" },
      ];
      session.messages.push({ role: "user", content: parts }, { role: "assistant", content: "Acknowledged." });
      session.transcript.push({ id: "media", role: "user", text: "Read this", parts });
      session.historySummary = "Previously saved summary.";
      const original = structuredClone(session.messages);
      const events = [];
      const host = { emit: async (event) => { events.push(event); }, requestPermission: async () => "allow" };
      const signal = new AbortController().signal;
      await assert.rejects(core.prompt(session, { text: "/compact" }, host, signal), /summary was truncated/);
      assert.deepEqual(session.messages, original);
      assert.equal(session.historySummary, "Previously saved summary.");
      assert.deepEqual((await new SessionStore(dataDir).loadAsync(session.id)).messages, original);
      assert.ok(events.some((event) => event.type === "compaction_failed"));
      assert.equal(events.some((event) => event.type === "compaction_completed" || event.type === "compaction_summary_delta"), false);
      truncate = "all";
      await assert.rejects(core.prompt(session, { text: "/compact" }, host, signal), /summary was truncated/);
      assert.deepEqual(session.messages, original);
      assert.equal(session.historySummary, "Previously saved summary.");
      if (apiStyle === "responses") {
        truncate = "refusal";
        await assert.rejects(core.prompt(session, { text: "/compact" }, host, signal), /summary was filtered/);
        assert.deepEqual(session.messages, original);
        assert.equal(session.historySummary, "Previously saved summary.");
      }
      truncate = "none";
      assert.equal(await core.prompt(session, { text: "/compact" }, host, signal), "end_turn");
      assert.equal(session.messages.length, 0);
      assert.equal(session.historySummary, "complete summary");
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
});

test("filtered conversation and media summaries never replace history", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-filtered-compact-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-filtered-compact-data-"));
  const sockets = new Set();
  let filterPhase = "conversation";
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    const media = Array.isArray(body.messages.at(-1).content);
    const filtered = filterPhase === (media ? "media" : "conversation");
    const toolCall = filterPhase === "tool" && media;
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ delta: { content: filtered ? "partial filtered summary" : "complete summary" } }] }));
    response.write(sse({ choices: [{ delta: {}, finish_reason: filtered ? "content_filter" : toolCall ? "tool_calls" : "stop" }] }));
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const config = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dataDir, { apiStyle: "chat", autoCompact: false, precomputeCompaction: false, requestRetries: 0 });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    const parts = [{ type: "text", text: "Read this" }, { type: "file", mimeType: "application/pdf", filename: "report.pdf", uri: "file:///report.pdf", data: "AQID" }];
    session.messages.push({ role: "user", content: parts }, { role: "assistant", content: "Acknowledged." });
    const original = structuredClone(session.messages);
    const events = [];
    const host = { emit: async (event) => { events.push(event); }, requestPermission: async () => "allow" };
    for (const phase of ["conversation", "media"]) {
      filterPhase = phase;
      await assert.rejects(core.prompt(session, { text: "/compact" }, host, new AbortController().signal), /summary was filtered/);
      assert.deepEqual(session.messages, original);
      assert.deepEqual((await new SessionStore(dataDir).loadAsync(session.id)).messages, original);
      assert.equal(session.historySummary, undefined);
    }
    filterPhase = "tool";
    await assert.rejects(core.prompt(session, { text: "/compact" }, host, new AbortController().signal), /requested a tool/);
    assert.deepEqual(session.messages, original);
    assert.equal(session.historySummary, undefined);
    assert.equal(events.some((event) => event.type === "compaction_completed" || event.type === "compaction_summary_delta"), false);
    filterPhase = "none";
    assert.equal(await core.prompt(session, { text: "/compact" }, host, new AbortController().signal), "end_turn");
    assert.equal(session.historySummary, "complete summary");
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("failed automatic media compaction preserves tool outputs, including after recovery pruning", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-media-auto-fail-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-media-auto-fail-data-"));
  const sockets = new Set();
  let activeSession;
  let prunedBeforeFailure = false;
  let mainCalls = 0;
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    if (body.tools !== undefined) {
      mainCalls++;
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { code: "context_length_exceeded", message: "maximum context length exceeded" } }));
      return;
    }
    const media = Array.isArray(body.messages.at(-1).content);
    if (media) {
      prunedBeforeFailure = activeSession.messages.some((message) => message.role === "tool" && typeof message.content === "string" && message.content.startsWith("[Earlier tool output omitted"));
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ delta: { content: media ? "partial attachment summary" : "conversation summary" } }] }));
    response.write(sse({ choices: [{ delta: {}, finish_reason: media ? "length" : "stop" }] }));
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    for (const mode of ["automatic", "overflow-immediate", "overflow-after-prune", "overflow-after-prior-summary"]) {
      const config = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dataDir, {
        apiStyle: "chat", autoCompact: mode === "automatic", precomputeCompaction: false,
        contextWindow: mode === "automatic" ? 20_000 : 100_000,
        compactBuffer: 5_000,
        keepRecentTokens: mode === "overflow-after-prune" ? 90_000 : mode === "overflow-after-prior-summary" ? 80_000 : 0,
        requestRetries: 0,
      });
      const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
      const session = await core.newSession(workspace);
      activeSession = session;
      prunedBeforeFailure = false;
      const initialMainCalls = mainCalls;
      const file = { type: "file", mimeType: "application/pdf", filename: "report.pdf", uri: "file:///report.pdf", data: "AQID" };
      const original = [
        ...(mode === "overflow-after-prior-summary" ? [
          { role: "user", content: "Previous task" },
          { role: "assistant", content: null, tool_calls: [{ id: "prior", type: "function", function: { name: "read_file", arguments: "{}" } }] },
          { role: "tool", tool_call_id: "prior", content: "P".repeat(64_000) },
          { role: "assistant", content: "Previous task completed." },
        ] : []),
        { role: "user", content: [{ type: "text", text: "Read the report" }, file] },
        { role: "assistant", content: null, tool_calls: [{ id: "old", type: "function", function: { name: "read_file", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "old", content: "O".repeat(40_000) },
        { role: "assistant", content: null, tool_calls: [{ id: "new", type: "function", function: { name: "read_file", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "new", content: "N".repeat(260_000) },
        { role: "assistant", content: "Done." },
      ];
      session.messages = structuredClone(original);
      session.archivedMessages = [{ role: "assistant", content: "Older archive" }];
      await core.persistSessionAsync(session);
      const events = [];
      const host = { emit: async (event) => { events.push(event); }, requestPermission: async () => "allow" };
      await assert.rejects(core.prompt(session, { text: "Continue" }, host, new AbortController().signal), /summary was truncated/);
      assert.deepEqual(session.messages.slice(0, original.length), original, mode);
      assert.deepEqual(session.archivedMessages, [{ role: "assistant", content: "Older archive" }], mode);
      const saved = await new SessionStore(dataDir).loadAsync(session.id);
      assert.deepEqual(saved.messages.slice(0, original.length), original, mode);
      assert.deepEqual(saved.archivedMessages, session.archivedMessages, mode);
      assert.equal(prunedBeforeFailure, mode === "overflow-after-prune" || mode === "overflow-after-prior-summary", mode);
      assert.equal(mainCalls - initialMainCalls, mode === "automatic" ? 0 : 1, mode);
      assert.ok(events.some((event) => event.type === "compaction_failed"), mode);
      assert.equal(events.some((event) => event.type === "compaction_completed"), false, mode);
    }
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("failed media compaction commits restore state before the prompt's final save", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-media-save-fail-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-media-save-fail-data-"));
  const sockets = new Set();
  let activeSession;
  let prunedBeforeSummary = false;
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    if (body.tools !== undefined) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { code: "context_length_exceeded", message: "maximum context length exceeded" } }));
      return;
    }
    if (Array.isArray(body.messages.at(-1).content)) {
      prunedBeforeSummary = activeSession.messages.some((message) => message.role === "tool" && typeof message.content === "string" && message.content.startsWith("[Earlier tool output omitted"));
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ delta: { content: "A complete summary." } }] }));
    response.write(sse({ choices: [{ delta: {}, finish_reason: "stop" }] }));
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    for (const mode of ["automatic", "overflow", "overflow-after-prune"]) {
      const config = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dataDir, {
        apiStyle: "chat", autoCompact: mode === "automatic", precomputeCompaction: false,
        contextWindow: mode === "automatic" ? 20_000 : 100_000,
        compactBuffer: 5_000, keepRecentTokens: mode === "overflow-after-prune" ? 90_000 : 0,
        requestRetries: 0,
      });
      const store = new SessionStore(dataDir, { snapshotFsync: false });
      const core = new HarnessCore(config, store);
      const session = await core.newSession(workspace);
      activeSession = session;
      prunedBeforeSummary = false;
      const file = { type: "file", mimeType: "application/pdf", filename: "report.pdf", uri: "file:///report.pdf", data: "AQID" };
      const original = [
        { role: "user", content: [{ type: "text", text: "Read the report" }, file] },
        { role: "assistant", content: null, tool_calls: [{ id: "old", type: "function", function: { name: "read_file", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "old", content: "O".repeat(40_000) },
        { role: "assistant", content: null, tool_calls: [{ id: "new", type: "function", function: { name: "read_file", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "new", content: "N".repeat(260_000) },
        { role: "assistant", content: "Done." },
      ];
      session.messages = structuredClone(original);
      session.archivedMessages = [{ role: "assistant", content: "Older archive" }];
      session.historySummary = "Previously saved summary.";
      await core.persistSessionAsync(session);
      const realSave = store.saveAsync.bind(store);
      let failed = false;
      store.saveAsync = async (stored, ...rest) => {
        if (!failed && stored.historySummary === "A complete summary.") {
          failed = true;
          throw new Error("simulated transient commit failure");
        }
        return realSave(stored, ...rest);
      };
      const events = [];
      const host = { emit: async (event) => { events.push(event); }, requestPermission: async () => "allow" };
      await assert.rejects(core.prompt(session, { text: "Continue" }, host, new AbortController().signal), /simulated transient commit failure/, mode);
      assert.equal(failed, true, mode);
      assert.equal(prunedBeforeSummary, mode === "overflow-after-prune", mode);
      assert.deepEqual(session.messages.slice(0, original.length), original, mode);
      assert.deepEqual(session.archivedMessages, [{ role: "assistant", content: "Older archive" }], mode);
      assert.equal(session.historySummary, "Previously saved summary.", mode);
      const saved = await new SessionStore(dataDir).loadAsync(session.id);
      assert.deepEqual(saved.messages, session.messages, mode);
      assert.deepEqual(saved.archivedMessages, session.archivedMessages, mode);
      assert.equal(saved.historySummary, session.historySummary, mode);
      assert.ok(events.some((event) => event.type === "compaction_failed"), mode);
      assert.equal(events.some((event) => event.type === "compaction_completed"), false, mode);
    }
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("media compaction cancellation respects the commit boundary across compaction paths", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-media-cancel-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-media-cancel-data-"));
  const sockets = new Set();
  let activeSession;
  let prunedBeforeCancellation = false;
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    if (body.tools !== undefined) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { code: "context_length_exceeded", message: "maximum context length exceeded" } }));
      return;
    }
    const media = Array.isArray(body.messages.at(-1).content);
    if (media) {
      prunedBeforeCancellation = activeSession.messages.some((message) => message.role === "tool" && typeof message.content === "string" && message.content.startsWith("[Earlier tool output omitted"));
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ delta: { content: "A complete summary." } }] }));
    response.write(sse({ choices: [{ delta: {}, finish_reason: "stop" }] }));
    response.write(sse({ choices: [], usage: { prompt_tokens: media ? 42 : 1, completion_tokens: 2 } }));
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    for (const mode of ["manual", "automatic", "overflow", "overflow-after-prune", "overflow-after-commit"]) {
      const config = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dataDir, {
        apiStyle: "chat", autoCompact: mode === "automatic", precomputeCompaction: false,
        contextWindow: mode === "automatic" ? 20_000 : 100_000,
        compactBuffer: 5_000,
        keepRecentTokens: mode === "overflow-after-prune" ? 90_000 : 0,
        requestRetries: 0,
      });
      const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
      const session = await core.newSession(workspace);
      activeSession = session;
      prunedBeforeCancellation = false;
      const file = { type: "file", mimeType: "application/pdf", filename: "report.pdf", uri: "file:///report.pdf", data: "AQID" };
      const original = [
        { role: "user", content: [{ type: "text", text: "Read the report" }, file] },
        { role: "assistant", content: null, tool_calls: [{ id: "old", type: "function", function: { name: "read_file", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "old", content: "O".repeat(40_000) },
        { role: "assistant", content: null, tool_calls: [{ id: "new", type: "function", function: { name: "read_file", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "new", content: "N".repeat(260_000) },
        { role: "assistant", content: "Done." },
      ];
      session.messages = structuredClone(original);
      session.archivedMessages = [{ role: "assistant", content: "Older archive" }];
      session.historySummary = "Previously saved summary.";
      await core.persistSessionAsync(session);
      const controller = new AbortController();
      const events = [];
      const host = {
        emit: async (event) => {
          events.push(event);
          if (mode === "overflow-after-commit" && event.type === "compaction_summary_delta") {
            assert.equal((await new SessionStore(dataDir).loadAsync(session.id)).historySummary, "A complete summary.");
            controller.abort();
            await Promise.resolve();
          } else if (mode !== "overflow-after-commit" && event.type === "token_usage" && event.usage.inputTokens === 42) {
            controller.abort();
            await Promise.resolve();
          }
        },
        requestPermission: async () => "allow",
      };
      assert.equal(await core.prompt(session, { text: mode === "manual" ? "/compact" : "Continue" }, host, controller.signal), "cancelled", mode);
      assert.equal(controller.signal.aborted, true, mode);
      if (mode === "overflow-after-commit") {
        assert.equal(session.historySummary, "A complete summary.");
        assert.equal((await new SessionStore(dataDir).loadAsync(session.id)).historySummary, "A complete summary.");
        assert.ok(events.some((event) => event.type === "compaction_completed"));
        continue;
      }
      assert.deepEqual(session.messages.slice(0, original.length), original, mode);
      assert.deepEqual(session.archivedMessages, [{ role: "assistant", content: "Older archive" }], mode);
      assert.equal(session.historySummary, "Previously saved summary.", mode);
      const saved = await new SessionStore(dataDir).loadAsync(session.id);
      assert.deepEqual(saved.messages.slice(0, original.length), original, mode);
      assert.deepEqual(saved.archivedMessages, session.archivedMessages, mode);
      assert.equal(saved.historySummary, session.historySummary, mode);
      assert.equal(prunedBeforeCancellation, mode === "overflow-after-prune", mode);
      assert.ok(events.some((event) => event.type === "compaction_failed" && event.cancelled === true), mode);
      assert.equal(events.some((event) => event.type === "compaction_completed"), false, mode);
    }
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("manual compaction retries context overflow for text and media without losing history on failure", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-media-context-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-media-context-data-"));
  const calls = [];
  const sockets = new Set();
  let alwaysOverflow = false;
  let overflowText = false;
  let overflowOnMarker = false;
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    calls.push(body);
    const content = body.messages.at(-1).content;
    const media = Array.isArray(content);
    if ((!media && (overflowText || (overflowOnMarker && content.includes("OVERFLOWING_MIDDLE")))) ||
        (media && (alwaysOverflow || content[0].text.includes("OVERFLOWING_MIDDLE")))) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { code: "context_length_exceeded", message: "maximum context length exceeded" } }));
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ delta: { content: media ? "Summary preserves the goal and document." : "BASE SUMMARY preserves the goal." } }] }));
    response.write(sse({ choices: [{ delta: {}, finish_reason: "stop" }] }));
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const config = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dataDir, { apiStyle: "chat", autoCompact: false, precomputeCompaction: false, requestRetries: 0 });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const parts = [{ type: "text", text: "My goal" }, { type: "file", mimeType: "application/pdf", filename: "report.pdf", uri: "file:///report.pdf", data: "AQID" }];
    const original = [
      { role: "user", content: parts },
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_1", content: `${"A".repeat(6000)}OVERFLOWING_MIDDLE${"B".repeat(6000)}` },
      { role: "assistant", content: "Acknowledged." },
    ];
    const host = { emit: async () => {}, requestPermission: async () => "allow" };
    const signal = new AbortController().signal;
    const session = await core.newSession(workspace);
    session.messages = structuredClone(original);
    assert.equal(await core.prompt(session, { text: "/compact" }, host, signal), "end_turn");
    assert.equal(calls.length, 3);
    const [failed, retried] = calls.slice(1).map((body) => body.messages.at(-1).content[0].text);
    assert.match(failed, /OVERFLOWING_MIDDLE/);
    assert.doesNotMatch(retried, /OVERFLOWING_MIDDLE/);
    assert.match(retried, /BASE SUMMARY preserves the goal/);
    assert.match(session.historySummary, /goal and document/);

    const failingSession = await core.newSession(workspace);
    failingSession.messages = structuredClone(original);
    alwaysOverflow = true;
    await assert.rejects(core.prompt(failingSession, { text: "/compact" }, host, signal), /context length exceeded/);
    assert.deepEqual(failingSession.messages, original);
    assert.equal(failingSession.historySummary, undefined);

    const failingTextSession = await core.newSession(workspace);
    failingTextSession.messages = structuredClone(original);
    alwaysOverflow = false;
    overflowText = true;
    await assert.rejects(core.prompt(failingTextSession, { text: "/compact" }, host, signal), /too large to summarize safely/);
    assert.deepEqual(failingTextSession.messages, original);
    assert.equal(failingTextSession.historySummary, undefined);

    const textSession = await core.newSession(workspace);
    const textHistory = [{ role: "user", content: "My goal" }, ...original.slice(1)];
    textSession.messages = structuredClone(textHistory);
    overflowText = false;
    overflowOnMarker = true;
    calls.length = 0;
    assert.equal(await core.prompt(textSession, { text: "/compact" }, host, signal), "end_turn");
    assert.equal(calls.length, 2);
    assert.match(calls[0].messages.at(-1).content, /OVERFLOWING_MIDDLE/);
    assert.doesNotMatch(calls[1].messages.at(-1).content, /OVERFLOWING_MIDDLE/);
    assert.match(calls[1].messages.at(-1).content, /My goal/);
    assert.match(textSession.historySummary, /BASE SUMMARY/);

    const fullSession = await core.newSession(workspace);
    fullSession.messages = structuredClone(textHistory);
    overflowText = true;
    calls.length = 0;
    await assert.rejects(core.prompt(fullSession, { text: "/compact" }, host, signal), /context length exceeded/);
    assert.ok(calls.length > 1);
    assert.ok(calls.every((call) => !call.messages.at(-1).content.includes("Earlier conversation omitted")));
    assert.deepEqual(fullSession.messages, textHistory);
    assert.equal(fullSession.historySummary, undefined);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("manual compaction retries with a shorter transcript under the explicit request cap", async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-compact-byte-cap-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-compact-byte-cap-data-"));
  const requests = [];
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push(Buffer.concat(chunks));
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ delta: { content: "The goal is to keep the useful findings." }, finish_reason: "stop" }] }));
    response.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const config = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dataDir, {
    apiStyle: "chat",
    autoCompact: false,
    precomputeCompaction: false,
    contextWindow: 1_000_000,
    maxRequestBytes: 256 * 1024,
  });
  const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
  const session = await core.newSession(workspace);
  session.messages.push(
    { role: "user", content: "Keep the useful findings." },
    { role: "assistant", content: null, tool_calls: [{ id: "call_large", type: "function", function: { name: "read_file", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "call_large", content: `${"a".repeat(135_000)}MIDDLE_TO_CLIP${"b".repeat(135_000)}` },
    { role: "assistant", content: "Findings acknowledged." },
  );
  const host = { emit: async () => {}, requestPermission: async () => "allow" };
  assert.equal(await core.prompt(session, { text: "/compact" }, host, AbortSignal.timeout(5000)), "end_turn");
  assert.equal(requests.length, 1);
  assert.ok(requests[0].length <= config.maxRequestBytes);
  assert.match(requests[0].toString("utf8"), /Keep the useful findings/);
  assert.doesNotMatch(requests[0].toString("utf8"), /MIDDLE_TO_CLIP/);
  assert.match(session.historySummary, /keep the useful findings/);
});

test("continue recovers from context overflow using the token ratio learned from the provider", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-overflow-ratio-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-overflow-ratio-data-"));
  const continueCalls = [];
  const sockets = new Set();
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    const seed = lastUserText(body) === "Seed";
    if (body.tools !== undefined && !seed) continueCalls.push(body);
    const hasPrunedOutput = body.messages.some((message) =>
      message.role === "tool" && message.content.startsWith("[Earlier tool output omitted"));
    if (!seed && !hasPrunedOutput) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { code: "context_length_exceeded", message: "maximum context length exceeded" } }));
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ delta: { content: seed ? "Seeded" : "Recovered" }, finish_reason: "stop" }] }));
    if (seed) response.write(sse({ choices: [], usage: { prompt_tokens: 40_000, completion_tokens: 1 } }));
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const config = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dataDir, {
      contextWindow: 55_000, autoCompact: false, keepRecentTokens: 50_000, requestRetries: 0,
    });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    const host = { emit: async () => {}, requestPermission: async () => "allow" };
    const signal = new AbortController().signal;
    assert.equal(await core.prompt(session, { text: "Seed" }, host, signal), "end_turn");
    assert.ok(session.tokenEstimateRatio > 1);
    session.messages.push({ role: "user", content: "Read these logs" });
    const toolOutputs = ["older log\n", "middle log\n", "latest log\n"].map((line) => line.repeat(1_250));
    for (const [index, content] of toolOutputs.entries()) {
      const id = `call_log_${index}`;
      session.messages.push(
        { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "read_file", arguments: "{}" } }] },
        { role: "tool", tool_call_id: id, content },
      );
    }
    session.messages.push({ role: "assistant", content: "Read the logs" });

    assert.equal(await core.prompt(session, { text: "Continue" }, host, signal), "end_turn");
    assert.equal(continueCalls.length, 2);
    assert.ok(continueCalls[0].messages.some((message) => message.content === toolOutputs[1]));
    const prunedMessage = continueCalls[1].messages.find((message) => message.role === "tool" && message.content.startsWith("[Earlier tool output omitted"));
    assert.ok(prunedMessage);
    assert.match(prunedMessage.content, /Re-read the file or re-run the command before relying on exact details from it\./);
    assert.ok(continueCalls[1].messages.some((message) => message.content === toolOutputs[2]));
    assert.ok(session.archivedMessages.some((message) => message.content === toolOutputs[1]));
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("automatic compaction keeps the active request when a tool returns an image", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-image-turn-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-image-turn-data-"));
  const mainCalls = [];
  let summaries = 0;
  const sockets = new Set();
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (body.tools === undefined || lastUserText(body).startsWith("Conversation compaction:")) {
      summaries++;
      response.write(sse({ choices: [{ delta: { content: "OLD SUMMARY" } }] }));
      response.write(sse({ choices: [{ delta: {}, finish_reason: "stop" }] }));
    } else {
      mainCalls.push(body);
      if (mainCalls.length === 1) {
        response.write(sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: "picture-call", type: "function", function: { name: "picture", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }));
        response.write(sse({ choices: [], usage: { prompt_tokens: 22_500, completion_tokens: 1 } }));
      } else {
        response.write(sse({ choices: [{ delta: { content: "done" }, finish_reason: "stop" }] }));
      }
    }
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const config = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dataDir, {
      contextWindow: 25_000, compactBuffer: 2_000, keepRecentTokens: 0, precomputeCompaction: false,
    });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    session.messages.push({ role: "user", content: "old request" }, { role: "assistant", content: "old answer" });
    session.mcpTools = [{
      modelName: "picture", mcpName: "picture", serverName: "test", title: "Picture", kind: "read",
      definition: { type: "function", function: { name: "picture", description: "Return an image", parameters: { type: "object" } } },
      call: async () => ({ text: "image returned", isError: false, images: [{ mimeType: "image/png", data: "AAAA" }] }),
    }];
    const host = { emit: async () => {}, requestPermission: async () => "allow" };
    assert.equal(await core.prompt(session, { text: "Keep this exact current request" }, host, new AbortController().signal), "end_turn");
    assert.equal(summaries, 1);
    assert.equal(mainCalls.length, 2);
    assert.ok(mainCalls[1].messages.some((message) => message.role === "user" && message.content === "Keep this exact current request"));
    assert.ok(mainCalls[1].messages.some((message) => message.role === "user" && Array.isArray(message.content) && message.content.some((part) => part.type === "image_url")));
    assert.ok(session.archivedMessages.some((message) => message.content === "old request"));
    assert.ok(!session.archivedMessages.some((message) => message.content === "Keep this exact current request"));
    const saved = await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync(session.id);
    assert.ok(saved.messages.some((message) => message.origin === "tool"));
    const restored = await new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false })).loadSessionAsync(session.id);
    assert.ok(restored.messages.some((message) => message.origin === "tool"));
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("a long active turn preserves an early finding and the latest tool exchange, even after a smaller retry", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-active-compact-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-active-compact-data-"));
  const goal = "Use the first verified constraint and the final audit result to finish the patch.";
  const earlyFact = "EARLY VERIFIED CONSTRAINT: Windows requires the atomic path.";
  const latestFact = "FINAL AUDIT: the atomic path uses mode=replace.";
  const sockets = new Set();
  const failures = [];
  let run;
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    const isCacheReuseSummary = lastUserText(body).startsWith("Conversation compaction:");
    if (body.tools !== undefined && !isCacheReuseSummary && run.forceOverflow && !run.rejected && run.mainCalls.length === 5) {
      run.rejected = true;
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { code: "context_length_exceeded", message: "maximum context length exceeded" } }));
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (body.tools === undefined || isCacheReuseSummary) {
      const source = isCacheReuseSummary ? JSON.stringify(body.messages) : body.messages.at(-1).content;
      run.startedBeforeResponse.push(run.events.at(-1)?.type === "compaction_started");
      if (!isCacheReuseSummary) run.summaries.push(source);
      const truncate = run.failFirst && (isCacheReuseSummary || run.summaries.length === 1);
      if (truncate && !isCacheReuseSummary) failures.push(structuredClone(run.session.messages));
      const summary = truncate ? "UNFINISHED SUMMARY" : `${source.includes(earlyFact) ? earlyFact + "\n" : ""}Continue the approved audit.`;
      response.write(sse({ choices: [{ delta: { content: summary }, finish_reason: truncate ? "length" : "stop" }] }));
    } else {
      const step = run.mainCalls.length;
      run.mainCalls.push(body);
      const promptTokens = Math.ceil((JSON.stringify(body.messages).length + JSON.stringify(body.tools).length) / 3);
      if (step < 11) {
        const toolCalls = ["left", "right"].map((side, index) => ({
          index, id: `call_${step}_${side}`, type: "function",
          function: { name: "audit_record", arguments: JSON.stringify({ step, side }) },
        }));
        response.write(sse({ choices: [{ delta: { tool_calls: toolCalls }, finish_reason: "tool_calls" }] }));
      } else {
        const requestIndex = body.messages.findIndex((message) => message.role === "user" && message.content === goal);
        const remembers = body.messages[requestIndex + 1]?.content.includes(earlyFact) &&
          body.messages.some((message) => message.role === "tool" && message.content.includes(latestFact));
        response.write(sse({ choices: [{ delta: { content: remembers ? "The Windows patch uses atomic replace." : "Missing evidence." }, finish_reason: "stop" }] }));
      }
      response.write(sse({ choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: 12 } }));
    }
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const config = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dataDir, {
      apiStyle: "chat", contextWindow: 31_000, compactBuffer: 4_000, keepRecentTokens: 4_000,
      precomputeCompaction: false, maxSteps: 14, requestRetries: 0,
    });
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore(config, store);
    for (const mode of ["automatic", "smaller-retry", "overflow"]) {
      const session = await core.newSession(workspace, [], undefined, { config: { ...config, autoCompact: mode !== "overflow" } });
      session.messages.push({ role: "user", content: "What should we do on Windows?" },
        { role: "assistant", content: "Earlier unverified decision: use delete on Windows." });
      const events = [];
      run = { failFirst: mode === "smaller-retry", forceOverflow: mode === "overflow", rejected: false, session, mainCalls: [], summaries: [], events, startedBeforeResponse: [] };
      session.mcpTools = [{
        modelName: "audit_record", mcpName: "audit_record", serverName: "test", title: "Audit record", kind: "read",
        definition: { type: "function", function: { name: "audit_record", description: "Return an audit result", parameters: { type: "object" } } },
        call: async ({ step, side }) => {
          const finding = step === 0 && side === "left" ? earlyFact : step === 10 && side === "right" ? latestFact : "No changes.";
          return { text: `audit ${step} ${side}\n${"log ".repeat(650)}\n${finding}\n${"log ".repeat(650)}`, isError: false };
        },
      }];
      const host = { emit: async (event) => { events.push(event); }, requestPermission: async () => "allow" };
      assert.equal(await core.prompt(session, { text: goal }, host, new AbortController().signal), "end_turn");
      assert.equal(run.mainCalls.length, 12);
      assert.ok(run.summaries.length >= 1 || !run.failFirst);
      assert.ok(run.summaries.every((summary) => summary.includes(goal)));
      assert.ok(run.summaries.every((summary) => !summary.includes("[Earlier tool output omitted")));
      assert.ok(run.startedBeforeResponse.every(Boolean));
      for (const body of run.mainCalls) {
        assert.ok(body.messages.some((message) => message.role === "user" && message.content === goal));
        const callIds = body.messages.flatMap((message) => (message.tool_calls ?? []).map((call) => call.id));
        assert.deepEqual(body.messages.filter((message) => message.role === "tool").map((message) => message.tool_call_id), callIds);
      }
      assert.equal(session.messages.at(-1).content, "The Windows patch uses atomic replace.");
      const saved = await store.loadAsync(session.id);
      const requestIndex = saved.messages.findIndex((message) => message.role === "user" && message.content === goal);
      assert.equal(saved.messages[requestIndex + 1].activeTurnSummary, true);
      assert.match(saved.messages[requestIndex + 1].content, /Windows requires the atomic path/);
      assert.doesNotMatch(saved.historySummary ?? "", /Windows requires the atomic path/);
      if (!run.forceOverflow) assert.match(saved.messages[requestIndex - 1].content, /Earlier unverified decision/);
      assert.ok(saved.archivedMessages.some((message) => message.role === "tool" && message.content.includes(earlyFact)));
      assert.ok(saved.messages.some((message) => message.role === "tool" && message.content.includes(latestFact)));
      assert.ok(!saved.archivedMessages.some((message) => message.content === goal));
      assert.ok(!events.some((event) => event.type === "compaction_completed" && /UNFINISHED/.test(event.summary)));
      if (run.failFirst) {
        assert.ok(run.summaries[1].length < run.summaries[0].length);
        assert.match(run.summaries[1], /EARLY VERIFIED CONSTRAINT/);
        assert.ok(failures[0].some((message) => message.role === "tool" && message.content.includes(earlyFact)));
        assert.ok(events.some((event) => event.type === "compaction_failed" && /truncated/.test(event.error)));
      }
      if (run.forceOverflow) {
        assert.ok(run.rejected);
        assert.equal(saved.lastCompaction.trigger, "overflow");
      }
    }
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("active-turn compaction summarizes later text after an attachment or oversized exchange", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-active-compact-barrier-"));
  try {
    const config = makeConfig("http://127.0.0.1:9/v1", workspace, {
      contextWindow: 32_000, compactBuffer: 16_384, keepRecentTokens: 2_000,
    });
    const core = new HarnessCore(config, new SessionStore(workspace));
    const exchange = (id, content = `${id} ${"line ".repeat(1_800)}`) => [
      { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", tool_call_id: id, content },
    ];
    const barriers = [
      [...exchange("attachment", "See attached image"),
        { role: "user", origin: "tool", content: [{ type: "image", mimeType: "image/png", data: "AAAA" }] }],
      exchange("oversized", "line ".repeat(20_000)),
    ];
    const host = { emit: async () => {}, requestPermission: async () => "allow" };
    const signal = new AbortController().signal;
    for (const barrier of barriers) {
      const session = await core.newSession(workspace, [], undefined, { persist: false });
      const request = { role: "user", content: "Finish the audit" };
      const latest = exchange("latest");
      const early = ["a", "b"].flatMap((id) => exchange(id));
      session.messages = [request, ...barrier, ...early, ...latest];
      core.runCompaction = async (_session, source) => {
        assert.deepEqual(source, early);
        return "Recorded the verified audit findings.";
      };

      assert.equal(await core.compactActiveTurn(session, host, signal, config, "auto"), true);
      assert.deepEqual(session.messages.slice(0, barrier.length + 1), [request, ...barrier]);
      assert.equal(session.messages[barrier.length + 1].activeTurnSummary, true);
      assert.deepEqual(session.messages.slice(-latest.length), latest);
      assert.deepEqual(session.archivedMessages, early);
      assert.equal(session.historySummary, undefined);
    }
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("failed active-turn batches preserve source messages and stop retrying as later tools finish", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-active-compact-failure-"));
  try {
    const config = makeConfig("http://127.0.0.1:9/v1", workspace, { contextWindow: 32_000, keepRecentTokens: 2_000 });
    const core = new HarnessCore(config, new SessionStore(workspace));
    const session = await core.newSession(workspace, [], undefined, { persist: false });
    const exchange = (id) => [
      { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", tool_call_id: id, content: `${id} ${"line ".repeat(1_800)}` },
    ];
    session.messages.push({ role: "user", content: "Finish the audit" }, ...["a", "b", "c", "d"].flatMap(exchange));
    const original = structuredClone(session.messages);
    const attempts = [];
    let temporaryFailure = true;
    core.runCompaction = async (_session, source) => {
      if (temporaryFailure) {
        temporaryFailure = false;
        throw new LlmError("Provider unavailable", { status: 503, retryable: true });
      }
      attempts.push(source);
      throw new LlmError("Summary exceeded its output budget", { code: "compaction_summary_truncated" });
    };
    const host = { emit: async () => {}, requestPermission: async () => "allow" };
    const signal = new AbortController().signal;

    assert.equal(await core.compactActiveTurn(session, host, signal, config, "auto"), false);
    assert.deepEqual(attempts, []);
    assert.equal(await core.compactActiveTurn(session, host, signal, config, "auto"), false);
    assert.deepEqual(attempts.map((source) => source.filter((message) => message.role === "tool").map((message) => message.tool_call_id)), [["a", "b", "c"], ["a"]]);
    assert.deepEqual(session.messages, original);
    assert.deepEqual(session.archivedMessages, []);
    assert.equal(session.historySummary, undefined);

    session.messages.push(...exchange("e"));
    assert.equal(await core.compactActiveTurn(session, host, signal, config, "overflow"), false);
    assert.equal(attempts.length, 2);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

async function startPrecomputeModel({ truncateSummaries = false, toolSteps = 1 } = {}) {
  const sockets = new Set();
  const mainCalls = [];
  const summarizerCalls = [];
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    if (body.tools === undefined) {
      summarizerCalls.push(body);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(
        sse({ choices: [{ index: 0, delta: { content: "PRECOMPUTED SUMMARY" } }] }),
      );
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: truncateSummaries ? "length" : "stop" }] }));
      response.write(
        sse({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } }),
      );
      response.end("data: [DONE]\n\n");
      return;
    }
    mainCalls.push(body);
    const userText = lastUserText(body);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (userText === "Seed") {
      response.write(sse({ choices: [{ index: 0, delta: { content: "Seeded." } }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      response.write(
        sse({ choices: [], usage: { prompt_tokens: 1_000, completion_tokens: 5, total_tokens: 1_005 } }),
      );
      response.end("data: [DONE]\n\n");
      return;
    }
    const lastUserIndex = body.messages.findLastIndex((message) => message.role === "user");
    const completedTools = body.messages.slice(lastUserIndex + 1).filter((message) => message.role === "tool").length;
    if (completedTools < toolSteps) {
      response.write(
        sse({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                  id: completedTools === 0 ? "call_read_big" : `call_read_big_${completedTools}`,
                    type: "function",
                    function: {
                      name: "read_file",
                      arguments: JSON.stringify({ path: "big.txt" }),
                    },
                  },
                ],
              },
            },
          ],
        }),
      );
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }));
      response.write(
        sse({ choices: [], usage: { prompt_tokens: 46_000, completion_tokens: 1, total_tokens: 46_001 } }),
      );
    } else {
      response.write(sse({ choices: [{ index: 0, delta: { content: "Grown done." } }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      response.write(
        sse({ choices: [], usage: { prompt_tokens: 46_000, completion_tokens: 2, total_tokens: 46_002 } }),
      );
    }
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    mainCalls,
    summarizerCalls,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("background summary precompute runs below the threshold and is applied without a second summarizer call", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-precompute-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-precompute-data-"));
  const model = await startPrecomputeModel();
  try {
    fs.writeFileSync(path.join(workspace, "big.txt"), `${"a".repeat(4_000)}\n`);
    const config = makeConfig(model.baseUrl, dataDir, { compactBuffer: 16_384, keepRecentTokens: 0 });
    const core = new HarnessCore(config, new SessionStore(dataDir));
    const session = await core.newSession(workspace);
    const events = [];
    const debugMessages = [];
    const host = {
      async emit(event) {
        events.push(event);
      },
      async requestPermission() {
        return "allow";
      },
      debug(message) {
        debugMessages.push(message);
      },
    };
    const signal = new AbortController().signal;

    assert.equal(await core.prompt(session, { text: "Seed" }, host, signal), "end_turn");
    assert.equal(model.summarizerCalls.length, 0);
    assert.equal(events.some((event) => event.type === "compaction_started"), false);

    const growStart = events.length;
    assert.equal(await core.prompt(session, { text: "Grow" }, host, signal), "end_turn");
    const growEvents = events.slice(growStart);
    assert.equal(model.summarizerCalls.length, 1);
    assert.ok(
      debugMessages.some((message) => message.includes("precomputed in the background")),
      `expected a background precompute note; debug: ${debugMessages.join(" | ")}`,
    );
    const compactionStarts = growEvents.filter((event) => event.type === "compaction_started");
    assert.equal(compactionStarts.length, 1);
    assert.equal(growEvents.some((event) => event.type === "compaction_failed"), false);
    const compactionCompleted = growEvents.find((event) => event.type === "compaction_completed");
    assert.equal(compactionCompleted.summary, "PRECOMPUTED SUMMARY");
    assert.equal(session.historySummary, "PRECOMPUTED SUMMARY");
    assert.equal(session.archivedMessages.length, 2);
    const growCalls = model.mainCalls.filter((call) => lastUserText(call) === "Grow");
    assert.equal(growCalls.length, 2);
    const retriedSystem = growCalls.at(-1).messages.find((message) => message.role === "system").content;
    assert.match(retriedSystem, /PRECOMPUTED SUMMARY/);
    const completedToolCall = growEvents.find(
      (event) =>
        event.type === "tool_call_update" &&
        event.toolCallId === "call_read_big" &&
        event.status === "completed",
    );
    assert.ok(completedToolCall);
    assert.ok(growEvents.indexOf(compactionStarts[0]) > growEvents.indexOf(completedToolCall));
  } finally {
    await model.close();
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("background and foreground share a retry limit for an unchanged truncated summary", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-compact-retry-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-compact-retry-data-"));
  const model = await startPrecomputeModel({ truncateSummaries: true, toolSteps: 5 });
  try {
    fs.writeFileSync(path.join(workspace, "big.txt"), "a".repeat(4_000));
    const config = makeConfig(model.baseUrl, dataDir, { compactBuffer: 16_384, keepRecentTokens: 0, requestRetries: 0 });
    const core = new HarnessCore(config, new SessionStore(dataDir));
    const session = await core.newSession(workspace);
    const events = [];
    const debug = [];
    const host = {
      emit: async (event) => { events.push(event); },
      requestPermission: async () => "allow",
      debug: (message) => { debug.push(message); },
    };
    const signal = new AbortController().signal;
    assert.equal(await core.prompt(session, { text: "Seed" }, host, signal), "end_turn");
    assert.equal(await core.prompt(session, { text: "Grow" }, host, signal), "end_turn");
    assert.equal(model.mainCalls.filter((call) => lastUserText(call) === "Grow").length, 6);
    const completedTurnSummaries = model.summarizerCalls.filter((call) => lastUserText(call).includes("User:\nSeed"));
    assert.equal(completedTurnSummaries.length, 2);
    assert.deepEqual(completedTurnSummaries[0], completedTurnSummaries[1]);
    assert.ok(debug.some((message) => message.includes("Background compaction precompute failed")));
    assert.ok(events.some((event) => event.type === "compaction_failed"));
    assert.equal(session.historySummary, undefined);

    const attemptsBeforeManual = model.summarizerCalls.length;
    await assert.rejects(core.prompt(session, { text: "/compact" }, host, signal), /summary was truncated/);
    assert.equal(model.summarizerCalls.length, attemptsBeforeManual + 1);
  } finally {
    await model.close();
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("the shared retry limit stops repeating a media summary and preserves its attachments", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-media-retry-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-media-retry-data-"));
  const model = await startPrecomputeModel({ truncateSummaries: true });
  try {
    const config = makeConfig(model.baseUrl, dataDir, { compactBuffer: 16_384, keepRecentTokens: 0, requestRetries: 0 });
    const core = new HarnessCore(config, new SessionStore(dataDir));
    const session = await core.newSession(workspace);
    session.messages.push(
      { role: "user", content: [{ type: "text", text: "Review my report" },
        { type: "file", mimeType: "application/pdf", filename: "report.pdf", uri: "file:///report.pdf", data: "AQID" }] },
      { role: "assistant", content: "The report is ready." },
      { role: "user", content: "Continue" },
    );
    const original = structuredClone(session.messages);
    session.providerPromptTokens = 46_000;
    session.providerPromptMessageCount = session.messages.length;
    const host = { emit: async () => {}, requestPermission: async () => "allow" };
    const signal = new AbortController().signal;

    core.maybeSchedulePrecompute(session, host, config, []);
    assert.ok(session.precomputeInFlight);
    await session.precomputeInFlight.promise;
    assert.equal(model.summarizerCalls.length, 1);
    await assert.rejects(core.compactOlderCompletedTurns(session, 0, host, signal, config), /summary was truncated/);
    assert.equal(model.summarizerCalls.length, 2);

    core.maybeSchedulePrecompute(session, host, config, []);
    assert.equal(session.precomputeInFlight, undefined);
    await assert.rejects(core.compactOlderCompletedTurns(session, 0, host, signal, config), { name: "MediaCompactionError" });
    assert.equal(model.summarizerCalls.length, 2);
    assert.deepEqual(session.messages, original);
    assert.deepEqual(session.archivedMessages, []);
    assert.equal(session.historySummary, undefined);
  } finally {
    await model.close();
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

async function startHighCompletionModel() {
  const sockets = new Set();
  const mainCalls = [];
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    mainCalls.push(body);
    const userText = lastUserText(body);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ index: 0, delta: { content: "ok" } }] }));
    response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    response.write(
      sse({
        choices: [],
        usage: {
          prompt_tokens: userText === "Second" ? 40_000 : 39_000,
          completion_tokens: 40_000,
          total_tokens: userText === "Second" ? 80_000 : 79_000,
        },
      }),
    );
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    mainCalls,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("session load trims archived messages to the configured retention limit", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-archive-ws-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-archive-limit-"));
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const id = "ph_retention1";
    const now = new Date().toISOString();
    await store.saveAsync({
      id,
      cwd: workspace,
      additionalDirectories: [],
      createdAt: now,
      updatedAt: now,
      messages: [],
      archivedMessages: [
        { role: "user", content: "one" },
        { role: "assistant", content: "two" },
        { role: "user", content: "three" },
        { role: "assistant", content: "four" },
        { role: "user", content: "five" },
      ],
      transcript: [],
    });
    const config = makeConfig("http://127.0.0.1:9/v1", dataDir, { archivedMessageLimit: 2 });
    const readerStore = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore(config, readerStore);
    const loaded = await core.loadSessionAsync(id);
    assert.deepEqual(
      loaded.archivedMessages.map((message) => message.content),
      ["four", "five"],
    );
    const persisted = await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync(id);
    assert.deepEqual(
      persisted.archivedMessages.map((message) => message.content),
      ["four", "five"],
    );
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("large completion and reasoning totals do not inflate context usage or trigger early compaction", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-usage-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-usage-data-"));
  const model = await startHighCompletionModel();
  try {
    const config = makeConfig(model.baseUrl, dataDir);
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

    assert.equal(await core.prompt(session, { text: "First" }, host, signal), "end_turn");
    let lastUsage = events.filter((event) => event.type === "usage_update").at(-1);
    assert.ok(lastUsage.used < 49_152);
    assert.ok(lastUsage.used >= 39_000);
    assert.ok(lastUsage.used < 79_000);
    assert.equal(events.some((event) => event.type === "compaction_started"), false);
    assert.equal(session.providerPromptTokens, 39_000);

    assert.equal(await core.prompt(session, { text: "Second" }, host, signal), "end_turn");
    lastUsage = events.filter((event) => event.type === "usage_update").at(-1);
    assert.ok(lastUsage.used < 49_152);
    assert.ok(lastUsage.used >= 40_000);
    assert.ok(lastUsage.used < 80_000);
    assert.equal(events.some((event) => event.type === "compaction_started"), false);
    assert.equal(model.mainCalls.length, 2);
    assert.equal(session.providerPromptTokens, 40_000);
  } finally {
    await model.close();
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("manual /compact restores text-only live state on commit save failure", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-compact-save-fail-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-compact-save-fail-data-"));
  const server = http.createServer(async (request, response) => {
    if (request.url?.endsWith("/models")) {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "fake-model", context_length: 65536, supported_endpoints: ["/chat/completions"] }] }));
      return;
    }
    await readRequestBody(request);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ index: 0, delta: { content: "Fresh summary." }, finish_reason: "stop" }] }));
    response.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore({
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "sk-test", model: "fake-model", apiStyle: "chat",
      reasoningEffort: "off", autoCompact: false, precomputeCompaction: false,
      requestRetries: 0, requestRetryDelayMs: 1, requestTimeoutMs: 5000, shellTimeoutMs: 5000,
      maxSteps: 4, dataDir,
    }, store);
    const session = await core.newSession(workspace);
    const originalMessages = [
      { role: "user", content: "First turn" },
      { role: "assistant", content: "Answer" },
    ];
    session.messages = [...originalMessages];
    session.archivedMessages = [{ role: "assistant", content: "Old archive" }];
    session.historySummary = "Old summary.";
    await core.persistSessionAsync(session);
    let persistCalls = 0;
    const originalPersistAsync = core.persistSessionAsync.bind(core);
    core.persistSessionAsync = async () => {
      persistCalls += 1;
      throw new Error("disk full during compact");
    };
    const events = [];
    const host = {
      async emit(event) {
        events.push(event);
        session.transcript.push({ id: `evt_${session.transcript.length}`, role: "event", text: "", event });
      },
      requestPermission: async () => "allow",
    };
    await assert.rejects(
      core.prompt(session, { text: "/compact" }, host, new AbortController().signal),
      /Could not compact context: disk full during compact/,
    );
    assert.equal(persistCalls, 1);
    assert.equal(events.some((event) => event.type === "compaction_completed"), false);
    assert.equal(events.some((event) => event.type === "compaction_failed"), true);
    assert.equal(session.historySummary, "Old summary.");
    assert.deepEqual(session.messages, originalMessages);
    assert.deepEqual(session.archivedMessages, [{ role: "assistant", content: "Old archive" }]);

    core.persistSessionAsync = originalPersistAsync;
    await core.persistSessionAsync(session);
    const saved = await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync(session.id);
    assert.equal(saved.historySummary, "Old summary.");
    assert.deepEqual(saved.messages, originalMessages);
    assert.deepEqual(saved.archivedMessages, [{ role: "assistant", content: "Old archive" }]);
    assert.equal(saved.transcript.some((entry) => entry.event?.type === "compaction_completed"), false);
    assert.equal(saved.transcript.some((entry) => entry.event?.type === "compaction_failed"), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("media /compact recovers or avoids orphan compaction_started when the second save fails", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-compact-evt-fail-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-compact-evt-fail-data-"));
  const server = http.createServer(async (request, response) => {
    if (request.url?.endsWith("/models")) {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "fake-model", context_length: 65536, supported_endpoints: ["/chat/completions"] }] }));
      return;
    }
    await readRequestBody(request);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ index: 0, delta: { content: "Media summary." }, finish_reason: "stop" }] }));
    response.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    for (const mode of ["transient", "persistent"]) {
      const store = new SessionStore(dataDir, { snapshotFsync: false });
      const core = new HarnessCore({
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "sk-test", model: "fake-model", apiStyle: "chat",
        reasoningEffort: "off", autoCompact: false, precomputeCompaction: false,
        requestRetries: 0, requestRetryDelayMs: 1, requestTimeoutMs: 5000, shellTimeoutMs: 5000,
        maxSteps: 4, dataDir,
      }, store);
      const session = await core.newSession(workspace);
      session.messages = [
        { role: "user", content: [{ type: "audio", data: "AQID", mimeType: "audio/wav" }] },
        { role: "assistant", content: "Heard it" },
      ];
      session.historySummary = "Old summary.";
      await core.persistSessionAsync(session);
      let saveCount = 0;
      const originalPersistAsync = core.persistSessionAsync.bind(core);
      core.persistSessionAsync = async (...args) => {
        saveCount += 1;
        if (mode === "transient" && saveCount === 2) throw new Error("transient event save error");
        if (mode === "persistent" && saveCount >= 2) throw new Error("persistent event save error");
        return originalPersistAsync(...args);
      };
      let injectedTitleSave = false;
      const host = {
        async emit(event) {
          session.transcript.push({ id: `evt_${session.transcript.length}`, role: "event", text: "", event });
          if (mode === "persistent" && event.type === "compaction_started" && !injectedTitleSave) {
            injectedTitleSave = true;
            session.title = "Renamed mid-compact";
            await originalPersistAsync(session);
          }
        },
        requestPermission: async () => "allow",
      };
      if (mode === "transient") {
        assert.equal(await core.prompt(session, { text: "/compact" }, host, new AbortController().signal), "end_turn");
        const saved = await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync(session.id);
        const started = saved.transcript.filter((e) => e.event?.type === "compaction_started");
        const completed = saved.transcript.filter((e) => e.event?.type === "compaction_completed");
        assert.equal(started.length, 1);
        assert.equal(completed.length, 1);
        assert.equal(completed[0].event.compactionId, started[0].event.compactionId);
        assert.equal(saved.historySummary, "Media summary.");
        assert.equal(saveCount, 3);
      } else {
        await assert.rejects(
          core.prompt(session, { text: "/compact" }, host, new AbortController().signal),
          /Could not compact context: persistent event save error/,
        );
        const saved = await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync(session.id);
        assert.equal(saved.title, "Renamed mid-compact");
        assert.equal(saved.historySummary, "Media summary.");
        assert.equal(saved.transcript.some((e) => e.event?.type === "compaction_started"), false);
        assert.equal(saved.transcript.some((e) => e.event?.type === "compaction_completed"), false);
        assert.equal(saveCount, 3);
      }
      core.persistSessionAsync = originalPersistAsync;
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("failed compaction rollback does not restore provider state after a model switch", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-compact-model-switch-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-compact-model-switch-data-"));
  let onModelCall;
  const server = http.createServer(async (request, response) => {
    if (request.url?.endsWith("/models")) {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "model-a", context_length: 65536, supported_endpoints: ["/chat/completions"] }] }));
      return;
    }
    await readRequestBody(request);
    onModelCall?.();
    response.writeHead(500, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: { message: "provider failed" } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore({
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "sk-test", model: "model-a", apiStyle: "chat",
      reasoningEffort: "off", autoCompact: false, precomputeCompaction: false,
      requestRetries: 0, requestRetryDelayMs: 1, requestTimeoutMs: 5000, shellTimeoutMs: 5000,
      maxSteps: 4, dataDir,
    }, store);
    const session = await core.newSession(workspace);
    session.model = "model-a";
    session.messages = [
      { role: "user", content: "First turn" },
      { role: "assistant", content: "Answer" },
    ];
    session.historySummary = "Old summary.";
    session.providerResponseState = { responseId: "resp_old_model", nextInputIndex: 2 };
    session.providerPromptTokens = 500;
    session.providerPromptMessageCount = 2;
    await core.persistSessionAsync(session);
    onModelCall = () => {
      session.model = "model-b";
      session.providerResponseState = undefined;
      session.providerPromptTokens = undefined;
      session.providerPromptMessageCount = undefined;
    };
    const host = { emit: () => {}, requestPermission: async () => "allow" };
    await assert.rejects(
      core.prompt(session, { text: "/compact" }, host, new AbortController().signal),
      /Could not compact context: /,
    );
    assert.equal(session.model, "model-b");
    assert.equal(session.providerResponseState, undefined);
    assert.equal(session.providerPromptTokens, undefined);
    assert.equal(session.providerPromptMessageCount, undefined);
    assert.equal(session.historySummary, "Old summary.");
    const saved = await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync(session.id);
    assert.equal(saved.model, "model-b");
    assert.equal(saved.providerResponseId, undefined);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("text-only /compact streams deltas live while concurrent saves omit unfinished compaction events", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-compact-stream-save-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-compact-stream-save-data-"));
  let releaseStream;
  const streamGate = new Promise((resolve) => { releaseStream = resolve; });
  const server = http.createServer(async (request, response) => {
    if (request.url?.endsWith("/models")) {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "fake-model", context_length: 65536, supported_endpoints: ["/chat/completions"] }] }));
      return;
    }
    await readRequestBody(request);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ index: 0, delta: { content: "Live chunk " } }] }));
    await streamGate;
    response.write(sse({ choices: [{ index: 0, delta: { content: "done." }, finish_reason: "stop" }] }));
    response.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore({
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "sk-test", model: "fake-model", apiStyle: "chat",
      reasoningEffort: "off", autoCompact: false, precomputeCompaction: false,
      requestRetries: 0, requestRetryDelayMs: 1, requestTimeoutMs: 5000, shellTimeoutMs: 5000,
      maxSteps: 4, dataDir,
    }, store);
    const session = await core.newSession(workspace);
    session.messages = [
      { role: "user", content: "First turn" },
      { role: "assistant", content: "Answer" },
    ];
    await core.persistSessionAsync(session);
    const events = [];
    let midStreamSaved;
    const host = {
      async emit(event) {
        events.push(event);
        session.transcript.push({ id: `evt_${session.transcript.length}`, role: "event", text: "", event });
        if (event.type === "compaction_summary_delta" && midStreamSaved === undefined) {
          session.title = "Saved mid-stream";
          await core.persistSessionAsync(session);
          midStreamSaved = await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync(session.id);
          releaseStream();
        }
      },
      requestPermission: async () => "allow",
    };
    assert.equal(await core.prompt(session, { text: "/compact" }, host, new AbortController().signal), "end_turn");
    assert.ok(midStreamSaved !== undefined, "delta should arrive live while the stream is still open");
    assert.equal(midStreamSaved.title, "Saved mid-stream");
    assert.equal(midStreamSaved.transcript.some((entry) => entry.event?.type === "compaction_started"), false);
    assert.equal(midStreamSaved.transcript.some((entry) => entry.event?.type === "compaction_summary_delta"), false);

    assert.deepEqual(events.filter((event) => event.type === "compaction_summary_delta").map((event) => event.text), ["Live chunk ", "done."]);
    assert.equal(events.filter((event) => event.type === "compaction_completed").length, 1);

    const finalSaved = await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync(session.id);
    assert.equal(finalSaved.transcript.filter((entry) => entry.event?.type === "compaction_started").length, 1);
    assert.equal(finalSaved.transcript.filter((entry) => entry.event?.type === "compaction_summary_delta").length, 2);
    assert.equal(finalSaved.transcript.filter((entry) => entry.event?.type === "compaction_completed").length, 1);
  } finally {
    releaseStream();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("cancelling a waiting prompt aborts unshared precomputed compaction and respects shared waiters", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-precompute-cancel-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-precompute-cancel-data-"));
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ index: 0, delta: { content: "unused" }, finish_reason: "stop" }] }));
    response.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore(
      makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dataDir, { apiStyle: "chat" }),
      store,
    );
    const session = await core.newSession(workspace);

    const makeInFlight = () => {
      const controller = new AbortController();
      let resolveSummary;
      const promise = new Promise((resolve) => { resolveSummary = resolve; });
      const inflight = {
        messages: [],
        historySummary: undefined,
        controller,
        promise,
        waiters: 0,
      };
      session.precomputeInFlight = inflight;
      return { inflight, controller, resolveSummary };
    };

    // Unawaited precompute is aborted by cancelPrecompute.
    const unawaited = makeInFlight();
    core.cancelPrecompute(session);
    assert.equal(unawaited.controller.signal.aborted, true);
    assert.equal(session.precomputeInFlight, undefined);

    // Single waiter aborting cancels the underlying precompute controller.
    const single = makeInFlight();
    const singleController = new AbortController();
    const singleWait = core.awaitPrecompute(session, single.inflight, singleController.signal);
    assert.equal(single.inflight.waiters, 1);
    core.cancelPrecompute(session);
    assert.equal(single.controller.signal.aborted, false, "cancelPrecompute must not abort while a waiter is active");
    singleController.abort();
    await assert.rejects(singleWait, /abort/i);
    assert.equal(single.controller.signal.aborted, true);
    assert.equal(session.precomputeInFlight, undefined);

    // Two waiters sharing an in-flight precompute: cancelling one keeps it alive for the other.
    const shared = makeInFlight();
    const waiterA = new AbortController();
    const waiterB = new AbortController();
    const waitA = core.awaitPrecompute(session, shared.inflight, waiterA.signal);
    const waitB = core.awaitPrecompute(session, shared.inflight, waiterB.signal);
    assert.equal(shared.inflight.waiters, 2);
    waiterA.abort();
    await assert.rejects(waitA, /abort/i);
    assert.equal(shared.inflight.waiters, 1);
    assert.equal(shared.controller.signal.aborted, false);
    assert.equal(session.precomputeInFlight, shared.inflight);
    shared.resolveSummary("shared summary");
    assert.equal(await waitB, "shared summary");
    assert.equal(shared.inflight.waiters, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("active-turn compaction scales with large context windows instead of clamping to 32k in / 8k out", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-active-compact-large-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-active-compact-large-data-"));
  const sockets = new Set();
  const summarizerCalls = [];
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    summarizerCalls.push(body);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ index: 0, delta: { content: "Condensed large turn summary." }, finish_reason: "stop" }] }));
    response.write(sse({ choices: [], usage: { prompt_tokens: 120_000, completion_tokens: 40, total_tokens: 120_040 } }));
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const config = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dataDir, {
      apiStyle: "chat",
      contextWindow: 1_000_000,
      precomputeCompaction: false,
      requestRetries: 0,
    });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace, [], undefined, { persist: false });
    const exchange = (id, chars = 120_000) => [
      { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", tool_call_id: id, content: `${id} ` + "x".repeat(chars) },
    ];
    // 6 older exchanges (~30k tokens each = ~180k tokens) + 3 recent exchanges (~90k tokens > 62.5k keepRecentTokens).
    const olderIds = ["e1", "e2", "e3", "e4", "e5", "e6"];
    const recentIds = ["r1", "r2", "r3"];
    session.messages = [
      { role: "user", content: "Merge upstream" },
      ...olderIds.flatMap((id) => exchange(id)),
      ...recentIds.flatMap((id) => exchange(id)),
    ];
    const host = { emit: async () => {}, requestPermission: async () => "allow" };
    const signal = new AbortController().signal;

    assert.equal(await core.compactActiveTurn(session, host, signal, config, "auto"), true);
    assert.equal(summarizerCalls.length, 1);
    // When model max_output_tokens is unknown, request omits max_tokens so the provider uses the model default;
    // the summary target (31,250 on 1M window) is enforced on the written text only (+15% tolerance).
    assert.equal(summarizerCalls[0].max_tokens, undefined);
    // All 6 older exchanges (~180k tokens, well over 32,768) should be summarized in a single pass.
    const summaryInput = summarizerCalls[0].messages.at(-1).content;
    for (const id of olderIds) {
      assert.ok(summaryInput.includes(id), `expected ${id} to be included in the single-pass summary`);
    }
    assert.equal(session.messages[1].activeTurnSummary, true);
    const remainingToolIds = session.messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id);
    assert.deepEqual(remainingToolIds, recentIds);

    // Explicit summaryMaxTokens config is also honored on mid-turn compaction.
    const explicitConfig = { ...config, summaryMaxTokens: 12_000 };
    const session2 = await core.newSession(workspace, [], undefined, { persist: false, config: explicitConfig });
    session2.messages = [
      { role: "user", content: "Merge upstream" },
      ...olderIds.flatMap((id) => exchange(id)),
      ...recentIds.flatMap((id) => exchange(id)),
    ];
    assert.equal(await core.compactActiveTurn(session2, host, signal, explicitConfig, "auto"), true);
    assert.equal(summarizerCalls.at(-1).max_tokens, undefined);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("autoCompactIfNeeded fallback pruning clears a headroom chunk instead of stopping 1 token below threshold", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-prune-headroom-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-prune-headroom-data-"));
  try {
    // 200k window -> reserve = 30k, threshold = 170k, headroom = 20k -> prune target = 150k.
    const config = makeConfig("http://127.0.0.1:9/v1", dataDir, {
      apiStyle: "chat",
      contextWindow: 200_000,
      precomputeCompaction: false,
      requestRetries: 0,
    });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace, [], undefined, { persist: false });
    const exchange = (id, chars = 40_000) => [
      { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "shell", arguments: "{}" } }] },
      { role: "tool", tool_call_id: id, content: `${id} ` + "y".repeat(chars) },
    ];
    // 18 exchanges * ~10k tokens each = ~180k tokens (just 10k over the 170k threshold).
    session.messages = [
      { role: "user", content: "Long turn" },
      ...Array.from({ length: 18 }, (_, i) => exchange(`t${i}`)).flat(),
    ];
    // Disable active-turn summarization so autoCompactIfNeeded exercises the fallback pruning path.
    core.rt.autoCompaction.compactActiveTurn = async () => false;
    const host = { emit: async () => {}, requestPermission: async () => "allow" };

    await core.rt.autoCompaction.autoCompactIfNeeded(session, host, new AbortController().signal, config, []);

    const remainingTokens = core.currentContextTokens(session, []);
    // Should prune down to <= 150k (at least 20k headroom below the 170k threshold), not stop at ~169k.
    assert.ok(
      remainingTokens <= 151_000,
      `expected fallback pruning to leave ~20k headroom below 170k threshold, got ${remainingTokens} tokens`,
    );
    const prunedCount = session.messages.filter(
      (m) => m.role === "tool" && typeof m.content === "string" && m.content.startsWith("[Earlier tool output omitted"),
    ).length;
    assert.ok(prunedCount >= 3, `expected a multi-output headroom sweep, pruned ${prunedCount}`);

    // On a 1M window, fallback pruning protects the full 62,500-token keepRecentTokens window (not capped at 40k).
    const largeConfig = { ...config, contextWindow: 1_000_000 };
    const largeCore = new HarnessCore(largeConfig, new SessionStore(dataDir, { snapshotFsync: false }));
    const largeSession = await largeCore.newSession(workspace, [], undefined, { persist: false, config: largeConfig });
    // 20 exchanges * ~45k tokens each = ~900k tokens (> 850k threshold).
    // The last 2 tool outputs total ~90k tokens (first ~45k < 62.5k, second crosses 62.5k), so BOTH must stay protected!
    largeSession.messages = [
      { role: "user", content: "Huge turn" },
      ...Array.from({ length: 20 }, (_, i) => exchange(`m${i}`, 180_000)).flat(),
    ];
    largeCore.rt.autoCompaction.compactActiveTurn = async () => false;
    await largeCore.rt.autoCompaction.autoCompactIfNeeded(largeSession, host, new AbortController().signal, largeConfig, []);
    const largeTools = largeSession.messages.filter((m) => m.role === "tool");
    assert.ok(!largeTools.at(-1).content.startsWith("[Earlier tool output omitted"), "newest tool output must stay protected");
    assert.ok(!largeTools.at(-2).content.startsWith("[Earlier tool output omitted"), "second newest output (inside 62.5k keepRecentTokens) must stay protected");
    assert.ok(largeTools.at(-3).content.startsWith("[Earlier tool output omitted"), "older output outside 62.5k should be pruned");

    // Even when keepRecentTokens exceeds policy.threshold (e.g. 90% on 1M window vs 850k threshold),
    // fallback pruning still respects keepRecentTokens instead of capping protection at threshold.
    const highKeepConfig = { ...largeConfig, keepRecentTokens: "90%" };
    const highKeepCore = new HarnessCore(highKeepConfig, new SessionStore(dataDir, { snapshotFsync: false }));
    const highKeepSession = await highKeepCore.newSession(workspace, [], undefined, { persist: false, config: highKeepConfig });
    highKeepSession.messages = [
      { role: "user", content: "Huge turn" },
      ...Array.from({ length: 20 }, (_, i) => exchange(`h${i}`, 180_000)).flat(),
    ];
    highKeepCore.rt.autoCompaction.compactActiveTurn = async () => false;
    await highKeepCore.rt.autoCompaction.autoCompactIfNeeded(highKeepSession, host, new AbortController().signal, highKeepConfig, []);
    const highKeepPruned = highKeepSession.messages.filter(
      (m) => m.role === "tool" && typeof m.content === "string" && m.content.startsWith("[Earlier tool output omitted"),
    ).length;
    assert.equal(highKeepPruned, 0, "all outputs inside 900k keepRecentTokens must stay protected");
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("compaction gives reasoning headroom on max_tokens and enforces 15% tolerance on written summary text only", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-summary-tol-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-summary-tol-data-"));
  const sockets = new Set();
  const calls = [];
  let summaryCharsToReturn = 0;
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    calls.push(body);
    const text = "S".repeat(summaryCharsToReturn);
    const visibleTokens = Math.ceil(summaryCharsToReturn / 4);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }] }));
    response.write(
      sse({
        choices: [],
        usage: {
          prompt_tokens: 500,
          completion_tokens: 8_500 + visibleTokens,
          completion_tokens_details: { reasoning_tokens: 8_500 },
          total_tokens: 500 + 8_500 + visibleTokens,
        },
      }),
    );
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    // summaryMaxTokens = 1,000 -> 15% tolerance = 1,150 tokens (= 4,600 chars at 4 chars/token).
    const config = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dataDir, {
      apiStyle: "chat",
      contextWindow: 128_000,
      reasoningEffort: "max",
      compactionEffort: "inherit",
      summaryMaxTokens: 1_000,
      autoCompact: false,
      precomputeCompaction: false,
      requestRetries: 0,
    });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const host = { emit: async () => {}, requestPermission: async () => "allow" };

    // 1. Written summary is 1,125 tokens (4,500 chars) — within 15% of 1,000 — even though reasoning used 8,500 tokens!
    summaryCharsToReturn = 4_500;
    const sessionOk = await core.newSession(workspace, [], undefined, { persist: false });
    sessionOk.reasoningEffort = "max";
    sessionOk.messages = [
      { role: "user", content: "Do task" },
      { role: "assistant", content: "Done." },
    ];
    assert.equal(await core.prompt(sessionOk, { text: "/compact" }, host, new AbortController().signal), "end_turn");
    assert.equal(sessionOk.historySummary.length, 4_500);
    // Request omits max_tokens when the model's max output is unknown so thinking cannot be cut off.
    assert.equal(calls[0].max_tokens, undefined);

    // 2. Written summary is 1,250 tokens (5,000 chars) — 25% over the 1,000 target (> 15%) -> rejected without replacing history!
    summaryCharsToReturn = 5_000;
    const sessionTooLong = await core.newSession(workspace, [], undefined, { persist: false });
    sessionTooLong.reasoningEffort = "max";
    sessionTooLong.messages = [
      { role: "user", content: "Do task" },
      { role: "assistant", content: "Done." },
    ];
    const original = structuredClone(sessionTooLong.messages);
    await assert.rejects(
      core.prompt(sessionTooLong, { text: "/compact" }, host, new AbortController().signal),
      /exceeded the target size/,
    );
    assert.deepEqual(sessionTooLong.messages, original);
    assert.equal(sessionTooLong.historySummary, undefined);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("compaction tries cache-reusing prefix first with full summarizer instructions and falls back to standalone on tool call", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-cache-reuse-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-cache-reuse-data-"));
  const sockets = new Set();
  const calls = [];
  let forceToolCallOnCacheReuse = false;
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    calls.push(body);
    const isCacheReuse = body.tools !== undefined && lastUserText(body).startsWith("Conversation compaction:");
    const isStandalone = body.tools === undefined;
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (isCacheReuse && forceToolCallOnCacheReuse) {
      response.write(sse({
        choices: [{
          delta: { tool_calls: [{ index: 0, id: "bad_call", type: "function", function: { name: "read_file", arguments: "{}" } }] },
          finish_reason: "tool_calls",
        }],
      }));
      response.write(sse({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 10, total_tokens: 1010 } }));
    } else if (isCacheReuse) {
      response.write(sse({ choices: [{ delta: { content: "CACHE-REUSE SUMMARY" }, finish_reason: "stop" }] }));
      response.write(sse({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020 } }));
    } else if (isStandalone) {
      response.write(sse({ choices: [{ delta: { content: "STANDALONE FALLBACK SUMMARY" }, finish_reason: "stop" }] }));
      response.write(sse({ choices: [], usage: { prompt_tokens: 400, completion_tokens: 20, total_tokens: 420 } }));
    } else {
      response.write(sse({ choices: [{ delta: { content: "Main reply." }, finish_reason: "stop" }] }));
      response.write(sse({ choices: [], usage: { prompt_tokens: 900, completion_tokens: 15, total_tokens: 915 } }));
    }
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const config = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dataDir, {
      apiStyle: "chat",
      contextWindow: 128_000,
      autoCompact: false,
      precomputeCompaction: false,
      requestRetries: 0,
    });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const host = { emit: async () => {}, requestPermission: async () => "allow" };

    // 1. Warm session -> /compact reuses the exact main-turn prefix (system prompt, messages, tools) + summarizer instructions.
    const session1 = await core.newSession(workspace, [], undefined, { persist: false });
    assert.equal(await core.prompt(session1, { text: "First turn work" }, host, new AbortController().signal), "end_turn");
    const mainCall = calls[0];
    assert.equal(await core.prompt(session1, { text: "/compact" }, host, new AbortController().signal), "end_turn");
    assert.equal(calls.length, 2);
    const cacheReuseCall = calls[1];
    assert.deepEqual(cacheReuseCall.tools, mainCall.tools);
    assert.equal(cacheReuseCall.messages[0].content, mainCall.messages[0].content);
    assert.equal(cacheReuseCall.messages[1].content, "First turn work");
    assert.match(lastUserText(cacheReuseCall), /You maintain a concise but complete working summary/);
    assert.match(lastUserText(cacheReuseCall), /Do not call any tools/);
    assert.equal(session1.historySummary, "CACHE-REUSE SUMMARY");

    // 2. If the model ignores instructions and emits a tool call, fall back cleanly to standalone summarizer.
    calls.length = 0;
    forceToolCallOnCacheReuse = true;
    const session2 = await core.newSession(workspace, [], undefined, { persist: false });
    assert.equal(await core.prompt(session2, { text: "Second turn work" }, host, new AbortController().signal), "end_turn");
    assert.equal(await core.prompt(session2, { text: "/compact" }, host, new AbortController().signal), "end_turn");
    assert.equal(calls.length, 3);
    assert.ok(calls[1].tools !== undefined);
    assert.equal(calls[2].tools, undefined);
    assert.equal(session2.historySummary, "STANDALONE FALLBACK SUMMARY");
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("review fixes: cache reuse respects instruction redaction, exact boundary, promptCacheKeyDisabled, output budget alignment, and visible token counts", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-review-fixes-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-review-fixes-data-"));
  const sockets = new Set();
  const calls = [];
  let responseUsage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    calls.push(body);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ delta: { content: "Short summary text." }, finish_reason: "stop" }] }));
    response.write(sse({ choices: [], usage: responseUsage }));
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const config = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dataDir, {
      apiStyle: "chat",
      contextWindow: 128_000,
      autoCompact: false,
      precomputeCompaction: false,
      requestRetries: 0,
    });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const host = { emit: async () => {}, requestPermission: async () => "allow" };
    const signal = new AbortController().signal;

    // 1. Instruction redaction: removed instruction update skips cache reuse and uses standalone filtering.
    const s1 = await core.newSession(workspace, [], undefined, { persist: false });
    s1.providerPromptTokens = 10_000;
    s1.messages = [
      { role: "user", content: "Do task" },
      { role: "user", origin: "tool", removedInstructionPaths: ["AGENTS.md"], content: "OBSOLETE SECRET RULE" },
      { role: "assistant", content: "Done." },
    ];
    await core.prompt(s1, { text: "/compact" }, host, signal);
    assert.equal(calls.at(-1).tools, undefined, "expected standalone path when instruction artifacts exist");
    assert.doesNotMatch(JSON.stringify(calls.at(-1).messages), /OBSOLETE SECRET RULE/);

    // 2. Exact boundary + promptCacheKeyDisabled: only the compacted prefix is sent, and prompt_cache_key is omitted.
    calls.length = 0;
    const s2 = await core.newSession(workspace, [], undefined, { persist: false });
    s2.providerPromptTokens = 10_000;
    s2.promptCacheKeyDisabled = true;
    const olderMsg = { role: "user", content: "OLDER TURN TO COMPACT" };
    const olderReply = { role: "assistant", content: "OLDER REPLY" };
    const recentMsg = { role: "user", content: "RECENT TURN KEPT VERBATIM" };
    const recentReply = { role: "assistant", content: "RECENT REPLY" };
    s2.messages = [olderMsg, olderReply, recentMsg, recentReply];
    const reqConfig = { ...config, sessionId: s2.id };
    const dummyTools = [{ type: "function", function: { name: "noop", description: "noop", parameters: { type: "object" } } }];
    await core.rt.compaction.runCompaction(s2, [olderMsg, olderReply], host, signal, reqConfig, undefined, { tools: dummyTools });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].tools, dummyTools, "expected cache-reusing path with preserved tools");
    assert.match(lastUserText(calls[0]), /^Conversation compaction: summarize the entire conversation above/);
    const serialized = JSON.stringify(calls[0].messages);
    assert.match(serialized, /OLDER TURN TO COMPACT/);
    assert.doesNotMatch(serialized, /RECENT TURN KEPT VERBATIM/);
    assert.equal(calls[0].prompt_cache_key, undefined);

    // 3. Output budget alignment: 70k exchange on 128k window with 128k maxOutputTokens reaches the model.
    calls.length = 0;
    const s3 = await core.newSession(workspace, [], undefined, { persist: false });
    s3.maxOutputTokens = 128_000;
    s3.messages = [
      { role: "user", content: "Big turn" },
      { role: "assistant", content: null, tool_calls: [{ id: "big", type: "function", function: { name: "shell", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "big", content: "x".repeat(280_000) },
      { role: "assistant", content: null, tool_calls: [{ id: "recent", type: "function", function: { name: "shell", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "recent", content: "y".repeat(40_000) },
    ];
    assert.equal(await core.compactActiveTurn(s3, host, signal, config, "auto"), true);
    assert.equal(calls.length, 1);

    // 4. Provider-reported visible token count (2,000 visible + 7,000 reasoning) is rejected against a 1,150 ceiling.
    calls.length = 0;
    responseUsage = {
      prompt_tokens: 100,
      completion_tokens: 9_000,
      completion_tokens_details: { reasoning_tokens: 7_000 },
      total_tokens: 9_100,
    };
    const s4 = await core.newSession(workspace, [], undefined, { persist: false, config: { ...config, summaryMaxTokens: 1_000 } });
    s4.messages = [
      { role: "user", content: "Task" },
      { role: "assistant", content: "Done" },
    ];
    await assert.rejects(
      core.prompt(s4, { text: "/compact" }, host, signal),
      /exceeded the target size/,
    );

    // 5. Provider-default reasoning (effort undefined, reasoning delta emitted, no reasoning_tokens breakdown)
    // falls back to written text estimate instead of counting hidden reasoning against the ceiling.
    calls.length = 0;
    const defaultReasoningServer = http.createServer(async (request, response) => {
      const body = await readRequestBody(request);
      calls.push(body);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(sse({ choices: [{ delta: { reasoning_content: "deep thought" } }] }));
      response.write(sse({ choices: [{ delta: { content: "A".repeat(4_800) }, finish_reason: "stop" }] }));
      // 700 visible tokens reported with reasoning_tokens=0 -> must NOT be prematurely aborted by 4800/4=1200 > 1150!
      response.write(sse({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 700, completion_tokens_details: { reasoning_tokens: 0 }, total_tokens: 800 } }));
      response.end("data: [DONE]\n\n");
    });
    const drSockets = new Set();
    defaultReasoningServer.on("connection", (socket) => { drSockets.add(socket); socket.on("close", () => drSockets.delete(socket)); });
    await new Promise((resolve) => defaultReasoningServer.listen(0, "127.0.0.1", resolve));
    try {
      const drConfig = makeConfig(`http://127.0.0.1:${defaultReasoningServer.address().port}/v1`, dataDir, {
        apiStyle: "chat",
        contextWindow: 128_000,
        reasoningEffort: "default",
        summaryMaxTokens: 1_000,
        autoCompact: false,
        precomputeCompaction: false,
        requestRetries: 0,
      });
      const drCore = new HarnessCore(drConfig, new SessionStore(dataDir, { snapshotFsync: false }));
      const s5 = await drCore.newSession(workspace, [], undefined, { persist: false });
      s5.reasoningEffort = "default";
      s5.messages = [
        { role: "user", content: "Task" },
        { role: "assistant", content: "Done" },
      ];
      assert.equal(await drCore.prompt(s5, { text: "/compact" }, host, signal), "end_turn");
      assert.equal(s5.historySummary.length, 4_800);
    } finally {
      for (const socket of drSockets) socket.destroy();
      await new Promise((resolve) => defaultReasoningServer.close(resolve));
    }
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
