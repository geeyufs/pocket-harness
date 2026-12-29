import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import * as acp from "@agentclientprotocol/sdk/unstable";
import { PassThrough, Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

import { createAcpApp } from "../dist/acp.js";
import { HarnessCore } from "../dist/agent.js";
import { SessionStore } from "../dist/sessionStore.js";
import { ShellJobManager, detectShell, executeTool } from "../dist/tools.js";
import { Workspace } from "../dist/workspace.js";

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pocket-fg-cancel-${name}-`));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function makeConfig(dataDir, overrides = {}) {
  return {
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "test-key",
    model: "fake-model",
    reasoningEffort: "off",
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
    shellTimeoutMs: 15_000,
    dataDir,
    debug: false,
    ...overrides,
  };
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function waitForFileContent(filePath, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const text = fs.readFileSync(filePath, "utf8").trim();
      if (text.length > 0) return text;
    }
    await delay(30);
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

async function waitUntil(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(25);
  }
  return false;
}

function nodeCmd(script) {
  const shell = detectShell();
  const exe = process.execPath;
  if (shell.kind === "powershell") {
    const escaped = script.replace(/'/g, "''");
    return `& '${exe.replace(/'/g, "''")}' -e '${escaped}'`;
  }
  const escaped = script.replace(/'/g, "'\\''");
  return `'${exe}' -e '${escaped}'`;
}

function nodeFileCmd(filePath) {
  const shell = detectShell();
  const exe = process.execPath;
  if (shell.kind === "powershell") {
    return `& '${exe.replace(/'/g, "''")}' '${filePath.replace(/'/g, "''")}'`;
  }
  return `'${exe}' '${filePath}'`;
}

