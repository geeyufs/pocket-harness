import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { HarnessCore } from "../dist/agent.js";
import { estimateMessageTokens } from "../dist/context.js";
import { streamChatCompletion } from "../dist/llm.js";
import { McpManager } from "../dist/mcp.js";
import { MAX_MCP_RAW_IMAGE_BYTES } from "../dist/mcp/types.js";
import { SessionStore } from "../dist/sessionStore.js";
import { detectShell, executeTool } from "../dist/tools.js";
import { Workspace } from "../dist/workspace.js";

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pocket-audit-regression-"));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

async function withServer(handler, run) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function readBody(request) {
  let text = "";
  for await (const chunk of request) text += chunk.toString();
  return JSON.parse(text);
}

test("incomplete and refused model outputs never run tools or poison the next request", async () => {
  for (const style of ["chat", "responses"]) {
    for (const finish of ["length", "content_filter", "complete"]) {
      const workspace = tempDir();
      const dataDir = tempDir();
      const bodies = [];
      try {
        await withServer(async (request, response) => {
          const body = await readBody(request);
          bodies.push(body);
          const first = bodies.length === 1;
          const args = JSON.stringify({ path: "written.txt", content: "ran" });
          response.setHeader("Content-Type", "application/json");
          if (style === "chat") {
            response.end(JSON.stringify({ choices: [{
              message: first ? { role: "assistant", content: null, tool_calls: [{ id: "call1", type: "function", function: { name: "write_file", arguments: args } }] }
                : { role: "assistant", content: "finished" },
              finish_reason: first ? (finish === "complete" ? "tool_calls" : finish) : "stop",
            }] }));
          } else {
            const output = first
              ? [
                  ...(finish === "content_filter" ? [{ type: "message", role: "assistant", content: [{ type: "refusal", refusal: "refused" }] }] : []),
                  ...(finish === "complete" ? [] : [{ type: "reasoning", id: "partial-reasoning", encrypted_content: "opaque" }]),
                  { type: "function_call", id: "item1", call_id: "call1", name: "write_file", arguments: args },
                ]
              : [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "finished" }] }];
            response.end(JSON.stringify({ id: `response${bodies.length}`, status: first && finish === "length" ? "incomplete" : "completed", output }));
          }
        }, async (baseUrl) => {
          const config = { baseUrl: `${baseUrl}/v1`, apiKey: "test", model: "test", apiStyle: style,
            responsesPreviousResponseId: true, reasoningEffort: "off", autoCompact: false,
            requestTimeoutMs: 5000, shellTimeoutMs: 5000, dataDir, debug: false };
          const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
          const session = await core.newSession(workspace);
          const events = [];
          const host = { emit: async (event) => events.push(event), requestPermission: async () => "allow" };
          const signal = new AbortController().signal;
          const reason = await core.prompt(session, { text: "Do work" }, host, signal);
          if (finish === "complete") {
            assert.equal(reason, "end_turn");
            assert.equal(fs.readFileSync(path.join(workspace, "written.txt"), "utf8"), "ran");
            return;
          }
          assert.equal(reason, finish === "length" ? "max_tokens" : "refusal");
          assert.equal(fs.existsSync(path.join(workspace, "written.txt")), false);
          assert.equal(events.some((event) => event.type === "tool_call"), false);
          assert.equal(session.messages.some((message) => message.tool_calls?.length), false);
          assert.equal(await core.prompt(session, { text: "Continue" }, host, signal), "end_turn");
          if (style === "responses") {
            assert.equal(bodies[1].previous_response_id, undefined);
            assert.equal(bodies[1].input.some((item) => item.type === "reasoning"), false);
          }
          else assert.equal(bodies[1].messages.some((message) => message.tool_calls?.length), false);
        });
      } finally {
        removeDir(workspace);
        removeDir(dataDir);
      }
    }
  }
});

