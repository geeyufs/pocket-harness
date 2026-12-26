import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { HarnessCore } from "../dist/agent.js";
import { loadConfig } from "../dist/config.js";
import { buildSystemPrompt } from "../dist/prompt.js";
import { Workspace } from "../dist/workspace.js";

test("instruction diagnostics count scanned directories without changing the prompt", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-discovery-"));
  try {
    fs.mkdirSync(path.join(root, "a", "nested"), { recursive: true });
    fs.mkdirSync(path.join(root, "ignored"));
    fs.mkdirSync(path.join(root, "node_modules"));
    fs.writeFileSync(path.join(root, ".gitignore"), "ignored/\n");
    fs.writeFileSync(path.join(root, "AGENTS.md"), "private instruction");
    fs.writeFileSync(path.join(root, "a", "AGENTS.md"), "nested instruction");
    const workspace = new Workspace(root);
    const entries = [];
    const debugPrompt = buildSystemPrompt(workspace, undefined, { debug: (line) => entries.push(line) });
    assert.equal(debugPrompt, buildSystemPrompt(workspace));
    assert.match(entries.join("\n"), /instruction discovery started roots=1/u);
    assert.match(entries.join("\n"), /instruction discovery finished directories=\d+ files=\d+ subfolders=\d+ duration_ms=\d+/u);
    assert.match(entries.join("\n"), /skill discovery count=\d+ duration_ms=\d+/u);
    assert.match(entries.join("\n"), /system prompt built duration_ms=\d+/u);
    assert.doesNotMatch(entries.join("\n"), /private instruction|nested instruction/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("instruction discovery does not scan nested directories at startup", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-discovery-cap-"));
  try {
    for (let index = 0; index < 105; index++) {
      const folder = path.join(root, String(index).padStart(3, "0"));
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, "AGENTS.md"), `rule ${index}`);
    }
    const entries = [];
    const result = buildSystemPrompt(new Workspace(root), undefined, { debug: (line) => entries.push(line) });
    assert.doesNotMatch(result, /rule 0/u);
    const match = /instruction discovery finished directories=(\d+) files=\d+/u.exec(entries.join("\n"));
    assert.ok(match);
    assert.ok(Number(match[1]) < 105);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("session setup reports a failed initial save and keeps the error", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-setup-failure-"));
  try {
    const dataDir = path.join(root, "data");
    const workspace = path.join(root, "workspace");
    fs.mkdirSync(workspace);
    const config = { ...loadConfig({ noConfig: true }).config, debug: false, sessionsLog: true, dataDir };
    const core = new HarnessCore(config, { async saveAsync() { throw new Error("save failure"); } });
    await assert.rejects(async () => await core.newSession(workspace), /save failure/u);
    const log = fs.readFileSync(path.join(dataDir, "sessions.log"), "utf8");
    assert.match(log, /session setup started roots=1/u);
    assert.match(log, /workspace setup duration_ms=\d+/u);
    assert.match(log, /initial session save .*status=failed duration_ms=\d+/u);
    assert.doesNotMatch(log, /session setup finished/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("newSession skips saving when persist is false and reuses discovered skills", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-setup-skills-"));
  try {
    const dataDir = path.join(root, "data");
    const workspace = path.join(root, "workspace");
    const skillDir = path.join(workspace, ".pocket-harness", "skills", "fast-check");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: fast-check\ndescription: Run fast check\n---\nInstructions.\n",
    );
    let saves = 0;
    const config = { ...loadConfig({ noConfig: true }).config, debug: false, dataDir };
    const core = new HarnessCore(config, { save() { saves += 1; } });

    const deferred = await core.newSession(workspace, [], undefined, { persist: false });
    assert.equal(saves, 0);
    assert.ok(deferred.discoveredSkills?.some((skill) => skill.id === "fast-check"));

    const disabled = await core.newSession(workspace, [], undefined, {
      persist: false,
      disabledTools: ["skill"],
    });
    assert.deepEqual(disabled.discoveredSkills, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ACP session/new overlaps model catalog grace wait with MCP connection", async () => {
  const http = await import("node:http");
  const { createAcpApp } = await import("../dist/acp.js");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-overlap-"));
  const dataDir = path.join(root, "data");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true });

  let modelsDelayMs = 0;
  const mcpDelayMs = 220;
  let includeLiveModel = false;
  const releaseLiveCatalog = Promise.withResolvers();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.url === "/v1/models") {
        const models = includeLiveModel
          ? [{ id: "fake-model", context_length: 64000 }, { id: "live-only-model", context_length: 64000 }]
          : [{ id: "fake-model", context_length: 64000 }];
        const sendModels = () => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: models }));
        };
        if (includeLiveModel) void releaseLiveCatalog.promise.then(sendModels);
        else setTimeout(sendModels, modelsDelayMs);
        return;
      }
      if (req.url === "/mcp") {
        if (req.method !== "POST") {
          res.writeHead(405);
          res.end();
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (body.method === "initialize") {
          setTimeout(() => {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                protocolVersion: "2025-06-18",
                capabilities: { tools: {} },
                serverInfo: { name: "slow-mcp", version: "1.0.0" },
              },
            }));
          }, mcpDelayMs);
          return;
        }
        if (body.method === "tools/list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [] } }));
          return;
        }
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const baseConfig = {
      ...loadConfig({ noConfig: true }).config,
      apiStyle: "chat",
      baseUrl: `${baseUrl}/v1`,
      apiKey: "test",
      model: "fake-model",
      availableModels: undefined,
      dataDir,
      debug: false,
    };

    const openClient = (onNotification, clientDataDir = dataDir) => {
      const toAgent = new TransformStream();
      const toClient = new TransformStream();
      const { app, close } = createAcpApp({ ...baseConfig, dataDir: clientDataDir });
      app.connect({ readable: toAgent.readable, writable: toClient.writable });
      const writer = toAgent.writable.getWriter();
      const reader = toClient.readable.getReader();
      const pending = new Map();
      let nextId = 1;
      let closed = false;
      const pump = (async () => {
        try {
          while (!closed) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value.id !== undefined && value.method === undefined) {
              const entry = pending.get(value.id);
              if (entry !== undefined) {
                pending.delete(value.id);
                if (value.error !== undefined) entry.reject(Object.assign(new Error(value.error.message), value.error));
                else entry.resolve(value.result);
              }
            } else if (value.id === undefined && value.method !== undefined) {
              onNotification?.(value);
            }
          }
        } catch {
          // Stream closed during teardown.
        }
      })();
      return {
        async request(method, params) {
          const id = nextId++;
          let timer;
          try {
            return await new Promise((resolve, reject) => {
              pending.set(id, { resolve, reject });
              timer = setTimeout(() => reject(new Error(`${method} did not respond within 5 seconds`)), 5000);
              void writer.write({ jsonrpc: "2.0", id, method, params }).catch(reject);
            });
          } finally {
            clearTimeout(timer);
            pending.delete(id);
          }
        },
        async close() {
          closed = true;
          close();
          await Promise.allSettled([writer.close(), reader.cancel(), pump]);
        },
      };
    };

    // Seed the warm model catalog cache on disk first.
    const seedClient = openClient();
    try {
      await seedClient.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      await seedClient.request("session/new", { cwd: workspace, mcpServers: [] });
    } finally {
      await seedClient.close();
    }

    // Now make /v1/models slower than the 300ms grace window so the grace wait is exercised.
    modelsDelayMs = 1_500;
    const client = openClient();
    try {
      await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      const started = performance.now();
      const created = await client.request("session/new", {
        cwd: workspace,
        mcpServers: [{ type: "http", name: "slow-mcp", url: `${baseUrl}/mcp`, headers: [] }],
      });
      const elapsed = performance.now() - started;
      assert.ok(typeof created.sessionId === "string" && created.sessionId.length > 0);
      // Sequential would take >= 520ms (220ms MCP + 300ms catalog grace); overlapping finishes near 300ms.
      assert.ok(elapsed < 460, `expected MCP connect and catalog grace wait to overlap, took ${Math.round(elapsed)}ms`);
    } finally {
      await client.close();
    }

    // A cold session can open with configured models while the live catalog is blocked.
    includeLiveModel = true;
    const refreshed = Promise.withResolvers();
    const freshClient = openClient((notification) => {
      if (notification.method === "session/update" && notification.params.update.sessionUpdate === "config_option_update") {
        const option = notification.params.update.configOptions.find((opt) => opt.id === "model");
        if (option?.options?.some((opt) => opt.value === "live-only-model")) refreshed.resolve(notification.params.sessionId);
      }
    }, path.join(root, "cold-data"));
    let refreshTimeout;
    try {
      await freshClient.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      const liveServerResult = await freshClient.request("session/new", {
        cwd: workspace,
        mcpServers: [{ type: "http", name: "slow-mcp", url: `${baseUrl}/mcp`, headers: [] }],
      });
      const initialModels = liveServerResult.configOptions.find((option) => option.id === "model")?.options;
      assert.deepEqual(initialModels?.map((option) => option.value), ["fake-model"]);
      releaseLiveCatalog.resolve();
      const deadline = new Promise((resolve) => { refreshTimeout = setTimeout(resolve, 3000); });
      assert.equal(await Promise.race([refreshed.promise, deadline]), liveServerResult.sessionId);
    } finally {
      clearTimeout(refreshTimeout);
      await freshClient.close();
    }
  } finally {
    releaseLiveCatalog.resolve();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ACP session/list reuses filtered listings between pages and session/load coalesces replay deltas", async (t) => {
  const fsBuiltin = (await import("node:fs")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const { createAcpApp } = await import("../dist/acp.js");
  const { SessionStore } = await import("../dist/sessionStore.js");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-list-replay-"));
  const dataDir = path.join(root, "data");
  const workspaceA = path.join(root, "ws-a");
  const workspaceB = path.join(root, "ws-b");
  fs.mkdirSync(workspaceA, { recursive: true });
  fs.mkdirSync(workspaceB, { recursive: true });

  const store = new SessionStore(dataDir);
  const now = new Date().toISOString();
  for (let i = 0; i < 6; i++) {
    const id = `ph_list_${i}`;
    await store.saveAsync({
      id,
      cwd: i < 4 ? workspaceA : workspaceB,
      additionalDirectories: [],
      createdAt: now,
      updatedAt: now,
      title: `Session ${i}`,
      messages: [],
      transcript: [],
    });
  }

  // Save a session with unmerged adjacent delta events (as produced across save boundaries or older versions).
  const replayId = "ph_replay_coalesce";
  await store.saveAsync({
    id: replayId,
    cwd: workspaceA,
    additionalDirectories: [],
    createdAt: now,
    updatedAt: now,
    title: "Long replay",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "Hello world!" },
    ],
    transcript: [
      { id: "u1", role: "user", text: "hi" },
      { id: "e1", role: "event", text: "", event: { type: "thought_delta", messageId: "t1", text: "Think " } },
      { id: "e2", role: "event", text: "", event: { type: "thought_delta", messageId: "t1", text: "hard" } },
      { id: "e3", role: "event", text: "", event: { type: "message_delta", messageId: "a1", text: "Hello " } },
      { id: "e4", role: "event", text: "", event: { type: "message_delta", messageId: "a1", text: "world" } },
      { id: "e5", role: "event", text: "", event: { type: "message_delta", messageId: "a1", text: "!" } },
      { id: "a1", role: "assistant", text: "Hello world!" },
      { id: "e6", role: "event", text: "", event: { type: "subagent_event", sessionId: "sub1", event: { type: "message_delta", messageId: "sa1", text: "Sub " } } },
      { id: "e7", role: "event", text: "", event: { type: "subagent_event", sessionId: "sub1", event: { type: "message_delta", messageId: "sa1", text: "reply" } } },
      { id: "e8", role: "event", text: "", event: { type: "message_delta", messageId: "a2", text: "x".repeat(200_000) } },
      { id: "e9", role: "event", text: "", event: { type: "message_delta", messageId: "a2", text: "y".repeat(200_000) } },
    ],
  });

  const toAgent = new TransformStream();
  const toClient = new TransformStream();
  const { app, close } = createAcpApp({
    ...loadConfig({ noConfig: true }).config,
    apiStyle: "chat",
    baseUrl: "http://127.0.0.1:1/v1",
    apiKey: "test",
    model: "fake-model",
    availableModels: ["fake-model"],
    dataDir,
    debug: false,
  });
  app.connect({ readable: toAgent.readable, writable: toClient.writable });
  const writer = toAgent.writable.getWriter();
  const reader = toClient.readable.getReader();
  const pending = new Map();
  const notifications = [];
  let nextId = 1;
  let closed = false;
  const pump = (async () => {
    try {
      while (!closed) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value.id !== undefined && value.method === undefined) {
          const entry = pending.get(value.id);
          if (entry !== undefined) {
            pending.delete(value.id);
            if (value.error !== undefined) entry.reject(Object.assign(new Error(value.error.message), value.error));
            else entry.resolve(value.result);
          }
        } else if (value.method === "session/update") {
          notifications.push(value.params);
        }
      }
    } catch {
      // Stream closed during teardown.
    }
  })();
  const request = (method, params) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      void writer.write({ jsonrpc: "2.0", id, method, params });
    });
  };

  const originalRealpathNative = fsBuiltin.realpathSync.native;
  let realpathCalls = 0;
  try {
    await request("initialize", { protocolVersion: 1, clientCapabilities: { subagents: {} } });

    fsBuiltin.realpathSync.native = (...args) => {
      realpathCalls += 1;
      return originalRealpathNative(...args);
    };
    syncBuiltinESMExports();

    const listed = await request("session/list", { cwd: workspaceA });
    fsBuiltin.realpathSync.native = originalRealpathNative;
    syncBuiltinESMExports();

    assert.equal(listed.sessions.length, 5); // 4 ph_list_* + replayId
    // 7 sessions across only 2 unique cwds + 1 target cwd: at most 3 realpath calls instead of 14.
    assert.ok(realpathCalls <= 3, `expected <= 3 realpathSync.native calls, got ${realpathCalls}`);

    await Promise.all(Array.from({ length: 96 }, (_, i) => store.saveAsync({
      id: `ph_page_${String(i).padStart(3, "0")}`, cwd: workspaceA, additionalDirectories: [],
      createdAt: now, updatedAt: now, messages: [], transcript: [],
    })));
    const scans = t.mock.method(SessionStore.prototype, "listAsync");
    const list = (cursor, archived) => request("session/list", { cwd: workspaceA, cursor, archived });
    const first = await list();
    assert.equal(first.sessions.length, 50);
    assert.equal(typeof first.nextCursor, "string");
    await store.updateAsync(first.sessions[0].sessionId, (saved) => { saved.archived = true; });
    const refreshed = await list();
    assert.equal(refreshed.sessions.length, 50);
    assert.equal(refreshed.sessions[0].sessionId, first.sessions[1].sessionId);
    assert.notEqual(refreshed.nextCursor, first.nextCursor);

    const second = await list(first.nextCursor);
    const third = await list(second.nextCursor);
    assert.equal(second.sessions.length, 50);
    assert.equal(third.sessions.length, 1);
    assert.equal(third.nextCursor, undefined);
    assert.equal(new Set([...first.sessions, ...second.sessions, ...third.sessions].map((session) => session.sessionId)).size, 101);
    assert.deepEqual(await list(first.nextCursor), second);
    const refreshedSecond = await list(refreshed.nextCursor);
    assert.equal(refreshedSecond.sessions[0].sessionId, second.sessions[1].sessionId);
    assert.equal(scans.mock.callCount(), 2);
    await assert.rejects(list(first.nextCursor, "only"), /Restart from the first page/u);
    await assert.rejects(list("0"), /Invalid session list cursor/u);
    await assert.rejects(list("50"), /Invalid session list cursor/u);
    await assert.rejects(list("9007199254740992"), /Invalid session list cursor/u);
    await assert.rejects(list(""), /Invalid session list cursor/u);
    await assert.rejects(list(":50"), /Invalid session list cursor/u);
    await assert.rejects(list(`${first.nextCursor.split(":")[0]}:9007199254740992`), /Invalid session list cursor/u);
    assert.equal(scans.mock.callCount(), 2);
    for (let i = 0; i < 7; i++) await list();
    await assert.rejects(list(first.nextCursor), /Restart from the first page/u);
    const oldestRemaining = await list();
    const readTime = Date.now();
    const clock = t.mock.method(Date, "now", () => readTime + 120_001);
    try {
      await assert.rejects(list(oldestRemaining.nextCursor), /Restart from the first page/u);
    } finally {
      clock.mock.restore();
    }

    notifications.length = 0;
    await request("session/load", { sessionId: replayId, cwd: workspaceA, mcpServers: [] });
    const replayUpdates = notifications
      .filter((entry) => entry._meta?.isReplay === true)
      .map((entry) => ({ sessionId: entry.sessionId, update: entry.update }));
    const thoughtChunks = replayUpdates.filter((entry) => entry.update.sessionUpdate === "agent_thought_chunk");
    const agentChunksA1 = replayUpdates.filter((entry) => entry.sessionId === replayId && entry.update.sessionUpdate === "agent_message_chunk" && entry.update.messageId === "a1");
    const agentChunksA2 = replayUpdates.filter((entry) => entry.sessionId === replayId && entry.update.sessionUpdate === "agent_message_chunk" && entry.update.messageId === "a2");
    const subagentChunks = replayUpdates.filter((entry) => entry.sessionId === "sub1" && entry.update.sessionUpdate === "agent_message_chunk");

    assert.equal(thoughtChunks.length, 1);
    assert.equal(thoughtChunks[0].update.content.text, "Think hard");
    assert.equal(agentChunksA1.length, 1);
    assert.equal(agentChunksA1[0].update.content.text, "Hello world!");
    assert.equal(agentChunksA2.length, 2);
    assert.equal(agentChunksA2[0].update.content.text.length, 200_000);
    assert.equal(agentChunksA2[1].update.content.text.length, 200_000);
    assert.equal(subagentChunks.length, 1);
    assert.equal(subagentChunks[0].update.content.text, "Sub reply");
  } finally {
    fsBuiltin.realpathSync.native = originalRealpathNative;
    syncBuiltinESMExports();
    closed = true;
    close();
    await Promise.allSettled([writer.close(), reader.cancel(), pump]);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