test("foreground shell reports completed, failed, timed_out, and cancelled statuses with incremental stdout/stderr", async (t) => {
  const root = tempDir("statuses");
  const dataDir = tempDir("statuses-data");
  t.after(() => {
    removeDir(root);
    removeDir(dataDir);
  });
  const jobs = new ShellJobManager();
  const workspace = new Workspace(root);
  const config = makeConfig(dataDir);
  const signal = new AbortController().signal;

  // 1. Completed with both stdout and stderr incremental output
  const chunks = [];
  const completed = await executeTool(
    "shell",
    {
      command: nodeCmd(
        "process.stdout.write('OUT_1\\n'); process.stderr.write('ERR_1\\n'); setTimeout(() => { process.stdout.write('OUT_2\\n'); process.stderr.write('ERR_2\\n'); }, 50);",
      ),
    },
    {
      workspace,
      config,
      signal,
      jobs,
      commandId: "cmd-completed",
      onOutput: (stream, text) => chunks.push({ stream, text }),
    },
  );
  assert.equal(completed.isError, false);
  assert.equal(completed.rawOutput.commandId, "cmd-completed");
  assert.equal(completed.rawOutput.status, "completed");
  assert.equal(completed.rawOutput.exitCode, 0);
  assert.match(completed.output, /status: completed/);
  assert.match(chunks.filter((c) => c.stream === "stdout").map((c) => c.text).join(""), /OUT_1[\s\S]*OUT_2/);
  assert.match(chunks.filter((c) => c.stream === "stderr").map((c) => c.text).join(""), /ERR_1[\s\S]*ERR_2/);

  // 2. Failed (non-zero exit)
  const failed = await executeTool(
    "shell",
    { command: nodeCmd("process.stderr.write('boom\\n'); process.exit(5);") },
    { workspace, config, signal, jobs, commandId: "cmd-failed" },
  );
  assert.equal(failed.isError, true);
  assert.equal(failed.rawOutput.commandId, "cmd-failed");
  assert.equal(failed.rawOutput.status, "failed");
  assert.equal(failed.rawOutput.exitCode, 5);
  assert.match(failed.output, /status: failed/);
  assert.match(failed.rawOutput.stderr, /boom/);

  // 3. Timed out
  const timedOut = await executeTool(
    "shell",
    {
      command: nodeCmd("process.stdout.write('before-timeout\\n'); setTimeout(() => {}, 30000);"),
      timeout_ms: 2500,
    },
    { workspace, config, signal, jobs, commandId: "cmd-timeout" },
  );
  assert.equal(timedOut.isError, true);
  assert.equal(timedOut.rawOutput.commandId, "cmd-timeout");
  assert.equal(timedOut.rawOutput.status, "timed_out");
  assert.equal(timedOut.rawOutput.timedOut, true);
  assert.match(timedOut.output, /status: timed_out/);
  assert.match(timedOut.rawOutput.stdout, /before-timeout/);

  // 4. Cancelled by ID while preserving captured stdout/stderr and killing child processes
  const childPidFile = path.join(root, "child.pid");
  const childScript = path.join(root, "spawn-child.mjs");
  fs.writeFileSync(
    childScript,
    [
      'import { spawn } from "node:child_process";',
      'import * as fs from "node:fs";',
      `const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });`,
      `fs.writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid), "utf8");`,
      'process.stdout.write("PARENT_OUT\\n");',
      'process.stderr.write("PARENT_ERR\\n");',
      "setInterval(() => {}, 1000);",
    ].join("\n"),
    "utf8",
  );
  const cancelChunks = [];
  const runPromise = executeTool(
    "shell",
    { command: nodeFileCmd(childScript), timeout_ms: 30_000 },
    {
      workspace,
      config,
      signal,
      jobs,
      commandId: "cmd-cancel-tree",
      onOutput: (stream, text) => cancelChunks.push({ stream, text }),
    },
  );
  const childPidText = await waitForFileContent(childPidFile, 5000);
  const childPid = Number.parseInt(childPidText, 10);
  assert.ok(Number.isInteger(childPid) && childPid > 0);
  assert.ok(
    await waitUntil(() => cancelChunks.some((c) => c.text.includes("PARENT_OUT")) && cancelChunks.some((c) => c.text.includes("PARENT_ERR"))),
    "expected live stdout and stderr before cancellation",
  );
  const cancelRes = jobs.cancelForeground("cmd-cancel-tree");
  assert.equal(cancelRes.cancelled, true);
  assert.equal(cancelRes.commandId, "cmd-cancel-tree");
  assert.equal(cancelRes.status, "cancelling");

  const cancelled = await runPromise;
  assert.equal(cancelled.isError, true);
  assert.equal(cancelled.rawOutput.commandId, "cmd-cancel-tree");
  assert.equal(cancelled.rawOutput.status, "cancelled");
  assert.equal(cancelled.rawOutput.cancelled, true);
  assert.match(cancelled.output, /status: cancelled/);
  assert.match(cancelled.rawOutput.stdout, /PARENT_OUT/);
  assert.match(cancelled.rawOutput.stderr, /PARENT_ERR/);
  assert.equal(signal.aborted, false);

  // Verify the grandchild process was also terminated (especially important on Windows).
  const childExited = await waitUntil(() => !isPidAlive(childPid), 4000);
  if (!childExited) {
    try { process.kill(childPid, "SIGKILL"); } catch {}
  }
  assert.equal(childExited, true, `expected child process ${childPid} to be terminated on cancel`);
});

test("cancelling a command that already exited or races with exit does not corrupt its status", async (t) => {
  const root = tempDir("race");
  const dataDir = tempDir("race-data");
  t.after(() => {
    removeDir(root);
    removeDir(dataDir);
  });
  const jobs = new ShellJobManager();
  const workspace = new Workspace(root);
  const config = makeConfig(dataDir);
  const signal = new AbortController().signal;

  const done = await executeTool(
    "shell",
    { command: nodeCmd("process.stdout.write('fast-ok\\n');") },
    { workspace, config, signal, jobs, commandId: "cmd-already-done" },
  );
  assert.equal(done.rawOutput.status, "completed");
  const lateCancel = jobs.cancelForeground("cmd-already-done");
  assert.equal(lateCancel.cancelled, false);
  assert.equal(lateCancel.status, "completed");

  const missingCancel = jobs.cancelForeground("cmd-never-existed");
  assert.equal(missingCancel.cancelled, false);
  assert.equal(missingCancel.status, "not_found");

  // Rapid race loop: start a quick command and fire cancel right around its natural exit.
  for (let i = 0; i < 4; i++) {
    const id = `cmd-race-${i}`;
    const promise = executeTool(
      "shell",
      { command: nodeCmd(`process.stdout.write('race-${i}\\n'); setTimeout(() => process.exit(0), ${i * 25});`) },
      { workspace, config, signal, jobs, commandId: id },
    );
    await delay(i * 25);
    const raceCancel = jobs.cancelForeground(id);
    const result = await promise;
    assert.ok(
      result.rawOutput.status === "completed" || result.rawOutput.status === "cancelled",
      `unexpected race status: ${result.rawOutput.status}`,
    );
    if (!raceCancel.cancelled && raceCancel.status === "completed") {
      assert.equal(result.rawOutput.status, "completed");
    }
    assert.equal(result.rawOutput.commandId, id);
  }
});

