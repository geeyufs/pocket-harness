import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { buildAcpUsageUpdate } from "../dist/acp/helpers.js";
import { HarnessCore } from "../dist/agent.js";
import {
  CliHost,
  formatContextUsagePercent,
  formatTokenBreakdown,
  formatTurnTokenSummary,
  formatUsageReport,
} from "../dist/cliHost.js";
import { addTokenUsage } from "../dist/llm.js";
import { SessionStore } from "../dist/sessionStore.js";

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pocket-harness-tokens-${name}-`));
}

function startFakeLlmServer(responses) {
  let index = 0;
  const requestHeaders = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      if (req.method === "GET" && req.url?.endsWith("/models")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "fake-model", context_length: 100000 }] }));
        return;
      }
      requestHeaders.push(req.headers);
      const next = responses[Math.min(index, responses.length - 1)];
      index += 1;
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
      });
      const content = next.content ?? "ok";
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl_${index}`,
          model: "fake-model",
          choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl_${index}`,
          model: "fake-model",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          ...(next.usage === undefined ? {} : { usage: next.usage }),
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        requestHeaders,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function runCli(args, options = {}) {
  const cliPath = path.resolve("dist", "cli.js");
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: options.cwd ?? process.cwd(),
      env: { ...process.env, ...(options.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin);
    }
    child.stdin.end();
  });
}

function runInteractiveCli(args, lines, options = {}) {
  const cliPath = path.resolve("dist", "cli.js");
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: options.cwd ?? process.cwd(),
      env: { ...process.env, ...(options.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let sent = 0;
    let promptCursor = 0;
    const maybeSendNext = () => {
      while (sent < lines.length) {
        const promptIndex = stderr.indexOf("› ", promptCursor);
        if (promptIndex === -1) break;
        promptCursor = promptIndex + 2;
        child.stdin.write(`${lines[sent]}\n`);
        sent += 1;
        if (sent === lines.length) {
          child.stdin.end();
        }
      }
    };
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
      maybeSendNext();
    });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("addTokenUsage accumulates valid counts, omits missing fields, and rejects hostile values", async () => {
  assert.equal(addTokenUsage(undefined, undefined), undefined);
  assert.equal(addTokenUsage(undefined, { totalTokens: -5 }), undefined);
  assert.equal(addTokenUsage(undefined, { totalTokens: 12.5 }), undefined);
  assert.equal(addTokenUsage(undefined, { totalTokens: Number.NaN }), undefined);

  const first = addTokenUsage(undefined, {
    totalTokens: 150,
    inputTokens: 100,
    outputTokens: 50,
    cachedReadTokens: 40,
  });
  assert.deepEqual(first, {
    totalTokens: 150,
    inputTokens: 100,
    outputTokens: 50,
    cachedReadTokens: 40,
  });

  const second = addTokenUsage(first, {
    totalTokens: 250,
    inputTokens: 180,
    outputTokens: 70,
    thoughtTokens: 30,
    cachedWriteTokens: 15,
  });
  assert.deepEqual(second, {
    totalTokens: 400,
    inputTokens: 280,
    outputTokens: 120,
    cachedReadTokens: 40,
    cachedWriteTokens: 15,
    thoughtTokens: 30,
  });

  // Invalid delta leaves current intact
  assert.deepEqual(addTokenUsage(second, { totalTokens: Number.POSITIVE_INFINITY }), second);

  // Huge values saturate at MAX_SAFE_INTEGER instead of losing integer safety
  const saturated = addTokenUsage(
    { totalTokens: Number.MAX_SAFE_INTEGER - 5, inputTokens: Number.MAX_SAFE_INTEGER - 2 },
    { totalTokens: 20, inputTokens: 10 },
  );
  assert.equal(saturated.totalTokens, Number.MAX_SAFE_INTEGER);
  assert.equal(saturated.inputTokens, Number.MAX_SAFE_INTEGER);
});

test("SessionStore persists tokenUsage in full sessions and summaries, and ignores invalid data", async () => {
  const dataDir = tempDir("store");
  const workspace = tempDir("store-ws");
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const now = new Date().toISOString();
    await store.saveAsync({
      id: "ph_tok1",
      cwd: workspace,
      additionalDirectories: [],
      createdAt: now,
      updatedAt: now,
      title: "Token session",
      contextUsedTokens: 320,
      tokenUsage: {
        totalTokens: 1450,
        inputTokens: 1000,
        outputTokens: 450,
        cachedReadTokens: 600,
        thoughtTokens: 120,
      },
      messages: [],
      transcript: [],
    });

    const loaded = await store.loadAsync("ph_tok1");
    assert.deepEqual(loaded.tokenUsage, {
      totalTokens: 1450,
      inputTokens: 1000,
      outputTokens: 450,
      cachedReadTokens: 600,
      thoughtTokens: 120,
    });

    const listed = (await store.listAsync()).find((entry) => entry.id === "ph_tok1");
    assert.ok(listed);
    assert.deepEqual(listed.tokenUsage, loaded.tokenUsage);

    // Corrupted/hostile tokenUsage in a saved snapshot should be dropped cleanly
    await store.saveAsync({
      id: "ph_badtok",
      cwd: workspace,
      additionalDirectories: [],
      createdAt: now,
      updatedAt: now,
      messages: [],
      transcript: [],
    });
    const badPath = path.join(dataDir, "sessions", "ph_badtok.json");
    const badJson = JSON.parse(fs.readFileSync(badPath, "utf8"));
    badJson.tokenUsage = { totalTokens: -10, inputTokens: "nope" };
    fs.writeFileSync(badPath, JSON.stringify(badJson));
    const badLoaded = await store.loadAsync("ph_badtok");
    assert.equal(badLoaded.tokenUsage, undefined);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("HarnessCore accumulates running token totals across turns, preserves on undo, and resets on branch", async () => {
  const dataDir = tempDir("core");
  const workspace = tempDir("core-ws");
  const server = await startFakeLlmServer([
    {
      content: "First answer",
      usage: {
        prompt_tokens: 100,
        completion_tokens: 40,
        total_tokens: 140,
        prompt_tokens_details: { cached_tokens: 50 },
        completion_tokens_details: { reasoning_tokens: 10 },
      },
    },
    {
      content: "Second answer",
      usage: {
        prompt_tokens: 220,
        completion_tokens: 60,
        total_tokens: 280,
        prompt_tokens_details: { cached_tokens: 100 },
      },
    },
  ]);
  try {
    const config = {
      baseUrl: server.baseUrl,
      apiKey: "test-key",
      model: "fake-model",
      apiStyle: "chat",
      reasoningEffort: "off",
      requestTimeoutMs: 10000,
      dataDir,
      contextWindow: 100000,
      sessionIdHeaders: ["CommandCode-Session-Id"],
    };
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    const host = {
      emit: async () => {},
      requestPermission: async () => "allow",
    };

    await core.prompt(session, { text: "hello" }, host, new AbortController().signal);
    assert.deepEqual(session.tokenUsage, {
      totalTokens: 140,
      inputTokens: 100,
      outputTokens: 40,
      cachedReadTokens: 50,
      thoughtTokens: 10,
    });

    await core.prompt(session, { text: "again" }, host, new AbortController().signal);
    assert.deepEqual(session.tokenUsage, {
      totalTokens: 420,
      inputTokens: 320,
      outputTokens: 100,
      cachedReadTokens: 150,
      thoughtTokens: 10,
    });

    // Reloading from disk preserves cumulative totals
    const reloaded = await core.loadSessionAsync(session.id);
    assert.deepEqual(reloaded.tokenUsage, {
      totalTokens: 420,
      inputTokens: 320,
      outputTokens: 100,
      cachedReadTokens: 150,
      thoughtTokens: 10,
    });

    // Undo does not erase already-spent tokens
    await core.undoSession(session);
    assert.deepEqual(session.tokenUsage, {
      totalTokens: 420,
      inputTokens: 320,
      outputTokens: 100,
      cachedReadTokens: 150,
      thoughtTokens: 10,
    });

    // Branching starts a fresh token counter for the new branch
    const branch = await core.branchSessionAsync(session, "Branch");
    assert.equal(branch.tokenUsage, undefined);
  } finally {
    await server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("CliHost formats and prints turn token summaries once per turn", async () => {
  assert.equal(
    formatTokenBreakdown({
      totalTokens: 1240,
      inputTokens: 920,
      outputTokens: 320,
      cachedReadTokens: 400,
      thoughtTokens: 50,
    }),
    "1,240 (920 in, 320 out, 50 reasoning, 400 cached)",
  );

  assert.equal(
    formatTurnTokenSummary(
      { totalTokens: 500, inputTokens: 300, outputTokens: 200 },
      { totalTokens: 1500, inputTokens: 900, outputTokens: 600 },
      { used: 4500, size: 200000 },
    ),
    "  [tokens] turn: 500 (300 in, 200 out) | session: 1,500 total | context: 4,500 / 200,000\n",
  );

  const emptyReport = formatUsageReport({ contextWindow: 100000 });
  assert.match(emptyReport, /context: 0 \/ 100,000 tokens \(0%\)/u);
  assert.match(emptyReport, /session tokens: none recorded yet/u);

  const host = new CliHost("fake-model", true, { isTTY: false });
  const stderrChunks = [];
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk) => {
    stderrChunks.push(String(chunk));
    return true;
  };
  try {
    host.startTurn();
    host.emit({ type: "token_usage", usage: { totalTokens: 100, inputTokens: 70, outputTokens: 30 } });
    host.emit({ type: "token_usage", usage: { totalTokens: 200, inputTokens: 140, outputTokens: 60 } });
    host.emit({ type: "usage_update", used: 350, size: 100000 });
    host.endTurn({ totalTokens: 300, inputTokens: 210, outputTokens: 90 });
    // Second endTurn should not double-print
    host.endTurn({ totalTokens: 300, inputTokens: 210, outputTokens: 90 });

    // Turn without any token_usage emits nothing
    host.startTurn();
    host.endTurn();

    // Background or out-of-turn token_usage is excluded from turn summary,
    // while still reflected when passed in sessionUsage on the next turn.
    host.emit({ type: "token_usage", usage: { totalTokens: 99, inputTokens: 60, outputTokens: 39 } });
    host.startTurn();
    host.emit({
      type: "token_usage",
      background: true,
      usage: { totalTokens: 80, inputTokens: 50, outputTokens: 30 },
    });
    host.emit({ type: "token_usage", usage: { totalTokens: 120, inputTokens: 80, outputTokens: 40 } });
    host.endTurn({ totalTokens: 200, inputTokens: 130, outputTokens: 70 });
  } finally {
    process.stderr.write = origStderrWrite;
  }
  assert.equal(stderrChunks.length, 2);
  assert.equal(
    stderrChunks[0],
    "  [tokens] turn: 300 (210 in, 90 out) | context: 350 / 100,000\n",
  );
  assert.equal(
    stderrChunks[1],
    "  [tokens] turn: 120 (80 in, 40 out) | session: 200 total\n",
  );
});

test("out-of-turn sampleMcp and persisted background usage survive session reload", async () => {
  const dataDir = tempDir("bg-usage");
  const workspace = tempDir("bg-usage-ws");
  const server = await startFakeLlmServer([
    {
      content: "Sampled reply",
      usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 },
    },
  ]);
  try {
    const config = {
      baseUrl: server.baseUrl,
      apiKey: "test-key",
      model: "fake-model",
      apiStyle: "chat",
      reasoningEffort: "off",
      requestTimeoutMs: 10000,
      dataDir,
      contextWindow: 100000,
      sessionIdHeaders: ["CommandCode-Session-Id"],
    };
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);

    await core.sampleMcp(
      session,
      { messages: [{ role: "user", content: { type: "text", text: "ping" } }] },
      new AbortController().signal,
    );
    assert.equal(server.requestHeaders.at(-1)["commandcode-session-id"], session.id);
    core.recordTokenUsage(
      session,
      { totalTokens: 50, inputTokens: 35, outputTokens: 15 },
      { persist: true },
    );

    const reloaded = await core.loadSessionAsync(session.id);
    assert.deepEqual(reloaded.tokenUsage, {
      totalTokens: 150,
      inputTokens: 115,
      outputTokens: 35,
    });

    // While a prompt is active, background recordTokenUsage updates memory
    // without persisting an incomplete mid-turn message list to disk.
    session.activePrompts = 1;
    session.messages.push({
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: "{}" } }],
    });
    core.recordTokenUsage(
      session,
      { totalTokens: 40, inputTokens: 30, outputTokens: 10 },
      { persist: true },
    );
    assert.equal(session.tokenUsage.totalTokens, 190);
    const onDisk = await core.loadSessionAsync(session.id);
    assert.equal(onDisk.tokenUsage.totalTokens, 150);
    assert.equal(onDisk.messages.length, 0);

    // MCP sampling triggered by an active subagent attributes tokens only to
    // the child session, keeping parent totals separate, and distinguishes background vs foreground.
    session.activePrompts = 0;
    session.messages.pop();
    const child = await core.newSession(workspace, undefined, undefined, { subagentParentSessionId: session.id });
    session.activeSubagents = new Set([child]);
    const samplingFlags = [];
    const samplingTargets = [];
    await core.sampleMcp(
      session,
      { messages: [{ role: "user", content: { type: "text", text: "child ping" } }] },
      new AbortController().signal,
      async (_result, meta) => {
        samplingFlags.push(meta.background);
        samplingTargets.push({ sessionId: meta.sessionId, isSubagent: meta.isSubagent });
      },
      child.id,
    );
    assert.equal(server.requestHeaders.at(-1)["commandcode-session-id"], child.id);
    child.isBackgroundSubagent = true;
    await core.sampleMcp(
      session,
      { messages: [{ role: "user", content: { type: "text", text: "bg child ping" } }] },
      new AbortController().signal,
      async (_result, meta) => {
        samplingFlags.push(meta.background);
        samplingTargets.push({ sessionId: meta.sessionId, isSubagent: meta.isSubagent });
      },
      child.id,
    );
    await core.sampleMcp(
      session,
      { messages: [{ role: "user", content: { type: "text", text: "unsolicited ping" } }] },
      new AbortController().signal,
      async (_result, meta) => {
        samplingFlags.push(meta.background);
        samplingTargets.push({ sessionId: meta.sessionId, isSubagent: meta.isSubagent });
      },
      undefined,
    );
    assert.deepEqual(samplingFlags, [false, true, true]);
    assert.deepEqual(samplingTargets, [
      { sessionId: child.id, isSubagent: true },
      { sessionId: child.id, isSubagent: true },
      { sessionId: session.id, isSubagent: false },
    ]);
    assert.equal((await core.loadSessionAsync(child.id)).tokenUsage.totalTokens, 200);
    assert.equal((await core.loadSessionAsync(session.id)).tokenUsage.totalTokens, 290);
  } finally {
    await server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("CLI shows token summary after replies, in /usage, and in /sessions and sessions command", async () => {
  const dataDir = tempDir("cli");
  const workspace = tempDir("cli-ws");
  const server = await startFakeLlmServer([
    {
      content: "Hello from fake model",
      usage: {
        prompt_tokens: 120,
        completion_tokens: 30,
        total_tokens: 150,
        prompt_tokens_details: { cached_tokens: 40 },
      },
    },
    {
      content: "Second reply",
      usage: {
        prompt_tokens: 200,
        completion_tokens: 50,
        total_tokens: 250,
      },
    },
  ]);
  const env = {
    POCKET_HARNESS_NO_CONFIG: "1",
    POCKET_HARNESS_BASE_URL: server.baseUrl,
    POCKET_HARNESS_API_KEY: "test-key",
    POCKET_HARNESS_MODEL: "fake-model",
    POCKET_HARNESS_API_STYLE: "chat",
    POCKET_HARNESS_DATA_DIR: dataDir,
  };
  try {
    // 1. One-shot run: stdout has reply only, stderr has [tokens] summary
    const oneShot = await runCli(["run", "--cwd", workspace, "--yes", "--no-title", "say hi"], { env });
    assert.equal(oneShot.code, 0, oneShot.stderr);
    assert.equal(oneShot.stdout.trim(), "Hello from fake model");
    assert.match(oneShot.stderr, /\[tokens\] turn: 150 \(120 in, 30 out, 40 cached\)/u);

    // 2. `pocket-harness sessions` includes token totals
    const sessionsOut = await runCli(["sessions"], { env });
    assert.equal(sessionsOut.code, 0, sessionsOut.stderr);
    assert.match(sessionsOut.stdout, /\t150 tokens\t/u);

    // 3. Interactive mode: /usage before turn, send prompt, /usage after turn, /sessions
    const interactive = await runInteractiveCli(
      ["--cwd", workspace, "--yes", "--no-title"],
      ["/usage", "hello again", "/usage", "/sessions", "/exit"],
      { env },
    );
    assert.equal(interactive.code, 0, interactive.stderr);
    assert.match(interactive.stdout, /Second reply/u);
    assert.match(interactive.stderr, /session tokens: none recorded yet/u);
    assert.match(interactive.stderr, /\[tokens\] turn: 250 \(200 in, 50 out\)/u);
    assert.match(interactive.stderr, /session tokens: 250 total/u);
    assert.match(interactive.stderr, /\s+input: 200/u);
    assert.match(interactive.stderr, /\s+output: 50/u);
    assert.match(interactive.stderr, /\t250 tokens\t/u);
    assert.match(interactive.stderr, /\t150 tokens\t/u);
  } finally {
    await server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("usage display shows total context percentage with parenthetical input-limit percentage only when separate", async () => {
  // Exact spec example: 250k used, 1M context, 500k input limit -> 25% (50% input).
  assert.equal(formatContextUsagePercent(250_000, 1_000_000, 500_000), "25% (50% input)");
  assert.equal(formatContextUsagePercent(0, 1_000_000, 500_000), "0% (0% input)");
  assert.equal(formatContextUsagePercent(600_000, 1_000_000, 500_000), "60% (120% input)");
  assert.equal(formatContextUsagePercent(5_000_000, 1_000, 500), "999% (999% input)");

  // Single gauge retained when there is no separate input limit or hostile/invalid values.
  assert.equal(formatContextUsagePercent(250_000, 1_000_000), "25%");
  assert.equal(formatContextUsagePercent(250_000, 1_000_000, 1_000_000), "25%");
  assert.equal(formatContextUsagePercent(250_000, 1_000_000, 1_500_000), "25%");
  assert.equal(formatContextUsagePercent(250_000, 1_000_000, 0), "25%");
  assert.equal(formatContextUsagePercent(250_000, 1_000_000, -100), "25%");
  assert.equal(formatContextUsagePercent(250_000, 1_000_000, Number.NaN), "25%");

  // /usage report formatting: dual gauge when separate, unchanged single gauge otherwise.
  const dualReport = formatUsageReport({
    contextUsed: 250_000,
    contextWindow: 1_000_000,
    inputLimit: 500_000,
  });
  assert.match(dualReport, /^context: 250,000 \/ 1,000,000 tokens — 25% \(50% input\)\n/u);
  assert.match(dualReport, /\n  input limit: 500,000 tokens\n/u);

  const singleReport = formatUsageReport({
    contextUsed: 250_000,
    contextWindow: 1_000_000,
    inputLimit: 1_000_000,
  });
  assert.match(singleReport, /^context: 250,000 \/ 1,000,000 tokens \(25%\)\n/u);
  assert.doesNotMatch(singleReport, /input limit:/u);

  // End-of-turn summary and CliHost forward inputLimit for dual gauge and preserve single gauge otherwise.
  assert.equal(
    formatTurnTokenSummary(
      { totalTokens: 500, inputTokens: 300, outputTokens: 200 },
      undefined,
      { used: 250_000, size: 1_000_000, inputLimit: 500_000 },
    ),
    "  [tokens] turn: 500 (300 in, 200 out) | context: 250,000 / 1,000,000 — 25% (50% input)\n",
  );
  assert.equal(
    formatTurnTokenSummary(
      { totalTokens: 500, inputTokens: 300, outputTokens: 200 },
      undefined,
      { used: 250_000, size: 1_000_000, inputLimit: 1_000_000 },
    ),
    "  [tokens] turn: 500 (300 in, 200 out) | context: 250,000 / 1,000,000\n",
  );

  const host = new CliHost("split-model", true, { isTTY: false });
  const stderrChunks = [];
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk) => {
    stderrChunks.push(String(chunk));
    return true;
  };
  try {
    host.startTurn();
    host.emit({ type: "token_usage", usage: { totalTokens: 500, inputTokens: 300, outputTokens: 200 } });
    host.emit({ type: "usage_update", used: 250_000, size: 1_000_000, inputLimit: 500_000 });
    host.endTurn();
  } finally {
    process.stderr.write = origStderrWrite;
  }
  assert.deepEqual(stderrChunks, [
    "  [tokens] turn: 500 (300 in, 200 out) | context: 250,000 / 1,000,000 — 25% (50% input)\n",
  ]);

  // ACP usage_update keeps total context window as `size` and carries separate `inputLimit` in `_meta`.
  assert.deepEqual(
    buildAcpUsageUpdate({
      used: 250_000,
      size: 1_000_000,
      inputLimit: 500_000,
      cacheUsage: { cachedPromptTokens: 100_000 },
    }),
    {
      sessionUpdate: "usage_update",
      used: 250_000,
      size: 1_000_000,
      _meta: {
        cacheUsage: { cachedPromptTokens: 100_000 },
        inputLimit: 500_000,
      },
    },
  );
  assert.deepEqual(
    buildAcpUsageUpdate({
      used: 250_000,
      size: 1_000_000,
      inputLimit: 1_000_000,
    }),
    {
      sessionUpdate: "usage_update",
      used: 250_000,
      size: 1_000_000,
    },
  );

  // End-to-end CLI check: 250k used with 1M total context and 500k input limit prints 25% (50% input).
  const dataDir = tempDir("cli-split");
  const workspace = tempDir("cli-split-ws");
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      if (req.method === "GET" && req.url?.endsWith("/models")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                id: "split-1m",
                context_length: 1_000_000,
                input_limit: 500_000,
                max_output_tokens: 128_000,
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "OK" } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      res.write(
        `data: ${JSON.stringify({
          choices: [],
          usage: { prompt_tokens: 250_000, completion_tokens: 10, total_tokens: 250_010 },
        })}\n\n`,
      );
      res.end("data: [DONE]\n\n");
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const env = {
    POCKET_HARNESS_NO_CONFIG: "1",
    POCKET_HARNESS_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
    POCKET_HARNESS_API_KEY: "test-key",
    POCKET_HARNESS_MODEL: "split-1m",
    POCKET_HARNESS_API_STYLE: "chat",
    POCKET_HARNESS_DATA_DIR: dataDir,
  };
  try {
    const interactive = await runInteractiveCli(
      ["--cwd", workspace, "--yes", "--no-title"],
      ["hello", "/usage", "/exit"],
      { env },
    );
    assert.equal(interactive.code, 0, interactive.stderr);
    assert.match(interactive.stderr, /context: 250,\d{3} \/ 1,000,000 — 25% \(50% input\)/u);
    assert.match(interactive.stderr, /context: 250,\d{3} \/ 1,000,000 tokens — 25% \(50% input\)/u);
    assert.match(interactive.stderr, /  input limit: 500,000 tokens/u);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