test("streamed truncation before a tool name returns a stop reason without executing tools", async () => {
  for (const style of ["chat", "responses"]) {
    for (const finish of ["length", "content_filter", "complete"]) {
      const workspace = tempDir();
      const dataDir = tempDir();
      const bodies = [];
      try {
        await withServer(async (request, response) => {
          bodies.push(await readBody(request));
          if (bodies.length > 1) {
            response.setHeader("Content-Type", "application/json");
            response.end(JSON.stringify(style === "chat"
              ? { choices: [{ message: { role: "assistant", content: "continued" }, finish_reason: "stop" }] }
              : { id: "next", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "continued" }] }] }));
            return;
          }
          response.setHeader("Content-Type", "text/event-stream");
          const events = style === "chat"
            ? [
                { choices: [{ delta: { tool_calls: [{ index: 0, id: "partial", type: "function", function: { arguments: "{" } }] } }] },
                { choices: [{ delta: {}, finish_reason: finish === "complete" ? "tool_calls" : finish }] },
              ]
            : [
                { type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "partial" } },
                {
                  type: finish === "complete" ? "response.completed" : "response.incomplete",
                  ...(finish === "content_filter" ? {
                    response: { incomplete_details: { reason: "content_filter" } },
                  } : {}),
                },
              ];
          response.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n");
        }, async (baseUrl) => {
          const config = { baseUrl: `${baseUrl}/v1`, apiKey: "test", model: "test", apiStyle: style,
            responsesPreviousResponseId: true, reasoningEffort: "off", autoCompact: false,
            requestTimeoutMs: 5000, shellTimeoutMs: 5000, dataDir, debug: false };
          const signal = new AbortController().signal;
          if (finish === "complete") {
            await assert.rejects(streamChatCompletion(config, [], [], signal, () => {}), /without a tool name/);
            return;
          }
          const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
          const session = await core.newSession(workspace);
          const events = [];
          const host = { emit: async (event) => events.push(event), requestPermission: async () => "allow" };
          assert.equal(await core.prompt(session, { text: "Do work" }, host, signal), finish === "length" ? "max_tokens" : "refusal");
          assert.equal(events.some((event) => event.type === "tool_call"), false);
          assert.equal(session.messages.some((message) => message.tool_calls?.length), false);
          assert.equal(await core.prompt(session, { text: "Continue" }, host, signal), "end_turn");
        });
      } finally { removeDir(workspace); removeDir(dataDir); }
    }
  }
});

test("complete corrupt journal records are reported without rewriting any history", async () => {
  const dataDir = tempDir();
  try {
    const now = new Date().toISOString();
    const session = {
      id: "journal", cwd: dataDir, createdAt: now, updatedAt: now,
      messages: [{ role: "user", content: "original snapshot history" }], transcript: [],
    };
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    await store.saveAsync(session);
    for (const content of ["one", "two", "three"]) {
      session.messages.push({ role: "user", content });
      await store.saveAsync(session);
    }
    const journal = path.join(dataDir, "sessions", "journal.jsonl");
    const snapshot = path.join(dataDir, "sessions", "journal.json");
    const originalSnapshot = fs.readFileSync(snapshot, "utf8");
    const lines = fs.readFileSync(journal, "utf8").trimEnd().split("\n");
    for (const bad of [
      "{broken}", JSON.stringify({ v: 999 }), JSON.stringify({ v: 1, g: 999 }),
      JSON.stringify({ v: 1, g: "1" }), JSON.stringify({ v: 1, g: 1, arrays: { messages: { append: "invalid" } } }),
      JSON.stringify({ v: 1, g: 1, arrays: { messages: { replace: [null] } } }),
      JSON.stringify({ v: 1, g: 1, arrays: { messages: { replace: [{ role: ["user"], content: "wrong shape" }] } } }),
      JSON.stringify({ v: 1, g: 1, arrays: { messages: { dropFront: 1, append: [null] } } }),
      JSON.stringify({ v: 1, g: 1, arrays: { archivedMessages: { replace: [{ role: "assistant", content: 42 }] } } }),
      JSON.stringify({ v: 1, g: 1, arrays: { transcript: { append: [{}] } } }),
      JSON.stringify({ v: 1, g: 1, meta: { messages: [null] } }),
    ]) {
      const contents = [lines[0], bad, lines[2], ""].join("\n");
      fs.writeFileSync(journal, contents);
      await assert.rejects(async () => await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync("journal"), /journal is corrupt/);
      assert.equal(fs.readFileSync(journal, "utf8"), contents);
      assert.equal(fs.readFileSync(snapshot, "utf8"), originalSnapshot);
    }
    fs.writeFileSync(journal, `${lines.join("\n")}\n{"partial"`);
    assert.deepEqual((await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync("journal")).messages.map((message) => message.content), ["original snapshot history", "one", "two", "three"]);
  } finally { removeDir(dataDir); }
});