test("ACP _session/cancel_command cancels one foreground shell call while keeping the turn and other calls running", async (t) => {
  const root = tempDir("acp-cancel");
  const dataDir = tempDir("acp-cancel-data");
  fs.writeFileSync(path.join(root, "note.txt"), "hello after cancel\n", "utf8");

  let requestCount = 0;
  const seenToolMessages = [];
  const server = http.createServer((req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [] }));
      return;
    }
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      requestCount += 1;
      const parsed = JSON.parse(body);
      for (const msg of parsed.messages ?? []) {
        if (msg.role === "tool") seenToolMessages.push(msg);
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (requestCount === 1) {
        const longCmd = nodeCmd(
          "process.stdout.write('LIVE_STDOUT\\n'); process.stderr.write('LIVE_STDERR\\n'); setTimeout(() => {}, 30000);",
        );
        res.write(`data: ${JSON.stringify({
          choices: [{
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_long_shell",
                  type: "function",
                  function: { name: "shell", arguments: JSON.stringify({ command: longCmd }) },
                },
                {
                  index: 1,
                  id: "call_follow_read",
                  type: "function",
                  function: { name: "read_file", arguments: JSON.stringify({ path: "note.txt" }) },
                },
              ],
            },
            finish_reason: "tool_calls",
          }],
        })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({
          choices: [{
            delta: { content: "Turn kept running after command cancel." },
            finish_reason: "stop",
          }],
        })}\n\n`);
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;

  const clientToServer = new PassThrough();
  const serverToClient = new PassThrough();
  const config = makeConfig(dataDir, { baseUrl, automaticSessionTitles: false });
  const { app, close } = createAcpApp(config);
  const stream = acp.ndJsonStream(Writable.toWeb(serverToClient), Readable.toWeb(clientToServer));
  const connection = app.connect(stream);

  t.after(async () => {
    clientToServer.end();
    close();
    await Promise.race([connection.closed.catch(() => {}), delay(1500)]);
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
    removeDir(dataDir);
  });

  const pending = new Map();
  const notifications = [];
  let nextRpcId = 1;
  let lineBuffer = "";
  const sendRpc = (method, params) => {
    const id = nextRpcId++;
    const promise = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    clientToServer.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return promise;
  };
  serverToClient.on("data", (chunk) => {
    lineBuffer += chunk.toString("utf8");
    let nl;
    while ((nl = lineBuffer.indexOf("\n")) >= 0) {
      const line = lineBuffer.slice(0, nl).trim();
      lineBuffer = lineBuffer.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && msg.method !== undefined) {
        // Auto-approve permission requests from the agent.
        if (msg.method === "session/request_permission") {
          clientToServer.write(`${JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { outcome: { outcome: "selected", optionId: "allow-once" } },
          })}\n`);
        }
      } else if (msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) entry.reject(Object.assign(new Error(msg.error.message), { code: msg.error.code }));
        else entry.resolve(msg.result);
      } else {
        notifications.push(msg);
      }
    }
  });

  const init = await sendRpc("initialize", { protocolVersion: 1, clientCapabilities: {} });
  assert.equal(init.agentCapabilities._meta["pocket-harness:cancelCommand"], true);

  const created = await sendRpc("session/new", { cwd: root, mcpServers: [] });
  const sessionId = created.sessionId;

  const promptPromise = sendRpc("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "Run shell then read note.txt" }],
  });

  // Wait for live incremental stdout & stderr updates on call_long_shell.
  const sawLiveStreams = await waitUntil(() => {
    const liveUpdates = notifications.filter(
      (n) =>
        n.method === "session/update" &&
        n.params?.update?.sessionUpdate === "tool_call_update" &&
        n.params.update.toolCallId === "call_long_shell" &&
        n.params.update.status === "in_progress" &&
        n.params.update.rawOutput != null,
    );
    const stdoutText = liveUpdates.map((u) => u.params.update.rawOutput.stdoutDelta ?? "").join("");
    const stderrText = liveUpdates.map((u) => u.params.update.rawOutput.stderrDelta ?? "").join("");
    return stdoutText.includes("LIVE_STDOUT") && stderrText.includes("LIVE_STDERR");
  }, 6000);
  assert.equal(sawLiveStreams, true, "expected incremental stdoutDelta and stderrDelta live updates");

  // Cancel only call_long_shell by ID while the turn is running.
  const cancelReply = await sendRpc("_session/cancel_command", {
    sessionId,
    commandId: "call_long_shell",
  });
  assert.equal(cancelReply.cancelled, true);
  assert.equal(cancelReply.commandId, "call_long_shell");
  assert.equal(cancelReply.status, "cancelling");

  const promptResult = await promptPromise;
  assert.equal(promptResult.stopReason, "end_turn");

  // Verify the cancelled shell tool call reported status=cancelled and preserved captured output.
  const finalShellUpdate = notifications
    .filter(
      (n) =>
        n.method === "session/update" &&
        n.params?.update?.sessionUpdate === "tool_call_update" &&
        n.params.update.toolCallId === "call_long_shell" &&
        n.params.update.status !== "in_progress",
    )
    .at(-1);
  assert.ok(finalShellUpdate);
  assert.equal(finalShellUpdate.params.update.rawOutput.status, "cancelled");
  assert.equal(finalShellUpdate.params.update.rawOutput.cancelled, true);
  assert.match(finalShellUpdate.params.update.rawOutput.stdout, /LIVE_STDOUT/);
  assert.match(finalShellUpdate.params.update.rawOutput.stderr, /LIVE_STDERR/);

  // Verify the second tool call (read_file) STILL ran and completed normally in the same turn.
  const finalReadUpdate = notifications
    .filter(
      (n) =>
        n.method === "session/update" &&
        n.params?.update?.sessionUpdate === "tool_call_update" &&
        n.params.update.toolCallId === "call_follow_read" &&
        n.params.update.status === "completed",
    )
    .at(-1);
  assert.ok(finalReadUpdate, "expected follow-up tool call in the same turn to complete");
  assert.ok(seenToolMessages.some((m) => m.tool_call_id === "call_follow_read" && m.content.includes("hello after cancel")));
});

