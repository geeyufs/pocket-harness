import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { HarnessCore } from "../dist/agent.js";
import { SessionStore } from "../dist/sessionStore.js";

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-subagent-msg-"));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function makeConfig(port, dataDir, extra = {}) {
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: "test",
    model: "test-model",
    apiStyle: "chat",
    autoCompact: false,
    precomputeCompaction: false,
    requestRetries: 0,
    maxSteps: 10,
    requestTimeoutMs: 5000,
    shellTimeoutMs: 5000,
    dataDir,
    debug: false,
    ...extra,
  };
}

function sendSse(response, delta, finishReason) {
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  response.end(
    `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finishReason }] })}\n\ndata: [DONE]\n\n`,
  );
}

function makeHost() {
  const events = [];
  return {
    events,
    host: {
      emit: async (event) => {
        events.push(event);
      },
      requestPermission: async () => "allow",
    },
  };
}

test("subagent_send steers a running subagent even when user steerMode is false, and status/list show last message", async () => {
  const root = tempDir();
  let releaseChildStep1;
  let childStartedResolve;
  const childStarted = new Promise((resolve) => {
    childStartedResolve = resolve;
  });
  let subagentId;
  let parentToolNames = [];
  let childToolNames = [];

  const server = http.createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    const messages = body.messages ?? [];
    const nonSystem = messages.filter((m) => m.role !== "system");
    const last = nonSystem[nonSystem.length - 1];
    const firstUser = messages.find((m) => m.role === "user")?.content ?? "";

    if (firstUser === "Investigate logs") {
      childToolNames = (body.tools ?? []).map((t) => t.function?.name);
      const userMsgs = messages.filter((m) => m.role === "user").map((m) => m.content);
      if (userMsgs.length === 1) {
        childStartedResolve();
        await new Promise((resolve) => {
          releaseChildStep1 = resolve;
        });
        sendSse(response, { content: "Initial scan complete" }, "stop");
        return;
      }
      sendSse(response, { content: `Incorporated steer: ${userMsgs[1]}` }, "stop");
      return;
    }

    parentToolNames = (body.tools ?? []).map((t) => t.function?.name);
    if (last.role === "user" && last.content === "Start and steer") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "c_start",
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({
                  description: "Log worker",
                  prompt: "Investigate logs",
                }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "c_start") {
      subagentId = /subagent_id:\s*(\S+)/.exec(last.content)?.[1];
      await childStarted;
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "c_steer",
              type: "function",
              function: {
                name: "subagent_send",
                arguments: JSON.stringify({
                  subagent_id: subagentId,
                  prompt: "Focus only on auth errors",
                }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "c_steer") {
      assert.match(last.content, /Delivered live message to running subagent/i);
      setTimeout(() => releaseChildStep1?.(), 20);
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "c_wait",
              type: "function",
              function: {
                name: "subagent_wait",
                arguments: JSON.stringify({ subagent_id: subagentId, timeout_ms: 5000 }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "c_wait") {
      assert.match(last.content, /Status: completed/);
      assert.match(last.content, /Incorporated steer: Focus only on auth errors/);
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "c_list",
              type: "function",
              function: { name: "subagent_list", arguments: "{}" },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "c_list") {
      assert.match(last.content, /Incorporated steer: Focus only on auth errors/);
      sendSse(response, { content: "All done" }, "stop");
      return;
    }
    sendSse(response, { content: "unexpected" }, "stop");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const store = new SessionStore(root, { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(server.address().port, root, { steerMode: false }), store);
    const session = await core.newSession(root);
    const { host } = makeHost();

    assert.equal(await core.prompt(session, { text: "Start and steer" }, host, new AbortController().signal), "end_turn");
    assert.equal(parentToolNames.includes("message_parent"), false, "main agent must not see message_parent");
    assert.equal(parentToolNames.includes("ask_user"), true, "main agent must still see ask_user");
    assert.equal(childToolNames.includes("message_parent"), true, "child subagent must see message_parent");
    assert.equal(childToolNames.includes("ask_user"), false, "child subagent must prompt main via message_parent, not ask_user");

    // Verify lastMessage persists across reload
    const reloaded = await core.loadSessionAsync(session.id);
    const statusEntry = await store.getSummaryAsync(subagentId);
    assert.match(statusEntry.subagentState?.lastMessagePreview ?? "", /Incorporated steer: Focus only on auth errors/);
    assert.equal(statusEntry.subagentState?.lastMessageFrom, "subagent");
    assert.ok(reloaded);
  } finally {
    server.close();
    removeDir(root);
  }
});

test("subagent_wait wakes on blocking message_parent question, list shows waiting_for_reply, and subagent_send delivers reply", async () => {
  const root = tempDir();
  let subagentId;

  const server = http.createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    const messages = body.messages ?? [];
    const nonSystem = messages.filter((m) => m.role !== "system");
    const last = nonSystem[nonSystem.length - 1];
    const firstUser = messages.find((m) => m.role === "user")?.content ?? "";

    if (firstUser === "Build API client") {
      if (last.role === "user") {
        // Send a quick non-blocking update first
        sendSse(
          response,
          {
            tool_calls: [
              {
                index: 0,
                id: "child_update",
                type: "function",
                function: {
                  name: "message_parent",
                  arguments: JSON.stringify({ message: "Scanned schema files", wait_for_reply: false }),
                },
              },
            ],
          },
          "tool_calls",
        );
        return;
      }
      if (last.role === "tool" && last.tool_call_id === "child_update") {
        assert.match(last.content, /Message sent to main agent/i);
        // Now ask a blocking question
        sendSse(
          response,
          {
            tool_calls: [
              {
                index: 0,
                id: "child_ask",
                type: "function",
                function: {
                  name: "message_parent",
                  arguments: JSON.stringify({
                    message: "Should I target v1 or v2?",
                    wait_for_reply: true,
                    timeout_ms: 5000,
                  }),
                },
              },
            ],
          },
          "tool_calls",
        );
        return;
      }
      if (last.role === "tool" && last.tool_call_id === "child_ask") {
        assert.match(last.content, /Reply from main agent:\s+Use v2/);
        sendSse(response, { content: "Built v2 client cleanly" }, "stop");
        return;
      }
    }

    // Parent flow
    if (last.role === "user" && last.content === "Delegate API work") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "p_start",
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({
                  description: "API worker",
                  prompt: "Build API client",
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
    if (last.role === "tool" && last.tool_call_id === "p_start") {
      subagentId = /subagent_id:\s*(\S+)/.exec(last.content)?.[1];
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "p_wait1",
              type: "function",
              function: {
                name: "subagent_wait",
                arguments: JSON.stringify({ subagent_id: subagentId, timeout_ms: 5000 }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "p_wait1") {
      assert.match(last.content, /Status: waiting_for_reply/);
      assert.match(last.content, /Should I target v1 or v2\?/);
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "p_list",
              type: "function",
              function: { name: "subagent_list", arguments: "{}" },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "p_list") {
      assert.match(last.content, /waiting_for_reply/);
      assert.match(last.content, /Should I target v1 or v2\?/);
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "p_reply",
              type: "function",
              function: {
                name: "subagent_send",
                arguments: JSON.stringify({ subagent_id: subagentId, prompt: "Use v2" }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "p_reply") {
      assert.match(last.content, /Delivered reply to subagent/i);
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "p_wait2",
              type: "function",
              function: {
                name: "subagent_wait",
                arguments: JSON.stringify({ subagent_id: subagentId, timeout_ms: 5000 }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "p_wait2") {
      assert.match(last.content, /Status: completed/);
      assert.match(last.content, /Built v2 client cleanly/);
      sendSse(response, { content: "API client done" }, "stop");
      return;
    }
    sendSse(response, { content: "unexpected" }, "stop");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const store = new SessionStore(root, { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(server.address().port, root), store);
    const session = await core.newSession(root);
    const { host } = makeHost();

    assert.equal(await core.prompt(session, { text: "Delegate API work" }, host, new AbortController().signal), "end_turn");
  } finally {
    server.close();
    removeDir(root);
  }
});

test("background subagent message automatically wakes an idle main agent to read and reply", async () => {
  const root = tempDir();
  let subagentId;
  let releaseChildAsk;
  let childReadyResolve;
  const childReady = new Promise((resolve) => {
    childReadyResolve = resolve;
  });
  let childFinishedResolve;
  const childFinished = new Promise((resolve) => {
    childFinishedResolve = resolve;
  });
  let parentWokeUp = false;

  const server = http.createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    const messages = body.messages ?? [];
    const nonSystem = messages.filter((m) => m.role !== "system");
    const last = nonSystem[nonSystem.length - 1];
    const firstUser = messages.find((m) => m.role === "user")?.content ?? "";

    if (firstUser === "Deploy helper") {
      if (last.role === "user") {
        const waitGate = new Promise((resolve) => {
          releaseChildAsk = resolve;
        });
        childReadyResolve();
        await waitGate;
        sendSse(
          response,
          {
            tool_calls: [
              {
                index: 0,
                id: "c_ask_idle",
                type: "function",
                function: {
                  name: "message_parent",
                  arguments: JSON.stringify({
                    message: "Which environment should I deploy to?",
                    wait_for_reply: true,
                    timeout_ms: 5000,
                  }),
                },
              },
            ],
          },
          "tool_calls",
        );
        return;
      }
      if (last.role === "tool" && last.tool_call_id === "c_ask_idle") {
        assert.match(last.content, /Reply from main agent:\s+staging/);
        sendSse(response, { content: "Deployed to staging" }, "stop");
        childFinishedResolve();
        return;
      }
    }

    if (last.role === "user" && last.content === "Launch deploy helper") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "p_launch",
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({
                  description: "Deploy worker",
                  prompt: "Deploy helper",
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
    if (last.role === "tool" && last.tool_call_id === "p_launch") {
      subagentId = /subagent_id:\s*(\S+)/.exec(last.content)?.[1];
      sendSse(response, { content: "Started deploy worker in background." }, "stop");
      return;
    }
    if (
      last.role === "user" &&
      typeof last.content === "string" &&
      last.content.includes("Which environment should I deploy to?")
    ) {
      parentWokeUp = true;
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "p_wake_reply",
              type: "function",
              function: {
                name: "subagent_send",
                arguments: JSON.stringify({ subagent_id: subagentId, prompt: "staging" }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "p_wake_reply") {
      sendSse(response, { content: "Replied with staging." }, "stop");
      return;
    }
    sendSse(response, { content: "unexpected" }, "stop");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const store = new SessionStore(root, { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(server.address().port, root), store);
    const session = await core.newSession(root);
    const { host } = makeHost();

    // Turn 1 finishes while background subagent is still running
    assert.equal(await core.prompt(session, { text: "Launch deploy helper" }, host, new AbortController().signal), "end_turn");
    assert.equal(session.activePrompts, 0, "main agent should be idle after Turn 1");

    // Now let the subagent ask its question while the main agent is idle
    await childReady;
    releaseChildAsk?.();
    await childFinished;
    if (session.autoWakePromise !== undefined) await session.autoWakePromise;

    assert.equal(parentWokeUp, true, "idle main agent should have woken up automatically");
    const entry = session.subagents?.get(subagentId);
    assert.ok(entry);
    if (entry.runPromise !== undefined) await entry.runPromise;
    assert.equal(entry.status, "completed");
    assert.match(entry.result ?? "", /Deployed to staging/);
  } finally {
    server.close();
    removeDir(root);
  }
});

test("waitForTurnWork wakes the main turn when a background subagent asks a question", async () => {
  const root = tempDir();
  let subagentId;

  const server = http.createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    const messages = body.messages ?? [];
    const nonSystem = messages.filter((m) => m.role !== "system");
    const last = nonSystem[nonSystem.length - 1];
    const firstUser = messages.find((m) => m.role === "user")?.content ?? "";

    if (firstUser === "Check port") {
      if (last.role === "user") {
        await new Promise((resolve) => setTimeout(resolve, 40));
        sendSse(
          response,
          {
            tool_calls: [
              {
                index: 0,
                id: "c_port_q",
                type: "function",
                function: {
                  name: "message_parent",
                  arguments: JSON.stringify({
                    message: "Use port 8080?",
                    wait_for_reply: true,
                    timeout_ms: 5000,
                  }),
                },
              },
            ],
          },
          "tool_calls",
        );
        return;
      }
      if (last.role === "tool" && last.tool_call_id === "c_port_q") {
        assert.match(last.content, /Yes, 8080/);
        sendSse(response, { content: "Configured port 8080" }, "stop");
        return;
      }
    }

    if (last.role === "user" && last.content === "Run with waitForTurnWork") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "p_bg",
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({
                  description: "Port worker",
                  prompt: "Check port",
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
    if (last.role === "tool" && last.tool_call_id === "p_bg") {
      subagentId = /subagent_id:\s*(\S+)/.exec(last.content)?.[1];
      // Finish initial reply while background subagent is still running
      sendSse(response, { content: "Launched port worker." }, "stop");
      return;
    }
    if (last.role === "user" && typeof last.content === "string" && last.content.includes("Use port 8080?")) {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "p_port_reply",
              type: "function",
              function: {
                name: "subagent_send",
                arguments: JSON.stringify({ subagent_id: subagentId, prompt: "Yes, 8080" }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "p_port_reply") {
      sendSse(response, { content: "Confirmed port 8080." }, "stop");
      return;
    }
    sendSse(response, { content: "unexpected" }, "stop");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const store = new SessionStore(root, { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(server.address().port, root), store);
    const session = await core.newSession(root);
    session.waitForTurnWork = true;
    const { host } = makeHost();

    assert.equal(await core.prompt(session, { text: "Run with waitForTurnWork" }, host, new AbortController().signal), "end_turn");
    const entry = session.subagents?.get(subagentId);
    assert.equal(entry?.status, "completed");
    assert.match(entry?.result ?? "", /Configured port 8080/);
  } finally {
    server.close();
    removeDir(root);
  }
});

test("message_parent handles empty input, timeout, and cancellation cleanly", async () => {
  const root = tempDir();
  let emptyCheckId;
  let bgCancelId;
  let cancelChildWaitingResolve;
  const cancelChildWaiting = new Promise((resolve) => {
    cancelChildWaitingResolve = resolve;
  });

  const server = http.createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    const messages = body.messages ?? [];
    const nonSystem = messages.filter((m) => m.role !== "system");
    const last = nonSystem[nonSystem.length - 1];
    const firstUser = messages.find((m) => m.role === "user")?.content ?? "";

    // 1. Child sends empty message
    if (firstUser === "Empty ask") {
      if (last.role === "user") {
        sendSse(
          response,
          {
            tool_calls: [
              {
                index: 0,
                id: "fg_empty",
                type: "function",
                function: {
                  name: "message_parent",
                  arguments: JSON.stringify({ message: "   " }),
                },
              },
            ],
          },
          "tool_calls",
        );
        return;
      }
      if (last.role === "tool" && last.tool_call_id === "fg_empty") {
        assert.match(last.content, /cannot be empty/i);
        sendSse(response, { content: "Handled empty message" }, "stop");
        return;
      }
    }

    // 2. Background child times out waiting for reply
    if (firstUser === "Timeout ask") {
      if (last.role === "user") {
        sendSse(
          response,
          {
            tool_calls: [
              {
                index: 0,
                id: "bg_timeout",
                type: "function",
                function: {
                  name: "message_parent",
                  arguments: JSON.stringify({ message: "Anyone there?", wait_for_reply: true, timeout_ms: 1000 }),
                },
              },
            ],
          },
          "tool_calls",
        );
        return;
      }
      if (last.role === "tool" && last.tool_call_id === "bg_timeout") {
        assert.match(last.content, /Timed out after 1000 ms/i);
        sendSse(response, { content: "Continued after timeout" }, "stop");
        return;
      }
    }

    // 3. Background child cancelled while waiting for reply
    if (firstUser === "Cancel while waiting") {
      if (last.role === "user") {
        setTimeout(() => cancelChildWaitingResolve(), 30);
        sendSse(
          response,
          {
            tool_calls: [
              {
                index: 0,
                id: "bg_cancel_wait",
                type: "function",
                function: {
                  name: "message_parent",
                  arguments: JSON.stringify({ message: "Waiting forever", wait_for_reply: true, timeout_ms: 10000 }),
                },
              },
            ],
          },
          "tool_calls",
        );
        return;
      }
    }

    // Parent requests
    if (last.role === "user" && last.content === "Test empty message") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "p_fg",
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({ description: "Empty child", prompt: "Empty ask" }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "p_fg") {
      emptyCheckId = /subagent_id:\s*(\S+)/.exec(last.content)?.[1];
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "p_fg_wait",
              type: "function",
              function: {
                name: "subagent_wait",
                arguments: JSON.stringify({ subagent_id: emptyCheckId, timeout_ms: 5000 }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "p_fg_wait") {
      assert.match(last.content, /Handled empty message/);
      sendSse(response, { content: "Empty check ok" }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "Test timeout") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "p_to",
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({ description: "Timeout child", prompt: "Timeout ask", background: true }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "p_to") {
      sendSse(response, { content: "Started timeout child" }, "stop");
      return;
    }
    if (last.role === "user" && typeof last.content === "string" && last.content.includes("Anyone there?")) {
      // Parent intentionally ignores the question without replying
      sendSse(response, { content: "Ignoring for timeout test" }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "Test cancel waiting") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "p_cw",
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({
                  description: "Cancel child",
                  prompt: "Cancel while waiting",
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
    if (last.role === "tool" && last.tool_call_id === "p_cw") {
      bgCancelId = /subagent_id:\s*(\S+)/.exec(last.content)?.[1];
      await cancelChildWaiting;
      await new Promise((resolve) => setTimeout(resolve, 40));
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "p_do_cancel",
              type: "function",
              function: {
                name: "subagent_cancel",
                arguments: JSON.stringify({ subagent_id: bgCancelId, timeout_ms: 2000 }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "p_do_cancel") {
      assert.match(last.content, /Cancelled subagent/);
      sendSse(response, { content: "Cancelled cleanly" }, "stop");
      return;
    }

    sendSse(response, { content: "ok" }, "stop");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const store = new SessionStore(root, { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(server.address().port, root), store);
    const session = await core.newSession(root);
    const { host } = makeHost();

    // 1. Empty message validation
    assert.equal(await core.prompt(session, { text: "Test empty message" }, host, new AbortController().signal), "end_turn");

    // 2. Timeout when parent doesn't reply
    assert.equal(await core.prompt(session, { text: "Test timeout" }, host, new AbortController().signal), "end_turn");
    const timeoutEntry = [...(session.subagents?.values() ?? [])].find((e) => e.title === "Timeout child");
    assert.ok(timeoutEntry);
    if (timeoutEntry.runPromise !== undefined) await timeoutEntry.runPromise;
    assert.equal(timeoutEntry.status, "completed");
    assert.match(timeoutEntry.result ?? "", /Continued after timeout/);

    // 3. Cancel while waiting for reply
    assert.equal(await core.prompt(session, { text: "Test cancel waiting" }, host, new AbortController().signal), "end_turn");
    const cancelEntry = session.subagents?.get(bgCancelId);
    assert.equal(cancelEntry?.status, "cancelled");
    assert.equal(cancelEntry?.pendingReply, undefined);
  } finally {
    server.close();
    removeDir(root);
  }
});

test("background subagent completion automatically delivers its response to an idle main agent and wakes waitForTurnWork", async () => {
  const root = tempDir();
  let idleSubId;
  let releaseIdleWorker;
  let idleWorkerReadyResolve;
  const idleWorkerReady = new Promise((resolve) => {
    idleWorkerReadyResolve = resolve;
  });
  let parentReceivedIdleCompletion = "";
  let parentReceivedWaitCompletion = "";

  const server = http.createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    const messages = body.messages ?? [];
    const nonSystem = messages.filter((m) => m.role !== "system");
    const last = nonSystem[nonSystem.length - 1];
    const firstUser = messages.find((m) => m.role === "user")?.content ?? "";

    if (firstUser === "Compute idle report") {
      const gate = new Promise((resolve) => {
        releaseIdleWorker = resolve;
      });
      idleWorkerReadyResolve();
      await gate;
      sendSse(response, { content: "IDLE_REPORT_VALUE=99" }, "stop");
      return;
    }

    if (firstUser === "Compute turn-work report") {
      await new Promise((resolve) => setTimeout(resolve, 40));
      sendSse(response, { content: "TURN_WORK_VALUE=77" }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "Start idle report") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "p_idle_bg",
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({
                  description: "Idle report worker",
                  prompt: "Compute idle report",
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
    if (last.role === "tool" && last.tool_call_id === "p_idle_bg") {
      idleSubId = /subagent_id:\s*(\S+)/.exec(last.content)?.[1];
      sendSse(response, { content: "Started idle report worker." }, "stop");
      return;
    }
    if (last.role === "user" && typeof last.content === "string" && last.content.includes("IDLE_REPORT_VALUE=99")) {
      parentReceivedIdleCompletion = last.content;
      sendSse(response, { content: "Got idle report: 99" }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "Start turn-work report") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "p_tw_bg",
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({
                  description: "Turn-work report worker",
                  prompt: "Compute turn-work report",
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
    if (last.role === "tool" && last.tool_call_id === "p_tw_bg") {
      sendSse(response, { content: "Started turn-work worker." }, "stop");
      return;
    }
    if (last.role === "user" && typeof last.content === "string" && last.content.includes("TURN_WORK_VALUE=77")) {
      parentReceivedWaitCompletion = last.content;
      sendSse(response, { content: "Got turn-work report: 77" }, "stop");
      return;
    }

    sendSse(response, { content: "unexpected" }, "stop");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const store = new SessionStore(root, { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(server.address().port, root), store);
    const session = await core.newSession(root);
    const { host } = makeHost();

    // 1. Idle main agent wakes up automatically on normal background completion
    assert.equal(await core.prompt(session, { text: "Start idle report" }, host, new AbortController().signal), "end_turn");
    assert.equal(session.activePrompts, 0);
    await idleWorkerReady;
    releaseIdleWorker?.();
    await session.subagents?.get(idleSubId)?.runPromise;
    if (session.autoWakePromise !== undefined) await session.autoWakePromise;
    assert.match(parentReceivedIdleCompletion, /Subagent .* completed/);
    assert.match(parentReceivedIdleCompletion, /IDLE_REPORT_VALUE=99/);
    assert.equal(session.subagents?.get(idleSubId)?.unread, false);

    // 2. waitForTurnWork wakes the active turn when a subagent completes
    session.waitForTurnWork = true;
    assert.equal(await core.prompt(session, { text: "Start turn-work report" }, host, new AbortController().signal), "end_turn");
    assert.match(parentReceivedWaitCompletion, /Subagent .* completed/);
    assert.match(parentReceivedWaitCompletion, /TURN_WORK_VALUE=77/);

    // Verify child wake/completion notices are internal (origin: "tool") and not recorded as human transcript entries
    const wakeWireMessages = session.messages.filter(
      (m) => m.role === "user" && typeof m.content === "string" && m.content.includes("[Subagent "),
    );
    assert.ok(wakeWireMessages.length >= 2);
    for (const msg of wakeWireMessages) {
      assert.equal(msg.origin, "tool", "subagent wake notices must carry origin: 'tool'");
    }
    const humanTranscriptWake = session.transcript.filter(
      (e) => e.role === "user" && e.text.includes("[Subagent "),
    );
    assert.equal(humanTranscriptWake.length, 0, "subagent wake notices must not appear as human user transcript entries");
  } finally {
    server.close();
    removeDir(root);
  }
});

test("review regressions: failed/cancelled status prints unread child messages, live send does not rewind, and maxSteps preserves unread", async () => {
  const root = tempDir();
  let failedChildId;
  let maxStepSubId;
  let releaseMaxStepChild;
  let maxStepChildReadyResolve;
  const maxStepChildReady = new Promise((resolve) => {
    maxStepChildReadyResolve = resolve;
  });
  let rewindChildId;
  let releaseRewindChild;
  let rewindChildReadyResolve;
  const rewindChildReady = new Promise((resolve) => {
    rewindChildReadyResolve = resolve;
  });
  let rewindChildAbortedCount = 0;
  let statusOutputForFailed = "";

  const server = http.createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    const messages = body.messages ?? [];
    const nonSystem = messages.filter((m) => m.role !== "system");
    const last = nonSystem[nonSystem.length - 1];
    const firstUser = messages.find((m) => m.role === "user")?.content ?? "";

    // Child 1: sends an update, then fails on next step
    if (firstUser === "Update then fail") {
      if (last.role === "user") {
        sendSse(
          response,
          {
            tool_calls: [
              {
                index: 0,
                id: "c_upd_fail",
                type: "function",
                function: {
                  name: "message_parent",
                  arguments: JSON.stringify({ message: "Partial finding before crash", wait_for_reply: false }),
                },
              },
            ],
          },
          "tool_calls",
        );
        return;
      }
      response.writeHead(500, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "child crashed" } }));
      return;
    }

    // Child 2: finishes while parent is waiting at maxSteps
    if (firstUser === "Finish at maxSteps") {
      const gate = new Promise((resolve) => {
        releaseMaxStepChild = resolve;
      });
      maxStepChildReadyResolve();
      await gate;
      sendSse(response, { content: "MAX_STEP_RESULT" }, "stop");
      return;
    }

    // Child 3: running child steered while steerRewindStep=true
    if (firstUser === "Slow child for no-rewind") {
      const userMsgs = messages.filter((m) => m.role === "user").map((m) => m.content);
      if (userMsgs.length === 1) {
        request.on("close", () => {
          if (!response.writableEnded) rewindChildAbortedCount += 1;
        });
        const gate = new Promise((resolve) => {
          releaseRewindChild = resolve;
        });
        rewindChildReadyResolve();
        await gate;
        sendSse(response, { content: "STEP1_UNINTERRUPTED" }, "stop");
        return;
      }
      sendSse(response, { content: `STEP2_SAW_${userMsgs[1]}` }, "stop");
      return;
    }

    // Parent 1: launch failing child (detached so unread messages remain for status inspection)
    if (last.role === "user" && last.content === "Launch crashing child") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "p_crash_bg",
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({
                  description: "Crashing child",
                  prompt: "Update then fail",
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
    if (last.role === "tool" && last.tool_call_id === "p_crash_bg") {
      failedChildId = /subagent_id:\s*(\S+)/.exec(last.content)?.[1];
      sendSse(response, { content: "Started crashing child." }, "stop");
      return;
    }
    if (last.role === "user" && last.content === "Inspect crashed child") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "p_status_failed",
              type: "function",
              function: {
                name: "subagent_status",
                arguments: JSON.stringify({ subagent_id: failedChildId }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "p_status_failed") {
      statusOutputForFailed = last.content;
      sendSse(response, { content: "Inspected crashed child." }, "stop");
      return;
    }

    // Parent 2 (maxSteps=2): step 1 launches bg child, step 2 replies while child finishes
    if (last.role === "user" && last.content === "Test maxSteps unread") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "p_ms_bg",
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({
                  description: "MaxSteps child",
                  prompt: "Finish at maxSteps",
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
    if (last.role === "tool" && last.tool_call_id === "p_ms_bg") {
      maxStepSubId = /subagent_id:\s*(\S+)/.exec(last.content)?.[1];
      await maxStepChildReady;
      setTimeout(() => releaseMaxStepChild?.(), 25);
      sendSse(response, { content: "At step 2 limit." }, "stop");
      return;
    }

    // Parent 3: launch slow child and steer it while steerRewindStep=true
    if (last.role === "user" && last.content === "Test live send no rewind") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "p_nr_bg",
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({
                  description: "No-rewind child",
                  prompt: "Slow child for no-rewind",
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
    if (last.role === "tool" && last.tool_call_id === "p_nr_bg") {
      rewindChildId = /subagent_id:\s*(\S+)/.exec(last.content)?.[1];
      await rewindChildReady;
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "p_nr_send",
              type: "function",
              function: {
                name: "subagent_send",
                arguments: JSON.stringify({ subagent_id: rewindChildId, prompt: "KEEP_GOING" }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "p_nr_send") {
      assert.match(last.content, /Delivered live message to running subagent/i);
      setTimeout(() => releaseRewindChild?.(), 25);
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "p_nr_wait",
              type: "function",
              function: {
                name: "subagent_wait",
                arguments: JSON.stringify({ subagent_id: rewindChildId, timeout_ms: 5000 }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "p_nr_wait") {
      assert.match(last.content, /STEP2_SAW_KEEP_GOING/);
      sendSse(response, { content: "No rewind confirmed." }, "stop");
      return;
    }

    sendSse(response, { content: "ok" }, "stop");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const store = new SessionStore(root, { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(server.address().port, root, { steerRewindStep: true }), store);
    const session = await core.newSession(root);
    const { host } = makeHost();

    // 1. Failed child's unread messages appear in formatted status output
    assert.equal(await core.prompt(session, { text: "Launch crashing child" }, host, new AbortController().signal), "end_turn");
    session.lastActiveHost = undefined;
    const failedEntry = session.subagents?.get(failedChildId);
    assert.ok(failedEntry);
    if (failedEntry.runPromise !== undefined) await failedEntry.runPromise;
    assert.equal(failedEntry.status, "failed");
    // Re-seed an unread child message to verify failed snapshot renders it
    failedEntry.unreadChildMessages = [
      { id: "smsg_test", from: "subagent", text: "Partial finding before crash", at: new Date().toISOString() },
    ];
    assert.equal(await core.prompt(session, { text: "Inspect crashed child" }, host, new AbortController().signal), "end_turn");
    assert.match(statusOutputForFailed, /Partial finding before crash/);

    // Also verify cancelled snapshot renders unread child messages
    failedEntry.status = "cancelled";
    failedEntry.unreadChildMessages = [
      { id: "smsg_cancel_test", from: "subagent", text: "Finding before cancel", at: new Date().toISOString() },
    ];
    assert.equal(await core.prompt(session, { text: "Inspect crashed child" }, host, new AbortController().signal), "end_turn");
    assert.match(statusOutputForFailed, /Finding before cancel/);

    // 2. At maxSteps=2 with waitForTurnWork, unconsumed completion remains unread=true
    const core2 = new HarnessCore(makeConfig(server.address().port, root, { maxSteps: 2 }), store);
    const session2 = await core2.newSession(root);
    session2.waitForTurnWork = true;
    assert.equal(await core2.prompt(session2, { text: "Test maxSteps unread" }, host, new AbortController().signal), "end_turn");
    const maxStepEntry = session2.subagents?.get(maxStepSubId);
    assert.ok(maxStepEntry);
    assert.equal(maxStepEntry.status, "completed");
    assert.equal(maxStepEntry.unread, true, "completion discarded at maxSteps must remain unread");

    // 3. Live subagent_send against a running child with steerRewindStep=true does not abort/rewind its in-flight request
    assert.equal(await core.prompt(session, { text: "Test live send no rewind" }, host, new AbortController().signal), "end_turn");
    assert.equal(rewindChildAbortedCount, 0, "live subagent_send must not rewind/abort the child's in-flight model step");
  } finally {
    server.close();
    removeDir(root);
  }
});

test("subagent_wait supports timeout_ms: 0 (unlimited until done) and rejects 1..999", async () => {
  const root = tempDir();
  let subId;
  let waitOutput = "";
  let invalidTimeoutOutput = "";

  const server = http.createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    const messages = body.messages ?? [];
    const nonSystem = messages.filter((m) => m.role !== "system");
    const last = nonSystem[nonSystem.length - 1];
    const firstUser = messages.find((m) => m.role === "user")?.content ?? "";

    if (firstUser === "Longer than shellTimeoutMs") {
      await new Promise((resolve) => setTimeout(resolve, 1200));
      sendSse(response, { content: "FINISHED_AFTER_SHELL_TIMEOUT" }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "Wait unlimited") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "p_unlim_bg",
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({
                  description: "Unlimited wait worker",
                  prompt: "Longer than shellTimeoutMs",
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
    if (last.role === "tool" && last.tool_call_id === "p_unlim_bg") {
      subId = /subagent_id:\s*(\S+)/.exec(last.content)?.[1];
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "p_unlim_bad",
              type: "function",
              function: {
                name: "subagent_wait",
                arguments: JSON.stringify({ subagent_id: subId, timeout_ms: 500 }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "p_unlim_bad") {
      invalidTimeoutOutput = last.content;
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "p_unlim_wait",
              type: "function",
              function: {
                name: "subagent_wait",
                arguments: JSON.stringify({ subagent_id: subId, timeout_ms: 0 }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "p_unlim_wait") {
      waitOutput = last.content;
      sendSse(response, { content: "Unlimited wait succeeded." }, "stop");
      return;
    }

    sendSse(response, { content: "unexpected" }, "stop");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const store = new SessionStore(root, { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(server.address().port, root, { shellTimeoutMs: 1000 }), store);
    const session = await core.newSession(root);
    const { host } = makeHost();

    assert.equal(await core.prompt(session, { text: "Wait unlimited" }, host, new AbortController().signal), "end_turn");
    assert.match(invalidTimeoutOutput, /0 \(unlimited\) or at least 1000/i);
    assert.match(waitOutput, /Status: completed/);
    assert.match(waitOutput, /FINISHED_AFTER_SHELL_TIMEOUT/);
  } finally {
    server.close();
    removeDir(root);
  }
});

test("subagent_send and subagent_wait on the same subagent in one step serialize instead of returning stale output", async () => {
  const root = tempDir();
  let subId;
  let waitAfterSendOutput = "";
  let childTurnCount = 0;

  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    const messages = body.messages ?? [];
    const last = messages.at(-1);
    const firstUser = messages.find((m) => m.role === "user")?.content ?? "";

    if (firstUser === "First task") {
      childTurnCount += 1;
      if (childTurnCount === 1) {
        sendSse(response, { content: "FIRST_RESULT_1" }, "stop");
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 60));
      sendSse(response, { content: "FOLLOWUP_RESULT_2" }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "Run sequential follow-up") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "p_start_sub",
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({ description: "Worker", prompt: "First task" }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "p_start_sub") {
      subId = /subagent_id:\s*(\S+)/.exec(last.content)?.[1];
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "p_wait_1",
              type: "function",
              function: {
                name: "subagent_wait",
                arguments: JSON.stringify({ subagent_id: subId, timeout_ms: 5000 }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "p_wait_1") {
      // Emit subagent_send + subagent_wait for the SAME subagent in one tool batch.
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "p_send_2",
              type: "function",
              function: {
                name: "subagent_send",
                arguments: JSON.stringify({ subagent_id: subId, prompt: "Second task" }),
              },
            },
            {
              index: 1,
              id: "p_wait_2",
              type: "function",
              function: {
                name: "subagent_wait",
                arguments: JSON.stringify({ subagent_id: subId, timeout_ms: 5000 }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "p_wait_2") {
      waitAfterSendOutput = last.content;
      sendSse(response, { content: "Got follow-up result." }, "stop");
      return;
    }

    sendSse(response, { content: "unexpected" }, "stop");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const store = new SessionStore(root, { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(server.address().port, root), store);
    const session = await core.newSession(root);
    const { host } = makeHost();

    assert.equal(await core.prompt(session, { text: "Run sequential follow-up" }, host, new AbortController().signal), "end_turn");
    assert.equal(childTurnCount, 2);
    assert.match(waitAfterSendOutput, /FOLLOWUP_RESULT_2/);
    assert.doesNotMatch(waitAfterSendOutput, /FIRST_RESULT_1/);
  } finally {
    server.close();
    removeDir(root);
  }
});

test("subagent_wait with timeout_ms 0 and subagent_cancel on the same subagent in one step do not deadlock", async () => {
  const root = tempDir();
  let subId;
  let cancelOutput = "";

  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    const messages = body.messages ?? [];
    const last = messages.at(-1);
    const firstUser = messages.find((m) => m.role === "user")?.content ?? "";

    if (firstUser === "Hold forever") {
      // Stay open until aborted.
      await new Promise((resolve) => {
        request.on("close", resolve);
        setTimeout(resolve, 5000);
      });
      if (!response.writableEnded) sendSse(response, { content: "late" }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "Wait and cancel") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "p_wc_start",
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({ description: "Slow worker", prompt: "Hold forever" }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "p_wc_start") {
      subId = /subagent_id:\s*(\S+)/.exec(last.content)?.[1];
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "p_wc_wait",
              type: "function",
              function: {
                name: "subagent_wait",
                arguments: JSON.stringify({ subagent_id: subId, timeout_ms: 0 }),
              },
            },
            {
              index: 1,
              id: "p_wc_cancel",
              type: "function",
              function: {
                name: "subagent_cancel",
                arguments: JSON.stringify({ subagent_id: subId }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "p_wc_cancel") {
      cancelOutput = last.content;
      sendSse(response, { content: "Cancelled cleanly." }, "stop");
      return;
    }

    sendSse(response, { content: "unexpected" }, "stop");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const store = new SessionStore(root, { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(server.address().port, root), store);
    const session = await core.newSession(root);
    const { host } = makeHost();

    assert.equal(await core.prompt(session, { text: "Wait and cancel" }, host, new AbortController().signal), "end_turn");
    assert.match(cancelOutput, /Cancelled subagent/i);
  } finally {
    server.close();
    removeDir(root);
  }
});

test("steerSession with rejectAtMaxSteps rejects on the final step so subagent wake-ups start a fresh turn", async () => {
  const root = tempDir();
  let releaseFirst;
  const firstStarted = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let finishFirst;
  const waitFirst = new Promise((resolve) => {
    finishFirst = resolve;
  });

  const server = http.createServer(async (request, response) => {
    for await (const _chunk of request) {
      // drain body
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(
      `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "Last step" }, finish_reason: null }] })}\n\n`,
    );
    releaseFirst();
    await waitFirst;
    response.write(
      `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    );
    response.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const store = new SessionStore(root, { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(server.address().port, root, { maxSteps: 1 }), store);
    const session = await core.newSession(root);
    const { host } = makeHost();

    const turn = core.prompt(session, { text: "Single step" }, host, new AbortController().signal);
    await firstStarted;
    const rejected = core.steerSession(
      session,
      { text: "Subagent question", origin: "tool" },
      { force: true, noRewind: true, rejectAtMaxSteps: true },
    );
    assert.equal(rejected.accepted, false);
    assert.equal(rejected.reason, "not_active");
    finishFirst();
    assert.equal(await turn, "end_turn");
  } finally {
    server.close();
    removeDir(root);
  }
});
