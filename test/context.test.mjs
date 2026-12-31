import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { HarnessCore } from "../dist/agent.js";
import { estimateMessageTokens, formatPostCompactionLiveState } from "../dist/context.js";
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

test("skill output with hook notes is recognized until the skill changes or leaves history", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ph-skill-hooks-"));
  const workspace = path.join(root, "workspace");
  const dataDir = path.join(root, "data");
  const skillDir = path.join(workspace, ".pocket-harness", "skills", "demo");
  fs.mkdirSync(skillDir, { recursive: true });
  const skillPath = path.join(skillDir, "SKILL.md");
  const body = `Rules ${"a".repeat(6_000)}`;
  fs.writeFileSync(skillPath, `---\nname: demo\ndescription: Demo\n---\n${body}\n`);
  const calls = [];
  const server = http.createServer(async (request, response) => {
    const requestBody = await readRequestBody(request);
    calls.push(requestBody);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (requestBody.messages.some((message) => message.role === "tool")) {
      response.write(sse({ choices: [{ index: 0, delta: { content: "Done" }, finish_reason: "stop" }] }));
    } else {
      response.write(sse({ choices: [{ index: 0, delta: { tool_calls: [{
        index: 0, id: "skill-call", type: "function",
        function: { name: "skill", arguments: JSON.stringify({ id: "demo" }) },
      }] }, finish_reason: "tool_calls" }] }));
    }
    response.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const config = {
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "test-key", model: "fake-model",
      reasoningEffort: "off", contextWindow: 32_000, autoCompact: false, maxSteps: 5,
      requestTimeoutMs: 5_000, shellTimeoutMs: 5_000, dataDir, debug: false,
    };
    const core = new HarnessCore(config, new SessionStore(dataDir));
    const session = await core.newSession(workspace);
    session.historySummary = "Previous summary.";
    session.extensionsLoaded = true;
    session.hooks = [
      { event: "beforeTool", matcher: "skill", run: () => "Before hook note" },
      { event: "afterTool", matcher: "skill", run: () => "After hook note" },
    ];
    const host = { async emit() {}, async requestPermission() { return "allow"; }, debug() {} };
    assert.equal(await core.prompt(session, { text: "Load demo" }, host, new AbortController().signal), "end_turn");
    const toolMessage = session.messages.find((message) => message.tool_call_id === "skill-call");
    assert.match(toolMessage.content, /Before hook note\n\nAfter hook note$/);
    assert.equal(toolMessage.content.slice(0, toolMessage.skillOutputLength), `Skill demo (${skillPath}):\n\n${body}`);
    const request = calls.at(-1);
    assert.equal(request.messages.find((message) => message.tool_call_id === "skill-call").skillOutputLength, undefined);
    assert.match(request.messages.at(-1).content, /Already loaded in the recent messages above\./);

    const reloaded = await core.loadSessionAsync(session.id);
    assert.equal(reloaded.messages.find((message) => message.tool_call_id === "skill-call").skillOutputLength, toolMessage.skillOutputLength);
    const retainedMessages = reloaded.messages;
    reloaded.messages = [];
    const removed = formatPostCompactionLiveState(reloaded.historySummary, core.summaryContext(reloaded));
    assert.match(removed, /Call the skill tool with id "demo"/);
    reloaded.messages = retainedMessages;
    fs.writeFileSync(skillPath, `---\nname: demo\ndescription: Demo\n---\n${body}\n\nNew rule.\n`);
    const edited = formatPostCompactionLiveState(reloaded.historySummary, core.summaryContext(reloaded));
    assert.match(edited, /Call the skill tool with id "demo"/);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    const resolved = path.resolve(root);
    if (resolved.startsWith(`${path.resolve(os.tmpdir())}${path.sep}`) && path.basename(resolved).startsWith("ph-skill-hooks-")) {
      fs.rmSync(resolved, { recursive: true, force: true });
    }
  }
});

