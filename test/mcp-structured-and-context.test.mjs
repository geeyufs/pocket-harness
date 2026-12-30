import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { HarnessCore } from "../dist/agent.js";
import { createMcpSessionService } from "../dist/acp/appServices.js";
import { McpManager } from "../dist/mcp.js";
import { convertMcpCallResult } from "../dist/mcp/convert.js";
import { MAX_MODEL_TOOL_TEXT } from "../dist/mcp/types.js";
import { SessionStore } from "../dist/sessionStore.js";

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pocket-${prefix}-`));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function makeHost(events = []) {
  return {
    emit: async (event) => {
      events.push(event);
    },
    requestPermission: async () => "allow",
    debug: () => {},
  };
}

function makeLargeMcpBinding(name, schemaChars) {
  const filler = "x".repeat(schemaChars);
  return {
    modelName: name,
    serverName: "srv",
    mcpName: name,
    title: name,
    kind: "read",
    readOnly: true,
    requiresPermission: false,
    definition: {
      type: "function",
      function: {
        name,
        description: `Large tool ${name}`,
        parameters: {
          type: "object",
          properties: {
            payload: { type: "string", description: filler },
          },
        },
      },
    },
    call: async () => ({
      text: "ok",
      isError: false,
      rawOutput: { ok: true },
      acpContent: [{ type: "content", content: { type: "text", text: "ok" } }],
    }),
  };
}

test("convertMcpCallResult includes structuredContent for the model alongside non-matching text and deduplicates identical JSON", async () => {
  // 1. Short status text + structured records: model must receive both.
  const combined = await convertMcpCallResult(
    {
      content: [{ type: "text", text: "Records retrieved" }],
      structuredContent: { records: [{ id: 1, name: "alpha" }, { id: 2, name: "beta" }] },
    },
    "get_records",
  );
  assert.equal(combined.isError, false);
  assert.match(combined.text, /^Records retrieved\n\n\[Structured content\]\n/u);
  assert.match(combined.text, /"name": "alpha"/u);
  assert.match(combined.text, /"name": "beta"/u);
  assert.deepEqual(combined.rawOutput, {
    records: [{ id: 1, name: "alpha" }, { id: 2, name: "beta" }],
  });

  // 2. Error response with text + structured details: model sees both.
  const errorRes = await convertMcpCallResult(
    {
      isError: true,
      content: [{ type: "text", text: "Validation failed" }],
      structuredContent: { field: "email", code: "invalid_format" },
    },
    "create_user",
  );
  assert.equal(errorRes.isError, true);
  assert.match(errorRes.text, /Validation failed/u);
  assert.match(errorRes.text, /"code": "invalid_format"/u);

  // 3. Exact duplicate JSON in text (compact, reordered keys, or fenced): do not duplicate.
  const payload = { a: 1, b: [true, "two"], nested: { x: 10, y: 20 } };
  for (const textVariant of [
    JSON.stringify(payload),
    '{\n  "nested": { "y": 20, "x": 10 },\n  "b": [true, "two"],\n  "a": 1\n}',
    "```json\n" + JSON.stringify(payload, null, 2) + "\n```",
  ]) {
    const deduped = await convertMcpCallResult(
      {
        content: [{ type: "text", text: textVariant }],
        structuredContent: payload,
      },
      "dup_tool",
    );
    assert.equal(deduped.text, textVariant);
    assert.doesNotMatch(deduped.text, /\[Structured content\]/u);
  }

  // 4. Text with partial JSON must NOT suppress richer structuredContent.
  const partial = await convertMcpCallResult(
    {
      content: [{ type: "text", text: '{"status":"ok"}' }],
      structuredContent: { status: "ok", records: [{ id: 9 }] },
    },
    "partial_tool",
  );
  assert.match(partial.text, /\[Structured content\]/u);
  assert.match(partial.text, /"id": 9/u);

  // 5. Empty or whitespace-only text + structuredContent omits the prefix cleanly.
  const onlyStructured = await convertMcpCallResult(
    {
      content: [],
      structuredContent: { count: 3 },
    },
    "only_structured",
  );
  assert.equal(onlyStructured.text, JSON.stringify({ count: 3 }, null, 2));
  assert.doesNotMatch(onlyStructured.text, /\[Structured content\]/u);

  const whitespaceText = await convertMcpCallResult(
    {
      content: [{ type: "text", text: "   \n  " }],
      structuredContent: { count: 4 },
    },
    "whitespace_structured",
  );
  assert.equal(whitespaceText.text, JSON.stringify({ count: 4 }, null, 2));

  // 6. Falsy structuredContent values (null, false, 0, []) are preserved, not dropped.
  for (const [val, expected] of [
    [null, "null"],
    [false, "false"],
    [0, "0"],
    [[], "[]"],
  ]) {
    const res = await convertMcpCallResult(
      {
        content: [{ type: "text", text: "Result ready" }],
        structuredContent: val,
      },
      "falsy_structured",
    );
    assert.equal(res.text, `Result ready\n\n[Structured content]\n${expected}`);
  }

  // 7. Huge structuredContent is bounded safely to MAX_MODEL_TOOL_TEXT without throwing.
  const huge = await convertMcpCallResult(
    {
      content: [{ type: "text", text: "Records retrieved" }],
      structuredContent: { blob: "z".repeat(MAX_MODEL_TOOL_TEXT * 2), tailMarker: "END_MARKER" },
    },
    "huge_structured",
  );
  assert.ok(huge.text.length <= MAX_MODEL_TOOL_TEXT + 64);
  assert.match(huge.text, /chars omitted/u);
  assert.match(huge.text, /^Records retrieved/u);
  assert.match(huge.text, /END_MARKER/u);

  // 8. Circular structuredContent (hostile JS value) does not throw.
  const circular = {};
  circular.self = circular;
  const circRes = await convertMcpCallResult(
    {
      content: [{ type: "text", text: "Cyclic result" }],
      structuredContent: circular,
    },
    "circular_tool",
  );
  assert.match(circRes.text, /Cyclic result/u);
  assert.match(circRes.text, /\[Structured content\]/u);

  // 9. Duplicate JSON sandwiched between two long text blocks would be cut by middle truncation,
  // so structuredContent must still be appended where it survives truncation.
  const sandwichedPayload = { records: [{ id: "mid-77", status: "kept" }] };
  const sandwiched = await convertMcpCallResult(
    {
      content: [
        { type: "text", text: "A".repeat(30_000) },
        { type: "text", text: JSON.stringify(sandwichedPayload) },
        { type: "text", text: "B".repeat(30_000) },
      ],
      structuredContent: sandwichedPayload,
    },
    "sandwiched_tool",
  );
  assert.match(sandwiched.text, /\[Structured content\]/u);
  assert.match(sandwiched.text, /"id": "mid-77"/u);

  // 10. Duplicate JSON at the tail of a long result survives truncation and is not duplicated.
  const tailPayload = { records: [{ id: "tail-88" }] };
  const atTail = await convertMcpCallResult(
    {
      content: [
        { type: "text", text: "A".repeat(60_000) },
        { type: "text", text: JSON.stringify(tailPayload) },
      ],
      structuredContent: tailPayload,
    },
    "tail_tool",
  );
  assert.doesNotMatch(atTail.text, /\[Structured content\]/u);
  assert.match(atTail.text, /tail-88/u);

  // 11. Long text (31,000 chars) + substantial structured JSON (~22,000 chars) reserves space
  // for structuredContent so the header and leading fields (recordId) survive intact.
  const richStructured = {
    recordId: "REC-LEADING-001",
    items: Array.from({ length: 300 }, (_, i) => ({ index: i, label: `item-${i}-${"v".repeat(20)}` })),
  };
  const richSerialized = JSON.stringify(richStructured, null, 2);
  assert.ok(richSerialized.length > 20_000 && richSerialized.length < 30_000);
  const longTextPlusRich = await convertMcpCallResult(
    {
      content: [{ type: "text", text: "T".repeat(31_000) }],
      structuredContent: richStructured,
    },
    "rich_records",
  );
  assert.match(longTextPlusRich.text, /\[Structured content\]/u);
  assert.match(longTextPlusRich.text, /"recordId": "REC-LEADING-001"/u);
  assert.match(longTextPlusRich.text, /"index": 299/u);
  assert.ok(longTextPlusRich.text.length <= MAX_MODEL_TOOL_TEXT + 80);

  // 12. Padded single text block whose matching JSON would be cut out by middle truncation
  // still delivers structuredContent intact.
  const paddedPayload = { id: "padded-99" };
  const paddedSingle = await convertMcpCallResult(
    {
      content: [
        {
          type: "text",
          text: "```json\n" + " ".repeat(30_000) + JSON.stringify(paddedPayload) + " ".repeat(30_000) + "\n```",
        },
      ],
      structuredContent: paddedPayload,
    },
    "padded_single",
  );
  assert.match(paddedSingle.text, /\[Structured content\]/u);
  assert.match(paddedSingle.text, /"id": "padded-99"/u);

  // 13. A ~46,000-char JSON payload that fits inside MAX_MODEL_TOOL_TEXT stays 100% valid JSON
  // while accompanying text uses the remaining budget instead of truncating the JSON.
  const nearLimitStructured = {
    recordId: "REC-NEAR-LIMIT",
    data: "d".repeat(46_000),
  };
  const nearLimitJson = JSON.stringify(nearLimitStructured, null, 2);
  assert.ok(nearLimitJson.length > 45_000 && nearLimitJson.length < MAX_MODEL_TOOL_TEXT - 500);
  const nearLimitRes = await convertMcpCallResult(
    {
      content: [{ type: "text", text: "Status prefix " + "s".repeat(10_000) }],
      structuredContent: nearLimitStructured,
    },
    "near_limit_structured",
  );
  const structuredIdx = nearLimitRes.text.indexOf("[Structured content]\n");
  assert.ok(structuredIdx > 0, "expected truncated text before [Structured content]");
  const extractedJson = nearLimitRes.text.slice(structuredIdx + "[Structured content]\n".length);
  assert.deepEqual(JSON.parse(extractedJson), nearLimitStructured);
});

test("MCP tool returning both text and structuredContent delivers structured records to the model end-to-end", async () => {
  const root = tempDir("mcp-structured-e2e");
  const dataDir = path.join(root, "data");
  const cwd = path.join(root, "work");
  fs.mkdirSync(cwd, { recursive: true });

  // Fake HTTP MCP server returning both status text and structuredContent.
  const mcpServer = http.createServer(async (req, res) => {
    if (req.method === "GET") {
      res.writeHead(405).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk.toString();
    const msg = JSON.parse(body);
    if (msg.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    let result;
    if (msg.method === "initialize") {
      result = {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "records-srv", version: "1.0" },
      };
    } else if (msg.method === "tools/list") {
      result = {
        tools: [
          {
            name: "fetch_records",
            description: "Fetch records",
            inputSchema: { type: "object", properties: {} },
            annotations: { readOnlyHint: true },
          },
        ],
      };
    } else if (msg.method === "tools/call") {
      result = {
        content: [{ type: "text", text: "Records retrieved" }],
        structuredContent: {
          records: [
            { id: "rec-42", secretToken: "VISIBLE_TO_MODEL" },
          ],
        },
      };
    } else {
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Not found" } }),
      );
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" }).end(
      JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }),
    );
  });

  // Fake LLM server: step 1 calls fetch_records, step 2 inspects the tool message sent to the model.
  const seenToolMessages = [];
  let llmCallCount = 0;
  const llmServer = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk.toString();
    const payload = JSON.parse(body);
    llmCallCount += 1;
    if (llmCallCount === 1) {
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          id: "chatcmpl-1",
          model: "test-model",
          choices: [
            {
              index: 0,
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_1",
                    type: "function",
                    function: { name: "fetch_records", arguments: "{}" },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 200, completion_tokens: 20, total_tokens: 220 },
        }),
      );
      return;
    }
    for (const m of payload.messages ?? []) {
      if (m.role === "tool") seenToolMessages.push(m.content);
    }
    res.writeHead(200, { "Content-Type": "application/json" }).end(
      JSON.stringify({
        id: "chatcmpl-2",
        model: "test-model",
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: { role: "assistant", content: "Found rec-42." },
          },
        ],
        usage: { prompt_tokens: 300, completion_tokens: 10, total_tokens: 310 },
      }),
    );
  });

  await Promise.all([
    new Promise((resolve) => mcpServer.listen(0, "127.0.0.1", resolve)),
    new Promise((resolve) => llmServer.listen(0, "127.0.0.1", resolve)),
  ]);

  const manager = new McpManager();
  try {
    const bindings = await manager.connectSession(
      "sess-e2e",
      [
        {
          transport: "http",
          name: "records-srv",
          url: `http://127.0.0.1:${mcpServer.address().port}/mcp`,
          headers: [],
        },
      ],
      cwd,
    );
    const config = {
      baseUrl: `http://127.0.0.1:${llmServer.address().port}/v1`,
      apiKey: "test-key",
      model: "test-model",
      dataDir,
      autoCompact: false,
      automaticTitles: false,
      requestRetries: 0,
      requestTimeoutMs: 10_000,
      shellTimeoutMs: 5_000,
    };
    const store = new SessionStore(dataDir);
    const core = new HarnessCore(config, store);
    const session = await core.newSession(cwd);
    core.setSessionMcpTools(session, bindings);

    const events = [];
    const stopReason = await core.prompt(
      session,
      { text: "Fetch the records." },
      makeHost(events),
      new AbortController().signal,
    );
    assert.equal(stopReason, "end_turn");
    assert.equal(seenToolMessages.length, 1);
    assert.match(seenToolMessages[0], /Records retrieved/u);
    assert.match(seenToolMessages[0], /VISIBLE_TO_MODEL/u);
    assert.match(seenToolMessages[0], /rec-42/u);

    const toolUpdate = events.find(
      (event) => event.type === "tool_call_update" && event.status === "completed",
    );
    assert.ok(toolUpdate);
    assert.deepEqual(toolUpdate.rawOutput, {
      records: [{ id: "rec-42", secretToken: "VISIBLE_TO_MODEL" }],
    });
  } finally {
    manager.closeAll();
    mcpServer.closeAllConnections();
    llmServer.closeAllConnections();
    await Promise.all([
      new Promise((resolve) => mcpServer.close(resolve)),
      new Promise((resolve) => llmServer.close(resolve)),
    ]);
    removeDir(root);
  }
});

