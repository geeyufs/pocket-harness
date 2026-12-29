import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { HarnessCore } from "../dist/agent.js";
import { MAX_TIMER_DELAY_MS } from "../dist/config.js";
import { SessionStore } from "../dist/sessionStore.js";
import { ShellOutputCapture } from "../dist/shellOutput.js";
import {
  MAX_FOREGROUND_TIMEOUT_MS,
  MAX_SUBAGENT_WAIT_TIMEOUT_MS,
  ShellJobManager,
  TOOL_DEFINITIONS,
  ToolInputError,
  describeToolCall,
  detectShell,
  effectiveToolTimeoutMax,
  executeTool,
  runHookCommand,
} from "../dist/tools.js";
import { Workspace } from "../dist/workspace.js";

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pocket-harness-${name}-`));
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
    shellTimeoutMs: 10_000,
    dataDir,
    debug: false,
    ...overrides,
  };
}

function shellCommand(shell, powershell, posix) {
  return shell.kind === "powershell" ? powershell : posix;
}

test("foreground shell streams output chunks and background jobs can be listed, waited, read, and killed", async () => {
  const root = tempDir("jobs-ws");
  const dataDir = tempDir("jobs-data");
  const jobs = new ShellJobManager();
  const shell = detectShell();
  try {
    const workspace = new Workspace(root);
    const config = makeConfig(dataDir);
    const signal = new AbortController().signal;
    const streamed = [];
    const context = {
      workspace,
      config,
      signal,
      jobs,
      onOutput: (stream, text) => streamed.push({ stream, text }),
    };

    const foreground = await executeTool(
      "shell",
      {
        command: shellCommand(
          shell,
          "Write-Output 'one'; Start-Sleep -Milliseconds 80; Write-Output 'two'",
          "printf 'one\\n'; sleep 0.1; printf 'two\\n'",
        ),
      },
      context,
    );
    assert.equal(foreground.isError, false);
    assert.match(foreground.output, /one/);
    assert.match(foreground.output, /two/);
    assert.ok(streamed.some((entry) => entry.stream === "stdout"));
    assert.match(streamed.map((entry) => entry.text).join(""), /one/);
    assert.match(streamed.map((entry) => entry.text).join(""), /two/);

    const started = await executeTool(
      "shell",
      {
        command: shellCommand(
          shell,
          "Write-Output 'job one'; Start-Sleep -Milliseconds 120; Write-Output 'job two'",
          "printf 'job one\\n'; sleep 0.15; printf 'job two\\n'",
        ),
        background: true,
      },
      context,
    );
    assert.equal(started.isError, false);
    assert.match(started.output, /Started background job job_1/);
    assert.equal(started.rawOutput.job_id, "job_1");

    const listed = await executeTool("job_list", {}, context);
    assert.equal(listed.isError, false);
    assert.match(listed.output, /job_1\trunning\t-\t/);

    const waited = await executeTool("job_wait", { job_id: "job_1", timeout_ms: 5000 }, context);
    assert.equal(waited.isError, false);
    assert.match(waited.output, /status: completed/);
    assert.match(waited.output, /exit code: 0/);
    assert.match(waited.output, /job one/);
    assert.match(waited.output, /job two/);

    const output = await executeTool("job_output", { job_id: "job_1" }, context);
    assert.equal(output.isError, false);
    assert.match(output.output, /status: completed/);

    const sleeper = await executeTool(
      "shell",
      { command: shellCommand(shell, "Start-Sleep -Seconds 10", "sleep 10"), background: true },
      context,
    );
    const sleeperId = sleeper.rawOutput.job_id;
    assert.match(sleeperId, /^job_2$/u);
    const killed = await executeTool("job_kill", { job_id: sleeperId }, context);
    assert.equal(killed.isError, false);
    assert.equal(killed.output, "Termination requested for background job job_2 (exit not yet confirmed).");
    assert.equal(killed.rawOutput.status, "running");
    const killedAgain = await executeTool("job_kill", { job_id: sleeperId }, context);
    assert.equal(killedAgain.isError, false);
    assert.equal(killedAgain.output, "Termination already requested for background job job_2 (exit not yet confirmed).");
    assert.equal(killedAgain.rawOutput.killed, false);
    const killedStatus = await executeTool("job_wait", { job_id: sleeperId, timeout_ms: 5000 }, context);
    assert.match(killedStatus.output, /status: killed/);

    const unknown = await executeTool("job_output", { job_id: "missing" }, context);
    assert.equal(unknown.isError, true);
    assert.match(unknown.output, /Unknown background job/);
  } finally {
    jobs.closeAll();
    removeDir(root);
    removeDir(dataDir);
  }
});

async function startStreamingModel(command) {
  const sockets = new Set();
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk.toString();
    const parsed = JSON.parse(body);
    const hasToolResult = parsed.messages.some((message) => message.role === "tool");
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (!hasToolResult) {
      response.write(
        `data: ${JSON.stringify({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_shell_stream",
                    type: "function",
                    function: {
                      name: "shell",
                      arguments: JSON.stringify({
                        command: command !== undefined ? command :
                          process.platform === "win32"
                            ? "Write-Output 'streamed output'"
                            : "printf 'streamed output\\n'",
                      }),
                    },
                  },
                ],
              },
            },
          ],
        })}\n\n`,
      );
      response.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
      );
    } else {
      response.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Shell done." } }] })}\n\n`,
      );
      response.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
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
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("agent emits in-progress streaming tool updates before a shell completes", async () => {
  const workspace = tempDir("jobs-agent-ws");
  const dataDir = tempDir("jobs-agent-data");
  const model = await startStreamingModel();
  try {
    const config = makeConfig(dataDir, { baseUrl: model.baseUrl });
    const store = new SessionStore(dataDir);
    const core = new HarnessCore(config, store);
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
    const stop = await core.prompt(
      session,
      { text: "Run shell" },
      host,
      new AbortController().signal,
    );
    assert.equal(stop, "end_turn");
    const streamingUpdates = events.filter(
      (event) =>
        event.type === "tool_call_update" &&
        event.status === "in_progress" &&
        event.rawOutput !== null &&
        typeof event.rawOutput === "object" &&
        typeof event.rawOutput.delta === "string",
    );
    assert.ok(streamingUpdates.length > 0, "expected streamed shell output updates");
    assert.match(
      streamingUpdates.map((event) => event.rawOutput.delta).join(""),
      /streamed output/,
    );
    const completed = events.find(
      (event) =>
        event.type === "tool_call_update" &&
        event.toolCallId === "call_shell_stream" &&
        event.status === "completed",
    );
    assert.ok(completed);
    assert.match(completed.content[0].content.text, /streamed output/);
    assert.equal(completed.rawOutput.output_id, undefined);
    assert.equal(fs.existsSync(store.shellOutputDirectory(session.id)), false);
    assert.equal(
      events.some(
        (event) => event.type === "tool_call" && event.kind === "execute" && event.name === "shell",
      ),
      true,
    );
  } finally {
    await model.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("clipped shell output is searchable after reloading and follows a fork independently", async () => {
  const workspace = tempDir("saved-shell-output-ws");
  const dataDir = tempDir("saved-shell-output-data");
  fs.writeFileSync(path.join(workspace, "print.mjs"), `
    process.stdout.write("clue: FIRST α\\nsecond line\\nclue: SECOND β\\n");
    process.stdout.write("filler ".repeat(1200).concat("\\n").repeat(40));
    process.stdout.write("x".repeat(70_000) + "END_OF_LONG_LINE\\n");
    process.stderr.write("diagnostic details\\n");
  `);
  const model = await startStreamingModel("node print.mjs");
  try {
    const config = makeConfig(dataDir, { baseUrl: model.baseUrl });
    const store = new SessionStore(dataDir);
    const core = new HarnessCore(config, store);
    const session = await core.newSession(workspace);
    const events = [];
    const host = {
      emit: async (event) => { events.push(event); },
      requestPermission: async () => "allow",
    };
    const signal = new AbortController().signal;
    assert.equal(await core.prompt(session, { text: "Run the command" }, host, signal), "end_turn");
    const completed = events.find((event) => event.type === "tool_call_update" &&
      event.toolCallId === "call_shell_stream" && event.status === "completed");
    const id = completed?.rawOutput.output_id;
    assert.match(id, /^[a-f0-9]{32}$/u);
    assert.match(completed.content[0].content.text, /Use shell_output/);
    assert.doesNotMatch(completed.content[0].content.text, /clue: FIRST/u);
    const sourceDir = store.shellOutputDirectory(session.id);
    assert.deepEqual(fs.readdirSync(sourceDir), [id]);
    assert.ok(fs.statSync(path.join(sourceDir, id, "stdout.log")).size > 256 * 1024);

    const freshStore = new SessionStore(dataDir);
    const fresh = new HarnessCore(config, freshStore);
    const resumed = await fresh.loadSessionAsync(session.id);
    assert.ok(resumed.messages.some((message) => message.role === "tool" && message.content.includes(id)));
    const read = (target, args) => fresh.runToolCall(target, {
      id: "shell-log-lookup", name: "shell_output", arguments: JSON.stringify({ output_id: id, ...args }),
    }, host, signal, [], []);
    assert.match(await read(resumed, { query: "clue", limit: 1 }), /1 \| clue: FIRST α[\s\S]*"start_line":3/u);
    assert.match(await read(resumed, { query: "clue", start_line: 3 }), /3 \| clue: SECOND β/u);
    assert.match(await read(resumed, { start_line: 2, limit: 1 }), /2 \| second line/u);
    assert.match(await read(resumed, { query: "END_OF_LONG_LINE" }), /44:70001 \| …x+END_OF_LONG_LINE/u);
    assert.match(await read(resumed, { stream: "stderr" }), /diagnostic details/u);
    assert.match(await read(resumed, { output_id: "../unrelated" }), /Invalid shell output ID/u);

    const other = await fresh.newSession(workspace);
    assert.match(await read(other, {}), /not found in this session/u);
    fs.writeFileSync(freshStore.shellOutputDirectory(other.id), "simulate unavailable log directory");
    assert.equal(await fresh.prompt(other, { text: "Run with unavailable log storage" }, host, signal), "end_turn");
    const unsaved = events.findLast((event) => event.type === "tool_call_update" &&
      event.toolCallId === "call_shell_stream" && event.status === "completed");
    assert.equal(unsaved.rawOutput.output_id, undefined);
    assert.match(unsaved.content[0].content.text, /clipped shell output could not be saved/u);
    const fork = await fresh.branchSessionAsync(resumed);
    await freshStore.deleteAsync(resumed.id);
    assert.equal(fs.existsSync(sourceDir), false);
    assert.match(await read(fork, { query: "clue" }), /clue: FIRST α/u);
    await freshStore.deleteAsync(fork.id);
    assert.equal(fs.existsSync(freshStore.shellOutputDirectory(fork.id)), false);
  } finally {
    await model.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("a slow shell log write backpressures only its own pipe", { timeout: 15_000 }, async (t) => {
  const workspace = tempDir("shell-backpressure-ws");
  const dataDir = tempDir("shell-backpressure-data");
  const firstWrite = Promise.withResolvers();
  const releaseWrite = Promise.withResolvers();
  const stderrReceived = Promise.withResolvers();
  const controller = new AbortController();
  const stopped = new Promise((_, reject) => {
    t.signal.addEventListener("abort", () => reject(t.signal.reason), { once: true });
  });
  let running;
  try {
    const stdout = "α".repeat(350_000) + "stdout end";
    const stderr = "β".repeat(180_000) + "stderr end";
    const shellOutputDirectory = new SessionStore(dataDir).shellOutputDirectory("source");
    const open = fs.promises.open;
    t.mock.method(fs.promises, "open", async (...args) => {
      const file = await open(...args);
      if (typeof args[0] === "string" && path.basename(args[0]) === "stdout.log") {
        const write = file.write.bind(file);
        file.write = async (...writeArgs) => {
          firstWrite.resolve();
          await releaseWrite.promise;
          return await write(...writeArgs);
        };
      }
      return file;
    });
    const context = {
      workspace: new Workspace(workspace),
      config: makeConfig(dataDir),
      signal: controller.signal,
    };
    let stdoutSeen = 0;
    let stderrSeen = 0;
    running = executeTool("run_snippet", {
      language: "node",
      content: `
        const { write } = require("node:fs");
        const output = Buffer.from("α".repeat(350_000) + "stdout end");
        function writeNext(offset) {
          if (offset === output.length) return;
          write(1, output, offset, output.length - offset, (error, bytes) => {
            if (error) throw error;
            writeNext(offset + bytes);
          });
        }
        writeNext(0);
        setTimeout(() => process.stderr.write("β".repeat(180_000) + "stderr end"), 150);
      `,
    }, {
      ...context, shellOutputDirectory,
      onOutput: (stream, text) => {
        if (stream === "stdout") stdoutSeen += text.length;
        else stderrSeen += text.length;
        if (stderrSeen === stderr.length) stderrReceived.resolve();
      },
    });
    await Promise.race([firstWrite.promise, stopped]);
    const blockedAt = stdoutSeen;
    const other = await executeTool("run_snippet", { language: "node", content: 'console.log("ready")' }, context);
    assert.equal(other.rawOutput.stdout.trim(), "ready");
    await Promise.race([stderrReceived.promise, stopped]);
    assert.equal(stdoutSeen, blockedAt);
    assert.ok(blockedAt < stdout.length);
    releaseWrite.resolve();
    const result = await running;
    assert.equal(result.isError, false);
    const saved = path.join(shellOutputDirectory, result.rawOutput.output_id);
    assert.equal(await fs.promises.readFile(path.join(saved, "stdout.log"), "utf8"), stdout);
    assert.equal(await fs.promises.readFile(path.join(saved, "stderr.log"), "utf8"), stderr);
  } finally {
    releaseWrite.resolve();
    controller.abort();
    await Promise.race([running?.catch(() => {}), delay(2500, undefined, { ref: false })]);
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("stalled log writes cannot hold up a shell timeout, cancellation, or successful exit", { timeout: 20_000 }, async (t) => {
  const workspace = tempDir("shell-stalled-ws");
  const dataDir = tempDir("shell-stalled-data");
  const gates = new Map();
  const open = fs.promises.open;
  const rm = fs.promises.rm;
  t.mock.method(fs.promises, "open", async (...args) => {
    const file = await open(...args);
    const gate = typeof args[0] === "string" ? gates.get(path.dirname(path.dirname(args[0]))) : undefined;
    if (gate !== undefined && path.basename(args[0]) === "stdout.log") {
      const write = file.write.bind(file);
      file.write = async (...writeArgs) => {
        gate.started.resolve();
        await gate.release.promise;
        return await write(...writeArgs);
      };
    }
    return file;
  });
  t.mock.method(fs.promises, "rm", async (...args) => {
    await rm(...args);
    if (typeof args[0] === "string") gates.get(path.dirname(args[0]))?.cleaned.resolve();
  });

  try {
    for (const outcome of ["timeout", "cancel", "exit"]) {
      const shellOutputDirectory = path.join(dataDir, outcome);
      const gate = { started: Promise.withResolvers(), release: Promise.withResolvers(), cleaned: Promise.withResolvers() };
      gates.set(shellOutputDirectory, gate);
      const controller = new AbortController();
      const running = executeTool("run_snippet", {
        language: "node",
        content: outcome === "exit"
          ? 'process.stdout.write("x".repeat(30_000));'
          : 'process.stdout.write("x".repeat(300_000)); setTimeout(() => {}, 30_000);',
        timeout_ms: outcome === "timeout" ? 2000 : 10_000,
      }, {
        workspace: new Workspace(workspace), config: makeConfig(dataDir), signal: controller.signal, shellOutputDirectory,
      });
      const result = running.then((value) => ({ value }), (error) => ({ error }));
      try {
        await Promise.race([gate.started.promise, delay(5000, undefined, { ref: false }).then(() => assert.fail("log write never started"))]);
        if (outcome === "cancel") controller.abort();
        const finished = await Promise.race([
          result,
          delay(5500, undefined, { ref: false }).then(() => assert.fail(`shell ${outcome} waited for the stalled write`)),
        ]);
        if (outcome === "cancel") {
          assert.equal(finished.error?.name, "AbortError");
        } else {
          assert.equal(finished.value.rawOutput.timedOut, outcome === "timeout");
          assert.equal(finished.value.rawOutput.output_id, undefined);
          assert.match(finished.value.output, /clipped shell output could not be saved/u);
        }
      } finally {
        controller.abort();
        gate.release.resolve();
        await Promise.race([
          Promise.all([result, gate.cleaned.promise]),
          delay(3000, undefined, { ref: false }).then(() => assert.fail("stalled log was not cleaned up")),
        ]);
      }
      assert.deepEqual(await fs.promises.readdir(shellOutputDirectory), []);
    }
  } finally {
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("saved shell output caps each stream separately and reports omitted bytes after a fork", async () => {
  const workspace = tempDir("saved-shell-limit-ws");
  const dataDir = tempDir("saved-shell-limit-data");
  const limit = 32 * 1024 * 1024;
  try {
    fs.writeFileSync(path.join(workspace, "print.mjs"), `
      import { once } from "node:events";
      const chunk = "x".repeat(256 * 1024);
      async function write(stream, text) {
        if (!stream.write(text)) await once(stream, "drain");
      }
      for (let i = 0; i < 127; i++) await write(process.stdout, chunk);
      await write(process.stdout, chunk.slice(1));
      await write(process.stdout, "€after limit\\n");
      for (let i = 0; i < 128; i++) await write(process.stderr, chunk);
    `, "utf8");
    const store = new SessionStore(dataDir);
    const shellOutputDirectory = store.shellOutputDirectory("source");
    const context = {
      workspace: new Workspace(workspace),
      config: makeConfig(dataDir),
      signal: new AbortController().signal,
      shellOutputDirectory,
    };
    const result = await executeTool("run_snippet", { language: "node", path: "print.mjs", timeout_ms: 30_000 }, context);
    assert.equal(result.isError, false, result.output.slice(0, 300));
    const { output_id: id, stdoutBytes, stderrBytes, savedOutputTruncatedStreams } = result.rawOutput;
    assert.match(result.output.slice(-1000), /Saved stdout reached the 32 MiB limit/u);
    assert.match(result.rawOutput.stdout, /€after limit/u);
    assert.equal(stdoutBytes, limit - 1 + Buffer.byteLength("€after limit\n"));
    assert.equal(stderrBytes, limit);
    assert.deepEqual(savedOutputTruncatedStreams, ["stdout"]);

    const dir = path.join(shellOutputDirectory, id);
    assert.equal(fs.statSync(path.join(dir, "stdout.log")).size, limit - 1);
    assert.equal(fs.statSync(path.join(dir, "stderr.log")).size, limit);
    await store.copyShellOutputAsync("source", "fork");
    removeDir(shellOutputDirectory);
    const forkContext = { ...context, shellOutputDirectory: store.shellOutputDirectory("fork") };
    const stdout = await executeTool("shell_output", { output_id: id, start_column: limit - 1 }, forkContext);
    assert.deepEqual(stdout.rawOutput.lines, [`1:${limit - 1} | x`]);
    assert.equal(stdout.rawOutput.truncated, true);
    assert.match(stdout.output, /Later output was omitted/u);
    const stderr = await executeTool("shell_output", { output_id: id, stream: "stderr", limit: 1 }, forkContext);
    assert.equal(stderr.isError, false);
    assert.equal(stderr.rawOutput.truncated, undefined);
  } finally {
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("foreground capture publishes captured output on cancellation and timeout", async () => {
  const workspace = tempDir("saved-shell-stop-ws");
  const dataDir = tempDir("saved-shell-stop-data");
  try {
    const store = new SessionStore(dataDir);
    const args = {
      language: "node",
      content: 'process.stdout.write("before stop\\n" + "x".repeat(300_000)); setTimeout(() => {}, 30_000);',
    };
    const context = { workspace: new Workspace(workspace), config: makeConfig(dataDir) };
    const controller = new AbortController();
    const cancelledDirectory = store.shellOutputDirectory("cancelled");
    let caughtError;
    try {
      await executeTool("run_snippet", { ...args, timeout_ms: 10_000 }, {
        ...context,
        signal: controller.signal,
        shellOutputDirectory: cancelledDirectory,
        onOutput: () => {
          if (fs.existsSync(cancelledDirectory)) controller.abort();
        },
      });
      assert.fail("expected run_snippet to reject with AbortError on cancellation");
    } catch (error) {
      caughtError = error;
    }
    assert.equal(caughtError?.name, "AbortError");
    assert.equal(caughtError?.result?.rawOutput?.cancelled, true);
    assert.match(caughtError?.result?.rawOutput?.output_id, /^[a-f0-9]{32}$/u);
    assert.match(caughtError?.result?.output, /Saved output ID:/u);
    const recoveredCancel = await executeTool(
      "shell_output",
      { output_id: caughtError.result.rawOutput.output_id, limit: 1 },
      { ...context, signal: new AbortController().signal, shellOutputDirectory: cancelledDirectory },
    );
    assert.deepEqual(recoveredCancel.rawOutput.lines, ["1 | before stop"]);

    const timedOutContext = {
      ...context,
      signal: new AbortController().signal,
      shellOutputDirectory: store.shellOutputDirectory("timed-out"),
    };
    const result = await executeTool("run_snippet", { ...args, timeout_ms: 2000 }, timedOutContext);
    assert.equal(result.rawOutput.timedOut, true);
    assert.match(result.rawOutput.output_id, /^[a-f0-9]{32}$/u);
    const recovered = await executeTool("shell_output", { output_id: result.rawOutput.output_id, limit: 1 }, timedOutContext);
    assert.deepEqual(recovered.rawOutput.lines, ["1 | before stop"]);
  } finally {
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("saved shell output pages within long lines and returns every match with context", async () => {
  const workspace = tempDir("saved-shell-pages-ws");
  const dataDir = tempDir("saved-shell-pages-data");
  try {
    const store = new SessionStore(dataDir);
    const shellOutputDirectory = store.shellOutputDirectory("probe");
    const capture = new ShellOutputCapture(shellOutputDirectory);
    const prefix = `${"x".repeat(1999)}😀${"y".repeat(65_533 - 2003)}`;
    const longLine = `${prefix}MATCH first-following-context ${"z".repeat(600)}MATCH second-following-context`;
    await capture.append("stdout", `${longLine}\r\n\r\nlast line`);
    const { id } = await capture.finish(true, new AbortController().signal);
    await capture.discard();
    const context = {
      workspace: new Workspace(workspace), config: makeConfig(dataDir), signal: new AbortController().signal, shellOutputDirectory,
    };
    const read = (args) => executeTool("shell_output", { output_id: id, ...args }, context);

    let position = { start_line: 1, start_column: 1 };
    const excerpts = [];
    for (let page = 0; page < 10; page++) {
      const result = await read(position);
      assert.equal(result.isError, false, result.output);
      const { lines, next_line, next_column } = result.rawOutput;
      if (page === 0) {
        assert.equal(lines[0], `1 | ${"x".repeat(1999)}`);
        assert.match(lines[1], /^1:2000 \| 😀/u);
        assert.equal(next_line, 1);
        assert.ok(next_column > 2000);
        assert.match(result.output, new RegExp(`"start_column":${next_column}`));
      }
      excerpts.push(...lines);
      if (next_line === undefined) break;
      position = { start_line: next_line, start_column: next_column };
    }
    assert.equal(excerpts.filter((row) => /^1[: ]/u.test(row)).map((row) => row.split(" | ")[1]).join(""), longLine);
    assert.deepEqual(excerpts.slice(-2), ["2 | ", "3 | last line"]);

    const first = await read({ query: "MATCH", limit: 1 });
    const secondColumn = longLine.lastIndexOf("MATCH") + 1;
    assert.match(first.rawOutput.lines[0], /MATCH first-following-context/u);
    assert.equal(first.rawOutput.next_line, 1);
    assert.equal(first.rawOutput.next_column, secondColumn);
    const next = await read({ query: "MATCH", start_line: 1, start_column: secondColumn });
    assert.deepEqual(next.rawOutput.lines.map((line) => line.split(" | ")[0]), [`1:${secondColumn}`]);
    assert.match(next.rawOutput.lines[0], /MATCH second-following-context/u);
    assert.equal(next.rawOutput.next_column, undefined);

    const incomplete = new ShellOutputCapture(shellOutputDirectory);
    try {
      await incomplete.append("stdout", "pending batch ".repeat(20_000));
      const partialId = fs.readdirSync(shellOutputDirectory).find((name) => name !== id);
      assert.match(partialId, /^[a-f0-9]{32}$/u);
      assert.match((await read({ output_id: partialId })).output, /not found in this session/u);
      await store.copyShellOutputAsync("probe", "copied");
      assert.deepEqual(fs.readdirSync(store.shellOutputDirectory("copied")), [id]);
    } finally {
      await incomplete.discard();
    }
  } finally {
    removeDir(workspace);
    removeDir(dataDir);
  }
});

async function collectLiveOutput(source) {
  const workspace = tempDir("live-output-ws");
  const dataDir = tempDir("live-output-data");
  fs.writeFileSync(path.join(workspace, "print.mjs"), source);
  const model = await startStreamingModel("node print.mjs");
  try {
    const core = new HarnessCore(makeConfig(dataDir, { baseUrl: model.baseUrl }), new SessionStore(dataDir));
    const updates = [];
    const host = {
      async emit(event) {
        if (event.type === "tool_call_update" && event.status === "in_progress" && event.content !== undefined) updates.push(event);
      },
      requestPermission: async () => "allow",
    };
    const stop = await core.prompt(await core.newSession(workspace), { text: "Run shell" }, host, new AbortController().signal);
    assert.equal(stop, "end_turn");
    return {
      shown: updates.map((event) => event.content[0].content.text),
      deltas: updates.map((event) => event.rawOutput.delta).join(""),
    };
  } finally {
    await model.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
}

test("live command output is grouped and every update shows the output so far", async () => {
  const lines = 60;
  const { shown, deltas } = await collectLiveOutput(
    `for (let i = 1; i <= ${lines}; i++) { console.log("line " + i + " " + "x".repeat(80)); await new Promise((resolve) => setTimeout(resolve, 10)); }`,
  );
  assert.ok(shown.length > 1 && shown.length < lines / 2, `expected grouped updates, got ${shown.length}`);
  for (const text of shown) assert.match(text, /^line 1 /);
  assert.match(shown.at(-1), new RegExp(`line ${lines} x+\\s*$`));
  assert.equal(deltas.match(/^line \d+ /gmu).length, lines);
});

test("live command output shows the last 8,000 characters and passes on every character", async () => {
  const { shown, deltas } = await collectLiveOutput(
    'for (let i = 0; i < 4; i++) { process.stdout.write(String(i).repeat(3000)); await new Promise((resolve) => setTimeout(resolve, 15)); }',
  );
  assert.ok(shown.length > 0);
  assert.equal(shown.at(-1).replace(/\s+$/u, "").at(-1), "3");
  assert.ok(shown.at(-1).length <= 8_000);
  assert.equal(deltas.replace(/\s/gu, ""), ["0", "1", "2", "3"].map((digit) => digit.repeat(3000)).join(""));
});

test("background jobs keep newest output on overflow and tolerate non-fatal PowerShell warnings", async () => {
  const root = tempDir("jobs-tail-ws");
  const dataDir = tempDir("jobs-tail-data");
  const jobs = new ShellJobManager();
  const shell = detectShell();
  try {
    const workspace = new Workspace(root);
    const config = makeConfig(dataDir, { shellTimeoutMs: 5000 });
    const signal = new AbortController().signal;
    const context = { workspace, config, signal, jobs };

    const overflowCmd = shellCommand(
      shell,
      "$chunk = 'A' * 10000; 1..25 | ForEach-Object { Write-Output $chunk }; Write-Output 'TAIL_SENTINEL'",
      "node -e \"process.stdout.write('A'.repeat(250000) + 'TAIL_SENTINEL\\n')\"",
    );
    const started = await executeTool("shell", { command: overflowCmd, background: true }, context);
    assert.equal(started.isError, false);
    const waited = await executeTool(
      "job_wait",
      { job_id: started.rawOutput.job_id, timeout_ms: 10_000 },
      context,
    );
    assert.equal(waited.isError, false);
    assert.match(waited.output, /status: completed/);
    assert.match(waited.output, /TAIL_SENTINEL/);
    assert.match(waited.output, /earlier stdout truncated/);

    if (shell.kind === "powershell") {
      const warningResult = await executeTool(
        "shell",
        { command: "Write-Warning 'non-fatal warning'; Write-Output 'STILL_OK'" },
        context,
      );
      assert.equal(warningResult.isError, false);
      assert.match(warningResult.output, /STILL_OK/);
      assert.match(warningResult.output, /non-fatal warning/);

      const nativeWarnResult = await executeTool(
        "shell",
        { command: "cmd /c 'echo native warning 1>&2 & exit 0'" },
        context,
      );
      assert.equal(nativeWarnResult.isError, false);
      assert.match(nativeWarnResult.output, /native warning/);

      const failingCmdlet = await executeTool(
        "shell",
        { command: "Get-Item 'Z:\\definitely-missing-pocket-harness-path'" },
        context,
      );
      assert.equal(failingCmdlet.isError, true);
    }

    const prevApiKey = process.env.POCKET_HARNESS_API_KEY;
    const prevKeep = process.env.POCKET_TEST_KEEP_ENV;
    process.env.POCKET_HARNESS_API_KEY = "sk-should-not-leak";
    process.env.POCKET_TEST_KEEP_ENV = "visible";
    try {
      const checkEnvCmd = shellCommand(
        shell,
        "Write-Output \"KEY=$($env:POCKET_HARNESS_API_KEY)|KEEP=$($env:POCKET_TEST_KEEP_ENV)\"",
        "printf 'KEY=%s|KEEP=%s\\n' \"$POCKET_HARNESS_API_KEY\" \"$POCKET_TEST_KEEP_ENV\"",
      );
      const fg = await executeTool("shell", { command: checkEnvCmd }, context);
      assert.equal(fg.isError, false);
      assert.match(fg.output, /KEY=\|KEEP=visible/);

      const bgStart = await executeTool("shell", { command: checkEnvCmd, background: true }, context);
      const bgDone = await executeTool("job_wait", { job_id: bgStart.rawOutput.job_id, timeout_ms: 5000 }, context);
      assert.equal(bgDone.isError, false);
      assert.match(bgDone.output, /KEY=\|KEEP=visible/);

      const hookRes = await runHookCommand(checkEnvCmd, root, "{}", 5000, signal);
      assert.equal(hookRes.exitCode, 0);
      assert.match(hookRes.stdout, /KEY=\|KEEP=visible/);
    } finally {
      if (prevApiKey === undefined) delete process.env.POCKET_HARNESS_API_KEY;
      else process.env.POCKET_HARNESS_API_KEY = prevApiKey;
      if (prevKeep === undefined) delete process.env.POCKET_TEST_KEEP_ENV;
      else process.env.POCKET_TEST_KEEP_ENV = prevKeep;
    }
  } finally {
    jobs.closeAll();
    removeDir(root);
    removeDir(dataDir);
  }
});

test("foreground shell timeout fallback reports unconfirmed termination when a descendant keeps pipes open", async () => {
  const root = tempDir("shell-lingering-ws");
  const dataDir = tempDir("shell-lingering-data");
  const pidFile = path.join(root, "descendant.pid");
  const spawnerFile = path.join(root, "spawn-lingering.mjs");
  fs.writeFileSync(
    spawnerFile,
    [
      'import { spawn } from "node:child_process";',
      'import * as fs from "node:fs";',
      'const child = spawn(process.execPath, ["-e", "console.log(\'DESCENDANT_STARTED\'); setTimeout(() => {}, 10000);"], {',
      `  cwd: ${JSON.stringify(os.tmpdir())},`,
      '  detached: true,',
      '  stdio: ["ignore", "inherit", "inherit"],',
      '});',
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
      "child.unref();",
      'console.log("PARENT_EXITED");',
    ].join("\n"),
    "utf8",
  );
  const shell = detectShell();
  const cmd = shellCommand(
    shell,
    `& ${JSON.stringify(process.execPath).replaceAll('"', "'")} '${spawnerFile.replaceAll("'", "''")}'`,
    `${JSON.stringify(process.execPath)} ${JSON.stringify(spawnerFile)}`,
  );
  try {
    const context = {
      workspace: new Workspace(root),
      config: makeConfig(dataDir, { shellTimeoutMs: 1000 }),
      signal: new AbortController().signal,
    };
    const started = Date.now();
    const result = await executeTool("shell", { command: cmd, timeout_ms: 1000 }, context);
    const elapsed = Date.now() - started;
    assert.equal(result.isError, true);
    assert.equal(result.rawOutput.timedOut, true);
    assert.equal(result.rawOutput.terminationUnconfirmed, true);
    const expectedExit = shell.kind === "powershell" ? 1 : 0;
    assert.equal(result.rawOutput.exitCode, expectedExit);
    assert.match(result.output, new RegExp(`exit code: ${expectedExit}`));
    assert.match(result.output, /timed out after 1000 ms; termination could not be confirmed/i);
    assert.doesNotMatch(result.output, /was terminated/i);
    assert.match(result.output, /PARENT_EXITED/);
    assert.ok(elapsed < 6000, `expected fallback timeout promptly, took ${elapsed} ms`);
  } finally {
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
    }
    removeDir(root);
    removeDir(dataDir);
  }
});

test("background job_kill fallback reports unconfirmed termination instead of falsely marking killed", async () => {
  const root = tempDir("bg-kill-unconfirmed-ws");
  const dataDir = tempDir("bg-kill-unconfirmed-data");
  const jobs = new ShellJobManager();
  const pidFile = path.join(root, "descendant.pid");
  const spawnerFile = path.join(root, "spawn-lingering-bg.mjs");
  fs.writeFileSync(
    spawnerFile,
    [
      'import { spawn } from "node:child_process";',
      'import * as fs from "node:fs";',
      'const child = spawn(process.execPath, ["-e", "console.log(\'BG_DESCENDANT_STARTED\'); setTimeout(() => {}, 15000);"], {',
      `  cwd: ${JSON.stringify(os.tmpdir())},`,
      "  detached: true,",
      '  stdio: ["ignore", "inherit", "inherit"],',
      "});",
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
      "child.unref();",
      'console.log("PARENT_EXITED");',
    ].join("\n"),
    "utf8",
  );
  const shell = detectShell();
  const cmd = shellCommand(
    shell,
    `& ${JSON.stringify(process.execPath).replaceAll('"', "'")} '${spawnerFile.replaceAll("'", "''")}'`,
    `${JSON.stringify(process.execPath)} ${JSON.stringify(spawnerFile)}`,
  );
  try {
    const context = {
      workspace: new Workspace(root),
      config: makeConfig(dataDir, { shellTimeoutMs: 5000 }),
      signal: new AbortController().signal,
      jobs,
    };
    const started = await executeTool("shell", { command: cmd, background: true }, context);
    assert.equal(started.isError, false, started.output);
    const jobId = started.rawOutput.job_id;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const snap = jobs.get(jobId);
      if (fs.existsSync(pidFile) && snap?.stdout.includes("PARENT_EXITED")) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(fs.existsSync(pidFile), "expected lingering descendant to start");
    // Give the short-lived spawner process a moment to exit so the detached descendant is orphaned.
    await new Promise((resolve) => setTimeout(resolve, 150));

    const killed = await executeTool("job_kill", { job_id: jobId }, context);
    assert.equal(killed.isError, false);
    assert.equal(killed.output, `Termination requested for background job ${jobId} (exit not yet confirmed).`);

    const waited = await executeTool("job_wait", { job_id: jobId, timeout_ms: 5000 }, context);
    assert.equal(waited.isError, false);
    assert.equal(waited.rawOutput.status, "running");
    assert.equal(waited.rawOutput.terminationUnconfirmed, true);
    assert.match(waited.output, /status: running/);
    assert.match(waited.output, /termination requested; exit not yet confirmed/i);
    assert.equal(jobs.hasRunningJobs(), false);
  } finally {
    jobs.closeAll();
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
    }
    removeDir(root);
    removeDir(dataDir);
  }
});

test("shell preserves C1 text next to ANSI color codes in streamed and final output", async () => {
  const root = tempDir("shell-c1-ws");
  const dataDir = tempDir("shell-c1-data");
  try {
    const shell = detectShell();
    const text = "left\u009b12rright";
    const command = shellCommand(
      shell,
      "[Console]::Write(('left' + [char]155 + '12rright' + [char]27 + '[31mend' + [char]27 + '[0m'))",
      "printf 'left\\302\\23312rright\\033[31mend\\033[0m'",
    );
    let streamed = "";
    const context = {
      workspace: new Workspace(root),
      config: makeConfig(dataDir),
      signal: new AbortController().signal,
      onOutput: (_stream, chunk) => { streamed += chunk; },
    };
    const result = await executeTool("shell", { command }, context);
    assert.equal(result.isError, false, result.output);
    assert.equal(result.rawOutput.stdout, `${text}end`);
    assert.equal(streamed, `${text}end`);

    streamed = "";
    const readyPath = path.join(root, "continue");
    const split = await executeTool("run_snippet", {
      language: "node",
      content: [
        "import { existsSync } from 'node:fs';",
        `process.stdout.write(${JSON.stringify(text + "\x1b[31")});`,
        "const timer = setInterval(() => {",
        `  if (!existsSync(${JSON.stringify(readyPath)})) return;`,
        "  clearInterval(timer);",
        "  process.stdout.write('mend\\x1b[0m');",
        "}, 10);",
      ].join("\n"),
    }, {
      ...context,
      onOutput: (_stream, chunk) => {
        streamed += chunk;
        if (streamed === text) fs.writeFileSync(readyPath, "");
      },
    });
    assert.equal(split.isError, false, split.output);
    assert.equal(split.rawOutput.stdout, `${text}end`);
    assert.equal(streamed, `${text}end`);
  } finally {
    removeDir(root);
    removeDir(dataDir);
  }
});

test("PowerShell Set-Content and Add-Content use compatible default encodings", async () => {
  if (detectShell().kind !== "powershell") return;
  const root = tempDir("pwsh-content-encoding-ws");
  const dataDir = tempDir("pwsh-content-encoding-data");
  try {
    const context = {
      workspace: new Workspace(root),
      config: makeConfig(dataDir),
      signal: new AbortController().signal,
    };
    const writeCommand = "Set-Content mixed.txt 'café'; Add-Content mixed.txt 'thé'";
    fs.writeFileSync(path.join(root, "write.ps1"), `\uFEFF${writeCommand}`, "utf8");
    const writers = [
      ["shell", { command: writeCommand }],
      ["run_snippet", { language: "powershell", content: writeCommand }],
      ["run_snippet", { language: "powershell", path: "write.ps1" }],
    ];
    for (const [tool, args] of writers) {
      const written = await executeTool(tool, args, context);
      assert.equal(written.isError, false, written.output);
      const read = await executeTool("shell", { command: "[Console]::Write((Get-Content mixed.txt) -join '|')" }, context);
      assert.equal(read.isError, false, read.output);
      assert.equal(read.rawOutput.stdout, "café|thé", tool);
      fs.unlinkSync(path.join(root, "mixed.txt"));
    }

    const ascii = await executeTool("shell", {
      command: "Set-Content ascii.txt 'hello'; Add-Content ascii.txt 'café'; [Console]::Write((Get-Content ascii.txt) -join '|')",
    }, context);
    assert.equal(ascii.isError, false, ascii.output);
    assert.equal(ascii.rawOutput.stdout, "hello|café");

    fs.writeFileSync(path.join(root, "utf16.txt"), "\uFEFFcafé\r\n", "utf16le");
    const append = await executeTool("shell", { command: "Get-Item utf16.txt | Add-Content -Value 'thé'" }, context);
    assert.equal(append.isError, false, append.output);
    assert.equal(fs.readFileSync(path.join(root, "utf16.txt"), "utf16le"), "\uFEFFcafé\r\nthé\r\n");
  } finally {
    removeDir(root);
    removeDir(dataDir);
  }
});

test("PowerShell wrapper preserves native exit codes and distinguishes silenced from real PowerShell errors", async () => {
  const shell = detectShell();
  if (shell.kind !== "powershell") return;
  const root = tempDir("pwsh-status-ws");
  const dataDir = tempDir("pwsh-status-data");
  try {
    const context = {
      workspace: new Workspace(root),
      config: makeConfig(dataDir, { shellTimeoutMs: 5000 }),
      signal: new AbortController().signal,
    };
    const cases = [
      ["Get-Item 'Z:\\definitely-missing-ph' -ErrorAction SilentlyContinue", 0, false],
      ["Get-Item 'Z:\\definitely-missing-ph' -ErrorAction Ignore", 0, false],
      ["$ErrorActionPreference = 'SilentlyContinue'; Get-Item 'Z:\\definitely-missing-ph'", 0, false],
      ["Write-Error 'silenced' -ErrorAction SilentlyContinue", 0, false],
      ["cmd /c exit 2; if ($LASTEXITCODE -ne 0) { Write-Output 'checked' }", 0, false],
      ["cmd /c 'echo warn 1>&2 & exit 0'", 0, false],
      ["Get-Item 'Z:\\definitely-missing-ph' 2>$null; Write-Output 'ok'", 0, false],
      ["try { Get-Item 'Z:\\definitely-missing-ph' -ErrorAction Stop } catch {}", 0, false],
      ["cmd /c exit 3", 3, true],
      ["cmd /c 'echo boom 1>&2 & exit 4'", 4, true],
      ["Get-Item 'Z:\\definitely-missing-ph'", 1, true],
      ["Write-Error 'real error'", 1, true],
      ["Get-Item 'Z:\\definitely-missing-ph'; Write-Output 'after'", 1, true],
    ];
    for (const [command, expectedExit, expectedError] of cases) {
      const result = await executeTool("shell", { command }, context);
      assert.equal(result.rawOutput.exitCode, expectedExit, `${command}: ${result.output}`);
      assert.equal(result.isError, expectedError, `${command}: ${result.output}`);
    }

    // Table-formatted objects (like Get-ChildItem and pscustomobject) must flush before exit
    fs.mkdirSync(path.join(root, "node_modules", "typescript-fake"), { recursive: true });
    const gci = await executeTool(
      "shell",
      { command: "Get-ChildItem node_modules -Directory -Filter '*typescript*'" },
      context,
    );
    assert.equal(gci.isError, false, gci.output);
    assert.match(gci.output, /typescript-fake/);
    assert.ok(gci.rawOutput.stdoutBytes > 0);

    const utf8Out = await executeTool("shell", { command: "Write-Output 'café'" }, context);
    assert.equal(utf8Out.isError, false, utf8Out.output);
    assert.match(utf8Out.output, /café/);

    // > and Out-File write UTF-8, so files round-trip cleanly through read_file/edit_file
    const psWrite = await executeTool(
      "shell",
      {
        command: "\"Größe café €`nvalue = 1\" | Out-File -FilePath 'ps-out.txt'; \"Größe café €`nvalue = 1\" > ps-redirect.txt",
      },
      context,
    );
    assert.equal(psWrite.isError, false, psWrite.output);
    for (const file of ["ps-out.txt", "ps-redirect.txt"]) {
      const readPs = await executeTool("read_file", { path: file }, context);
      assert.equal(readPs.isError, false, readPs.output);
      assert.match(readPs.output, /Größe café €/);
      assert.equal(readPs.rawOutput.encoding, undefined);
      const editPs = await executeTool(
        "edit_file",
        { path: file, old_string: "value = 1", new_string: "value = 2" },
        context,
      );
      assert.equal(editPs.isError, false, editPs.output);
      const rereadPs = await executeTool("read_file", { path: file }, context);
      assert.equal(rereadPs.isError, false, rereadPs.output);
      assert.match(rereadPs.output, /Größe café €/);
      assert.match(rereadPs.output, /value = 2/);
    }

    // Rewriting an existing UTF-8 file changes only what was asked, and adds no byte-order mark
    fs.writeFileSync(path.join(root, "ps-keep.txt"), "Größe café €\r\nvalue = 1\r\n");
    const rewrite = await executeTool(
      "shell",
      { command: "(Get-Content ps-keep.txt) -replace 'value = 1', 'value = 2' | Set-Content ps-keep.txt" },
      context,
    );
    assert.equal(rewrite.isError, false, rewrite.output);
    assert.equal(fs.readFileSync(path.join(root, "ps-keep.txt"), "utf8"), "Größe café €\r\nvalue = 2\r\n");

    // Windows PowerShell 5.1 needs an explicit encoding for a BOM-less UTF-8 file.
    const append = await executeTool("shell", { command: "Add-Content ps-keep.txt 'thé' -Encoding utf8" }, context);
    assert.equal(append.isError, false, append.output);
    assert.equal(fs.readFileSync(path.join(root, "ps-keep.txt"), "utf8"), "Größe café €\r\nvalue = 2\r\nthé\r\n");

    // Windows PowerShell 5.1 misreads the quotes and arrow, but must not lose what comes after them
    fs.writeFileSync(path.join(root, "quotes.md"), "He said “go” ← here\nLAST LINE\n");
    const quotes = await executeTool("shell", { command: "Get-Content quotes.md" }, context);
    assert.match(quotes.output, /LAST LINE/);

    // PowerShell errors keep the script line; stderr of a program is passed on as it is
    fs.writeFileSync(path.join(root, "fail.ps1"), "$a = 1\r\n$b = $null\r\n$b.Trim()\r\n");
    for (const [tool, args] of [["shell", { command: ".\\fail.ps1" }], ["run_snippet", { language: "powershell", path: "fail.ps1" }]]) {
      const failed = await executeTool(tool, args, context);
      assert.equal(failed.isError, true, failed.output);
      assert.match(failed.output, /fail\.ps1:3/);
    }
    fs.writeFileSync(path.join(root, "stderr.mjs"), "console.error('first\\n\\nlast');");
    const nativeErr = await executeTool("shell", { command: "node stderr.mjs" }, context);
    assert.match(nativeErr.rawOutput.stderr, /^first\r?\n\r?\nlast\s*$/);

    const writeErr = await executeTool("shell", { command: "Write-Error 'plain error text'" }, context);
    assert.equal(writeErr.isError, true);
    assert.match(writeErr.output, /plain error text/);
  } finally {
    removeDir(root);
    removeDir(dataDir);
  }
});

test("shell reports stream diagnostics, accepts 30-minute foreground timeout, and surfaces unread background job notices", async () => {
  const root = tempDir("jobs-notices-ws");
  const dataDir = tempDir("jobs-notices-data");
  const jobs = new ShellJobManager();
  const shell = detectShell();
  const receivedBodies = [];
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk.toString();
    receivedBodies.push(JSON.parse(raw));
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" } }] })}\n\n`);
    response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  try {
    const workspace = new Workspace(root);
    const config = makeConfig(dataDir, {
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      shellTimeoutMs: 5000,
    });
    const signal = new AbortController().signal;
    const context = { workspace, config, signal, jobs };

    // Stream byte diagnostics for empty vs non-empty output
    const emptyCmd = await executeTool(
      "shell",
      { command: shellCommand(shell, "$null", ":") },
      context,
    );
    assert.equal(emptyCmd.isError, false);
    assert.equal(emptyCmd.rawOutput.stdoutBytes, 0);
    assert.equal(emptyCmd.rawOutput.stderrBytes, 0);
    assert.equal(emptyCmd.rawOutput.stderrNonEmpty, false);
    assert.match(emptyCmd.output, /streams: stdout 0 bytes, stderr 0 bytes/);

    // 30-minute foreground timeout cap is accepted, above 30 minutes is rejected
    const longCapOk = await executeTool(
      "shell",
      { command: shellCommand(shell, "Write-Output 'cap-ok'", "echo cap-ok"), timeout_ms: 1_800_000 },
      context,
    );
    assert.equal(longCapOk.isError, false, longCapOk.output);
    assert.match(longCapOk.output, /cap-ok/);

    const overCap = await executeTool(
      "shell",
      { command: shellCommand(shell, "Write-Output 'no'", "echo no"), timeout_ms: 1_800_001 },
      context,
    );
    assert.equal(overCap.isError, true);
    assert.match(overCap.output, /at most 1800000/);

    // Unread background job completion notice is attached on next model turn and cleared by job_output
    const core = new HarnessCore(config, new SessionStore(dataDir));
    const session = await core.newSession(root);
    const started = session.shellJobs.start(
      shellCommand(shell, "Write-Output ('bg-' + 'output-secret')", "printf '%s%s\\n' 'bg-' 'output-secret'"),
      5000,
      root,
    );
    // Wait until the job finishes without calling markRead
    const deadline = Date.now() + 5000;
    while (session.shellJobs.get(started.id)?.status === "running" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    const finishedSnap = session.shellJobs.get(started.id);
    assert.equal(finishedSnap?.status, "completed");
    assert.equal(finishedSnap?.unread, true);

    const host = {
      async emit() {},
      async requestPermission() { return "allow"; },
      debug() {},
    };
    await core.prompt(session, { text: "Check status" }, host, signal);
    const firstTurnSystems = receivedBodies[0].messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n");
    assert.match(firstTurnSystems, /Finished background shell jobs with unread output/);
    assert.match(firstTurnSystems, new RegExp(started.id));
    // Untrusted stdout must NOT be injected into system messages; only metadata (byte counts) appears
    assert.doesNotMatch(firstTurnSystems, /bg-output-secret/);
    assert.match(firstTurnSystems, /stdout \d+B, stderr \d+B/);

    // Reading job_output marks it read, so the next turn no longer shows the unread notice
    const readOut = await executeTool(
      "job_output",
      { job_id: started.id },
      { workspace, config, signal, jobs: session.shellJobs },
    );
    assert.equal(readOut.isError, false);
    assert.equal(session.shellJobs.get(started.id)?.unread, false);

    await core.prompt(session, { text: "Next turn" }, host, signal);
    const secondTurnSystems = receivedBodies[1].messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n");
    assert.doesNotMatch(secondTurnSystems, /Finished background shell jobs with unread output/);
  } finally {
    jobs.closeAll();
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
    removeDir(dataDir);
  }
});

test("shell yield_ms hands off slow commands, job_wait supports pattern/delta waits, and job_input sends interactive stdin and EOF", async () => {
  const root = tempDir("yield-input-ws");
  const dataDir = tempDir("yield-input-data");
  const jobs = new ShellJobManager();
  const shell = detectShell();
  try {
    const workspace = new Workspace(root);
    const config = makeConfig(dataDir);
    const signal = new AbortController().signal;
    const ctx = { workspace, config, signal, jobs };
    const nodeInline = (code) =>
      shell.kind === "powershell"
        ? `& '${process.execPath.replace(/'/g, "''")}' -e '${code.replace(/'/g, "''")}'`
        : `'${process.execPath}' -e '${code.replace(/'/g, "'\\''")}'`;

    // 1. Fast command finishes within yield_ms without handing off, is removed from job_list, and saves clipped output
    const shellOutputDirectory = new SessionStore(dataDir).shellOutputDirectory("yield-fast");
    const fast = await executeTool(
      "shell",
      { command: nodeInline("console.log('FAST_OK')"), yield_ms: 5000 },
      { ...ctx, commandId: "cmd-yield-fast", shellOutputDirectory },
    );
    assert.equal(fast.isError, false);
    assert.equal(fast.rawOutput.status, "completed");
    assert.equal(fast.rawOutput.commandId, "cmd-yield-fast");
    assert.equal(fast.rawOutput.handedOff, undefined);
    assert.match(fast.output, /FAST_OK/);
    assert.equal(jobs.list().length, 0, "fast yield_ms command should not accumulate in job_list");

    const fastClipped = await executeTool(
      "shell",
      { command: nodeInline("process.stdout.write('YIELD_CLIP_HEAD\\n' + 'x'.repeat(260000))"), yield_ms: 5000 },
      { ...ctx, commandId: "cmd-yield-clipped", shellOutputDirectory },
    );
    assert.equal(fastClipped.isError, false);
    assert.match(fastClipped.rawOutput.output_id ?? "", /^[a-f0-9]{32}$/u);
    assert.match(fastClipped.output, /Saved output ID:/);
    assert.equal(jobs.list().length, 0);
    const recoveredHead = await executeTool(
      "shell_output",
      { output_id: fastClipped.rawOutput.output_id, limit: 1 },
      { ...ctx, shellOutputDirectory },
    );
    assert.equal(recoveredHead.rawOutput.lines[0], "1 | YIELD_CLIP_HEAD");

    // Pre-cancelled commandSignal before yield_ms does not spawn the command
    const preCancelled = new AbortController();
    preCancelled.abort();
    const markerFile = path.join(root, "should-not-exist.txt");
    const preCancelRes = await executeTool(
      "shell",
      {
        command: nodeInline(`require('node:fs').writeFileSync(${JSON.stringify(markerFile)}, 'ran')`),
        yield_ms: 5000,
      },
      { ...ctx, commandId: "cmd-pre-cancelled", commandSignal: preCancelled.signal },
    );
    assert.equal(preCancelRes.isError, true);
    assert.equal(preCancelRes.rawOutput.cancelled, true);
    assert.equal(fs.existsSync(markerFile), false);
    assert.equal(jobs.list().length, 0);

    // 2. Invalid parameter combinations are rejected
    const badCombo = await executeTool(
      "shell",
      { command: nodeInline("console.log('x')"), background: true, yield_ms: 1000 },
      ctx,
    );
    assert.equal(badCombo.isError, true);
    assert.match(badCombo.output, /yield_ms cannot be combined with background/);

    const emptyInput = await executeTool("job_input", { job_id: "job_1" }, ctx);
    assert.equal(emptyInput.isError, true);
    assert.match(emptyInput.output, /Provide "input" or set "eof": true/);

    // 3. Interactive process started via yield_ms hands off cleanly, waits for pattern, accepts input, returns delta, and closes on EOF
    const replScript = path.join(root, "repl.mjs");
    fs.writeFileSync(
      replScript,
      [
        'import * as readline from "node:readline";',
        'process.stdout.write("BOOTING\\n");',
        'setTimeout(() => process.stdout.write("READY_FOR_INPUT\\n"), 900);',
        'const rl = readline.createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  process.stdout.write("ECHO:" + line.trim().toUpperCase() + "\\n");',
        '});',
        'rl.on("close", () => {',
        '  process.stdout.write("BYE_EOF\\n");',
        '  process.exit(0);',
        '});',
      ].join("\n"),
      "utf8",
    );
    const replCmd =
      shell.kind === "powershell"
        ? `& '${process.execPath.replace(/'/g, "''")}' '${replScript.replace(/'/g, "''")}'`
        : `'${process.execPath}' '${replScript}'`;

    const handedOff = await executeTool(
      "shell",
      { command: replCmd, yield_ms: 500 },
      ctx,
    );
    assert.equal(handedOff.isError, false);
    assert.equal(handedOff.rawOutput.status, "running");
    assert.equal(handedOff.rawOutput.handedOff, true);
    assert.equal(handedOff.rawOutput.stdinOpen, true);
    const jobId = handedOff.rawOutput.job_id;
    assert.ok(jobId);

    // Wait for READY_FOR_INPUT pattern with since_last_read: true
    const ready = await executeTool(
      "job_wait",
      { job_id: jobId, timeout_ms: 8000, wait_for_pattern: "READY_FOR_INPUT", since_last_read: true },
      ctx,
    );
    assert.equal(ready.isError, false);
    assert.equal(ready.rawOutput.patternMatched, true);
    assert.equal(ready.rawOutput.since_last_read, true);
    assert.match(ready.output, /wait result: matched pattern/);
    assert.match(ready.rawOutput.stdout, /READY_FOR_INPUT/);

    // Missing pattern timeout reports clear wait result in text
    const missedPattern = await executeTool(
      "job_wait",
      { job_id: jobId, timeout_ms: 1000, wait_for_pattern: "NEVER_APPEARS", since_last_read: true },
      ctx,
    );
    assert.equal(missedPattern.isError, false);
    assert.equal(missedPattern.rawOutput.patternMatched, false);
    assert.match(missedPattern.output, /wait result: pattern not matched before timeout/);

    // Immediate delta read with no new output reports empty delta
    const noNew = await executeTool(
      "job_output",
      { job_id: jobId, since_last_read: true },
      ctx,
    );
    assert.equal(noNew.isError, false);
    assert.equal(noNew.rawOutput.stdout, "");
    assert.match(noNew.output, /\(no new output\)/);

    // Send interactive line via job_input with wait_ms and receive only the new response
    const replied = await executeTool(
      "job_input",
      { job_id: jobId, input: "hello world\n", wait_ms: 5000 },
      ctx,
    );
    assert.equal(replied.isError, false);
    assert.equal(replied.rawOutput.since_last_read, true);
    assert.match(replied.rawOutput.stdout, /ECHO:HELLO WORLD/);
    assert.doesNotMatch(replied.rawOutput.stdout, /READY_FOR_INPUT/);

    // Close stdin with eof: true and wait for exit
    const eofRes = await executeTool(
      "job_input",
      { job_id: jobId, eof: true, wait_ms: 5000 },
      ctx,
    );
    assert.equal(eofRes.isError, false);
    const finalWait = await executeTool(
      "job_wait",
      { job_id: jobId, timeout_ms: 5000 },
      ctx,
    );
    assert.equal(finalWait.rawOutput.status, "completed");
    assert.equal(finalWait.rawOutput.exitCode, 0);
    assert.match(finalWait.rawOutput.stdout, /BYE_EOF/);

    // Sending input to a finished job fails cleanly without consuming unread output
    const unreadJob = jobs.start(nodeInline("console.log('KEEP_UNREAD_DELTA')"), 5000, root);
    await jobs.wait(unreadJob.id, 5000, signal);
    const failedInput = await executeTool(
      "job_input",
      { job_id: unreadJob.id, input: "too late\n", wait_ms: 1000 },
      ctx,
    );
    assert.equal(failedInput.isError, true);
    assert.match(failedInput.output, /is not running/);
    const stillUnread = await executeTool(
      "job_output",
      { job_id: unreadJob.id, since_last_read: true },
      ctx,
    );
    assert.match(stillUnread.rawOutput.stdout, /KEEP_UNREAD_DELTA/);

    // 4. Aborting during yield_ms terminates the job and preserves partial output via AbortedToolResultError
    const abortCtrl = new AbortController();
    const abortPromise = executeTool(
      "shell",
      {
        command: nodeInline("process.stdout.write('YIELD_PARTIAL\\n'); setInterval(() => {}, 1000);"),
        yield_ms: 10_000,
      },
      {
        workspace,
        config,
        signal: abortCtrl.signal,
        jobs,
        onOutput: (_stream, text) => {
          if (text.includes("YIELD_PARTIAL")) abortCtrl.abort();
        },
      },
    );
    let abortErr;
    try {
      await abortPromise;
      assert.fail("expected yield_ms shell call to reject with AbortError");
    } catch (error) {
      abortErr = error;
    }
    assert.equal(abortErr?.name, "AbortError");
    assert.match(abortErr?.result?.output ?? "", /YIELD_PARTIAL/);
    assert.match(abortErr?.result?.output ?? "", /Command cancelled and was terminated/);
  } finally {
    jobs.closeAll();
    removeDir(root);
    removeDir(dataDir);
  }
});

test("explicit timeout ceilings expand to user-configured shellTimeoutMs and shell validates timeout before permission", async () => {
  const root = tempDir("timeout-ceiling-ws");
  const dataDir = tempDir("timeout-ceiling-data");
  const workspace = new Workspace(root);
  const jobs = new ShellJobManager();
  const shell = detectShell();

  // 1. effectiveToolTimeoutMax preserves base limits, expands to larger user config, and caps at MAX_TIMER_DELAY_MS.
  assert.equal(effectiveToolTimeoutMax(MAX_FOREGROUND_TIMEOUT_MS, undefined), 1_800_000);
  assert.equal(effectiveToolTimeoutMax(MAX_FOREGROUND_TIMEOUT_MS, 120_000), 1_800_000);
  assert.equal(effectiveToolTimeoutMax(MAX_FOREGROUND_TIMEOUT_MS, 3_600_000), 3_600_000);
  assert.equal(effectiveToolTimeoutMax(MAX_SUBAGENT_WAIT_TIMEOUT_MS, 120_000), 600_000);
  assert.equal(effectiveToolTimeoutMax(MAX_SUBAGENT_WAIT_TIMEOUT_MS, 1_200_000), 1_200_000);
  assert.equal(effectiveToolTimeoutMax(MAX_FOREGROUND_TIMEOUT_MS, 2_147_483_648), MAX_TIMER_DELAY_MS);
  assert.equal(effectiveToolTimeoutMax(MAX_FOREGROUND_TIMEOUT_MS, Number.NaN), 1_800_000);

  // 2. TOOL_DEFINITIONS schemas allow valid long user-configured timeouts and explain the effective ceiling.
  for (const name of ["shell", "run_snippet", "job_wait", "subagent_wait"]) {
    const def = TOOL_DEFINITIONS.find((tool) => tool.function.name === name);
    assert.ok(def, `missing tool definition for ${name}`);
    const prop = def.function.parameters.properties.timeout_ms;
    assert.equal(prop.maximum, MAX_TIMER_DELAY_MS);
    assert.match(prop.description, /configured shell timeout when higher/i);
    if (name === "shell") {
      assert.match(prop.description, /yield_ms/i);
      assert.match(prop.description, /86400000/i);
    }
  }

  // 3. describeToolCall enforces base limits by default, expands to user-configured shellTimeoutMs,
  // preserves subagent_wait's 10-minute base limit, and preserves background/yield_ms 0..86_400_000 bounds.
  assert.throws(
    () => describeToolCall("shell", { command: "echo hi", timeout_ms: 1_800_001 }, workspace, { shellTimeoutMs: 120_000 }),
    ToolInputError,
  );
  assert.throws(
    () => describeToolCall("shell", { command: "echo hi", timeout_ms: 500 }, workspace, { shellTimeoutMs: 120_000 }),
    ToolInputError,
  );
  assert.throws(
    () => describeToolCall("shell", { command: "echo hi", timeout_ms: "1000" }, workspace, { shellTimeoutMs: 120_000 }),
    ToolInputError,
  );
  assert.equal(
    describeToolCall("shell", { command: "echo hi", timeout_ms: 3_600_000 }, workspace, { shellTimeoutMs: 3_600_000 })
      .rawInput.timeout_ms,
    3_600_000,
  );
  assert.throws(
    () => describeToolCall("shell", { command: "echo hi", timeout_ms: 3_600_001 }, workspace, { shellTimeoutMs: 3_600_000 }),
    ToolInputError,
  );
  assert.equal(
    describeToolCall("run_snippet", { language: "node", content: "console.log(1)", timeout_ms: 3_600_000 }, workspace, { shellTimeoutMs: 3_600_000 })
      .rawInput.timeout_ms,
    3_600_000,
  );
  assert.throws(
    () => describeToolCall("run_snippet", { language: "node", content: "console.log(1)", timeout_ms: 3_600_001 }, workspace, { shellTimeoutMs: 3_600_000 }),
    ToolInputError,
  );
  assert.equal(
    describeToolCall("job_wait", { job_id: "job_1", timeout_ms: 3_600_000 }, workspace, { shellTimeoutMs: 3_600_000 })
      .rawInput.timeout_ms,
    3_600_000,
  );
  assert.throws(
    () => describeToolCall("job_wait", { job_id: "job_1", timeout_ms: 3_600_001 }, workspace, { shellTimeoutMs: 3_600_000 }),
    ToolInputError,
  );
  // subagent_wait keeps its 10-minute base limit for normal defaults, and expands to larger shellTimeoutMs.
  assert.throws(
    () => describeToolCall("subagent_wait", { subagent_id: "sub_1", timeout_ms: 600_001 }, workspace, { shellTimeoutMs: 120_000 }),
    ToolInputError,
  );
  assert.equal(
    describeToolCall("subagent_wait", { subagent_id: "sub_1", timeout_ms: 1_200_000 }, workspace, { shellTimeoutMs: 1_200_000 })
      .rawInput.timeout_ms,
    1_200_000,
  );
  assert.throws(
    () => describeToolCall("subagent_wait", { subagent_id: "sub_1", timeout_ms: 1_200_001 }, workspace, { shellTimeoutMs: 1_200_000 }),
    ToolInputError,
  );
  // Background and auto-handoff (yield_ms) preserve 0..86_400_000 bounds even when shellTimeoutMs is higher.
  assert.equal(
    describeToolCall("shell", { command: "echo bg", background: true, timeout_ms: 0 }, workspace, { shellTimeoutMs: 90_000_000 })
      .rawInput.timeout_ms,
    0,
  );
  assert.equal(
    describeToolCall("shell", { command: "echo y", yield_ms: 1000, timeout_ms: 86_400_000 }, workspace, { shellTimeoutMs: 90_000_000 })
      .rawInput.timeout_ms,
    86_400_000,
  );
  assert.throws(
    () => describeToolCall("shell", { command: "echo bg", background: true, timeout_ms: 86_400_001 }, workspace, { shellTimeoutMs: 90_000_000 }),
    ToolInputError,
  );

  // 4. executeTool honors the expanded explicit ceiling for shell, run_snippet, and job_wait.
  const longConfig = makeConfig(dataDir, { shellTimeoutMs: 3_600_000 });
  const signal = new AbortController().signal;
  const longCtx = { workspace, config: longConfig, signal, jobs };
  const shellRes = await executeTool(
    "shell",
    { command: shellCommand(shell, "Write-Output 'LONG_OK'", "echo LONG_OK"), timeout_ms: 3_600_000 },
    longCtx,
  );
  assert.equal(shellRes.isError, false, shellRes.output);
  assert.match(shellRes.output, /LONG_OK/);
  const shellOver = await executeTool(
    "shell",
    { command: shellCommand(shell, "Write-Output 'NO'", "echo NO"), timeout_ms: 3_600_001 },
    longCtx,
  );
  assert.equal(shellOver.isError, true);
  assert.match(shellOver.output, /at most 3600000/);

  const snippetRes = await executeTool(
    "run_snippet",
    { language: "node", content: "console.log('SNIPPET_LONG_OK')", timeout_ms: 3_600_000 },
    longCtx,
  );
  assert.equal(snippetRes.isError, false, snippetRes.output);
  assert.match(snippetRes.output, /SNIPPET_LONG_OK/);

  const started = jobs.start(shellCommand(shell, "Write-Output 'JOB_LONG_OK'", "echo JOB_LONG_OK"), 0, root);
  const waitRes = await executeTool("job_wait", { job_id: started.id, timeout_ms: 3_600_000 }, longCtx);
  assert.equal(waitRes.isError, false, waitRes.output);
  assert.match(waitRes.output, /JOB_LONG_OK/);

  // 5. End-to-end HarnessCore check: invalid shell timeout_ms fails BEFORE requesting user permission,
  // while an explicit timeout matching a long user shellTimeoutMs requests permission and executes.
  const sockets = new Set();
  let step = 0;
  let requestedTimeout = 1_800_001;
  const server = http.createServer(async (request, response) => {
    for await (const _chunk of request) {
      // drain
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (step === 0) {
      step = 1;
      response.write(
        `data: ${JSON.stringify({
          choices: [{
            index: 0,
            delta: {
              tool_calls: [{
                index: 0,
                id: "call_shell_timeout",
                type: "function",
                function: {
                  name: "shell",
                  arguments: JSON.stringify({
                    command: shellCommand(shell, "Write-Output 'PERM_OK'", "echo PERM_OK"),
                    timeout_ms: requestedTimeout,
                  }),
                },
              }],
            },
            finish_reason: "tool_calls",
          }],
        })}\n\n`,
      );
    } else {
      response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }] })}\n\n`);
    }
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  try {
    // Invalid timeout (1_800_001 with 5s default): rejected before permission prompt.
    let permissionCalls = 0;
    const defaultCore = new HarnessCore(
      makeConfig(dataDir, { baseUrl, shellTimeoutMs: 5_000 }),
      new SessionStore(dataDir, { snapshotFsync: false }),
    );
    const defaultSession = await defaultCore.newSession(root);
    await defaultCore.prompt(
      defaultSession,
      { text: "run shell" },
      {
        async emit() {},
        async requestPermission() {
          permissionCalls += 1;
          return "allow";
        },
        debug() {},
      },
      signal,
    );
    assert.equal(permissionCalls, 0, "invalid shell timeout_ms must be rejected before permission prompt");
    const toolErrMsg = defaultSession.messages.find((message) => message.role === "tool");
    assert.match(String(toolErrMsg?.content ?? ""), /at most 1800000/);

    // Valid long explicit timeout matching user-configured 1-hour shellTimeoutMs: asks permission and succeeds.
    step = 0;
    requestedTimeout = 3_600_000;
    permissionCalls = 0;
    const longCore = new HarnessCore(
      makeConfig(dataDir, { baseUrl, shellTimeoutMs: 3_600_000 }),
      new SessionStore(dataDir, { snapshotFsync: false }),
    );
    const longSession = await longCore.newSession(root);
    await longCore.prompt(
      longSession,
      { text: "run long shell" },
      {
        async emit() {},
        async requestPermission() {
          permissionCalls += 1;
          return "allow";
        },
        debug() {},
      },
      signal,
    );
    assert.equal(permissionCalls, 1, "valid explicit timeout within configured shellTimeoutMs should proceed to permission");
    const toolOkMsg = longSession.messages.find((message) => message.role === "tool");
    assert.match(String(toolOkMsg?.content ?? ""), /PERM_OK/);
  } finally {
    jobs.closeAll();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
    removeDir(dataDir);
  }
});
