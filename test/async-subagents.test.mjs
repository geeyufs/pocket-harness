import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { HarnessCore } from "../dist/agent.js";
import { formatPostCompactionLiveState } from "../dist/context.js";
import { SessionStore } from "../dist/sessionStore.js";

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-async-subagents-"));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function makeConfig(port, dataDir) {
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: "test",
    model: "test-model",
    apiStyle: "chat",
    autoCompact: false,
    precomputeCompaction: false,
    requestRetries: 0,
    maxSteps: 8,
    requestTimeoutMs: 5000,
    shellTimeoutMs: 5000,
    dataDir,
    debug: false,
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

test("background subagent continues across turns, supports status/wait/list, and accepts follow-ups", async () => {
  const root = tempDir();
  let releaseWorker;
  let workerStartedResolve;
  const workerStarted = new Promise((resolve) => {
    workerStartedResolve = resolve;
  });
  let capturedChildTools = [];
  let savedSubagentId;

  const server = http.createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    const messages = body.messages ?? [];
    const nonSystem = messages.filter((m) => m.role !== "system");
    const last = nonSystem[nonSystem.length - 1];
    const firstUser = messages.find((m) => m.role === "user")?.content ?? "";

    // Child subagent requests
    if (firstUser === "Slow background task") {
      capturedChildTools = (body.tools ?? []).map((t) => t.function?.name);
      const userMessages = messages.filter((m) => m.role === "user").map((m) => m.content);
      if (userMessages.length === 1) {
        workerStartedResolve();
        await new Promise((resolve) => {
          releaseWorker = resolve;
        });
        sendSse(response, { content: "Worker initial answer: 42" }, "stop");
        return;
      }
      // Steered or follow-up turn sees prior conversation!
      const sawInitial = messages.some(
        (m) => m.role === "assistant" && typeof m.content === "string" && m.content.includes("42"),
      );
      const latestUser = userMessages[userMessages.length - 1];
      sendSse(
        response,
        {
          content: sawInitial
            ? userMessages.length === 2
              ? `Worker initial answer: 42 (steered: ${latestUser})`
              : `Follow-up saw 42 and got: ${latestUser}`
            : "Missing history!",
        },
        "stop",
      );
      return;
    }

    // Parent Turn 1: launch background subagent and immediately finish turn
    if (last.role === "user" && last.content === "Start worker") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_start",
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({
                  description: "Background worker",
                  prompt: "Slow background task",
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
    if (last.role === "tool" && last.tool_call_id === "call_start") {
      const match = /Started subagent (\S+)/.exec(last.content);
      savedSubagentId = match?.[1];
      sendSse(response, { content: `Started ${savedSubagentId}` }, "stop");
      return;
    }

    // Parent Turn 2: check status (while still running), try invalid send while running, then wait
    if (last.role === "user" && last.content === "Check and wait") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_status",
              type: "function",
              function: {
                name: "subagent_status",
                arguments: JSON.stringify({ subagent_id: savedSubagentId }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_status") {
      assert.match(last.content, /Status: running/);
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_send_busy",
              type: "function",
              function: {
                name: "subagent_send",
                arguments: JSON.stringify({
                  subagent_id: savedSubagentId,
                  prompt: "Too early",
                }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_send_busy") {
      assert.match(last.content, /Delivered live message to running subagent/i);
      // Release the background worker right as we start waiting
      setTimeout(() => releaseWorker?.(), 20);
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_wait",
              type: "function",
              function: {
                name: "subagent_wait",
                arguments: JSON.stringify({ subagent_id: savedSubagentId, timeout_ms: 5000 }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_wait") {
      assert.match(last.content, /Status: completed/);
      assert.match(last.content, /Worker initial answer: 42 \(steered: Too early\)/);
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_list",
              type: "function",
              function: { name: "subagent_list", arguments: "{}" },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_list") {
      assert.match(last.content, new RegExp(`${savedSubagentId} \\[completed\\] turns=1 Background worker`));
      sendSse(response, { content: "Worker finished cleanly" }, "stop");
      return;
    }

    // Parent Turn 3 (after reload!): send follow-up to the saved subagent
    if (last.role === "user" && last.content === "Send follow-up after reload") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_followup",
              type: "function",
              function: {
                name: "subagent_send",
                arguments: JSON.stringify({
                  subagent_id: savedSubagentId,
                  prompt: "Double check 42",
                }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_followup") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_followup_wait",
              type: "function",
              function: {
                name: "subagent_wait",
                arguments: JSON.stringify({ subagent_id: savedSubagentId, timeout_ms: 5000 }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_followup_wait") {
      assert.match(last.content, /Follow-up saw 42 and got: Double check 42/);
      sendSse(response, { content: "Follow-up complete" }, "stop");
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
    assert.equal(await core.prompt(session, { text: "Start worker" }, host, new AbortController().signal), "end_turn");
    await workerStarted;
    assert.ok(savedSubagentId, "background subagent id should be returned");
    assert.equal(session.activeSubagents?.size, 1, "subagent should still be running after Turn 1 finishes");

    // Verify child subagent has no subagent_* tools
    for (const forbidden of [
      "subagent",
      "subagent_status",
      "subagent_wait",
      "subagent_send",
      "subagent_cancel",
      "subagent_list",
    ]) {
      assert.equal(capturedChildTools.includes(forbidden), false, `child must not have ${forbidden}`);
    }

    // Turn 2 checks status, rejects busy follow-up, waits for completion, and lists
    assert.equal(await core.prompt(session, { text: "Check and wait" }, host, new AbortController().signal), "end_turn");
    assert.equal(session.activeSubagents?.size ?? 0, 0);

    // Reload parent session fresh from disk and send a follow-up to the saved subagent
    const reloaded = await core.loadSessionAsync(session.id);
    assert.equal(
      await core.prompt(reloaded, { text: "Send follow-up after reload" }, host, new AbortController().signal),
      "end_turn",
    );
  } finally {
    releaseWorker?.();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
  }
});

test("subagent_cancel stops only the target subagent, wait abort does not kill it, and cross-session access is denied", async () => {
  const root = tempDir();
  const childSignals = new Map();
  let startedCount = 0;
  let allStartedResolve;
  const allStarted = new Promise((resolve) => {
    allStartedResolve = resolve;
  });
  let subA;
  let subB;

  const server = http.createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    const messages = body.messages ?? [];
    const nonSystem = messages.filter((m) => m.role !== "system");
    const last = nonSystem[nonSystem.length - 1];
    const firstUser = messages.find((m) => m.role === "user")?.content ?? "";

    if (firstUser === "Long task A" || firstUser === "Long task B") {
      startedCount += 1;
      if (startedCount === 2) allStartedResolve();
      await new Promise((resolve) => {
        const entry = { resolve, aborted: false };
        childSignals.set(firstUser, entry);
        request.on("close", () => {
          entry.aborted = true;
          resolve();
        });
      });
      if (!response.writableEnded) {
        sendSse(response, { content: `${firstUser} done` }, "stop");
      }
      return;
    }

    if (last.role === "user" && last.content === "Launch two") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_a",
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({ description: "Worker A", prompt: "Long task A", background: true }),
              },
            },
            {
              index: 1,
              id: "call_b",
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({ description: "Worker B", prompt: "Long task B", background: true }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && (last.tool_call_id === "call_a" || last.tool_call_id === "call_b")) {
      for (const msg of messages) {
        if (msg.role === "tool" && msg.tool_call_id === "call_a") {
          subA = /Started subagent (\S+)/.exec(msg.content)?.[1];
        }
        if (msg.role === "tool" && msg.tool_call_id === "call_b") {
          subB = /Started subagent (\S+)/.exec(msg.content)?.[1];
        }
      }
      sendSse(response, { content: "Launched both" }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "Wait on B") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_wait_b",
              type: "function",
              function: {
                name: "subagent_wait",
                arguments: JSON.stringify({ subagent_id: subB, timeout_ms: 5000 }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }

    if (last.role === "user" && last.content === "Cancel A only") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_cancel_a",
              type: "function",
              function: {
                name: "subagent_cancel",
                arguments: JSON.stringify({ subagent_id: subA }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_cancel_a") {
      assert.match(last.content, new RegExp(`Cancelled subagent ${subA}`));
      sendSse(response, { content: "Cancelled A" }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "Try foreign subagent") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_foreign",
              type: "function",
              function: {
                name: "subagent_status",
                arguments: JSON.stringify({ subagent_id: subB }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_foreign") {
      assert.match(last.content, /Unknown subagent/);
      sendSse(response, { content: "Denied" }, "stop");
      return;
    }

    sendSse(response, { content: "ok" }, "stop");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const store = new SessionStore(root, { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(server.address().port, root), store);
    const parent1 = await core.newSession(root);
    const parent2 = await core.newSession(root);
    const { host } = makeHost();

    assert.equal(await core.prompt(parent1, { text: "Launch two" }, host, new AbortController().signal), "end_turn");
    await allStarted;
    assert.ok(subA && subB);
    assert.equal(parent1.activeSubagents?.size, 2);

    // Aborting a subagent_wait turn does NOT kill Worker B
    const waitAbort = new AbortController();
    setTimeout(() => waitAbort.abort(), 50);
    assert.equal(await core.prompt(parent1, { text: "Wait on B" }, host, waitAbort.signal), "cancelled");
    assert.equal(parent1.subagents?.get(subB)?.status, "running", "aborting wait must not cancel background subagent");

    // Cancelling A stops only A; B keeps running
    assert.equal(await core.prompt(parent1, { text: "Cancel A only" }, host, new AbortController().signal), "end_turn");
    assert.equal(parent1.subagents?.get(subA)?.status, "cancelled");
    assert.equal(parent1.subagents?.get(subB)?.status, "running");

    // Another parent session cannot access parent1's subagents
    assert.equal(
      await core.prompt(parent2, { text: "Try foreign subagent" }, host, new AbortController().signal),
      "end_turn",
    );

    // cancelBackgroundWork cancels remaining running subagent B
    core.cancelBackgroundWork(parent1);
    assert.equal(parent1.subagents?.get(subB)?.status, "cancelled");
    assert.equal(parent1.activeSubagents?.size ?? 0, 0);
  } finally {
    for (const entry of childSignals.values()) entry.resolve();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
  }
});

test("post-compaction live state includes running, unread with preview, and caps older read subagents", async () => {
  const block = formatPostCompactionLiveState("Previous summary.", {
    subagents: [
      { id: "ph_sub1", title: "Audit auth", status: "running", turns: 1 },
      {
        id: "ph_sub2",
        title: "Write docs",
        status: "completed",
        turns: 2,
        unread: true,
        resultPreview: "Updated README sections",
        finishedAt: "2026-01-01T00:00:00Z",
      },
      ...Array.from({ length: 7 }, (_, i) => ({
        id: `ph_old_${i}`,
        title: `Old worker ${i}`,
        status: "completed",
        turns: 1,
        unread: false,
        finishedAt: `2026-01-01T00:00:0${i}Z`,
      })),
    ],
  });
  assert.ok(block);
  assert.match(block, /Subagents \(showing 7 of 9, 2 older finished omitted\):/);
  assert.match(block, /ph_sub1 \[running, turns=1\]: Audit auth/);
  assert.match(block, /ph_sub2 \[completed, unread, turns=2\]: Write docs — Updated README sections/);
  assert.doesNotMatch(block, /ph_old_0/);
  assert.match(block, /ph_old_6/);
});

test("unread background completion notice appears on next turn and clears after reading; status reports live progress and wait timeout", async () => {
  const root = tempDir();
  let toolStartedResolve;
  const toolStarted = new Promise((resolve) => {
    toolStartedResolve = resolve;
  });
  let releaseTool;
  let subId;
  let sawUnreadNotice = false;
  let sawNoticeAfterRead = false;
  let releaseCancelTool;
  let stickyToolStartedResolve;
  const stickyToolStarted = new Promise((resolve) => {
    stickyToolStartedResolve = resolve;
  });

  const server = http.createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    const messages = body.messages ?? [];
    const nonSystem = messages.filter((m) => m.role !== "system");
    const last = nonSystem[nonSystem.length - 1];
    const firstUser = messages.find((m) => m.role === "user")?.content ?? "";

    if (firstUser === "Progress tool task") {
      if (!messages.some((m) => m.role === "tool")) {
        sendSse(
          response,
          {
            tool_calls: [
              {
                index: 0,
                id: "prog_tool_1",
                type: "function",
                function: { name: "progress_probe", arguments: "{}" },
              },
            ],
          },
          "tool_calls",
        );
        return;
      }
      sendSse(response, { content: "Progress complete: found 3 files" }, "stop");
      return;
    }

    if (firstUser === "Sticky cancel task") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "sticky_1",
              type: "function",
              function: { name: "sticky_tool", arguments: "{}" },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }

    if (last.role === "user" && last.content === "Start progress worker") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_start_prog",
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({
                  description: "Progress worker",
                  prompt: "Progress tool task",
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
    if (last.role === "tool" && last.tool_call_id === "call_start_prog") {
      subId = /subagent_id: (\S+)/.exec(last.content)?.[1];
      sendSse(response, { content: "Started progress worker" }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "Check progress and wait timeout") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_wait_timeout",
              type: "function",
              function: {
                name: "subagent_wait",
                arguments: JSON.stringify({ subagent_id: subId, timeout_ms: 1000 }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_wait_timeout") {
      assert.match(last.content, /subagent_id: /);
      assert.match(last.content, /Steps: 1/);
      assert.match(last.content, /Current activity: progress_probe/);
      assert.match(last.content, /Wait timed out after 1000 ms/);
      sendSse(response, { content: "Still running" }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "Next turn after background finish") {
      const sysTexts = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
      sawUnreadNotice = sysTexts.includes("Subagent updates") && sysTexts.includes(subId);
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_read_finished",
              type: "function",
              function: {
                name: "subagent_status",
                arguments: JSON.stringify({ subagent_id: subId }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_read_finished") {
      assert.match(last.content, /Progress complete: found 3 files/);
      sendSse(response, { content: "Read finished result" }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "Turn after reading") {
      const sysTexts = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
      sawNoticeAfterRead = sysTexts.includes("Subagent updates");
      sendSse(response, { content: "Clean" }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "Test cancel timeout") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_start_sticky",
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({
                  description: "Sticky worker",
                  prompt: "Sticky cancel task",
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
    if (last.role === "tool" && last.tool_call_id === "call_start_sticky") {
      await stickyToolStarted;
      const stickyId = /subagent_id: (\S+)/.exec(last.content)?.[1];
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_cancel_timeout",
              type: "function",
              function: {
                name: "subagent_cancel",
                arguments: JSON.stringify({ subagent_id: stickyId, timeout_ms: 500 }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_cancel_timeout") {
      assert.match(last.content, /still unwinding after 500 ms/i);
      sendSse(response, { content: "Cancel timed out cleanly" }, "stop");
      return;
    }

    sendSse(response, { content: "ok" }, "stop");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const store = new SessionStore(root, { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(server.address().port, root), store);
    const session = await core.newSession(root);
    session.mcpTools = [
      {
        modelName: "progress_probe",
        mcpName: "progress_probe",
        serverName: "mock",
        title: "progress_probe",
        kind: "read",
        readOnly: true,
        definition: {
          type: "function",
          function: { name: "progress_probe", description: "Blocks until released", parameters: { type: "object" } },
        },
        call: async () => {
          toolStartedResolve();
          await new Promise((resolve) => {
            releaseTool = resolve;
          });
          return { text: "probe done", isError: false };
        },
      },
      {
        modelName: "sticky_tool",
        mcpName: "sticky_tool",
        serverName: "mock",
        title: "sticky_tool",
        kind: "read",
        readOnly: true,
        definition: {
          type: "function",
          function: { name: "sticky_tool", description: "Ignores abort until released", parameters: { type: "object" } },
        },
        call: async () => {
          stickyToolStartedResolve();
          await new Promise((resolve) => {
            releaseCancelTool = resolve;
          });
          return { text: "finally done", isError: false };
        },
      },
    ];
    const { host } = makeHost();

    assert.equal(await core.prompt(session, { text: "Start progress worker" }, host, new AbortController().signal), "end_turn");
    await toolStarted;
    assert.ok(subId);

    // Wait times out with live progress details
    assert.equal(await core.prompt(session, { text: "Check progress and wait timeout" }, host, new AbortController().signal), "end_turn");

    // Let background subagent finish between turns while detached (no active host to auto-wake)
    session.lastActiveHost = undefined;
    releaseTool?.();
    await session.subagents?.get(subId)?.runPromise;
    assert.equal(session.subagents?.get(subId)?.unread, true);

    // Next turn sees unread completion notice, reads it, and clears unread flag
    assert.equal(await core.prompt(session, { text: "Next turn after background finish" }, host, new AbortController().signal), "end_turn");
    assert.equal(sawUnreadNotice, true, "next turn must receive unread background completion notice");
    assert.equal(session.subagents?.get(subId)?.unread, false);

    // Subsequent turn no longer sees the notice
    assert.equal(await core.prompt(session, { text: "Turn after reading" }, host, new AbortController().signal), "end_turn");
    assert.equal(sawNoticeAfterRead, false, "unread notice must clear after reading");

    // subagent_cancel timeout returns early instead of hanging forever
    assert.equal(await core.prompt(session, { text: "Test cancel timeout" }, host, new AbortController().signal), "end_turn");
    releaseCancelTool?.();
    await Promise.allSettled([...session.subagents.values()].map((child) => child.runPromise));
  } finally {
    releaseTool?.();
    releaseCancelTool?.();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
  }
});

test("post-compaction live state prioritizes unread completions even with 20 running subagents", async () => {
  const running20 = Array.from({ length: 20 }, (_, i) => ({
    id: `ph_run_${i}`,
    title: `Running worker ${i}`,
    status: "running",
    turns: 1,
  }));
  const block = formatPostCompactionLiveState("Previous summary.", {
    subagents: [
      ...running20,
      {
        id: "ph_unread_1",
        title: "Finished audit",
        status: "completed",
        turns: 1,
        unread: true,
        resultPreview: "Found critical bug",
        finishedAt: "2026-01-01T00:00:01Z",
      },
    ],
  });
  assert.ok(block);
  assert.match(block, /ph_unread_1 \[completed, unread, turns=1\]: Finished audit — Found critical bug/);
  assert.match(block, /1 running omitted/);
});

test("subagent follow-up loses outside-root access when parent disables fullAccess, and undo blocks running subagents and prunes undone ones", async () => {
  const root = tempDir();
  const outsideDir = tempDir();
  const outsideFile = path.join(outsideDir, "secret.txt");
  fs.writeFileSync(outsideFile, "outside secret", "utf8");
  let subId;
  let bgId;
  let releaseBg;
  let bgStartedResolve;
  const bgStarted = new Promise((resolve) => {
    bgStartedResolve = resolve;
  });

  const server = http.createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    const messages = body.messages ?? [];
    const nonSystem = messages.filter((m) => m.role !== "system");
    const last = nonSystem[nonSystem.length - 1];
    const firstUser = messages.find((m) => m.role === "user")?.content ?? "";

    if (firstUser === "Privileged child") {
      const userMessages = messages.filter((m) => m.role === "user").map((m) => m.content);
      if (userMessages.length === 1) {
        sendSse(response, { content: "Initial privileged run" }, "stop");
        return;
      }
      if (!messages.some((m) => m.role === "tool")) {
        sendSse(
          response,
          {
            tool_calls: [
              {
                index: 0,
                id: "read_outside_1",
                type: "function",
                function: { name: "read_file", arguments: JSON.stringify({ path: outsideFile }) },
              },
            ],
          },
          "tool_calls",
        );
        return;
      }
      const toolOut = messages.find((m) => m.role === "tool")?.content ?? "";
      sendSse(response, { content: `Read result: ${toolOut}` }, "stop");
      return;
    }

    if (firstUser === "Undoable bg task") {
      bgStartedResolve();
      await new Promise((resolve) => {
        releaseBg = resolve;
      });
      sendSse(response, { content: "Undoable bg done" }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "Run privileged child") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_priv",
              type: "function",
              function: { name: "subagent", arguments: JSON.stringify({ description: "Priv", prompt: "Privileged child" }) },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_priv") {
      subId = /subagent_id:\s*(\S+)/.exec(last.content)?.[1];
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_priv_wait",
              type: "function",
              function: { name: "subagent_wait", arguments: JSON.stringify({ subagent_id: subId, timeout_ms: 5000 }) },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_priv_wait") {
      sendSse(response, { content: "Done priv" }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "Follow-up after revoking fullAccess") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_priv_followup",
              type: "function",
              function: {
                name: "subagent_send",
                arguments: JSON.stringify({ subagent_id: subId, prompt: "Try reading outside file" }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_priv_followup") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_priv_followup_wait",
              type: "function",
              function: { name: "subagent_wait", arguments: JSON.stringify({ subagent_id: subId, timeout_ms: 5000 }) },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_priv_followup_wait") {
      assert.doesNotMatch(last.content, /outside secret/);
      assert.match(last.content, /outside the workspace roots/i);
      sendSse(response, { content: "Blocked outside access" }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "Start undoable bg") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_undo_bg",
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({ description: "Undoable", prompt: "Undoable bg task", background: true }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_undo_bg") {
      bgId = /subagent_id: (\S+)/.exec(last.content)?.[1];
      sendSse(response, { content: "Started undoable" }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "Check reloaded after undo") {
      const sysTexts = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
      assert.equal(sysTexts.includes(bgId), false, "undone subagent must not reappear in unread notices after reload");
      sendSse(
        response,
        {
          tool_calls: [
            { index: 0, id: "call_list_after_undo_reload", type: "function", function: { name: "subagent_list", arguments: "{}" } },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_list_after_undo_reload") {
      assert.equal(last.content.includes(bgId), false, "undone subagent must not reappear in subagent_list after reload");
      sendSse(response, { content: "Reloaded list clean" }, "stop");
      return;
    }

    sendSse(response, { content: "ok" }, "stop");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const store = new SessionStore(root, { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(server.address().port, root), store);
    const session = await core.newSession(root, [], undefined, { fullAccess: true });
    const { host } = makeHost();

    assert.equal(await core.prompt(session, { text: "Run privileged child" }, host, new AbortController().signal), "end_turn");
    assert.ok(subId);
    assert.equal(session.subagents?.get(subId)?.session.workspace.allowOutsideRoots, true);

    // Revoke full access on parent and verify follow-up child cannot read outside workspace
    core.setSessionFullAccess(session, false);
    assert.equal(session.subagents?.get(subId)?.session.workspace.allowOutsideRoots, false);
    assert.equal(
      await core.prompt(session, { text: "Follow-up after revoking fullAccess" }, host, new AbortController().signal),
      "end_turn",
    );

    // Start background subagent and verify undo is blocked while running
    assert.equal(await core.prompt(session, { text: "Start undoable bg" }, host, new AbortController().signal), "end_turn");
    await bgStarted;
    assert.ok(bgId);
    assert.match(await core.undoSession(session), /Cannot undo while background jobs or subagents are running/);

    // Once background subagent finishes (while detached so no auto-wake adds an extra turn),
    // undo hides it both in memory and across reload without breaking redo
    session.lastActiveHost = undefined;
    releaseBg?.();
    await session.subagents?.get(bgId)?.runPromise;
    assert.equal(await core.undoSession(session), "Undid the previous turn.");
    assert.equal(session.undoneSubagentIds?.has(bgId), true);
    const reloadedWhileUndone = await core.loadSessionAsync(session.id);
    assert.equal((await store.getSummaryAsync(bgId)).subagentState?.undone, true);
    assert.equal(
      await core.prompt(reloadedWhileUndone, { text: "Check reloaded after undo" }, host, new AbortController().signal),
      "end_turn",
    );

    // Redo restores the undone subagent and its unread result cleanly
    assert.equal(await core.redoSession(session), "Redid the undone turn.");
    assert.equal(session.undoneSubagentIds?.has(bgId) ?? false, false);
    assert.equal((await store.getSummaryAsync(bgId)).subagentState?.undone, undefined);
    assert.equal(session.subagents?.get(bgId)?.unread, true);
    assert.equal((await store.listAsync()).some((entry) => entry.id === bgId), true);

    // Simulate archive eviction removing ALL references to the older subagent (subId) from messages & archivedMessages,
    // then undo bgId and send a new prompt: ONLY bgId is deleted, and subId survives!
    session.messages = session.messages.filter((m) => !(m.role === "tool" && typeof m.content === "string" && m.content.includes(subId)));
    session.archivedMessages = [];
    assert.equal(await core.undoSession(session), "Undid the previous turn.");
    assert.equal(await core.prompt(session, { text: "Fresh turn discarding redo" }, host, new AbortController().signal), "end_turn");
    assert.equal(session.subagents?.has(bgId), false, "discarded undone subagent should be deleted on new turn");
    assert.equal((await store.listAsync()).some((entry) => entry.id === bgId), false);
    assert.equal(session.subagents?.has(subId), true, "older subagent with evicted archive reference must survive");
    assert.equal((await store.listAsync()).some((entry) => entry.id === subId), true);
  } finally {
    releaseBg?.();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
    removeDir(outsideDir);
  }
});

test("follow-up does not leak prior turn output, parent abort during cancel is not swallowed, and unread notice is capped", async () => {
  const root = tempDir();
  let releaseTurn2;
  let turn2StartedResolve;
  const turn2Started = new Promise((resolve) => {
    turn2StartedResolve = resolve;
  });
  let releaseSticky;
  let stickyStartedResolve;
  const stickyStarted = new Promise((resolve) => {
    stickyStartedResolve = resolve;
  });
  let subId;
  let stickyId;
  let session;

  const server = http.createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    const messages = body.messages ?? [];
    const nonSystem = messages.filter((m) => m.role !== "system");
    const last = nonSystem[nonSystem.length - 1];
    const firstUser = messages.find((m) => m.role === "user")?.content ?? "";

    if (firstUser === "First turn answer") {
      const userMessages = messages.filter((m) => m.role === "user").map((m) => m.content);
      if (userMessages.length === 1) {
        sendSse(response, { content: "OLD_TURN_1_SECRET" }, "stop");
        return;
      }
      turn2StartedResolve();
      await new Promise((resolve) => {
        releaseTurn2 = resolve;
      });
      // Finish Turn 2 with empty text
      sendSse(response, { content: "" }, "stop");
      return;
    }

    if (firstUser === "Sticky cancel parent abort") {
      sendSse(
        response,
        {
          tool_calls: [
            { index: 0, id: "sticky_pa_1", type: "function", function: { name: "sticky_pa", arguments: "{}" } },
          ],
        },
        "tool_calls",
      );
      return;
    }

    if (last.role === "user" && last.content === "Run turn 1") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_t1",
              type: "function",
              function: { name: "subagent", arguments: JSON.stringify({ description: "Reuse", prompt: "First turn answer" }) },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_t1") {
      subId = /subagent_id:\s*(\S+)/.exec(last.content)?.[1];
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_t1_wait",
              type: "function",
              function: { name: "subagent_wait", arguments: JSON.stringify({ subagent_id: subId, timeout_ms: 5000 }) },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_t1_wait") {
      sendSse(response, { content: "Turn 1 done" }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "Start bg turn 2") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_t2_bg",
              type: "function",
              function: {
                name: "subagent_send",
                arguments: JSON.stringify({ subagent_id: subId, prompt: "Second turn silent", background: true }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_t2_bg") {
      sendSse(response, { content: "Turn 2 started" }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "Check running turn 2") {
      sendSse(
        response,
        {
          tool_calls: [
            { index: 0, id: "call_t2_status", type: "function", function: { name: "subagent_status", arguments: JSON.stringify({ subagent_id: subId }) } },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_t2_status") {
      assert.doesNotMatch(last.content, /OLD_TURN_1_SECRET/, "running follow-up must not leak previous turn output");
      sendSse(response, { content: "Clean while running" }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "Check finished turn 2") {
      sendSse(
        response,
        {
          tool_calls: [
            { index: 0, id: "call_t2_done", type: "function", function: { name: "subagent_status", arguments: JSON.stringify({ subagent_id: subId }) } },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_t2_done") {
      assert.doesNotMatch(last.content, /OLD_TURN_1_SECRET/, "empty follow-up must not leak previous turn output");
      assert.match(last.content, /\(subagent returned no final text\)/);
      sendSse(response, { content: "Clean after finish" }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "Start sticky") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_start_st",
              type: "function",
              function: { name: "subagent", arguments: JSON.stringify({ description: "Sticky", prompt: "Sticky cancel parent abort", background: true }) },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_start_st") {
      stickyId = /subagent_id: (\S+)/.exec(last.content)?.[1];
      sendSse(response, { content: "Sticky started" }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "Cancel sticky and abort parent") {
      sendSse(
        response,
        {
          tool_calls: [
            { index: 0, id: "call_cancel_st", type: "function", function: { name: "subagent_cancel", arguments: JSON.stringify({ subagent_id: stickyId, timeout_ms: 5000 }) } },
          ],
        },
        "tool_calls",
      );
      return;
    }

    if (last.role === "user" && last.content === "Check cancelling status") {
      sendSse(
        response,
        {
          tool_calls: [
            { index: 0, id: "call_st_status", type: "function", function: { name: "subagent_status", arguments: JSON.stringify({ subagent_id: stickyId }) } },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_st_status") {
      assert.match(last.content, /Status: cancelling/);
      sendSse(response, { content: "Saw cancelling" }, "stop");
      return;
    }

    sendSse(response, { content: "ok" }, "stop");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const store = new SessionStore(root, { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(server.address().port, root), store);
    session = await core.newSession(root);
    const parentAbort = new AbortController();
    session.mcpTools = [
      {
        modelName: "sticky_pa",
        mcpName: "sticky_pa",
        serverName: "mock",
        title: "sticky_pa",
        kind: "read",
        readOnly: true,
        definition: {
          type: "function",
          function: { name: "sticky_pa", description: "Blocks until released", parameters: { type: "object" } },
        },
        call: async (_args, signal) => {
          signal.addEventListener("abort", () => queueMicrotask(() => parentAbort.abort()), { once: true });
          stickyStartedResolve();
          await new Promise((resolve) => {
            releaseSticky = resolve;
          });
          return { text: "done", isError: false };
        },
      },
    ];
    const { host } = makeHost();

    assert.equal(await core.prompt(session, { text: "Run turn 1" }, host, new AbortController().signal), "end_turn");
    assert.ok(subId);
    assert.equal(await core.prompt(session, { text: "Start bg turn 2" }, host, new AbortController().signal), "end_turn");
    await turn2Started;
    assert.equal(await core.prompt(session, { text: "Check running turn 2" }, host, new AbortController().signal), "end_turn");
    releaseTurn2?.();
    await session.subagents?.get(subId)?.runPromise;
    assert.equal(await core.prompt(session, { text: "Check finished turn 2" }, host, new AbortController().signal), "end_turn");

    // Aborting parent turn during subagent_cancel returns "cancelled" (not swallowed) and status shows "cancelling"
    assert.equal(await core.prompt(session, { text: "Start sticky" }, host, new AbortController().signal), "end_turn");
    await stickyStarted;
    assert.ok(stickyId);
    assert.equal(
      await core.prompt(session, { text: "Cancel sticky and abort parent" }, host, parentAbort.signal),
      "cancelled",
    );
    assert.equal(await core.prompt(session, { text: "Check cancelling status" }, host, new AbortController().signal), "end_turn");
    releaseSticky?.();
  } finally {
    releaseTurn2?.();
    releaseSticky?.();
    server.closeAllConnections();
    await Promise.allSettled([...(session?.subagents?.values() ?? [])].map((entry) => entry.runPromise));
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
  }
});

test("reopening a parent while an old cancelled child is unwinding blocks concurrent follow-ups and prevents stale parent overwrite", async () => {
  const root = tempDir();
  let releaseOldChild;
  let oldChildStartedResolve;
  const oldChildStarted = new Promise((resolve) => {
    oldChildStartedResolve = resolve;
  });
  let bgId;

  const server = http.createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    const messages = body.messages ?? [];
    const nonSystem = messages.filter((m) => m.role !== "system");
    const last = nonSystem[nonSystem.length - 1];
    const firstUser = messages.find((m) => m.role === "user")?.content ?? "";

    if (firstUser === "Slow close task") {
      if (!messages.some((m) => m.role === "tool")) {
        sendSse(
          response,
          {
            tool_calls: [
              { index: 0, id: "slow_close_1", type: "function", function: { name: "slow_close_tool", arguments: "{}" } },
            ],
          },
          "tool_calls",
        );
        return;
      }
      sendSse(response, { content: "done" }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "Launch slow close") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_launch_sc",
              type: "function",
              function: { name: "subagent", arguments: JSON.stringify({ description: "Slow close", prompt: "Slow close task", background: true }) },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_launch_sc") {
      bgId = /subagent_id: (\S+)/.exec(last.content)?.[1];
      sendSse(response, { content: "Launched" }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "Try follow-up on reopened parent") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_reopen_send",
              type: "function",
              function: { name: "subagent_send", arguments: JSON.stringify({ subagent_id: bgId, prompt: "Too soon" }) },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_reopen_send") {
      assert.match(last.content, /currently running/i);
      sendSse(response, { content: "NEW_REOPENED_PARENT_REPLY" }, "stop");
      return;
    }

    sendSse(response, { content: "ok" }, "stop");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const store = new SessionStore(root, { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(server.address().port, root), store);
    const parent = await core.newSession(root);
    parent.mcpTools = [
      {
        modelName: "slow_close_tool",
        mcpName: "slow_close_tool",
        serverName: "mock",
        title: "slow_close_tool",
        kind: "read",
        readOnly: true,
        definition: {
          type: "function",
          function: { name: "slow_close_tool", description: "Waits until released", parameters: { type: "object" } },
        },
        call: async () => {
          oldChildStartedResolve();
          await new Promise((resolve) => {
            releaseOldChild = resolve;
          });
          return { text: "released", isError: false };
        },
      },
    ];
    const { host } = makeHost();

    assert.equal(await core.prompt(parent, { text: "Launch slow close" }, host, new AbortController().signal), "end_turn");
    await oldChildStarted;
    assert.ok(bgId);
    const oldRunPromise = parent.subagents?.get(bgId)?.runPromise;
    assert.ok(oldRunPromise);

    // Close/retire old parent while child is still unwinding
    core.cancelBackgroundWork(parent);

    // Immediately reopen parent and try follow-up while old child is still unwinding
    const reopened = await core.loadSessionAsync(parent.id);
    assert.equal(
      await core.prompt(reopened, { text: "Try follow-up on reopened parent" }, host, new AbortController().signal),
      "end_turn",
    );

    // Let old cancelled child finish unwinding; it must NOT overwrite reopened parent's saved state
    // AND reopened parent must not have cached a stale child snapshot from the rejected attempt
    assert.equal(reopened.subagents?.has(bgId) ?? false, false, "rejected follow-up while unwinding must not cache stale child");
    releaseOldChild?.();
    await oldRunPromise;
    const finalSaved = await store.loadAsync(parent.id);
    assert.ok(
      finalSaved.messages.some((m) => m.role === "assistant" && typeof m.content === "string" && m.content.includes("NEW_REOPENED_PARENT_REPLY")),
      "old cancelled run must not overwrite reopened parent session",
    );
  } finally {
    releaseOldChild?.();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
  }
});

test("subagent_cancel waits for slow tool unwind so follow-up cannot race with the old run", async () => {
  const root = tempDir();
  let toolStartedResolve;
  const toolStarted = new Promise((resolve) => {
    toolStartedResolve = resolve;
  });
  let oldRunSettled = false;
  let subId;

  const server = http.createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    const messages = body.messages ?? [];
    const nonSystem = messages.filter((m) => m.role !== "system");
    const last = nonSystem[nonSystem.length - 1];
    const firstUser = messages.find((m) => m.role === "user")?.content ?? "";

    if (firstUser === "Run slow unwind tool") {
      const userMessages = messages.filter((m) => m.role === "user").map((m) => m.content);
      if (userMessages.length === 1 && !messages.some((m) => m.role === "tool")) {
        sendSse(
          response,
          {
            tool_calls: [
              {
                index: 0,
                id: "slow_tool_1",
                type: "function",
                function: { name: "slow_unwind", arguments: "{}" },
              },
            ],
          },
          "tool_calls",
        );
        return;
      }
      sendSse(response, { content: `Recovered after cancel: ${userMessages.at(-1)}` }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "Start slow") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_start_slow",
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({
                  description: "Slow unwinder",
                  prompt: "Run slow unwind tool",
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
    if (last.role === "tool" && last.tool_call_id === "call_start_slow") {
      subId = /Started subagent (\S+)/.exec(last.content)?.[1];
      sendSse(response, { content: "Started" }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "Cancel then restart") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_cancel_slow",
              type: "function",
              function: { name: "subagent_cancel", arguments: JSON.stringify({ subagent_id: subId }) },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_cancel_slow") {
      assert.equal(oldRunSettled, true, "subagent_cancel must wait for the cancelled run to settle");
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_restart",
              type: "function",
              function: {
                name: "subagent_send",
                arguments: JSON.stringify({ subagent_id: subId, prompt: "Fresh follow-up" }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_restart") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_restart_wait",
              type: "function",
              function: { name: "subagent_wait", arguments: JSON.stringify({ subagent_id: subId, timeout_ms: 5000 }) },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_restart_wait") {
      assert.match(last.content, /Recovered after cancel: Fresh follow-up/);
      sendSse(response, { content: "Restarted cleanly" }, "stop");
      return;
    }

    sendSse(response, { content: "ok" }, "stop");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const store = new SessionStore(root, { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(server.address().port, root), store);
    const session = await core.newSession(root);
    session.mcpTools = [
      {
        modelName: "slow_unwind",
        mcpName: "slow_unwind",
        serverName: "mock",
        title: "slow_unwind",
        kind: "read",
        readOnly: true,
        definition: {
          type: "function",
          function: { name: "slow_unwind", description: "Waits then unwinds slowly on abort", parameters: { type: "object" } },
        },
        call: async (_args, signal) => {
          toolStartedResolve();
          await new Promise((resolve) => {
            signal.addEventListener("abort", () => {
              setTimeout(() => {
                oldRunSettled = true;
                resolve();
              }, 80);
            }, { once: true });
          });
          return { text: "aborted", isError: true };
        },
      },
    ];
    const { host } = makeHost();

    assert.equal(await core.prompt(session, { text: "Start slow" }, host, new AbortController().signal), "end_turn");
    await toolStarted;
    assert.ok(subId);

    assert.equal(await core.prompt(session, { text: "Cancel then restart" }, host, new AbortController().signal), "end_turn");
    assert.equal(session.subagents?.get(subId)?.status, "completed");
    assert.equal(session.activeSubagents?.size ?? 0, 0);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
  }
});

test("reloading a parent session preserves failed and cancelled subagent states and turn counts", async () => {
  const root = tempDir();
  let cancelStartedResolve;
  const cancelStarted = new Promise((resolve) => {
    cancelStartedResolve = resolve;
  });
  let failedId;
  let cancelledId;

  const server = http.createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    const messages = body.messages ?? [];
    const nonSystem = messages.filter((m) => m.role !== "system");
    const last = nonSystem[nonSystem.length - 1];
    const firstUser = messages.find((m) => m.role === "user")?.content ?? "";

    if (firstUser === "Fail immediately") {
      response.writeHead(500, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "boom" } }));
      return;
    }

    if (firstUser === "Complete then cancel") {
      const userMessages = messages.filter((m) => m.role === "user").map((m) => m.content);
      if (userMessages.length === 1) {
        sendSse(response, { content: "Turn 1 answer" }, "stop");
        return;
      }
      cancelStartedResolve();
      await new Promise((resolve) => request.on("close", resolve));
      return;
    }

    if (last.role === "user" && last.content === "Create failed and two-turn cancelled") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_fail",
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({ description: "Failing worker", prompt: "Fail immediately", background: true }),
              },
            },
            {
              index: 1,
              id: "call_ok",
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({ description: "Cancelable worker", prompt: "Complete then cancel" }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && (last.tool_call_id === "call_fail" || last.tool_call_id === "call_ok")) {
      for (const msg of messages) {
        if (msg.role === "tool" && msg.tool_call_id === "call_fail") {
          failedId = /Started subagent (\S+)/.exec(msg.content)?.[1];
        }
        if (msg.role === "tool" && msg.tool_call_id === "call_ok") {
          cancelledId = /Started subagent (\S+)/.exec(msg.content)?.[1];
        }
      }
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_wait_fail",
              type: "function",
              function: { name: "subagent_wait", arguments: JSON.stringify({ subagent_id: failedId, timeout_ms: 5000 }) },
            },
            {
              index: 1,
              id: "call_wait_ok",
              type: "function",
              function: { name: "subagent_wait", arguments: JSON.stringify({ subagent_id: cancelledId, timeout_ms: 5000 }) },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && (last.tool_call_id === "call_wait_fail" || last.tool_call_id === "call_wait_ok")) {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_turn2_bg",
              type: "function",
              function: {
                name: "subagent_send",
                arguments: JSON.stringify({ subagent_id: cancelledId, prompt: "Hang on turn 2" }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_turn2_bg") {
      sendSse(response, { content: "Setup complete" }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "Cancel turn 2") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "call_cancel_t2",
              type: "function",
              function: { name: "subagent_cancel", arguments: JSON.stringify({ subagent_id: cancelledId }) },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && last.tool_call_id === "call_cancel_t2") {
      sendSse(response, { content: "Cancelled turn 2" }, "stop");
      return;
    }

    if (last.role === "user" && last.content === "Inspect after reload") {
      sendSse(
        response,
        {
          tool_calls: [
            { index: 0, id: "call_list_reload", type: "function", function: { name: "subagent_list", arguments: "{}" } },
            {
              index: 1,
              id: "call_status_fail",
              type: "function",
              function: { name: "subagent_status", arguments: JSON.stringify({ subagent_id: failedId }) },
            },
            {
              index: 2,
              id: "call_status_cancel",
              type: "function",
              function: { name: "subagent_status", arguments: JSON.stringify({ subagent_id: cancelledId }) },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    if (last.role === "tool" && ["call_list_reload", "call_status_fail", "call_status_cancel"].includes(last.tool_call_id)) {
      const listOut = messages.find((m) => m.role === "tool" && m.tool_call_id === "call_list_reload")?.content ?? "";
      const failOut = messages.find((m) => m.role === "tool" && m.tool_call_id === "call_status_fail")?.content ?? "";
      const cancelOut = messages.find((m) => m.role === "tool" && m.tool_call_id === "call_status_cancel")?.content ?? "";
      assert.match(listOut, new RegExp(`${failedId} \\[failed\\] turns=1 Failing worker`));
      assert.match(listOut, new RegExp(`${cancelledId} \\[cancelled\\] turns=2 Cancelable worker`));
      assert.match(failOut, /Status: failed/);
      assert.match(failOut, /Turns: 1/);
      assert.match(failOut, /Error:/);
      assert.match(cancelOut, /Status: cancelled/);
      assert.match(cancelOut, /Turns: 2/);
      assert.doesNotMatch(cancelOut, /Status: completed/);
      sendSse(response, { content: "Verified after reload" }, "stop");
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

    assert.equal(
      await core.prompt(session, { text: "Create failed and two-turn cancelled" }, host, new AbortController().signal),
      "end_turn",
    );
    await cancelStarted;
    assert.equal(await core.prompt(session, { text: "Cancel turn 2" }, host, new AbortController().signal), "end_turn");

    const reloaded = await core.loadSessionAsync(session.id);
    assert.equal(await core.prompt(reloaded, { text: "Inspect after reload" }, host, new AbortController().signal), "end_turn");
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
  }
});

test("the first normal prompt in a reopened session looks up only its stored subagents", async () => {
  const root = tempDir();
  const server = http.createServer(async (request, response) => {
    for await (const _chunk of request) { /* The request body does not matter here. */ }
    sendSse(response, { content: "ok" }, "stop");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const store = new SessionStore(path.join(root, "data"));
    const lookups = [];
    const listSubagents = store.listSubagentSessionsAsync.bind(store);
    store.listSubagentSessionsAsync = (parentId) => {
      lookups.push(parentId);
      return listSubagents(parentId);
    };
    const core = new HarnessCore(makeConfig(server.address().port, path.join(root, "data")), store);
    const { host } = makeHost();
    const prompt = (session) => core.prompt(session, { text: "Hello" }, host, new AbortController().signal);

    const parent = await core.newSession(root);
    await prompt(parent);
    await prompt(await core.forkSession(parent));
    assert.deepEqual(lookups, []);

    const child = await core.newSession(root, [], undefined, { subagentParentSessionId: parent.id });
    const reopened = await core.loadSessionAsync(parent.id);
    assert.equal(
      await core.prompt(reopened, { text: "/efficient-mode status" }, host, new AbortController().signal),
      "end_turn",
    );
    assert.deepEqual(lookups, []);
    await prompt(reopened);
    await prompt(reopened);
    assert.deepEqual(lookups, [parent.id]);
    assert.deepEqual([...reopened.storedSubagentSummaries.keys()], [child.id]);

    const reopenedForCancel = await core.loadSessionAsync(parent.id);
    const controller = new AbortController();
    store.listSubagentSessionsAsync = async (parentId) => {
      controller.abort();
      return await listSubagents(parentId);
    };
    assert.equal(
      await core.prompt(reopenedForCancel, { text: "Hello" }, host, controller.signal),
      "cancelled",
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
  }
});

test("unexposed subagents keep inner tool events out of the parent stream while tracking progress", async () => {
  const root = tempDir();
  const sampleFile = path.join(root, "note.txt");
  fs.writeFileSync(sampleFile, "hello from note\n", "utf8");
  let bgSubagentId;

  const server = http.createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    const messages = body.messages ?? [];
    const nonSystem = messages.filter((m) => m.role !== "system");
    const last = nonSystem[nonSystem.length - 1];
    const firstUser = messages.find((m) => m.role === "user")?.content ?? "";

    // Child subagents: read sampleFile then answer
    if (firstUser === "Inspect foreground" || firstUser === "Inspect background") {
      if (last.role === "tool") {
        sendSse(response, { content: `${firstUser} done` }, "stop");
        return;
      }
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: firstUser === "Inspect foreground" ? "child_fg_read" : "child_bg_read",
              type: "function",
              function: {
                name: "read_file",
                arguments: JSON.stringify({ path: sampleFile }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }

    // Parent turn: launch a foreground subagent, then a background subagent, then wait for it
    if (last.role === "user") {
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "parent_fg_call",
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({
                  description: "Foreground worker",
                  prompt: "Inspect foreground",
                }),
              },
            },
            {
              index: 1,
              id: "parent_bg_call",
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({
                  description: "Background worker",
                  prompt: "Inspect background",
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

    const bgToolResult = messages.find((m) => m.role === "tool" && m.tool_call_id === "parent_bg_call");
    if (bgToolResult && !messages.some((m) => m.role === "tool" && m.tool_call_id === "parent_wait_call")) {
      const match = String(bgToolResult.content).match(/subagent_id:\s*(\S+)/);
      bgSubagentId = match?.[1];
      sendSse(
        response,
        {
          tool_calls: [
            {
              index: 0,
              id: "parent_wait_call",
              type: "function",
              function: {
                name: "subagent_wait",
                arguments: JSON.stringify({ subagent_id: bgSubagentId }),
              },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }

    sendSse(response, { content: "All subagents complete" }, "stop");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const store = new SessionStore(path.join(root, "data"), { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(server.address().port, path.join(root, "data")), store);
    const { events, host } = makeHost();
    const session = await core.newSession(root);

    const stop = await core.prompt(session, { text: "Run both workers" }, host, new AbortController().signal);
    assert.equal(stop, "end_turn");

    const toolCalls = events.filter((e) => e.type === "tool_call");
    const toolUpdates = events.filter((e) => e.type === "tool_call_update");
    assert.deepEqual(
      toolCalls.map((e) => e.toolCallId),
      ["parent_fg_call", "parent_bg_call", "parent_wait_call"],
    );
    assert.equal(
      toolUpdates.some((e) => e.toolCallId === "child_fg_read" || e.toolCallId === "child_bg_read"),
      false,
    );
    assert.equal(
      toolCalls.some((e) => String(e.title ?? "").includes("[subagent:")),
      false,
    );

    assert.ok(bgSubagentId);
    const bgEntry = session.subagents?.get(bgSubagentId);
    assert.ok(bgEntry);
    assert.equal(bgEntry.status, "completed");
    assert.equal(bgEntry.stepCount, 1);
    assert.ok(bgEntry.lastTool && bgEntry.lastTool.includes("note.txt"));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
  }
});