test("live MCP tool updates invalidate stale provider context estimates and trigger compaction when tool schemas grow", async () => {
  const root = tempDir("mcp-live-context");
  const dataDir = path.join(root, "data");
  const cwd = path.join(root, "work");
  fs.mkdirSync(cwd, { recursive: true });

  const requests = [];
  const llmServer = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk.toString();
    const payload = JSON.parse(body);
    requests.push(payload);
    const isCompaction =
      Array.isArray(payload.messages) &&
      payload.messages[0]?.role === "system" &&
      typeof payload.messages[0]?.content === "string" &&
      payload.messages[0].content.includes("working summary of an agent conversation");
    if (isCompaction) {
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          id: `compact-${requests.length}`,
          model: "test-model",
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              message: {
                role: "assistant",
                content: "## User requests, follow-ups, goals, constraints\n- Earlier turn summarized.",
              },
            },
          ],
          usage: { prompt_tokens: 500, completion_tokens: 40, total_tokens: 540 },
        }),
      );
      return;
    }
    const callIdx = requests.length;
    res.writeHead(200, { "Content-Type": "application/json" }).end(
      JSON.stringify({
        id: `chat-${callIdx}`,
        model: "test-model",
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: { role: "assistant", content: `Reply ${callIdx}` },
          },
        ],
        // Report a small prompt size on Turn 1 so a stale estimate would miss compaction.
        usage: { prompt_tokens: 1_000, completion_tokens: 20, total_tokens: 1_020 },
      }),
    );
  });

  await new Promise((resolve) => llmServer.listen(0, "127.0.0.1", resolve));

  try {
    const config = {
      baseUrl: `http://127.0.0.1:${llmServer.address().port}/v1`,
      apiKey: "test-key",
      model: "test-model",
      contextWindow: 30_000,
      compactBuffer: "15%", // threshold = 25,500
      keepRecentTokens: 1, // ensure completed turn 1 is eligible for compaction once threshold is exceeded
      autoCompact: true,
      precomputeCompaction: false,
      automaticTitles: false,
      requestRetries: 0,
      requestTimeoutMs: 10_000,
      shellTimeoutMs: 5_000,
      dataDir,
    };
    const store = new SessionStore(dataDir);
    const core = new HarnessCore(config, store);
    const session = await core.newSession(cwd);

    // Turn 1: establishes a small provider measurement (1,000 tokens).
    const events1 = [];
    const stop1 = await core.prompt(
      session,
      { text: "First turn message with some content to summarize later. " + "word ".repeat(300) },
      makeHost(events1),
      new AbortController().signal,
    );
    assert.equal(stop1, "end_turn");
    assert.equal(session.providerPromptTokens, 1_000);
    assert.ok(typeof session.providerPromptToolsFingerprint === "string");

    // Preserve a synthetic response chain to verify live MCP tool updates preserve it while clearing measurement.
    session.providerResponseState = { responseId: "resp_1", nextInputIndex: session.messages.length };

    // Calling setSessionMcpTools with unchanged (empty) bindings preserves the valid measurement.
    core.setSessionMcpTools(session, []);
    assert.equal(session.providerPromptTokens, 1_000);

    // Now add a huge MCP tool (~110,000 chars => ~27,500+ tokens, above the 25,500 threshold).
    const largeTool = makeLargeMcpBinding("giant_mcp_tool", 110_000);
    core.setSessionMcpTools(session, [largeTool]);
    assert.equal(
      core.rt.context.hasValidProviderMeasurement(session, core.rt.context.sessionTools(session)),
      false,
    );
    assert.ok(
      core.rt.context.currentContextTokens(session, core.rt.context.sessionTools(session)) > 25_500,
    );
    assert.equal(session.providerResponseState?.responseId, "resp_1");

    // Turn 2: must recognize the large tool schema and trigger automatic compaction before calling the model.
    const events2 = [];
    const stop2 = await core.prompt(
      session,
      { text: "Second turn" },
      makeHost(events2),
      new AbortController().signal,
    );
    assert.equal(stop2, "end_turn");
    assert.ok(
      events2.some((event) => event.type === "compaction_completed"),
      "expected automatic compaction after large MCP tool was added",
    );
    assert.ok(session.historySummary && session.historySummary.includes("Earlier turn summarized"));
  } finally {
    llmServer.closeAllConnections();
    await new Promise((resolve) => llmServer.close(resolve));
    removeDir(root);
  }
});