test("cancellation still works when parent shell exits while a descendant keeps pipes open, and repeated cancel is consistent", async (t) => {
  const root = tempDir("lingering-cancel");
  const dataDir = tempDir("lingering-cancel-data");
  const pidFile = path.join(root, "desc.pid");
  const spawner = path.join(root, "spawn-desc.mjs");
  fs.writeFileSync(
    spawner,
    [
      'import { spawn } from "node:child_process";',
      'import * as fs from "node:fs";',
      `const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: ${JSON.stringify(os.tmpdir())}, detached: true, stdio: ["ignore", "inherit", "inherit"] });`,
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid), "utf8");`,
      "child.unref();",
      'process.stdout.write("BEFORE_PARENT_EXIT\\n");',
    ].join("\n"),
    "utf8",
  );
  t.after(() => {
    if (fs.existsSync(pidFile)) {
      const pid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(pid, "SIGKILL"); } catch {}
      }
    }
    removeDir(root);
    removeDir(dataDir);
  });

  const jobs = new ShellJobManager();
  const workspace = new Workspace(root);
  const config = makeConfig(dataDir, { shellTimeoutMs: 30_000 });
  const signal = new AbortController().signal;
  const runPromise = executeTool(
    "shell",
    { command: nodeFileCmd(spawner), timeout_ms: 30_000 },
    { workspace, config, signal, jobs, commandId: "cmd-lingering" },
  );

  await waitForFileContent(pidFile, 5000);
  await delay(150); // let parent exit while descendant keeps stdio open

  const first = jobs.cancelForeground("cmd-lingering");
  assert.equal(first.cancelled, true);
  assert.equal(first.status, "cancelling");

  const second = jobs.cancelForeground("cmd-lingering");
  assert.equal(second.cancelled, false);
  assert.equal(second.status, "cancelling");

  const result = await runPromise;
  assert.equal(result.isError, true);
  assert.equal(result.rawOutput.status, "cancelled");
  assert.equal(result.rawOutput.cancelled, true);
  assert.match(result.rawOutput.stdout, /BEFORE_PARENT_EXIT/);
});

test("live output bursts > 64KB emit ordered chunks without dropping the start", async (t) => {
  const root = tempDir("burst");
  const dataDir = tempDir("burst-data");
  let requestCount = 0;
  const server = http.createServer((req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [] }));
      return;
    }
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      requestCount += 1;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (requestCount === 1) {
        const burstCmd = nodeCmd("process.stdout.write('START_MARKER_' + 'A'.repeat(70000) + '_END_MARKER\\n');");
        res.write(`data: ${JSON.stringify({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: "call_burst",
                type: "function",
                function: { name: "shell", arguments: JSON.stringify({ command: burstCmd }) },
              }],
            },
            finish_reason: "tool_calls",
          }],
        })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({
          choices: [{ delta: { content: "done" }, finish_reason: "stop" }],
        })}\n\n`);
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
    removeDir(dataDir);
  });

  const core = new HarnessCore(makeConfig(dataDir, { baseUrl }), new SessionStore(dataDir));
  const session = await core.newSession(root);
  const events = [];
  const host = {
    emit(event) { events.push(event); },
    async requestPermission() { return "allow"; },
  };
  await core.prompt(session, { text: "run burst" }, host, new AbortController().signal);
  const liveStdout = events
    .filter((e) => e.type === "tool_call_update" && e.toolCallId === "call_burst" && e.status === "in_progress" && e.rawOutput)
    .map((e) => e.rawOutput.stdoutDelta ?? "")
    .join("");
  assert.match(liveStdout, /START_MARKER_/);
  assert.match(liveStdout, /_END_MARKER/);
  assert.ok(liveStdout.length >= 70_020, `expected full burst >= 70020 chars, got ${liveStdout.length}`);
});

test("cancelling a foreground command while permission is pending emits a single cancelled update and keeps the turn running", async (t) => {
  const root = tempDir("prespawn");
  const dataDir = tempDir("prespawn-data");
  let requestCount = 0;
  const server = http.createServer((req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [] }));
      return;
    }
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      requestCount += 1;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (requestCount === 1) {
        res.write(`data: ${JSON.stringify({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: "call_pending_perm",
                type: "function",
                function: { name: "shell", arguments: JSON.stringify({ command: nodeCmd("process.stdout.write('SHOULD_NOT_RUN\\n');") }) },
              }],
            },
            finish_reason: "tool_calls",
          }],
        })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({
          choices: [{ delta: { content: "Recovered after pre-spawn cancel." }, finish_reason: "stop" }],
        })}\n\n`);
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
    removeDir(dataDir);
  });

  const core = new HarnessCore(makeConfig(dataDir, { baseUrl }), new SessionStore(dataDir));
  const session = await core.newSession(root);
  const events = [];
  const host = {
    emit(event) { events.push(event); },
    requestPermission(_req, permSignal) {
      return new Promise((resolve) => {
        const onAbort = () => resolve("cancelled");
        if (permSignal.aborted) return resolve("cancelled");
        permSignal.addEventListener("abort", onAbort, { once: true });
        // Cancel the foreground command while permission is pending.
        setImmediate(() => {
          const reply = core.cancelForegroundCommand(session, "call_pending_perm");
          assert.equal(reply.cancelled, true);
          assert.equal(reply.status, "cancelling");
        });
      });
    },
  };
  const stopReason = await core.prompt(session, { text: "run shell" }, host, new AbortController().signal);
  assert.equal(stopReason, "end_turn");
  const failedUpdates = events.filter(
    (e) => e.type === "tool_call_update" && e.toolCallId === "call_pending_perm" && e.status === "failed",
  );
  assert.equal(failedUpdates.length, 1, "expected exactly one terminal failed update on pre-spawn cancel");
  assert.equal(failedUpdates[0].rawOutput?.status, "cancelled");
  assert.equal(failedUpdates[0].rawOutput?.cancelled, true);
});

test("stopping a turn preserves partial shell output and saved output log in UI updates and conversation history", async (t) => {
  const root = tempDir("turn-stop-output");
  const dataDir = tempDir("turn-stop-output-data");
  let requestCount = 0;
  const server = http.createServer((req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [] }));
      return;
    }
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      requestCount += 1;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (requestCount === 1) {
        res.write(`data: ${JSON.stringify({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: "call_turn_stop",
                type: "function",
                function: {
                  name: "shell",
                  arguments: JSON.stringify({
                    command: nodeCmd(
                      "process.stdout.write('STEP_1_DONE\\n' + 'z'.repeat(18000) + '\\nMIDDLE_MARKER_XYZ\\n' + 'z'.repeat(18000) + '\\nSTEP_2_STARTED\\n'); process.stderr.write('WARN_LINE\\n'); setInterval(() => {}, 1000);",
                    ),
                    timeout_ms: 30_000,
                  }),
                },
              }],
            },
            finish_reason: "tool_calls",
          }],
        })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({
          choices: [{ delta: { content: "Should not run after stop." }, finish_reason: "stop" }],
        })}\n\n`);
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
    removeDir(dataDir);
  });

  const store = new SessionStore(dataDir);
  const core = new HarnessCore(makeConfig(dataDir, { baseUrl }), store);
  const session = await core.newSession(root);
  const controller = new AbortController();
  const events = [];
  const host = {
    emit(event) {
      events.push(event);
      if (
        event.type === "tool_call_update" &&
        event.toolCallId === "call_turn_stop" &&
        event.status === "in_progress" &&
        JSON.stringify(event.content ?? "").includes("STEP_2_STARTED")
      ) {
        controller.abort();
      }
    },
    async requestPermission() {
      return "allow";
    },
  };

  const stopReason = await core.prompt(session, { text: "run long command" }, host, controller.signal);
  assert.equal(stopReason, "cancelled");

  // Exactly one terminal update is emitted, and it preserves partial stdout/stderr and saved output ID
  const terminalUpdates = events.filter(
    (e) =>
      e.type === "tool_call_update" &&
      e.toolCallId === "call_turn_stop" &&
      (e.status === "failed" || e.status === "completed"),
  );
  assert.equal(terminalUpdates.length, 1, "expected exactly one terminal tool_call_update");
  const terminal = terminalUpdates.at(-1);
  const terminalText = terminal.content?.[0]?.content?.text ?? "";
  assert.match(terminalText, /status: cancelled/);
  assert.match(terminalText, /STEP_1_DONE/);
  assert.match(terminalText, /STEP_2_STARTED/);
  assert.match(terminalText, /WARN_LINE/);
  assert.match(terminalText, /Saved output ID:/);
  const outputId = terminal.rawOutput?.output_id;
  assert.match(outputId, /^[a-f0-9]{32}$/u);

  // Conversation history preserves the same partial output and saved output ID for the next turn
  const toolMsg = session.messages.find((m) => m.role === "tool" && m.tool_call_id === "call_turn_stop");
  assert.ok(toolMsg, "expected tool message saved in session history");
  assert.equal(typeof toolMsg.content, "string");
  assert.match(toolMsg.content, /status: cancelled/);
  assert.match(toolMsg.content, /STEP_1_DONE/);
  assert.match(toolMsg.content, /STEP_2_STARTED/);
  assert.match(toolMsg.content, /WARN_LINE/);
  assert.match(toolMsg.content, new RegExp(`Saved output ID: ${outputId}`));

  // The saved output log is complete and readable via shell_output (including clipped middle and stderr)
  const outputCtx = {
    workspace: new Workspace(root),
    config: makeConfig(dataDir),
    signal: new AbortController().signal,
    shellOutputDirectory: store.shellOutputDirectory(session.id),
  };
  const recoveredStart = await executeTool("shell_output", { output_id: outputId, limit: 3 }, outputCtx);
  assert.equal(recoveredStart.isError, false);
  assert.equal(recoveredStart.rawOutput.lines[0], "1 | STEP_1_DONE");

  const recoveredMiddle = await executeTool(
    "shell_output",
    { output_id: outputId, query: "MIDDLE_MARKER_XYZ" },
    outputCtx,
  );
  assert.equal(recoveredMiddle.isError, false);
  assert.ok(
    recoveredMiddle.rawOutput.lines.some((line) => line.includes("MIDDLE_MARKER_XYZ")),
    "expected clipped middle marker to be searchable in saved stdout log",
  );

  const recoveredStderr = await executeTool(
    "shell_output",
    { output_id: outputId, stream: "stderr", limit: 3 },
    outputCtx,
  );
  assert.equal(recoveredStderr.isError, false);
  assert.equal(recoveredStderr.rawOutput.lines[0], "1 | WARN_LINE");
});

test("combined stdout + stderr exceeding ACP text cap still saves a searchable shell output log", async (t) => {
  const root = tempDir("combined-cap");
  const dataDir = tempDir("combined-cap-data");
  t.after(() => {
    removeDir(root);
    removeDir(dataDir);
  });
  const store = new SessionStore(dataDir);
  const shellOutputDirectory = store.shellOutputDirectory("combined");
  const result = await executeTool(
    "shell",
    {
      command: nodeCmd(
        "process.stdout.write('OUT_HEAD\\n' + 'a'.repeat(13000) + '\\n'); process.stderr.write('ERR_HEAD\\n' + 'b'.repeat(13000) + '\\n');",
      ),
    },
    {
      workspace: new Workspace(root),
      config: makeConfig(dataDir),
      signal: new AbortController().signal,
      shellOutputDirectory,
    },
  );
  assert.equal(result.isError, false);
  assert.match(result.rawOutput?.output_id ?? "", /^[a-f0-9]{32}$/u);
});

test("stopping while post-execution progress flushes emits a single terminal update with full result and output_id", async (t) => {
  const root = tempDir("post-exec-stop");
  const dataDir = tempDir("post-exec-stop-data");
  let requestCount = 0;
  const server = http.createServer((req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [] }));
      return;
    }
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      requestCount += 1;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (requestCount === 1) {
        res.write(`data: ${JSON.stringify({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: "call_post_exec_stop",
                type: "function",
                function: {
                  name: "shell",
                  arguments: JSON.stringify({
                    command: nodeCmd(
                      "process.stdout.write('FAST_DONE_HEAD\\n' + 'q'.repeat(25000) + '\\nFAST_DONE_TAIL\\n');",
                    ),
                    timeout_ms: 15_000,
                  }),
                },
              }],
            },
            finish_reason: "tool_calls",
          }],
        })}\n\n`);
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
    removeDir(dataDir);
  });

  const store = new SessionStore(dataDir);
  const core = new HarnessCore(makeConfig(dataDir, { baseUrl }), store);
  const session = await core.newSession(root);
  const controller = new AbortController();
  const events = [];
  let abortedDuringFlush = false;
  const host = {
    async emit(event) {
      events.push(event);
      if (
        !abortedDuringFlush &&
        event.type === "tool_call_update" &&
        event.toolCallId === "call_post_exec_stop" &&
        event.status === "in_progress" &&
        event.rawOutput?.delta !== undefined
      ) {
        // Delay the live progress flush briefly so the fast child finishes first, then abort.
        await delay(400);
        abortedDuringFlush = true;
        controller.abort();
      }
    },
    async requestPermission() {
      return "allow";
    },
  };

  const stopReason = await core.prompt(session, { text: "run fast clipped command" }, host, controller.signal);
  assert.equal(stopReason, "cancelled");

  const terminalUpdates = events.filter(
    (e) =>
      e.type === "tool_call_update" &&
      e.toolCallId === "call_post_exec_stop" &&
      (e.status === "failed" || e.status === "completed"),
  );
  assert.equal(terminalUpdates.length, 1, "expected exactly one terminal update without a second overwrite");
  const terminal = terminalUpdates[0];
  assert.equal(terminal.status, "completed");
  assert.match(terminal.rawOutput?.output_id ?? "", /^[a-f0-9]{32}$/u);
  const terminalText = terminal.content?.[0]?.content?.text ?? "";
  assert.match(terminalText, /FAST_DONE_HEAD/);
  assert.match(terminalText, /FAST_DONE_TAIL/);
  assert.match(terminalText, /Saved output ID:/);

  const toolMsg = session.messages.find((m) => m.role === "tool" && m.tool_call_id === "call_post_exec_stop");
  assert.ok(toolMsg);
  assert.match(toolMsg.content, /FAST_DONE_HEAD/);
  assert.match(toolMsg.content, new RegExp(`Saved output ID: ${terminal.rawOutput.output_id}`));
});