async function startFakeModel() {
  const sockets = new Set();
  const calls = [];
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    calls.push(body);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (body.tools === undefined || lastUserText(body).startsWith("Conversation compaction:")) {
      const lastMessage = body.messages.at(-1);
      const input = typeof lastMessage?.content === "string" ? lastMessage.content : "";
      const summary = input.includes("preserve tests")
        ? "SUMMARY preserve tests."
        : "AUTO SUMMARY: First question answered.";
      response.write(sse({ choices: [{ index: 0, delta: { content: summary } }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      response.write(
        sse({
          choices: [],
          usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
        }),
      );
      response.end("data: [DONE]\n\n");
      return;
    }
    const userText = lastUserText(body);
    const answer =
      userText === "First question"
        ? `${userText} answer ${"x".repeat(20_000)}`
        : `${userText} answer`;
    response.write(
      sse({
        choices: [{ index: 0, delta: { content: answer } }],
      }),
    );
    response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    response.write(
      sse({
        choices: [],
        usage: { prompt_tokens: 48_000, completion_tokens: 27_000, total_tokens: 75_000 },
      }),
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
    calls,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("core tracks usage and compacts old turns automatically and on /compact", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-context-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-context-data-"));
  const model = await startFakeModel();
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

    const firstStop = await core.prompt(session, { text: "First question" }, host, signal);
    assert.equal(firstStop, "end_turn");
    const firstUsage = events
      .filter((event) => event.type === "usage_update")
      .at(-1);
    const firstAnswer = `First question answer ${"x".repeat(20_000)}`;
    const expectedFirstUsage =
      48_000 + estimateMessageTokens({ role: "assistant", content: firstAnswer }, session.tokenEstimateRatio);
    assert.equal(firstUsage.used, expectedFirstUsage);
    assert.ok(firstUsage.used < 75_000, "completion and reasoning tokens should not inflate context usage");
    assert.equal(firstUsage.size, 65536);
    assert.equal(events.some((event) => event.type === "compaction_started"), false);
    assert.equal(session.contextUsedTokens, expectedFirstUsage);
    assert.equal(session.providerPromptTokens, 48_000);
    assert.equal(session.providerPromptMessageCount, 1);

    const secondStop = await core.prompt(session, { text: "Second question" }, host, signal);
    assert.equal(secondStop, "end_turn");
    const compactStarted = events.find((event) => event.type === "compaction_started");
    assert.ok(compactStarted, "expected automatic compaction to start");
    const compactChunks = events
      .filter((event) => event.type === "compaction_summary_delta")
      .map((event) => event.text)
      .join("");
    assert.equal(compactChunks, "AUTO SUMMARY: First question answered.");
    const autoCompleted = events.find((event) => event.type === "compaction_completed");
    assert.equal(autoCompleted.summary, "AUTO SUMMARY: First question answered.");
    const mainCall = model.calls.at(-1);
    assert.ok(mainCall.tools.length > 0);
    assert.match(
      mainCall.messages.find((message) => message.role === "system").content,
      /AUTO SUMMARY: First question answered\./,
    );
    assert.deepEqual(
      mainCall.messages.filter((message) => message.role === "user").map((message) => message.content),
      ["Second question"],
    );
    assert.equal(
      mainCall.messages.some(
        (message) =>
          message.role === "assistant" && message.content === "First question answer",
      ),
      false,
    );
    assert.equal(session.historySummary, "AUTO SUMMARY: First question answered.");
    assert.equal(session.lastCompaction?.trigger, "auto");
    assert.equal(session.lastCompaction?.compactionCount, 1);
    assert.equal(session.lastCompaction?.compactedMessageCount, 2);
    assert.equal(session.lastCompaction?.keptTurnCount, 1);
    assert.match(
      mainCall.messages.find((message) => message.role === "system").content,
      /automatic compaction #1 at .+ \(ISO-8601 UTC\): 2 messages summarized, 1 turn \/ 1 message retained/,
    );
    assert.equal(session.archivedMessages.length, 2);
    assert.equal(session.archivedMessages[0].role, "user");
    assert.equal(session.archivedMessages[1].role, "assistant");

    const compactBefore = events.length;
    const manualStop = await core.prompt(
      session,
      { text: "/compact preserve tests" },
      host,
      signal,
    );
    assert.equal(manualStop, "end_turn");
    const manualEvents = events.slice(compactBefore);
    assert.ok(manualEvents.some((event) => event.type === "compaction_started"));
    const manualCompleted = manualEvents.find((event) => event.type === "compaction_completed");
    assert.equal(manualCompleted.summary, "SUMMARY preserve tests.");
    assert.ok(manualEvents.some((event) => event.type === "usage_update"));
    assert.equal(session.messages.length, 0);
    assert.equal(session.historySummary, "SUMMARY preserve tests.");
    assert.equal(session.archivedMessages.length, 4);
    const reloaded = await core.loadSessionAsync(session.id);
    assert.equal(reloaded.historySummary, "SUMMARY preserve tests.");
    assert.equal(reloaded.lastCompaction?.trigger, "manual");
    assert.equal(reloaded.lastCompaction?.compactionCount, 2);
    assert.equal(reloaded.lastCompaction?.keptMessageCount, 0);
    assert.equal(reloaded.messages.length, 0);
    assert.equal(reloaded.archivedMessages.length, 4);
    const summarizerCall = model.calls.at(-1);
    assert.match(
      summarizerCall.messages.at(-1).content,
      /preserve tests/,
    );
    assert.match(
      JSON.stringify(summarizerCall.messages),
      /AUTO SUMMARY: First question answered\./,
    );
    assert.equal(
      model.calls.some(
        (call) =>
          Array.isArray(call.tools) && call.tools.length > 0 &&
          lastUserText(call) === "/compact preserve tests",
      ),
      false,
    );
  } finally {
    await model.close();
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("post-compaction system prompt re-injects live todos and background shell jobs", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-primer-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-primer-data-"));
  const model = await startFakeModel();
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
    session.todos = [
      { content: "Finish merge", status: "in_progress", priority: "high" },
      { content: "Verify tests", status: "pending", priority: "medium" },
    ];
    const startedJob = session.shellJobs.start("node -e \"console.log('ready')\"", 5_000, workspace);
    await session.shellJobs.wait(startedJob.id, 5_000, new AbortController().signal);

    const host = {
      async emit() {},
      async requestPermission() {
        return "allow";
      },
      debug() {},
    };
    const signal = new AbortController().signal;

    await core.prompt(session, { text: "First question" }, host, signal);
    const beforeCompactSystem = model.calls.at(-1).messages.find((m) => m.role === "system").content;
    assert.ok(!beforeCompactSystem.includes("Current todo list"));

    await core.prompt(session, { text: "Second question" }, host, signal);
    const secondCall = model.calls.at(-1);
    const openingSystem = secondCall.messages[0].content;
    const trailingLiveState = secondCall.messages.at(-1);
    assert.match(openingSystem, /automatic compaction #1/);
    assert.ok(!openingSystem.includes("Current todo list"), "live todos should not mutate opening system prompt");
    assert.equal(trailingLiveState.role, "system");
    assert.match(trailingLiveState.content, /Current todo list:/);
    assert.match(trailingLiveState.content, /- \[in_progress\] \(high\) Finish merge/);
    assert.match(trailingLiveState.content, /Background shell jobs:/);
    assert.match(trailingLiveState.content, new RegExp(`- ${startedJob.id} \\[completed, exit 0, unread\\]:`));

    session.todos = [{ content: "Finish merge", status: "completed", priority: "high" }];
    await core.prompt(session, { text: "Third question" }, host, signal);
    const thirdCall = model.calls.at(-1);
    assert.equal(thirdCall.messages[0].content, openingSystem, "opening system prompt prefix should stay identical across todo updates");
    assert.match(thirdCall.messages.at(-1).content, /- \[completed\] \(high\) Finish merge/);

    const forked = await core.forkSession(session);
    assert.deepEqual(forked.lastCompaction, session.lastCompaction);

    await core.undoSession(session);
    await core.undoSession(session);
    assert.equal(session.lastCompaction, undefined);
    await core.redoSession(session);
    assert.equal(session.lastCompaction?.trigger, "auto");
    assert.equal(session.lastCompaction?.compactionCount, 1);

    // Malformed persisted lastCompaction should be ignored cleanly on load.
    const snapshotPath = path.join(dataDir, "sessions", `${session.id}.json`);
    const journalPath = path.join(dataDir, "sessions", `${session.id}.jsonl`);
    const rawSnapshot = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
    rawSnapshot.lastCompaction = { trigger: "bogus", compactionCount: 0 };
    fs.writeFileSync(snapshotPath, JSON.stringify(rawSnapshot));
    if (fs.existsSync(journalPath)) fs.rmSync(journalPath);
    const loadedWithBadMeta = await core.loadSessionAsync(session.id);
    assert.equal(loadedWithBadMeta.lastCompaction, undefined);
  } finally {
    await model.close();
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("chat provider rejecting trailing system message attaches live state to the tail message without mutating opening system prompt", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-trailing-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-trailing-data-"));
  const sockets = new Set();
  const calls = [];
  let rejectedCount = 0;
  let emitToolCallOnce = false;
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    calls.push(body);
    const hasTrailingSystem = body.messages.slice(1).some((message) => message.role === "system");
    if (hasTrailingSystem) {
      rejectedCount += 1;
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "System message must be at the beginning of the conversation." } }));
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (emitToolCallOnce) {
      emitToolCallOnce = false;
      response.write(
        sse({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_list_dir_1",
                    type: "function",
                    function: { name: "list_dir", arguments: "{}" },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        }),
      );
      response.write(sse({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 } }));
      response.end("data: [DONE]\n\n");
      return;
    }
    response.write(sse({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }));
    response.write(sse({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 } }));
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const config = {
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      apiKey: "test-key",
      model: "strict-model",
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
    session.historySummary = "Earlier summary.";
    session.todos = [{ content: "Check strict provider", status: "in_progress", priority: "high" }];
    const host = {
      async emit() {},
      async requestPermission() {
        return "allow";
      },
      debug() {},
    };
    const signal = new AbortController().signal;

    assert.equal(await core.prompt(session, { text: "First turn" }, host, signal), "end_turn");
    assert.equal(rejectedCount, 1);
    assert.equal(session.trailingSystemDisabled, true);
    const firstAccepted = calls.at(-1);
    assert.doesNotMatch(firstAccepted.messages[0].content, /Check strict provider/);
    assert.equal(firstAccepted.messages.slice(1).some((m) => m.role === "system"), false);
    assert.equal(firstAccepted.messages.at(-1).role, "user");
    assert.match(firstAccepted.messages.at(-1).content, /First turn/);
    assert.match(firstAccepted.messages.at(-1).content, /Check strict provider/);

    // Updating live state on the next turn must keep opening system prompt and earlier messages untouched.
    session.todos = [{ content: "Updated strict task", status: "completed", priority: "high" }];
    assert.equal(
      await core.prompt(
        session,
        {
          text: "Second turn with image",
          images: [{ mimeType: "image/png", data: "iVBORw0KGgo=" }],
        },
        host,
        signal,
      ),
      "end_turn",
    );
    assert.equal(rejectedCount, 1);
    const secondAccepted = calls.at(-1);
    assert.equal(secondAccepted.messages[0].content, firstAccepted.messages[0].content);
    assert.equal(secondAccepted.messages[1].content, "First turn");
    assert.equal(secondAccepted.messages.slice(1).some((m) => m.role === "system"), false);
    const lastContent = secondAccepted.messages.at(-1).content;
    assert.ok(Array.isArray(lastContent));
    assert.ok(
      lastContent.some((part) => part.type === "text" && part.text.includes("Updated strict task")),
    );
    // Stored session history must remain clean (no ephemeral live-state note persisted into user messages).
    assert.equal(session.messages[0].content, "First turn");

    // During a tool-call continuation, tool results must remain unmodified and live state follows as a trailing user note.
    emitToolCallOnce = true;
    assert.equal(await core.prompt(session, { text: "Third turn with tool" }, host, signal), "end_turn");
    const afterToolCall = calls.at(-1);
    assert.equal(afterToolCall.messages[0].content, firstAccepted.messages[0].content);
    assert.equal(afterToolCall.messages.at(-2).role, "tool");
    assert.doesNotMatch(afterToolCall.messages.at(-2).content, /Updated strict task/);
    assert.equal(afterToolCall.messages.at(-1).role, "user");
    assert.match(afterToolCall.messages.at(-1).content, /Updated strict task/);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("loaded skills are tracked, re-injected after compaction, persisted, and shared with subagents", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-skill-state-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-skill-state-data-"));
  const skillDir = path.join(workspace, ".pocket-harness", "skills", "demo-skill");
  fs.mkdirSync(skillDir, { recursive: true });
  const skillPath = path.join(skillDir, "SKILL.md");
  fs.writeFileSync(skillPath, "---\nname: demo-skill\ndescription: Demo skill rules\n---\nAlways use strict mode.\n");
  fs.writeFileSync(path.join(workspace, "AGENTS.md"), "Follow repo rules.\n");

  const sockets = new Set();
  const calls = [];
  let step = 0;
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    calls.push(body);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (body.tools === undefined || lastUserText(body).startsWith("Conversation compaction:")) {
      response.write(sse({ choices: [{ index: 0, delta: { content: "SKILL SUMMARY" }, finish_reason: "stop" }] }));
      response.write(sse({ choices: [], usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 } }));
      response.end("data: [DONE]\n\n");
      return;
    }
    const userText = lastUserText(body);
    const hasToolResult = body.messages.some((m) => m.role === "tool");
    if (userText === "Load demo" && !hasToolResult) {
      step += 1;
      response.write(
        sse({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_skill_1",
                    type: "function",
                    function: { name: "skill", arguments: JSON.stringify({ id: "demo-skill" }) },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        }),
      );
      response.write(sse({ choices: [], usage: { prompt_tokens: 500, completion_tokens: 20, total_tokens: 520 } }));
      response.end("data: [DONE]\n\n");
      return;
    }
    if (userText === "Spawn child" && !hasToolResult) {
      response.write(
        sse({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_sub_1",
                    type: "function",
                    function: {
                      name: "subagent",
                      arguments: JSON.stringify({ description: "Side check", prompt: "Child task" }),
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        }),
      );
      response.write(sse({ choices: [], usage: { prompt_tokens: 500, completion_tokens: 20, total_tokens: 520 } }));
      response.end("data: [DONE]\n\n");
      return;
    }
    response.write(sse({ choices: [{ index: 0, delta: { content: `Done: ${userText}` }, finish_reason: "stop" }] }));
    response.write(sse({ choices: [], usage: { prompt_tokens: 500, completion_tokens: 20, total_tokens: 520 } }));
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const config = {
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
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
    const host = {
      async emit() {},
      async requestPermission() {
        return "allow";
      },
      debug() {},
    };
    const signal = new AbortController().signal;

    assert.equal(await core.prompt(session, { text: "Load demo" }, host, signal), "end_turn");
    assert.deepEqual(session.loadedSkills, [{ id: "demo-skill", path: skillPath }]);

    // Manual compact, then edit skill on disk and verify live re-injection picks up the updated body.
    assert.equal(await core.prompt(session, { text: "/compact" }, host, signal), "end_turn");
    fs.writeFileSync(skillPath, "---\nname: demo-skill\ndescription: Demo skill rules\n---\nUpdated strict rule.\n");
    assert.equal(await core.prompt(session, { text: "After compact" }, host, signal), "end_turn");
    const afterCompactTrailing = calls.at(-1).messages.at(-1);
    assert.equal(afterCompactTrailing.role, "system");
    const agentsPath = fs.realpathSync.native(path.join(workspace, "AGENTS.md"));
    assert.ok(
      afterCompactTrailing.content.includes(
        `Repository instructions reminder: continue following the AGENTS.md instructions from the opening system prompt (${agentsPath}).`,
      ),
    );
    assert.match(
      afterCompactTrailing.content,
      /Active loaded skills \(re-read before your next step — do not rely on memory\):/,
    );
    assert.match(afterCompactTrailing.content, /### Skill demo-skill/);
    assert.match(afterCompactTrailing.content, /Updated strict rule\./);

    // Subagent receives neutral suggested-skills carry-over for active skills.
    session.waitForTurnWork = true;
    assert.equal(await core.prompt(session, { text: "Spawn child" }, host, signal), "end_turn");
    const childCall = calls.find((call) => lastUserText(call) === "Child task");
    assert.ok(childCall, "expected subagent model call");
    assert.match(
      childCall.messages[0].content,
      /Skills enabled for this session \(not yet loaded — load with the skill tool when needed for your task\): demo-skill/,
    );

    // Reload, fork, undo/redo preserve loadedSkills.
    const reloaded = await core.loadSessionAsync(session.id);
    assert.deepEqual(reloaded.loadedSkills, [{ id: "demo-skill", path: skillPath }]);
    const forked = await core.forkSession(session);
    assert.deepEqual(forked.loadedSkills, [{ id: "demo-skill", path: skillPath }]);

    // Forking into a different workspace with a same-named skill must not substitute it.
    const otherWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-other-ws-"));
    try {
      const otherSkillDir = path.join(otherWorkspace, ".pocket-harness", "skills", "demo-skill");
      fs.mkdirSync(otherSkillDir, { recursive: true });
      fs.writeFileSync(
        path.join(otherSkillDir, "SKILL.md"),
        "---\nname: demo-skill\ndescription: Different workspace skill\n---\nWRONG WORKSPACE RULE.\n",
      );
      const forkedOther = await core.forkSession(session, otherWorkspace);
      assert.equal(await core.prompt(forkedOther, { text: "Check forked skill" }, host, signal), "end_turn");
      const forkedTrailing = calls.at(-1).messages.at(-1).content;
      assert.ok(!forkedTrailing.includes("WRONG WORKSPACE RULE."), "fork must not substitute a different workspace's skill");
      assert.match(forkedTrailing, /skill no longer available on disk/);
    } finally {
      fs.rmSync(otherWorkspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("subagent carries over all active loaded skills with neutral wording", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-subagent-skills-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-subagent-skills-data-"));
  const autoSkillDir = path.join(workspace, ".pocket-harness", "skills", "auto-skill");
  fs.mkdirSync(autoSkillDir, { recursive: true });
  fs.writeFileSync(
    path.join(autoSkillDir, "SKILL.md"),
    "---\nname: auto-skill\ndescription: Auto skill\n---\nAuto rule.\n",
  );
  const manualSkillDir = path.join(workspace, ".pocket-harness", "skills", "manual-skill");
  fs.mkdirSync(manualSkillDir, { recursive: true });
  fs.writeFileSync(
    path.join(manualSkillDir, "SKILL.md"),
    "---\nname: manual-skill\ndescription: Manual-only guidance\ndisable-model-invocation: true\n---\nManual rule.\n",
  );

  const sockets = new Set();
  const calls = [];
  const server = http.createServer(async (request, response) => {
    const body = await readRequestBody(request);
    calls.push(body);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const userText = lastUserText(body);
    const lastUserIndex = body.messages.findLastIndex((m) => m.role === "user");
    const hasToolResult = lastUserIndex >= 0 && body.messages.slice(lastUserIndex + 1).some((m) => m.role === "tool");
    if (userText === "Load both" && !hasToolResult) {
      response.write(
        sse({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_auto",
                    type: "function",
                    function: { name: "skill", arguments: JSON.stringify({ id: "auto-skill" }) },
                  },
                  {
                    index: 1,
                    id: "call_manual",
                    type: "function",
                    function: { name: "skill", arguments: JSON.stringify({ id: "manual-skill" }) },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        }),
      );
      response.write(sse({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }));
      response.end("data: [DONE]\n\n");
      return;
    }
    if (userText === "Load manual only" && !hasToolResult) {
      response.write(
        sse({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_manual_only",
                    type: "function",
                    function: { name: "skill", arguments: JSON.stringify({ id: "manual-skill" }) },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        }),
      );
      response.write(sse({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }));
      response.end("data: [DONE]\n\n");
      return;
    }
    if (userText === "Spawn child" && !hasToolResult) {
      response.write(
        sse({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_sub",
                    type: "function",
                    function: {
                      name: "subagent",
                      arguments: JSON.stringify({ description: "Check task", prompt: "Child task" }),
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        }),
      );
      response.write(sse({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }));
      response.end("data: [DONE]\n\n");
      return;
    }
    response.write(sse({ choices: [{ index: 0, delta: { content: `Done: ${userText}` }, finish_reason: "stop" }] }));
    response.write(sse({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }));
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const config = {
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      apiKey: "test-key",
      model: "fake-model",
      reasoningEffort: "off",
      contextWindow: 65536,
      autoCompact: true,
      maxSteps: 8,
      requestTimeoutMs: 5000,
      shellTimeoutMs: 5000,
      dataDir,
      debug: false,
    };
    const core = new HarnessCore(config, new SessionStore(dataDir));
    const host = {
      async emit() {},
      async requestPermission() {
        return "allow";
      },
      debug() {},
    };
    const signal = new AbortController().signal;

    // Mixed: both normal and manual-only active skills carry over with neutral wording.
    const mixedSession = await core.newSession(workspace);
    mixedSession.waitForTurnWork = true;
    assert.equal(await core.prompt(mixedSession, { text: "Load both" }, host, signal), "end_turn");
    assert.equal(await core.prompt(mixedSession, { text: "Spawn child" }, host, signal), "end_turn");
    const mixedChildCall = calls.find((call) => lastUserText(call) === "Child task");
    assert.ok(mixedChildCall, "expected subagent model call for mixed skills");
    const mixedSystem = mixedChildCall.messages[0].content;
    assert.match(
      mixedSystem,
      /Skills enabled for this session \(not yet loaded — load with the skill tool when needed for your task\): auto-skill, manual-skill$/,
    );
    assert.doesNotMatch(mixedSystem, /parent session/i);

    // Manual-only: active manual-only skill still carries over with neutral wording.
    const manualOnlySession = await core.newSession(workspace);
    manualOnlySession.waitForTurnWork = true;
    assert.equal(await core.prompt(manualOnlySession, { text: "Load manual only" }, host, signal), "end_turn");
    const callsBeforeManual = calls.length;
    assert.equal(await core.prompt(manualOnlySession, { text: "Spawn child" }, host, signal), "end_turn");
    const manualChildCall = calls.slice(callsBeforeManual).find((call) => lastUserText(call) === "Child task");
    assert.ok(manualChildCall, "expected subagent model call for manual-only skill");
    const manualSystem = manualChildCall.messages[0].content;
    assert.match(
      manualSystem,
      /Skills enabled for this session \(not yet loaded — load with the skill tool when needed for your task\): manual-skill$/,
    );
    assert.doesNotMatch(manualSystem, /parent session/i);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