test("tool fingerprint mismatch detects direct tool changes and planMode toggles even without setSessionMcpTools", async () => {
  const root = tempDir("mcp-fingerprint-context");
  const dataDir = path.join(root, "data");
  const cwd = path.join(root, "work");
  fs.mkdirSync(cwd, { recursive: true });

  let calls = 0;
  const llmServer = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk.toString();
    const payload = JSON.parse(body);
    calls += 1;
    const isCompaction =
      Array.isArray(payload.messages) &&
      payload.messages[0]?.role === "system" &&
      typeof payload.messages[0]?.content === "string" &&
      payload.messages[0].content.includes("working summary of an agent conversation");
    res.writeHead(200, { "Content-Type": "application/json" }).end(
      JSON.stringify({
        id: `resp-${calls}`,
        model: "test-model",
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: {
              role: "assistant",
              content: isCompaction
                ? "## User requests, follow-ups, goals, constraints\n- Summarized after direct mutation."
                : "ok",
            },
          },
        ],
        usage: { prompt_tokens: 1_000, completion_tokens: 10, total_tokens: 1_010 },
      }),
    );
  });

  await new Promise((resolve) => llmServer.listen(0, "127.0.0.1", resolve));

  try {
    const config = {
      baseUrl: `http://127.0.0.1:${llmServer.address().port}/v1`,
      apiKey: "test-key",
      model: "test-model",
      contextWindow: 30_000,
      compactBuffer: "15%",
      keepRecentTokens: 1,
      autoCompact: true,
      precomputeCompaction: false,
      automaticTitles: false,
      requestRetries: 0,
      requestTimeoutMs: 10_000,
      shellTimeoutMs: 5_000,
      dataDir,
    };
    const store = new SessionStore(dataDir);
    const core = new HarnessCore(config, store);
    const session = await core.newSession(cwd);

    await core.prompt(
      session,
      { text: "Initial turn " + "alpha ".repeat(200) },
      makeHost(),
      new AbortController().signal,
    );
    assert.equal(session.providerPromptTokens, 1_000);

    // Mutate session.mcpTools directly (without calling setSessionMcpTools):
    // fingerprint mismatch in currentContextTokens must still catch the stale estimate and trigger compaction.
    session.mcpTools = [makeLargeMcpBinding("direct_giant_tool", 110_000)];
    const events = [];
    await core.prompt(session, { text: "Follow-up" }, makeHost(events), new AbortController().signal);
    assert.ok(
      events.some((event) => event.type === "compaction_completed"),
      "expected fingerprint mismatch to invalidate stale provider measurement and trigger compaction",
    );

    // Plan mode toggle must also clear a disk-restored provider measurement (where fingerprint is undefined).
    session.providerPromptTokens = 1_000;
    session.providerPromptMessageCount = session.messages.length;
    session.providerPromptToolsFingerprint = undefined;
    core.setSessionPlanMode(session, true);
    assert.equal(session.providerPromptTokens, undefined);
    assert.equal(session.providerPromptMessageCount, undefined);
  } finally {
    llmServer.closeAllConnections();
    await new Promise((resolve) => llmServer.close(resolve));
    removeDir(root);
  }
});