test("large values remain distinguishable across metadata and content saves", async () => {
  const dataDir = tempDir();
  try {
    const now = new Date().toISOString();
    const first = Buffer.alloc(2 * 1024 * 1024, 1).toString("base64");
    const second = Buffer.alloc(2 * 1024 * 1024, 2).toString("base64");
    const part = { type: "file", mimeType: "application/pdf", filename: "x.pdf", uri: "file:///x.pdf", data: first };
    const session = { id: "media", cwd: dataDir, createdAt: now, updatedAt: now, messages: [{ role: "user", content: [part] }], transcript: [] };
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    await store.saveAsync(session);
    session.title = "new title";
    await store.saveAsync(session);
    part.data = second;
    await store.saveAsync(session);
    assert.equal((await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync("media")).messages[0].content[0].data, second);
  } finally { removeDir(dataDir); }
});

test("context estimates include replayed reasoning and multipart tool calls", async () => {
  const base = { role: "assistant", content: [{ type: "text", text: "hello" }] };
  const reasoning = { ...base, reasoning_items: [{ type: "reasoning", summary: [{ type: "summary_text", text: "x".repeat(40_000) }] }] };
  assert.ok(estimateMessageTokens(reasoning) >= estimateMessageTokens(base) + 10_000);
  const call = { ...base, tool_calls: [{ id: "id", type: "function", function: { name: "write_file", arguments: "x".repeat(40_000) } }] };
  assert.ok(estimateMessageTokens(call) >= estimateMessageTokens(base) + 10_000);
});

test("patches keep unrelated mixed line endings and reject mismatched hunks", async () => {
  const root = tempDir();
  try {
    const file = path.join(root, "mixed.txt");
    fs.writeFileSync(file, "first\r\nsecond\nthird\r\nfourth\n");
    const context = { workspace: new Workspace(root), config: {}, signal: new AbortController().signal };
    const patch = ["--- a/mixed.txt", "+++ b/mixed.txt", "@@ -2 +2 @@", "-second", "+SECOND", ""].join("\n");
    assert.equal((await executeTool("apply_patch", { patch }, context)).isError, false);
    assert.equal(fs.readFileSync(file, "utf8"), "first\r\nSECOND\nthird\r\nfourth\n");
    assert.equal((await executeTool("apply_patch", { patch }, context)).isError, true);
    assert.equal(fs.readFileSync(file, "utf8"), "first\r\nSECOND\nthird\r\nfourth\n");
  } finally { removeDir(root); }
});

test("glob checks an explicitly named file regardless of sibling count or Windows path casing", async () => {
  const root = tempDir();
  try {
    for (let index = 0; index < 5001; index++) fs.closeSync(fs.openSync(path.join(root, `a${String(index).padStart(5, "0")}.txt`), "w"));
    fs.writeFileSync(path.join(root, "z-Target.txt"), "x");
    const target = path.join(root, process.platform === "win32" ? "z-target.txt" : "z-Target.txt");
    const context = { workspace: new Workspace(root), config: {}, signal: new AbortController().signal };
    const result = await executeTool("glob", { path: target, pattern: "*.txt" }, context);
    assert.equal(result.isError, false);
    assert.equal(result.rawOutput.files.length, 1);
    assert.equal(result.rawOutput.truncated, false);
    const noMatch = await executeTool("glob", { path: target, pattern: "*.js" }, context);
    assert.deepEqual(noMatch.rawOutput.files, []);
    fs.writeFileSync(path.join(root, ".gitignore"), "z-Target.txt\n");
    const ignored = await executeTool("glob", { path: path.join(root, "z-Target.txt"), pattern: "*.txt" }, context);
    assert.deepEqual(ignored.rawOutput.files, []);
  } finally { removeDir(root); }
});

test("PowerShell respects recovery after a native failure and still reports unhandled failures", { skip: detectShell().kind !== "powershell" }, async () => {
  const root = tempDir();
  try {
    const context = { workspace: new Workspace(root), config: { shellTimeoutMs: 5000 }, signal: new AbortController().signal };
    const recovered = await executeTool("shell", { command: "node -e 'process.exit(3)'; Write-Output 'recovered'" }, context);
    assert.equal(recovered.isError, false, recovered.output);
    assert.match(recovered.output, /recovered/);
    const failed = await executeTool("shell", { command: "node -e 'process.exit(3)'" }, context);
    assert.equal(failed.isError, true);
    assert.equal(failed.rawOutput.exitCode, 3);
  } finally { removeDir(root); }
});

function gifWithPadding(paddingBytes) {
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
  const block = Buffer.alloc(256, 65);
  block[0] = 255;
  const chunks = [gif.subarray(0, -1), Buffer.from([0x21, 0xfe])];
  while (paddingBytes >= 255) {
    chunks.push(block);
    paddingBytes -= 255;
  }
  if (paddingBytes > 0) chunks.push(Buffer.from([paddingBytes]), block.subarray(1, paddingBytes + 1));
  chunks.push(Buffer.from([0, 0x3b]));
  return Buffer.concat(chunks).toString("base64");
}