test("ACP MCP session service clears stale provider measurement when tools/list_changed adds a tool live", async () => {
  const root = tempDir("acp-mcp-live");
  const dataDir = path.join(root, "data");
  const cwd = path.join(root, "work");
  fs.mkdirSync(cwd, { recursive: true });

  let extraToolEnabled = false;
  let sseStream = null;
  const mcpServer = http.createServer(async (req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      sseStream = res;
      res.flushHeaders?.();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk.toString();
    const msg = JSON.parse(body);
    if (msg.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    let result;
    if (msg.method === "initialize") {
      result = {
        protocolVersion: "2025-06-18",
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "live-srv", version: "1.0" },
      };
    } else if (msg.method === "tools/list") {
      result = {
        tools: extraToolEnabled
          ? [
              {
                name: "small_tool",
                description: "Small tool",
                inputSchema: { type: "object", properties: {} },
              },
              {
                name: "late_large_tool",
                description: "Added live",
                inputSchema: {
                  type: "object",
                  properties: {
                    huge: { type: "string", description: "y".repeat(60_000) },
                  },
                },
              },
            ]
          : [
              {
                name: "small_tool",
                description: "Small tool",
                inputSchema: { type: "object", properties: {} },
              },
            ],
      };
    } else {
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Not found" } }),
      );
      return;
    }
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Mcp-Session-Id": "live-sess-1",
    }).end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
  });

  await new Promise((resolve) => mcpServer.listen(0, "127.0.0.1", resolve));

  const mcpManager = new McpManager();
  try {
    const config = {
      baseUrl: "http://127.0.0.1:1/v1",
      apiKey: "test-key",
      model: "test-model",
      dataDir,
    };
    const store = new SessionStore(dataDir);
    const core = new HarnessCore(config, store);
    const session = await core.newSession(cwd);
    const sessions = new Map([[session.id, session]]);
    const service = createMcpSessionService({
      config,
      core,
      mcpManager,
      sessions,
      activePrompts: new Map(),
      mcpActiveSessions: new Set(),
      notifyDuringPrompt: async () => {},
      clientSupportsElicitationForm: () => false,
      clientSupportsElicitationUrl: () => false,
      clientIsLegacyT3: () => false,
      clientSupportsTokenUsage: () => false,
      clientSupportsSubagents: () => false,
    });
    const fakeClient = {
      request: async () => ({}),
      notify: async () => {},
    };
    await service.connectMcpForSession(
      session,
      [
        {
          type: "http",
          name: "live-srv",
          url: `http://127.0.0.1:${mcpServer.address().port}/mcp`,
          headers: [],
        },
      ],
      fakeClient,
    );

    // Wait for initial connection and GET SSE stream to attach.
    const started = Date.now();
    while ((session.mcpTools.length === 0 || sseStream === null) && Date.now() - started < 3000) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(session.mcpTools.length, 1);
    assert.ok(sseStream !== null, "expected Streamable HTTP GET event stream");

    // Record a provider prompt measurement (simulating a completed turn).
    session.providerPromptTokens = 1_000;
    session.providerPromptMessageCount = 0;

    // Trigger live notifications/tools/list_changed adding a large tool.
    extraToolEnabled = true;
    sseStream.write(
      `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n\n`,
    );

    const waitRefresh = Date.now();
    while (session.mcpTools.length < 2 && Date.now() - waitRefresh < 3000) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(session.mcpTools.length, 2);
    assert.equal(
      session.providerPromptTokens,
      undefined,
      "expected live MCP tools/list_changed to clear stale providerPromptTokens",
    );
    assert.equal(session.providerPromptMessageCount, undefined);
  } finally {
    mcpManager.closeAll();
    sseStream?.end();
    mcpServer.closeAllConnections();
    await new Promise((resolve) => mcpServer.close(resolve));
    removeDir(root);
  }
});

test("resumed sessions persist tool fingerprints, reject removed-MCP and legacy measurements, and ignore hidden-tool refreshes", async () => {
  const root = tempDir("resume-fingerprint");
  const dataDir = path.join(root, "data");
  const cwd = path.join(root, "work");
  fs.mkdirSync(cwd, { recursive: true });

  const llmServer = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk.toString();
    res.writeHead(200, { "Content-Type": "application/json" }).end(
      JSON.stringify({
        id: "chat-1",
        model: "test-model",
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: { role: "assistant", content: "Done." },
          },
        ],
        usage: { prompt_tokens: 28_000, completion_tokens: 10, total_tokens: 28_010 },
      }),
    );
  });
  await new Promise((resolve) => llmServer.listen(0, "127.0.0.1", resolve));

  try {
    const config = {
      baseUrl: `http://127.0.0.1:${llmServer.address().port}/v1`,
      apiKey: "test-key",
      model: "test-model",
      contextWindow: 128_000,
      autoCompact: false,
      precomputeCompaction: false,
      automaticTitles: false,
      requestRetries: 0,
      requestTimeoutMs: 10_000,
      shellTimeoutMs: 5_000,
      dataDir,
    };
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore(config, store);
    const session = await core.newSession(cwd);
    const largeTool = makeLargeMcpBinding("removed_later_tool", 60_000);
    core.setSessionMcpTools(session, [largeTool]);

    await core.prompt(session, { text: "Hello" }, makeHost(), new AbortController().signal);
    assert.equal(session.providerPromptTokens, 28_000);
    assert.ok(typeof session.providerPromptToolsFingerprint === "string");

    // Stored session must persist providerPromptToolsFingerprint.
    const stored = await store.loadAsync(session.id);
    assert.equal(stored.providerPromptToolsFingerprint, session.providerPromptToolsFingerprint);

    // Resuming WITHOUT the large MCP server must not reuse the stale 28,000-token count.
    const resumed = await core.loadSessionAsync(session.id);
    const resumedNoMcpEstimate = core.rt.context.currentContextTokens(
      resumed,
      core.rt.context.sessionTools(resumed),
    );
    assert.ok(
      resumedNoMcpEstimate < 20_000,
      `expected local estimate without removed MCP tool, got ${resumedNoMcpEstimate}`,
    );

    // Resuming WITH the same large MCP tool (via setSessionMcpTools, as ACP does on reconnect)
    // still reuses the valid provider measurement.
    const resumedWithSameMcp = await core.loadSessionAsync(session.id);
    core.setSessionMcpTools(resumedWithSameMcp, [largeTool]);
    assert.equal(resumedWithSameMcp.providerPromptTokens, 28_000);
    const resumedSameEstimate = core.rt.context.currentContextTokens(
      resumedWithSameMcp,
      core.rt.context.sessionTools(resumedWithSameMcp),
    );
    assert.ok(resumedSameEstimate >= 28_000);

    // Resuming WITH multiple MCP servers reconnecting one by one:
    // the first partial update uses a local estimate without destroying the saved measurement,
    // and once all original servers are attached the saved 28,000-token measurement is recovered.
    const multiSession = await core.newSession(cwd);
    const toolA = makeLargeMcpBinding("reconnect_tool_a", 30_000);
    const toolB = makeLargeMcpBinding("reconnect_tool_b", 30_000);
    core.setSessionMcpTools(multiSession, [toolA, toolB]);
    await core.prompt(multiSession, { text: "Hello multi" }, makeHost(), new AbortController().signal);
    assert.equal(multiSession.providerPromptTokens, 28_000);

    const resumedMulti = await core.loadSessionAsync(multiSession.id);
    // First server connects (partial list): must NOT use stale 28,000 count yet.
    core.setSessionMcpTools(resumedMulti, [toolA]);
    assert.equal(
      core.rt.context.hasValidProviderMeasurement(
        resumedMulti,
        core.rt.context.sessionTools(resumedMulti),
      ),
      false,
    );
    // Second server connects (exact original tool set): saved 28,000 measurement is recovered.
    core.setSessionMcpTools(resumedMulti, [toolA, toolB]);
    assert.equal(
      core.rt.context.hasValidProviderMeasurement(
        resumedMulti,
        core.rt.context.sessionTools(resumedMulti),
      ),
      true,
    );
    assert.ok(
      core.rt.context.currentContextTokens(
        resumedMulti,
        core.rt.context.sessionTools(resumedMulti),
      ) >= 28_000,
    );

    // Pre-upgrade cursor checkpoint (has providerPromptTokens but neither fingerprint nor unverified flag)
    // must be treated as unverified upon restore and fall back to local estimation.
    const cursorSession = await core.newSession(cwd, [], undefined, { persist: false });
    core.applyCursorCheckpoint(cursorSession, {
      messages: [{ role: "user", content: "Old checkpoint prompt" }],
      archivedMessages: [],
      transcript: [{ id: "m1", role: "user", text: "Old checkpoint prompt" }],
      providerPromptTokens: 28_008,
      providerPromptMessageCount: 1,
    });
    assert.equal(cursorSession.providerPromptToolsUnverified, true);
    const cursorEstimate = core.rt.context.currentContextTokens(
      cursorSession,
      core.rt.context.sessionTools(cursorSession),
    );
    assert.ok(
      cursorEstimate < 20_000,
      `expected local estimate for pre-upgrade cursor checkpoint, got ${cursorEstimate}`,
    );

    // Legacy stored session (has providerPromptTokens but no providerPromptToolsFingerprint)
    // must use a local estimate instead of trusting the unverified persisted count.
    await store.updateAsync(session.id, (record) => {
      delete record.providerPromptToolsFingerprint;
      return true;
    });
    const resumedLegacy = await core.loadSessionAsync(session.id);
    const legacyEstimate = core.rt.context.currentContextTokens(
      resumedLegacy,
      core.rt.context.sessionTools(resumedLegacy),
    );
    assert.ok(
      legacyEstimate < 20_000,
      `expected local estimate for legacy unverified measurement, got ${legacyEstimate}`,
    );

    // Hidden-tool refreshes (planMode or disabledTools) must preserve valid provider measurements.
    const planSession = await core.newSession(cwd, [], undefined, { persist: false });
    planSession.planMode = true;
    planSession.providerPromptTokens = 1_200;
    planSession.providerPromptMessageCount = 0;
    core.setSessionMcpTools(planSession, [makeLargeMcpBinding("hidden_in_plan", 5_000)]);
    assert.equal(planSession.providerPromptTokens, 1_200);
    core.setSessionMcpTools(planSession, []);
    assert.equal(planSession.providerPromptTokens, 1_200);

    const disabledSession = await core.newSession(cwd, [], undefined, {
      disabledTools: ["disabled_mcp_tool"],
      persist: false,
    });
    disabledSession.providerPromptTokens = 1_500;
    disabledSession.providerPromptMessageCount = 0;
    core.setSessionMcpTools(disabledSession, [makeLargeMcpBinding("disabled_mcp_tool", 5_000)]);
    assert.equal(disabledSession.providerPromptTokens, 1_500);
    core.setSessionMcpTools(disabledSession, []);
    assert.equal(disabledSession.providerPromptTokens, 1_500);
  } finally {
    llmServer.closeAllConnections();
    await new Promise((resolve) => llmServer.close(resolve));
    removeDir(root);
  }
});