test("stdio MCP accepts images beyond the old buffer limit and rejects oversized images without disconnecting", async () => {
  const program = `
    ${gifWithPadding.toString()}
    const rl = require("readline").createInterface({ input: process.stdin });
    rl.on("line", (line) => {
      const message = JSON.parse(line);
      if (message.id === undefined) return;
      let result;
      if (message.method === "initialize") {
        result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mock", version: "1" } };
      } else if (message.method === "tools/list") {
        result = { tools: [{ name: "image", inputSchema: { type: "object", properties: {} } }] };
      } else if (message.method === "tools/call") {
        const { sizes, size } = message.params.arguments;
        result = { content: (sizes ?? [size]).map((bytes) => ({
          type: "image",
          mimeType: "image/gif",
          data: gifWithPadding(bytes),
        })) };
      } else {
        return;
      }
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
    });`;
  const manager = new McpManager();
  try {
    const bindings = await manager.connectSession("s", [{ transport: "stdio", name: "mock", command: process.execPath, args: ["-e", program], env: [] }], process.cwd());
    const signal = new AbortController().signal;
    const accepted = await bindings[0].call({ size: 3_100_000 }, signal);
    assert.equal(accepted.images.length, 1);
    assert.ok(Buffer.from(accepted.images[0].data, "base64").length < 3_100_000);
    const aboveOldLimit = await bindings[0].call({ size: 20 * 1024 * 1024 }, signal);
    assert.equal(aboveOldLimit.images.length, 1);
    const multiple = await bindings[0].call({ sizes: [15 * 1024 * 1024, 15 * 1024 * 1024] }, signal);
    assert.equal(multiple.images.length, 2);
    const rejected = await bindings[0].call({ size: MAX_MCP_RAW_IMAGE_BYTES + 1 }, signal);
    assert.equal(rejected.images, undefined);
    assert.match(rejected.text, /image omitted.*exceeds.*raw limit/);
    assert.equal((await bindings[0].call({ size: 3 }, signal)).images.length, 1);
  } finally { manager.closeAll(); }
});

test("HTTP MCP reconnects and refreshes tools and forwards embedded image resources", async () => {
  const embeddedImage = gifWithPadding(0);
  let current = "first";
  let stream;
  let connected;
  const streamReady = new Promise((resolve) => { connected = resolve; });
  let refreshed;
  const refreshReady = new Promise((resolve) => { refreshed = resolve; });
  const manager = new McpManager();
  try {
    await withServer(async (request, response) => {
      if (request.method === "GET") {
        stream = response;
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.flushHeaders();
        connected();
        return;
      }
      const message = await readBody(request);
      if (message.id === undefined) { response.writeHead(202).end(); return; }
      let result;
      if (message.method === "initialize") result = { protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: true } }, serverInfo: { name: "mock", version: "1" } };
      else if (message.method === "tools/list") result = { tools: [{ name: current, inputSchema: { type: "object", properties: {} } }] };
      else result = { content: [
        { type: "resource", resource: { uri: "test://valid", mimeType: "image/gif", blob: embeddedImage } },
        { type: "resource", resource: { uri: "test://invalid", mimeType: "image/png", blob: "not-base64" } },
        { type: "image", mimeType: "image/gif", data: gifWithPadding(3_100_000) },
        { type: "image", mimeType: "image/png", data: "AQID" },
      ] };
      if (message.method === "tools/call") {
        response.setHeader("Content-Type", "text/event-stream");
        response.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n\n`);
        return;
      }
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    }, async (baseUrl) => {
      const bindings = await manager.connectSession("s", [{ transport: "http", name: "mock", url: `${baseUrl}/mcp`, headers: [] }], process.cwd(), {
        onToolsChanged: (updated) => { if (updated.some((binding) => binding.modelName === "second")) refreshed(); },
      });
      await streamReady;
      const outcome = await bindings[0].call({}, new AbortController().signal);
      assert.equal(outcome.images.length, 2);
      assert.equal(outcome.images[0].data, embeddedImage);
      assert.ok(Buffer.from(outcome.images[1].data, "base64").length < 3_100_000);
      assert.match(outcome.text, /invalid base64/);
      assert.match(outcome.text, /image omitted.*not a valid supported image/);
      current = "second";
      stream.end();
      let timer;
      try {
        await Promise.race([refreshReady, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("MCP did not reconnect and refresh")), 5000); })]);
      } finally { clearTimeout(timer); }
    });
  } finally { manager.closeAll(); }
});
