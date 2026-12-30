import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { SessionStore } from "../dist/sessionStore.js";
import { RecycleBin } from "../dist/recycleBin/store.js";
import { createAcpApp, makeAcpHost } from "../dist/acp.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "dist", "cli.js");
const FAKE_MCP_SERVER = path.join(ROOT, "test", "fixtures", "fake-mcp-server.mjs");

function fakeMcpServers(logPath) {
  return [
    {
      name: "t3-code",
      command: process.execPath,
      args: [FAKE_MCP_SERVER],
      env: [{ name: "FAKE_MCP_LOG", value: logPath }],
    },
  ];
}

async function readRequestBody(request) {
  let text = "";
  for await (const chunk of request) text += chunk.toString();
  return text.length === 0 ? undefined : JSON.parse(text);
}

function sse(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function finishStream(response) {
  response.write(
    sse({
      choices: [],
      model: "fake-model",
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 64 } },
    }),
  );
  response.end("data: [DONE]\n\n");
}

function messageText(message) {
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .filter((part) => part !== null && typeof part === "object" && part.type === "text")
      .map((part) => part.text)
      .join("\n");
  }
  return "";
}

function isSyntheticImageMessage(message) {
  return (
    message.role === "user" &&
    Array.isArray(message.content) &&
    message.content.some(
      (part) =>
        part !== null &&
        typeof part === "object" &&
        (part.type === "image" || part.type === "image_url"),
    ) &&
    message.content.some(
      (part) =>
        part !== null &&
        typeof part === "object" &&
        part.type === "text" &&
        typeof part.text === "string" &&
        part.text.startsWith("Images returned by tool "),
    )
  );
}

function lastUserText(body) {
  for (let index = body.messages.length - 1; index >= 0; index--) {
    const message = body.messages[index];
    if (message.role === "user" && !isSyntheticImageMessage(message)) return messageText(message);
  }
  return "";
}

function hasToolResultAfterLastUser(body) {
  for (let index = body.messages.length - 1; index >= 0; index--) {
    const message = body.messages[index];
    if (message.role === "user" && !isSyntheticImageMessage(message)) return false;
    if (message.role === "tool") return true;
  }
  return false;
}

const isTitleRequest = (call) => call.messages?.[0]?.content?.includes?.("Write a plain session title");

async function startFakeModel(toolRequests = new Map(), beforeTitleReply) {
  const sockets = new Set();
  const calls = [];
  let markSuggestionStarted;
  const suggestionStarted = new Promise((resolve) => { markSuggestionStarted = resolve; });
  let releaseSuggestions;
  const suggestionRelease = new Promise((resolve) => { releaseSuggestions = resolve; });
  let resolveCancelStarted;
  const cancelStarted = new Promise((resolve) => {
    resolveCancelStarted = resolve;
  });

  const server = http.createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          data: [
            {
              id: "fake-model",
              name: "Fake Model",
              context_length: 65536,
              supported_endpoints: ["/chat/completions"],
            },
            {
              id: "other-model",
              name: "Other Model",
              context_length: 65536,
              supported_endpoints: ["/chat/completions", "/responses"],
            },
            {
              id: "messages-only",
              name: "Messages Only",
              supported_endpoints: ["/messages"],
            },
            {
              id: "responses-only",
              name: "Responses Only",
              supported_endpoints: ["/responses"],
            },
          ],
        }),
      );
      return;
    }
    const body = await readRequestBody(request);
    calls.push(body);
    if (request.url === "/v1/responses") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ id: "response_media", model: "other-model", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } }));
      return;
    }
    const userText = lastUserText(body);
    if (userText === "Fail after job" && hasToolResultAfterLastUser(body)) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "deliberate model failure" } }));
      return;
    }

    if (typeof body.messages?.[0]?.content === "string" && body.messages[0].content.startsWith("Predict up to three short")) {
      const latest = lastUserText({ messages: body.messages.slice(0, -1) });
      if (latest === "Delay suggestion") {
        markSuggestionStarted();
        await suggestionRelease;
      }
      const suggestions = latest === "Delay suggestion" ? ["Outdated suggestion"] : ["Run the relevant tests", "Explain the changes"];
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(sse({ choices: [{ index: 0, delta: { content: JSON.stringify(suggestions) } }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      finishStream(response);
      return;
    }

    if (typeof userText === "string" && userText.startsWith("Ask user ")) {
      const specs = {
        "Ask user choice": {
          id: "call_ask_user_choice",
          args: { question: "Pick a color", choices: ["red", "blue"] },
        },
        "Ask user custom choice": {
          id: "call_ask_user_custom_choice",
          args: { question: "Pick a color", choices: ["red", "blue"] },
        },
        "Ask user text": {
          id: "call_ask_user_text",
          args: { question: "What is your name?" },
        },
        "Ask user decline": {
          id: "call_ask_user_decline",
          args: { question: "Proceed with plan?", choices: ["yes", "no"] },
        },
        "Ask user cancel": {
          id: "call_ask_user_cancel",
          args: { question: "Still there?" },
        },
      };
      const spec = specs[userText];
      if (spec !== undefined && !hasToolResultAfterLastUser(body)) {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.write(
          sse({
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: spec.id,
                      type: "function",
                      function: {
                        name: "ask_user",
                        arguments: JSON.stringify(spec.args),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        );
        response.write(
          sse({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
        );
        finishStream(response);
        return;
      }
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(sse({ choices: [{ index: 0, delta: { content: "Asked handled." } }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      finishStream(response);
      return;
    }

    if (body.tools === undefined || userText.startsWith("Conversation compaction:")) {
      const isTitle = isTitleRequest(body);
      if (isTitle) {
        await beforeTitleReply?.(response);
        if (response.destroyed) return;
      }
      const lastMessage = Array.isArray(body.messages) ? body.messages.at(-1) : undefined;
      const instructionText =
        typeof lastMessage?.content === "string" ? lastMessage.content : "";
      const text = isTitle ? '"Review the Project Report."' : instructionText.includes("preserve tests")
        ? "Compacted summary: earlier work and tests preserved."
        : "Compacted summary: earlier work preserved.";
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(sse({ choices: [{ index: 0, delta: { content: text } }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      finishStream(response);
      return;
    }

    if (userText === "Cancel me") {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(
        sse({
          choices: [{ index: 0, delta: { content: "Starting a long answer" } }],
        }),
      );
      resolveCancelStarted();
      return;
    }

    response.writeHead(200, { "Content-Type": "text/event-stream" });

    if (toolRequests.has(userText) && !hasToolResultAfterLastUser(body)) {
      const tool_calls = toolRequests.get(userText).map(([name, args], index) => ({
        index, id: `call_${name}_${index}`, type: "function", function: { name, arguments: JSON.stringify(args) },
      }));
      response.write(sse({ choices: [{ index: 0, delta: { tool_calls } }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }));
      finishStream(response);
      return;
    }

    if (userText === "Sample via MCP" && !hasToolResultAfterLastUser(body)) {
      response.write(sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "sample_mcp", type: "function", function: { name: "ask_sampling", arguments: JSON.stringify({ prompt: "MCP sample" }) } }] } }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }));
      finishStream(response);
      return;
    }

    if (["Delegate child", "Delegate slow child", "Delegate blocked child"].includes(userText) && !hasToolResultAfterLastUser(body)) {
      response.write(sse({ choices: [{ index: 0, delta: { tool_calls: [{
        index: 0, id: "delegate_child", type: "function",
        function: { name: "subagent", arguments: JSON.stringify({ description: "Child worker", prompt: userText === "Delegate slow child" ? "Cancel me" : userText === "Delegate blocked child" ? "Blocked child task" : "Child task" }) },
      }] } }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }));
      finishStream(response);
      return;
    }
    if (userText === "Blocked child task" && !hasToolResultAfterLastUser(body)) {
      response.write(sse({ choices: [{ index: 0, delta: { tool_calls: [{
        index: 0, id: "child_wait", type: "function",
        function: { name: "wait_for_release", arguments: "{}" },
      }] } }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }));
      finishStream(response);
      return;
    }
    if (userText === "Child task" && !hasToolResultAfterLastUser(body)) {
      response.write(sse({ choices: [{ index: 0, delta: { tool_calls: [{
        index: 0, id: "child_write", type: "function",
        function: { name: "write_file", arguments: JSON.stringify({ path: "child.txt", content: "child work" }) },
      }] } }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }));
      finishStream(response);
      return;
    }

    if (typeof userText === "string" && userText.startsWith("Set plan ") && !hasToolResultAfterLastUser(body)) {
      response.write(sse({ choices: [{ index: 0, delta: { tool_calls: [{
        index: 0, id: "set_plan", type: "function",
        function: { name: "update_todos", arguments: JSON.stringify({ todos: [{ content: userText, status: "pending", priority: "medium" }] }) },
      }] } }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }));
      finishStream(response);
      return;
    }

    if (userText === "Create hello.txt") {
      if (!hasToolResultAfterLastUser(body)) {
        response.write(
          sse({
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_write_1",
                      type: "function",
                      function: {
                        name: "write_file",
                        arguments: JSON.stringify({
                          path: "hello.txt",
                          content: "hello from pocket harness\n",
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        );
        response.write(
          sse({
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          }),
        );
        finishStream(response);
        return;
      }
      response.write(
        sse({
          choices: [{ index: 0, delta: { content: "Created hello.txt." } }],
        }),
      );
      response.write(
        sse({
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        }),
      );
      finishStream(response);
      return;
    }

    if (userText === "Use T3 tool") {
      if (!hasToolResultAfterLastUser(body)) {
        response.write(
          sse({
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_t3_tool",
                      type: "function",
                      function: {
                        name: "t3_thread_read",
                        arguments: JSON.stringify({ threadId: "thread-123" }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        );
        response.write(
          sse({
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          }),
        );
        finishStream(response);
        return;
      }
      response.write(
        sse({
          choices: [{ index: 0, delta: { content: "T3 tool result received." } }],
        }),
      );
      response.write(
        sse({
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        }),
      );
      finishStream(response);
      return;
    }

    if (userText === "Use image tool") {
      if (!hasToolResultAfterLastUser(body)) {
        response.write(
          sse({
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_image_tool",
                      type: "function",
                      function: { name: "t3_image_tool", arguments: "{}" },
                    },
                  ],
                },
              },
            ],
          }),
        );
        response.write(
          sse({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
        );
        finishStream(response);
        return;
      }
      response.write(
        sse({ choices: [{ index: 0, delta: { content: "Saw image." } }] }),
      );
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      finishStream(response);
      return;
    }

    if (userText === "Use elicit tool") {
      if (!hasToolResultAfterLastUser(body)) {
        response.write(
          sse({
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_elicit_tool",
                      type: "function",
                      function: { name: "t3_elicit_tool", arguments: "{}" },
                    },
                  ],
                },
              },
            ],
          }),
        );
        response.write(
          sse({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
        );
        finishStream(response);
        return;
      }
      response.write(
        sse({ choices: [{ index: 0, delta: { content: "Elaborated." } }] }),
      );
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      finishStream(response);
      return;
    }

    if (userText === "Describe image") {
      response.write(
        sse({ choices: [{ index: 0, delta: { content: "Image described." } }] }),
      );
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      finishStream(response);
      return;
    }

    if (userText === "Continue after load") {
      response.write(
        sse({
          choices: [{ index: 0, delta: { content: "Continued after load." } }],
        }),
      );
      response.write(
        sse({
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        }),
      );
      finishStream(response);
      return;
    }

    response.write(
      sse({
        choices: [{ index: 0, delta: { content: "ok" } }],
      }),
    );
    response.write(
      sse({
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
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
    cancelStarted,
    suggestionStarted,
    releaseSuggestions,
    async close() {
      releaseSuggestions();
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

class AcpClient {
  constructor(environment) {
    this.child = spawn(process.execPath, [CLI, "acp"], {
      cwd: ROOT,
      env: { ...process.env, ...environment },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.pending = new Map();
    this.nextId = 1;
    this.notifications = [];
    this.incomingRequests = [];
    this.waiters = new Set();
    this.stderr = "";
    this.parseErrors = [];
    this.permissionHandler = (request) => ({
      outcome: { outcome: "selected", optionId: "allow-once" },
    });
    this.elicitationHandler = () => ({ action: "accept", content: { value: "chosen" } });
    this.requestHandlers = {};
    this.child.stderr.on("data", (chunk) => {
      this.stderr += chunk.toString();
    });
    this.rl = readline.createInterface({ input: this.child.stdout });
    this.rl.on("line", (line) => this.onLine(line));
    this.exited = new Promise((resolve) => {
      this.child.once("exit", (code, signal) => resolve({ code, signal }));
    });
  }

  write(message) {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  onLine(line) {
    if (line.trim().length === 0) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      this.parseErrors.push({ line, error: error.message });
      return;
    }
    if (
      message.id !== undefined &&
      message.id !== null &&
      (Object.prototype.hasOwnProperty.call(message, "result") ||
        Object.prototype.hasOwnProperty.call(message, "error"))
    ) {
      const pending = this.pending.get(message.id);
      if (pending !== undefined) {
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error !== undefined) {
          const error = new Error(message.error.message ?? "RPC error");
          error.code = message.error.code;
          error.data = message.error.data;
          pending.reject(error);
        } else {
          pending.resolve(message.result);
        }
      }
      return;
    }
    if (message.method === undefined) return;
    if (message.id !== undefined && message.id !== null) {
      this.incomingRequests.push({ method: message.method, params: message.params });
      if (this.requestHandlers[message.method] !== undefined) {
        Promise.resolve().then(() => this.requestHandlers[message.method](message.params)).then(
          (result) => this.write({ jsonrpc: "2.0", id: message.id, result }),
          (error) => this.write({ jsonrpc: "2.0", id: message.id, error: { code: error.code ?? -32603, message: error.message } }),
        );
      } else if (message.method === "session/request_permission") {
        this.write({
          jsonrpc: "2.0",
          id: message.id,
          result: this.permissionHandler({ method: message.method, params: message.params }),
        });
      } else if (message.method === "elicitation/create") {
        this.write({
          jsonrpc: "2.0",
          id: message.id,
          result: this.elicitationHandler({ method: message.method, params: message.params }),
        });
      } else {
        this.write({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: `Method not found: ${message.method}` },
        });
      }
      return;
    }
    this.notifications.push(message);
    for (const waiter of [...this.waiters]) {
      if (waiter.predicate(message)) {
        this.waiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      }
    }
  }

  request(method, params, timeoutMs = 10_000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for ${method}. stderr:\n${this.stderr}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method, params) {
    this.write({ jsonrpc: "2.0", method, params });
  }

  waitForNotification(predicate, timeoutMs = 5000) {
    const existing = this.notifications.find(predicate);
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          reject(new Error(`Timed out waiting for notification. stderr:\n${this.stderr}`));
        }, timeoutMs),
      };
      this.waiters.add(waiter);
    });
  }

  async close() {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Client closed"));
    }
    this.pending.clear();
    this.rl.close();
    this.child.stdin.end();
    const exited = await Promise.race([
      this.exited.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 1000)),
    ]);
    if (!exited) {
      this.child.kill();
      await this.exited;
    }
  }
}

function t3InitializeParams() {
  return {
    protocolVersion: 2,
    capabilities: {},
    info: { name: "t3-code", version: "0.0.0" },
    clientCapabilities: {
      fs: { readTextFile: true, writeTextFile: false },
      terminal: true,
      elicitation: { form: {} },
      session: { notices: {}, compaction: {} },
    },
    clientInfo: { name: "t3-code", version: "0.0.0" },
  };
}

function serverEnvironment(baseUrl, dataDir) {
  return {
    POCKET_HARNESS_NO_CONFIG: "1",
    POCKET_HARNESS_BASE_URL: baseUrl,
    POCKET_HARNESS_API_KEY: "test-key",
    POCKET_HARNESS_MODEL: "fake-model",
    POCKET_HARNESS_REASONING_EFFORT: "high",
    POCKET_HARNESS_DATA_DIR: dataDir,
    POCKET_HARNESS_DEBUG: "0",
    POCKET_HARNESS_AUTOMATIC_SESSION_TITLES: "0",
  };
}

test("ACP advertises workspace skills for T3 and preserves skill mentions in prompts", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-skills-"));
  const extra = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-extra-"));
  const personalHome = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-home-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-skills-data-"));
  const model = await startFakeModel();
  const client = new AcpClient({ ...serverEnvironment(model.baseUrl, dataDir), HOME: personalHome, USERPROFILE: personalHome });
  try {
    const write = (root, relative, text) => {
      const file = path.join(root, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
    write(workspace, ".agents/skills/review/SKILL.md", "---\nname: fixture-review\ndescription: Review work\n---\nReview instructions.\n");
    write(extra, ".pocket-harness/skills/manual/SKILL.md", "---\nname: fixture-manual\ndescription: Manual work\ndisable-model-invocation: true\n---\nManual instructions.\n");
    write(extra, ".agents/skills/duplicate/SKILL.md", "---\nname: fixture-review\ndescription: Duplicate\n---\nDuplicate instructions.\n");
    write(workspace, ".pocket-harness/commands/fixture-review.md", "---\ndescription: Review command\n---\nCommand instructions.\n");
    write(workspace, ".agents/skills/invalid/README.md", "Not a skill.");
    write(personalHome, ".pocket-harness/skills/home/SKILL.md", "---\nname: fixture-home\ndescription: Pocket home skill\n---\nHome instructions.\n");
    write(personalHome, ".codex/skills/foreign/SKILL.md", "---\nname: fixture-foreign\ndescription: Foreign skill\n---\nForeign instructions.\n");
    await client.request("initialize", t3InitializeParams());
    const session = await client.request("session/new", { cwd: workspace, additionalDirectories: [extra], mcpServers: [] });
    const commands = client.notifications.find((entry) => entry.params?.update?.sessionUpdate === "available_commands_update").params.update.availableCommands;
    assert.deepEqual(commands.filter((command) => command.name === "$fixture-review"), [{ name: "$fixture-review", description: "Review work" }]);
    assert.deepEqual(commands.filter((command) => command.name === "$fixture-manual"), [{ name: "$fixture-manual", description: "Manual work" }]);
    assert.ok(commands.some((command) => command.name === "fixture-review"));
    assert.ok(!commands.some((command) => command.name === "$invalid"));
    assert.ok(commands.some((command) => command.name === "$fixture-home"));
    assert.ok(!commands.some((command) => command.name === "$fixture-foreign"));

    await client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "$fixture-manual review this" }] });
    const request = model.calls.at(-1);
    assert.equal(lastUserText(request), "$fixture-manual review this");
    assert.ok(request.tools.some((tool) => tool.function.name === "skill"));
    assert.match(request.messages[0].content, /fixture-manual \[manual-only\]/);
    assert.match(request.messages[0].content, /fixture-home/);
    assert.doesNotMatch(request.messages[0].content, /fixture-foreign|Foreign instructions/);
    assert.match(request.messages[0].content, /including when the user requests \$skill-id/);

    const homeSession = await client.request("session/new", { cwd: personalHome, mcpServers: [] });
    const homeCommands = client.notifications.find((entry) => entry.params?.sessionId === homeSession.sessionId && entry.params.update.sessionUpdate === "available_commands_update").params.update.availableCommands;
    assert.ok(homeCommands.some((command) => command.name === "$fixture-home"));
    assert.ok(!homeCommands.some((command) => command.name === "$fixture-foreign"));
    await client.request("session/prompt", { sessionId: homeSession.sessionId, prompt: [{ type: "text", text: "Hello" }] });
    assert.doesNotMatch(model.calls.at(-1).messages[0].content, /fixture-foreign|Foreign instructions/);
  } finally {
    await client.close();
    await model.close();
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(extra, { recursive: true, force: true });
    fs.rmSync(personalHome, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("ACP sessions connect stateless and older T3 MCP servers", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-mcp-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-mcp-data-"));
  const model = await startFakeModel();
  const client = new AcpClient(serverEnvironment(model.baseUrl, dataDir));
  try {
    const init = await client.request("initialize", t3InitializeParams());
    assert.equal(init.agentCapabilities.mcpCapabilities.acp, true);
    const calls = [];
    client.requestHandlers["mcp/message"] = (params) => {
      calls.push(params);
      const tool = { name: "t3_thread_read", description: "Read a thread", inputSchema: { type: "object", properties: { threadId: { type: "string" } } } };
      if (params.serverId === "modern") {
        if (params.method === "server/discover") return { result: { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } };
        if (params.method === "tools/list") return { result: { resultType: "complete", tools: [tool] } };
        return { result: { resultType: "complete", content: [{ type: "text", text: "thread found" }] } };
      }
      if (params.method === "initialize") return { capabilities: { tools: {} } };
      if (params.method === "tools/list") return { tools: [tool] };
      return { content: [{ type: "text", text: "thread found" }] };
    };
    client.requestHandlers["mcp/connect"] = ({ serverId }) => {
      if (serverId === "modern") throw Object.assign(new Error("bridge unavailable"), { code: -32601 });
      assert.equal(serverId, "legacy");
      return { connectionId: "legacy-connection" };
    };
    client.requestHandlers["mcp/disconnect"] = () => ({});
    const modern = await client.request("session/new", { cwd: workspace, mcpServers: [{ type: "acp", name: "modern", serverId: "modern" }] });
    assert.ok(modern.sessionId);
    await client.request("session/prompt", { sessionId: modern.sessionId, prompt: [{ type: "text", text: "Use T3 tool" }] });
    const legacy = await client.request("session/new", { cwd: workspace, mcpServers: [{ type: "acp", name: "legacy", serverId: "legacy" }] });
    assert.ok(legacy.sessionId);
    await client.request("session/prompt", { sessionId: legacy.sessionId, prompt: [{ type: "text", text: "Use T3 tool" }] });
    assert.ok(calls.some((entry) => entry.serverId === "modern" && entry.method === "tools/list"));
    assert.ok(calls.some((entry) => entry.connectionId === "legacy-connection" && entry.method === "tools/list"));
    const modernCall = calls.find((entry) => entry.serverId === "modern" && entry.method === "tools/call");
    assert.equal(modernCall.sessionId, modern.sessionId);
    assert.equal(modernCall.toolCallId, "call_t3_tool");
    assert.ok(calls.some((entry) => entry.connectionId === "legacy-connection" && entry.method === "tools/call"));
  } finally {
    await client.close();
    await model.close();
  }
});

test("ACP subagents are capability gated, restricted, and replayed under the parent", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-child-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-child-data-"));
  const model = await startFakeModel();
  const client = new AcpClient(serverEnvironment(model.baseUrl, dataDir));
  let legacyClient;
  try {
    const params = t3InitializeParams();
    params.clientCapabilities.subagents = {};
    await client.request("initialize", params);
    const parent = await client.request("session/new", { cwd: workspace, mcpServers: [] });
    await client.request("session/prompt", { sessionId: parent.sessionId, prompt: [{ type: "text", text: "Delegate child" }] });
    const announcements = client.notifications.filter((entry) => entry.params?.update?.sessionUpdate === "subagent_update");
    const childId = announcements[0]?.params.update.sessionId;
    assert.ok(childId);
    assert.equal(announcements[0].params.update.state.state, "running");
    assert.equal(announcements.at(-1).params.update.state.state, "idle");
    assert.equal(announcements.at(-1).params.update.state.stopReason, "end_turn");
    const firstChildEvent = client.notifications.findIndex((entry) => entry.params?.sessionId === childId);
    const announcementIndex = client.notifications.indexOf(announcements[0]);
    assert.ok(firstChildEvent > announcementIndex);
    assert.ok(client.notifications.some((entry) => entry.params?.sessionId === childId && entry.params.update.sessionUpdate === "session_message"));
    assert.ok(client.notifications.some((entry) => entry.params?.sessionId === childId && entry.params.update.sessionUpdate === "tool_call"));
    assert.ok(client.incomingRequests.some((entry) => entry.method === "session/request_permission" && entry.params.sessionId === childId));
    assert.deepEqual((await client.request("session/list", { cwd: workspace })).sessions.map((entry) => entry.sessionId), [parent.sessionId]);
    for (const method of ["session/load", "session/resume", "session/close", "session/delete", "session/fork"]) {
      await assert.rejects(client.request(method, { sessionId: childId, cwd: workspace, mcpServers: [] }), (error) => error.code === -32602, method);
    }
    const beforeReplay = client.notifications.length;
    await client.request("session/close", { sessionId: parent.sessionId });
    await client.request("session/load", { sessionId: parent.sessionId, cwd: workspace, mcpServers: [] });
    const replay = client.notifications.slice(beforeReplay);
    assert.ok(replay.some((entry) => entry.params?.sessionId === parent.sessionId && entry.params.update.sessionUpdate === "subagent_update" && entry.params.update.sessionId === childId));
    assert.ok(replay.some((entry) => entry.params?.sessionId === childId && entry.params.update.sessionUpdate === "session_message"));

    legacyClient = new AcpClient(serverEnvironment(model.baseUrl, dataDir));
    await legacyClient.request("initialize", t3InitializeParams());
    const legacy = await legacyClient.request("session/new", { cwd: workspace, mcpServers: [] });
    await legacyClient.request("session/prompt", { sessionId: legacy.sessionId, prompt: [{ type: "text", text: "Delegate child" }] });
    assert.equal(legacyClient.notifications.some((entry) => entry.params?.update?.sessionUpdate === "subagent_update"), false);
    const legacyToolCalls = legacyClient.notifications.filter((entry) => entry.params?.update?.sessionUpdate === "tool_call");
    assert.equal(legacyToolCalls.length, 1);
    assert.equal(legacyToolCalls[0].params.update.name, "subagent");
    assert.equal(legacyToolCalls.some((entry) => String(entry.params?.update?.title ?? "").includes("[subagent:")), false);
    assert.ok(legacyClient.incomingRequests.some((entry) => entry.method === "session/request_permission" && entry.params.sessionId === legacy.sessionId));
    const store = new SessionStore(dataDir);
    assert.equal((await store.loadAsync(childId)).subagentParentSessionId, parent.sessionId);
    const legacyChildren = (await store.listAsync()).filter((entry) => entry.subagentParentSessionId === legacy.sessionId);
    assert.equal(legacyChildren.length, 1);

    // Inject legacy forwarded subagent tool events, a reused parent tool id (also present in parent messages), and a genuine parent tool whose title starts with "[subagent: ".
    const savedLegacy = await store.loadAsync(legacy.sessionId);
    savedLegacy.messages.push(
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "legacy_child_call_1", type: "function", function: { name: "read_file", arguments: "{}" } },
          { id: "parent_mcp_prefixed_1", type: "function", function: { name: "mcp_indexer", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "legacy_child_call_1", content: "parent ok" },
      { role: "tool", tool_call_id: "parent_mcp_prefixed_1", content: "indexed" },
    );
    savedLegacy.transcript.push(
      {
        id: "legacy-sub-call",
        role: "event",
        text: "",
        event: { type: "tool_call", toolCallId: "legacy_child_call_1", title: "[subagent: Child worker] Read note.txt", kind: "read" },
      },
      {
        id: "legacy-sub-update",
        role: "event",
        text: "",
        event: { type: "tool_call_update", toolCallId: "legacy_child_call_1", status: "completed", content: [{ type: "content", content: { type: "text", text: "child ok" } }] },
      },
      {
        id: "reused-parent-call",
        role: "event",
        text: "",
        event: { type: "tool_call", toolCallId: "legacy_child_call_1", title: "Read parent.txt", kind: "read" },
      },
      {
        id: "reused-parent-update",
        role: "event",
        text: "",
        event: { type: "tool_call_update", toolCallId: "legacy_child_call_1", status: "completed", content: [{ type: "content", content: { type: "text", text: "parent ok" } }] },
      },
      {
        id: "parent-mcp-call",
        role: "event",
        text: "",
        event: { type: "tool_call", toolCallId: "parent_mcp_prefixed_1", title: "[subagent: Indexer] Search catalog", kind: "other" },
      },
      {
        id: "parent-mcp-update",
        role: "event",
        text: "",
        event: { type: "tool_call_update", toolCallId: "parent_mcp_prefixed_1", status: "completed", content: [{ type: "content", content: { type: "text", text: "indexed" } }] },
      },
    );
    await store.saveAsync(savedLegacy);
    await legacyClient.request("session/close", { sessionId: legacy.sessionId });
    const beforeLegacyReplay = legacyClient.notifications.length;
    await legacyClient.request("session/load", { sessionId: legacy.sessionId, cwd: workspace, mcpServers: [] });
    const legacyReplay = legacyClient.notifications.slice(beforeLegacyReplay);
    assert.equal(
      legacyReplay.some((entry) => entry.params?.update?.title === "[subagent: Child worker] Read note.txt"),
      false,
    );
    const reusedUpdates = legacyReplay.filter((entry) => entry.params?.update?.sessionUpdate === "tool_call_update" && entry.params?.update?.toolCallId === "legacy_child_call_1");
    assert.equal(reusedUpdates.length, 1);
    assert.equal(reusedUpdates[0].params.update.content?.[0]?.content?.text, "parent ok");
    assert.equal(
      legacyReplay.some((entry) => entry.params?.update?.sessionUpdate === "tool_call" && entry.params?.update?.toolCallId === "legacy_child_call_1" && entry.params?.update?.title === "Read parent.txt"),
      true,
    );
    assert.equal(
      legacyReplay.some((entry) => entry.params?.update?.sessionUpdate === "tool_call" && entry.params?.update?.toolCallId === "parent_mcp_prefixed_1"),
      true,
    );
    assert.equal(
      legacyReplay.some((entry) => entry.params?.update?.sessionUpdate === "tool_call_update" && entry.params?.update?.toolCallId === "parent_mcp_prefixed_1" && entry.params?.update?.status === "completed"),
      true,
    );

    await client.request("session/delete", { sessionId: parent.sessionId });
    await assert.rejects(async () => await store.loadAsync(childId), /Unknown session/);
    await legacyClient.request("session/delete", { sessionId: legacy.sessionId });
    await assert.rejects(async () => await store.loadAsync(legacyChildren[0].id), /Unknown session/);
  } finally {
    await legacyClient?.close();
    await client.close();
    await model.close();
  }
});

test("deleting an active ACP session removes its running subagent without recreating files", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-delete-child-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-delete-child-data-"));
  const model = await startFakeModel();
  const client = new AcpClient(serverEnvironment(model.baseUrl, dataDir));
  try {
    const params = t3InitializeParams();
    params.clientCapabilities.subagents = {};
    params.clientCapabilities.session.cursors = {};
    await client.request("initialize", params);
    const parent = await client.request("session/new", { cwd: workspace, mcpServers: [] });
    const prompt = client.request("session/prompt", { sessionId: parent.sessionId, prompt: [{ type: "text", text: "Delegate slow child" }] });
    await model.cancelStarted;
    const childId = client.notifications.find((entry) => entry.params?.update?.sessionUpdate === "subagent_update").params.update.sessionId;
    await client.request("session/delete", { sessionId: parent.sessionId });
    await prompt;
    const store = new SessionStore(dataDir);
    await assert.rejects(async () => await store.loadAsync(parent.sessionId), /Unknown session/);
    await assert.rejects(async () => await store.loadAsync(childId), /Unknown session/);
    assert.equal((await store.listAsync()).some((entry) => entry.subagentParentSessionId === parent.sessionId), false);
    assert.equal(fs.existsSync(path.join(dataDir, "sessions", `${parent.sessionId}.cursors`)), false);
  } finally {
    await client.close();
    await model.close();
  }
});

function installBlockingSubagentTool(workspace) {
  const pluginDir = path.join(workspace, ".pocket-harness", "plugins");
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, "wait.mjs"), [
    'import { existsSync, writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'export default { tools: [{ name: "wait_for_release", description: "Wait for a test gate", kind: "read",',
    'parameters: { type: "object", properties: {} },',
    'async execute(_args, context) {',
    '  writeFileSync(join(context.workspace.cwd, "child-started"), "started");',
    '  while (!existsSync(join(context.workspace.cwd, "child-release"))) await new Promise((resolve) => setTimeout(resolve, 10));',
    '  return { output: "released" };',
    '}',
    '}] };',
  ].join("\n"));
}

async function waitForTestFile(file) {
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(file) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(fs.existsSync(file), `Timed out waiting for ${file}`);
}

test("ACP archive and status preserve sessions and support archive filters", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-archive-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-archive-data-"));
  const model = await startFakeModel();
  let client = new AcpClient(serverEnvironment(model.baseUrl, dataDir));
  try {
    const initialized = await client.request("initialize", t3InitializeParams());
    assert.deepEqual(initialized.agentCapabilities.sessionCapabilities.archive, {});
    assert.deepEqual(initialized.agentCapabilities.sessionCapabilities.status, {});
    const first = await client.request("session/new", { cwd: workspace, mcpServers: [] });
    const second = await client.request("session/new", { cwd: workspace, mcpServers: [] });
    await client.request("session/prompt", { sessionId: first.sessionId, prompt: [{ type: "text", text: "Remember this conversation" }] });
    const store = new SessionStore(dataDir);
    const before = await store.loadAsync(first.sessionId);
    assert.deepEqual(await client.request("session/status", { sessionId: first.sessionId }), { status: "open" });
    assert.deepEqual(await client.request("session/archive", { sessionId: first.sessionId }), {});
    assert.deepEqual(await client.request("session/archive", { sessionId: first.sessionId }), {});
    assert.deepEqual(await client.request("session/status", { sessionId: first.sessionId }), { status: "saved" });
    const all = (await client.request("session/list", { cwd: workspace, archived: "include" })).sessions;
    assert.deepEqual(new Set(all.map((entry) => entry.sessionId)), new Set([first.sessionId, second.sessionId]));
    assert.equal(all.find((entry) => entry.sessionId === first.sessionId).archived, true);
    assert.equal(all.find((entry) => entry.sessionId === second.sessionId).archived, false);
    assert.deepEqual((await client.request("session/list", { cwd: workspace })).sessions.map((entry) => entry.sessionId), [second.sessionId]);
    assert.deepEqual((await client.request("session/list", { cwd: workspace, archived: "only" })).sessions.map((entry) => entry.sessionId), [first.sessionId]);
    await assert.rejects(client.request("session/list", { cwd: workspace, archived: "other" }), (error) => error.code === -32602);
    assert.equal((await store.loadAsync(first.sessionId)).updatedAt, before.updatedAt);
    assert.deepEqual((await store.loadAsync(first.sessionId)).transcript, before.transcript);
    await client.close();
    client = new AcpClient(serverEnvironment(model.baseUrl, dataDir));
    await client.request("initialize", t3InitializeParams());
    assert.deepEqual((await client.request("session/list", { cwd: workspace, archived: "only" })).sessions.map((entry) => entry.sessionId), [first.sessionId]);
    assert.deepEqual(await client.request("session/unarchive", { sessionId: first.sessionId }), {});
    assert.deepEqual(await client.request("session/unarchive", { sessionId: first.sessionId }), {});
    assert.deepEqual(await client.request("session/status", { sessionId: first.sessionId }), { status: "saved" });
    await client.request("session/load", { sessionId: first.sessionId, cwd: workspace, mcpServers: [] });
    assert.deepEqual(await client.request("session/status", { sessionId: first.sessionId }), { status: "open" });
    await client.request("session/delete", { sessionId: first.sessionId });
    for (const method of ["session/status", "session/archive", "session/unarchive"]) {
      await assert.rejects(client.request(method, { sessionId: first.sessionId }), (error) => error.code === -32002, method);
    }
  } finally {
    await client.close();
    await model.close();
  }
});

test("archiving an active session remains effective after a cancelled child settles", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-archive-busy-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-archive-busy-data-"));
  installBlockingSubagentTool(workspace);
  const model = await startFakeModel();
  const client = new AcpClient({
    ...serverEnvironment(model.baseUrl, dataDir),
    POCKET_HARNESS_TRUSTED_EXTENSION_DIRS: workspace,
  });
  try {
    await client.request("initialize", t3InitializeParams());
    const parent = await client.request("session/new", { cwd: workspace, mcpServers: [] });
    const prompt = client.request("session/prompt", { sessionId: parent.sessionId, prompt: [{ type: "text", text: "Delegate blocked child" }] });
    prompt.catch(() => {});
    await waitForTestFile(path.join(workspace, "child-started"));
    await client.request("session/archive", { sessionId: parent.sessionId });
    assert.deepEqual(await client.request("session/status", { sessionId: parent.sessionId }), { status: "saved" });
    fs.writeFileSync(path.join(workspace, "child-release"), "release");
    assert.equal((await prompt).stopReason, "cancelled");
    assert.equal((await new SessionStore(dataDir).loadAsync(parent.sessionId)).archived, true);
    assert.deepEqual((await client.request("session/list", { cwd: workspace })).sessions, []);
    assert.deepEqual((await client.request("session/list", { cwd: workspace, archived: "only" })).sessions.map((entry) => entry.sessionId), [parent.sessionId]);
  } finally {
    fs.writeFileSync(path.join(workspace, "child-release"), "release");
    await client.close();
    await model.close();
  }
});

test("ACP token usage reports measured model calls only to opted-in clients and is not replayed", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-token-usage-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-token-usage-data-"));
  const model = await startFakeModel();
  const client = new AcpClient(serverEnvironment(model.baseUrl, dataDir));
  let legacy;
  try {
    const params = t3InitializeParams();
    params.clientCapabilities.session.tokenUsage = {};
    params.clientCapabilities.subagents = {};
    await client.request("initialize", params);
    const parent = await client.request("session/new", { cwd: workspace, mcpServers: [] });
    const firstTurn = await client.request("session/prompt", { sessionId: parent.sessionId, prompt: [{ type: "text", text: "Create hello.txt" }] });
    assert.equal(firstTurn.stopReason, "end_turn");
    assert.deepEqual(firstTurn.usage, { totalTokens: 240, inputTokens: 200, outputTokens: 40, cachedReadTokens: 128 });
    const usage = client.notifications.filter((entry) => entry.params?.update?.sessionUpdate === "token_usage");
    assert.equal(usage.length, 2);
    for (const entry of usage) {
      assert.equal(entry.params.sessionId, parent.sessionId);
      assert.equal(entry.params.update.model, "fake-model");
      assert.deepEqual(entry.params.update.usage, { totalTokens: 120, inputTokens: 100, outputTokens: 20, cachedReadTokens: 64 });
    }
    const beforeChild = client.notifications.length;
    const secondTurn = await client.request("session/prompt", { sessionId: parent.sessionId, prompt: [{ type: "text", text: "Delegate child" }] });
    assert.equal(secondTurn.stopReason, "end_turn");
    const childEvents = client.notifications.slice(beforeChild);
    const childId = childEvents.find((entry) => entry.params?.update?.sessionUpdate === "subagent_update").params.update.sessionId;
    const parentUsageCount = childEvents.filter((entry) => entry.params?.sessionId === parent.sessionId && entry.params?.update?.sessionUpdate === "token_usage").length;
    const childUsageCount = childEvents.filter((entry) => entry.params?.sessionId === childId && entry.params?.update?.sessionUpdate === "token_usage").length;
    assert.ok(parentUsageCount >= 1);
    assert.ok(childUsageCount >= 1);
    assert.deepEqual(secondTurn.usage, {
      totalTokens: 120 * parentUsageCount,
      inputTokens: 100 * parentUsageCount,
      outputTokens: 20 * parentUsageCount,
      cachedReadTokens: 64 * parentUsageCount,
    });
    await client.request("session/close", { sessionId: parent.sessionId });
    const replayStart = client.notifications.length;
    await client.request("session/load", { sessionId: parent.sessionId, cwd: workspace, mcpServers: [] });
    assert.equal(client.notifications.slice(replayStart).some((entry) => entry.params?.update?.sessionUpdate === "token_usage"), false);
    legacy = new AcpClient(serverEnvironment(model.baseUrl, dataDir));
    await legacy.request("initialize", t3InitializeParams());
    const oldSession = await legacy.request("session/new", { cwd: workspace, mcpServers: [] });
    const oldTurn = await legacy.request("session/prompt", { sessionId: oldSession.sessionId, prompt: [{ type: "text", text: "Create hello.txt" }] });
    assert.equal(oldTurn.stopReason, "end_turn");
    assert.deepEqual(oldTurn.usage, { totalTokens: 240, inputTokens: 200, outputTokens: 40, cachedReadTokens: 128 });
    assert.equal(legacy.notifications.some((entry) => entry.params?.update?.sessionUpdate === "token_usage"), false);
  } finally {
    await legacy?.close();
    await client.close();
    await model.close();
  }
});

test("ACP token usage includes model calls made for MCP sampling", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-sampling-usage-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-sampling-usage-data-"));
  const model = await startFakeModel();
  const client = new AcpClient(serverEnvironment(model.baseUrl, dataDir));
  try {
    const params = t3InitializeParams();
    params.clientCapabilities.session.tokenUsage = {};
    await client.request("initialize", params);
    const mcpServers = [{ name: "rich", command: process.execPath, args: [path.join(ROOT, "test", "fixtures", "fake-mcp-rich-server.mjs")], env: [] }];
    const { sessionId } = await client.request("session/new", { cwd: workspace, mcpServers });
    const sampleTurn = await client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Sample via MCP" }] });
    assert.equal(sampleTurn.stopReason, "end_turn");
    assert.ok(model.calls.some((call) => call.tools === undefined && lastUserText(call) === "MCP sample"));
    const usage = client.notifications.filter((entry) => entry.params?.sessionId === sessionId && entry.params.update?.sessionUpdate === "token_usage");
    assert.equal(usage.length, 2);
    assert.deepEqual(usage[1].params.update.usage, { totalTokens: 120, inputTokens: 100, outputTokens: 20, cachedReadTokens: 64 });
    assert.deepEqual(sampleTurn.usage, { totalTokens: 240, inputTokens: 200, outputTokens: 40, cachedReadTokens: 128 });
  } finally {
    await client.close();
    await model.close();
  }
});

test("ACP PromptResponse.usage returns partial usage on cancellation and omits usage when unavailable", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-prompt-usage-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-prompt-usage-data-"));
  let callIndex = 0;
  let releaseSecondCall;
  let secondCallStarted;
  const secondCallReady = new Promise((resolve) => {
    secondCallStarted = resolve;
  });
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      if (req.method === "GET" && req.url?.endsWith("/models")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "fake-model", context_length: 100000 }] }));
        return;
      }
      callIndex += 1;
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      if (callIndex === 1) {
        // Turn 1: provider omits prompt/completion tokens
        res.write(`data: ${JSON.stringify({ id: "c1", model: "fake-model", choices: [{ index: 0, delta: { role: "assistant", content: "No usage" }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: "c1", model: "fake-model", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      if (callIndex === 2) {
        // Turn 2 step 1: tool call with usage including reasoning and cache write tokens
        res.write(`data: ${JSON.stringify({
          id: "c2",
          model: "fake-model",
          choices: [{
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [{ index: 0, id: "tc_1", type: "function", function: { name: "list_dir", arguments: "{}" } }],
            },
            finish_reason: null,
          }],
        })}\n\n`);
        res.write(`data: ${JSON.stringify({
          id: "c2",
          model: "fake-model",
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          usage: {
            prompt_tokens: 150,
            completion_tokens: 45,
            total_tokens: 195,
            prompt_tokens_details: { cached_tokens: 50, cache_creation_tokens: 20 },
            completion_tokens_details: { reasoning_tokens: 15 },
          },
        })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      // Turn 2 step 2: hang until cancelled
      secondCallStarted();
      new Promise((resolve) => {
        releaseSecondCall = resolve;
      }).then(() => {
        if (!res.writableEnded) res.end();
      });
      req.on("close", () => releaseSecondCall?.());
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const client = new AcpClient({ ...serverEnvironment(baseUrl, dataDir), POCKET_HARNESS_API_STYLE: "chat" });
  try {
    await client.request("initialize", t3InitializeParams());
    const { sessionId } = await client.request("session/new", { cwd: workspace, mcpServers: [] });

    const noUsageTurn = await client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "first" }] });
    assert.equal(noUsageTurn.stopReason, "end_turn");
    assert.equal(noUsageTurn.usage, undefined);

    const cancelPromise = client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "second" }] });
    await secondCallReady;
    client.notify("session/cancel", { sessionId });
    const cancelledTurn = await cancelPromise;
    assert.equal(cancelledTurn.stopReason, "cancelled");
    assert.deepEqual(cancelledTurn.usage, {
      totalTokens: 195,
      inputTokens: 150,
      outputTokens: 45,
      cachedReadTokens: 50,
      cachedWriteTokens: 20,
      thoughtTokens: 15,
    });
  } finally {
    releaseSecondCall?.();
    await client.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("ACP suggestions are opt-in, replaced on prompt, and discard stale predictions", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-suggestions-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-suggestions-data-"));
  const model = await startFakeModel();
  const client = new AcpClient(serverEnvironment(model.baseUrl, dataDir));
  let legacy;
  try {
    const params = t3InitializeParams();
    params.clientCapabilities.session.promptSuggestions = {};
    params.clientCapabilities.session.tokenUsage = {};
    await client.request("initialize", params);
    const { sessionId } = await client.request("session/new", { cwd: workspace, mcpServers: [] });
    await client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Create hello.txt" }] });
    const first = await client.waitForNotification((entry) => entry.params?.update?.sessionUpdate === "prompt_suggestions_update" && entry.params.update.suggestions.length > 0);
    assert.deepEqual(first.params.update.suggestions.map((item) => item.prompt[0].text), ["Run the relevant tests", "Explain the changes"]);
    const suggestionCall = model.calls.find((call) => call.messages?.[0]?.content?.startsWith?.("Predict up to three short"));
    assert.equal(suggestionCall.reasoning_effort, "none");
    assert.ok(client.notifications.some((entry) => entry.params?.update?.sessionUpdate === "token_usage"));
    const nextStart = client.notifications.length;
    await client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Delay suggestion" }] });
    await model.suggestionStarted;
    assert.ok(client.notifications.slice(nextStart).some((entry) => entry.params?.update?.sessionUpdate === "prompt_suggestions_update" && entry.params.update.suggestions.length === 0));
    const lastStart = client.notifications.length;
    await client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Next prompt" }] });
    model.releaseSuggestions();
    await client.waitForNotification((entry) => client.notifications.indexOf(entry) >= lastStart && entry.params?.update?.sessionUpdate === "prompt_suggestions_update" && entry.params.update.suggestions.length > 0);
    assert.equal(client.notifications.some((entry) => JSON.stringify(entry.params?.update?.suggestions ?? []).includes("Outdated suggestion")), false);
    const cancelStart = client.notifications.length;
    client.notify("session/cancel", { sessionId });
    await client.waitForNotification((entry) => client.notifications.indexOf(entry) >= cancelStart && entry.params?.update?.sessionUpdate === "prompt_suggestions_update" && entry.params.update.suggestions.length === 0);
    const newStart = client.notifications.length;
    await client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Another prompt" }] });
    await client.waitForNotification((entry) => client.notifications.indexOf(entry) >= newStart && entry.params?.update?.sessionUpdate === "prompt_suggestions_update" && entry.params.update.suggestions.length > 0);
    const closeStart = client.notifications.length;
    await client.request("session/close", { sessionId });
    assert.ok(client.notifications.slice(closeStart).some((entry) => entry.params?.update?.sessionUpdate === "prompt_suggestions_update" && entry.params.update.suggestions.length === 0));
    const replayStart = client.notifications.length;
    await client.request("session/load", { sessionId, cwd: workspace, mcpServers: [] });
    assert.equal(client.notifications.slice(replayStart).some((entry) => entry.params?.update?.sessionUpdate === "prompt_suggestions_update"), false);
    legacy = new AcpClient(serverEnvironment(model.baseUrl, dataDir));
    await legacy.request("initialize", t3InitializeParams());
    const other = await legacy.request("session/new", { cwd: workspace, mcpServers: [] });
    const callsBefore = model.calls.filter((call) => call.messages?.[0]?.content?.startsWith?.("Predict up to three short")).length;
    await legacy.request("session/prompt", { sessionId: other.sessionId, prompt: [{ type: "text", text: "Legacy prompt" }] });
    assert.equal(model.calls.filter((call) => call.messages?.[0]?.content?.startsWith?.("Predict up to three short")).length, callsBefore);
    assert.equal(legacy.notifications.some((entry) => entry.params?.update?.sessionUpdate === "prompt_suggestions_update"), false);
  } finally {
    model.releaseSuggestions();
    await legacy?.close();
    await client.close();
    await model.close();
  }
});

test("ACP advertises /restore-git and asks for confirmation without calling the model", async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-git-backup-"));
  const workspace = path.join(parent, "repo");
  fs.mkdirSync(workspace);
  const git = (...args) => execFileSync("git", ["-C", workspace, ...args], { encoding: "utf8" }).trim();
  git("init", "-b", "main");
  const model = await startFakeModel();
  const client = new AcpClient({ ...serverEnvironment(model.baseUrl, path.join(parent, "data")), POCKET_HARNESS_FULL_ACCESS: "1" });
  try {
    const params = t3InitializeParams();
    params.clientCapabilities.session.promptSuggestions = {};
    await client.request("initialize", params);
    const { sessionId } = await client.request("session/new", { cwd: workspace, mcpServers: [] });
    const { params: { update } } = await client.waitForNotification((entry) => entry.params?.update?.sessionUpdate === "available_commands_update");
    assert.ok(update.availableCommands.some((command) => command.name === "restore-git"));
    const prompt = (text) => client.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
    await prompt("Checkpoint Git metadata");
    await client.waitForNotification((entry) => entry.params?.update?.sessionUpdate === "prompt_suggestions_update" && entry.params.update.suggestions.length > 0);
    const calls = model.calls.length;
    git("config", "user.name", "Current name");

    client.elicitationHandler = ({ params: question }) => {
      assert.equal(question.sessionId, sessionId);
      assert.deepEqual(question.requestedSchema.properties.answer.oneOf.map((choice) => choice.title), ["Replace", "Back up current .git, then replace", "Cancel"]);
      return { action: "accept", content: { answer: "cancel" } };
    };
    assert.equal((await prompt("/restore-git latest")).stopReason, "end_turn");
    assert.equal(git("config", "--local", "user.name"), "Current name");
    fs.renameSync(path.join(workspace, ".git"), path.join(parent, "lost-git"));
    client.elicitationHandler = ({ params: question }) => {
      assert.deepEqual(question.requestedSchema.properties.answer.oneOf.map((choice) => choice.title), ["Restore", "Cancel"]);
      return { action: "accept", content: { answer: "replace" } };
    };
    const start = client.notifications.length;
    assert.equal((await prompt("<t3_code_instructions>Client context</t3_code_instructions>\n<user_request>/restore-git latest</user_request>")).stopReason, "end_turn");
    assert.match(assistantTextSince(client, start), /Restored .git from backup/);
    assert.equal(git("rev-parse", "--is-inside-work-tree"), "true");
    assert.equal(client.incomingRequests.filter((request) => request.method === "elicitation/create").length, 2);
    assert.equal(client.incomingRequests.filter((request) => request.method === "session/request_permission").length, 0);
    assert.equal(model.calls.length, calls);
  } finally {
    await client.close();
    await model.close();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("ACP keeps Recycle Bin commands local, prompts on oversized deletes, and prunes on startup", async () => {
  const parent = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-recycle-")));
  const project = path.join(parent, "project");
  const cwd = path.join(project, "nested");
  const gitDirectory = path.join(project, ".git");
  const dataDir = path.join(parent, "data");
  const home = path.join(parent, "home");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(gitDirectory);
  fs.mkdirSync(home);
  const original = path.join(cwd, "big.txt");
  fs.writeFileSync(original, "two bytes or more");
  const bin = new RecycleBin(dataDir);
  await bin.locked(() => bin.capture({ session: "expired", project }, [{ original, bytes: 17, kind: "file" }],
    () => {}, new Date(Date.now() - 2 * 86_400_000)));
  const model = await startFakeModel(new Map([["Delete big.txt", [["delete_file", { path: "big.txt" }]]]]));
  const client = new AcpClient({
    ...serverEnvironment(model.baseUrl, dataDir), HOME: home, USERPROFILE: home,
    POCKET_HARNESS_FULL_ACCESS: "1", POCKET_HARNESS_RECYCLE_BIN_ENABLED: "",
    POCKET_HARNESS_RECYCLE_BIN_DAYS: "1", POCKET_HARNESS_RECYCLE_BIN_MAX_FILE_MB: "0.000001",
  });
  try {
    await client.request("initialize", t3InitializeParams());
    assert.deepEqual(await bin.list(), []);
    const { sessionId } = await client.request("session/new", { cwd, mcpServers: [] });
    const { params: { update } } = await client.waitForNotification(entry => entry.params?.update?.sessionUpdate === "available_commands_update");
    assert.ok(update.availableCommands.some(command => command.name === "recycle-bin"));
    const prompt = text => client.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
    client.elicitationHandler = ({ params }) => {
      assert.equal(params.sessionId, sessionId);
      assert.ok(params.toolCallId);
      assert.equal(params.requestedSchema.properties.answer.oneOf[0].title, "Put in recycle bin anyway");
      return { action: "accept", content: { answer: "keep" } };
    };
    assert.equal((await prompt("Delete big.txt")).stopReason, "end_turn");
    assert.equal(fs.existsSync(original), false);
    assert.equal((await bin.list()).length, 1);
    const calls = model.calls.length;
    client.elicitationHandler = ({ params }) => {
      assert.deepEqual(params.requestedSchema.properties.answer.oneOf.map(choice => choice.title), ["This session only", "General settings", "Cancel"]);
      return { action: "accept", content: { answer: "general" } };
    };
    await prompt("/recycle-bin off");
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, ".pocket-harness", "config.json"), "utf8")).recycleBinEnabled, false);
    const statusStart = client.notifications.length;
    await client.request("session/prompt", { sessionId, prompt: [
      { type: "text", text: "/recycle-bin status" },
      { type: "image", mimeType: "image/png", data: PNG.sync.write({ width: 1, height: 1, data: Buffer.alloc(4, 255) }).toString("base64") },
      { type: "resource_link", uri: "file:///note.txt", name: "note.txt" },
    ] });
    assert.match(assistantTextSince(client, statusStart), /Recycle Bin is disabled/u);
    const start = client.notifications.length;
    await prompt("<t3_code_instructions>Client context</t3_code_instructions>\n<user_request>/recycle-bin --no-open</user_request>");
    const link = assistantTextSince(client, start).match(/http:\/\/127\.0\.0\.1:\d+\/recycle-bin\?session=[\w-]+/u)[0];
    assert.equal((await fetch(link)).status, 200);
    const unrelatedFile = path.join(cwd, "unrelated.txt");
    fs.writeFileSync(unrelatedFile, "keep");
    await bin.locked(() => bin.capture(
      { session: "unrelated", project: cwd },
      [{ original: unrelatedFile, bytes: 4, kind: "file" }],
      () => {},
    ));
    client.elicitationHandler = ({ params }) => {
      assert.deepEqual(params.requestedSchema.properties.answer.oneOf.map(choice => choice.title),
        ["Current session only", `Current project (${project})`, "Entire recycle bin", "Cancel"]);
      fs.renameSync(gitDirectory, path.join(parent, "moved-git"));
      return { action: "accept", content: { answer: "project" } };
    };
    await prompt("/recycle-bin empty");
    assert.deepEqual((await bin.list()).map(batch => batch.context.project), [cwd]);
    await prompt("/recycle-bin close");
    assert.equal(model.calls.length, calls);
    assert.ok(client.incomingRequests.every(request => request.method !== "session/request_permission"));
    await prompt("Persist the next normal turn");
    const stored = await new SessionStore(dataDir).loadAsync(sessionId);
    assert.doesNotMatch(JSON.stringify([stored.messages, stored.transcript]), /\/recycle-bin|Pocket Harness Recycle Bin/u);
  } finally {
    await client.close();
    await model.close();
    fs.rmSync(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("ACP audio and PDF attachments reach the model and survive session replay", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-media-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-media-data-"));
  const model = await startFakeModel();
  const client = new AcpClient(serverEnvironment(model.baseUrl, dataDir));
  try {
    const initialized = await client.request("initialize", t3InitializeParams());
    assert.equal(initialized.agentCapabilities.promptCapabilities.audio, true);
    const { sessionId } = await client.request("session/new", { cwd: workspace, mcpServers: [] });
    const prompt = [
      { type: "text", text: "Review these" },
      { type: "audio", mimeType: "audio/wav", data: "AQID" },
      { type: "resource", resource: { uri: "urn:attachment:report", mimeType: "application/pdf", blob: "BAUG" } },
      { type: "text", text: "Together" },
    ];
    assert.equal((await client.request("session/prompt", { sessionId, prompt })).stopReason, "end_turn");
    const request = model.calls.find((call) => lastUserText(call) === "Review these\nTogether");
    assert.deepEqual(request.messages.at(-1).content, [
      { type: "text", text: "Review these" },
      { type: "input_audio", input_audio: { data: "AQID", format: "wav" } },
      { type: "file", file: { filename: "urn_attachment_report.pdf", file_data: "data:application/pdf;base64,BAUG" } },
      { type: "text", text: "Together" },
    ]);
    assert.deepEqual((await new SessionStore(dataDir).loadAsync(sessionId)).transcript.find((entry) => entry.role === "user").parts.map((part) => part.type), ["text", "audio", "file", "text"]);
    await assert.rejects(client.request("session/prompt", { sessionId, prompt: [{ type: "audio", mimeType: "audio/ogg", data: "AQID" }] }), /WAV and MP3/);
    await assert.rejects(client.request("session/prompt", { sessionId, prompt: [{ type: "resource", resource: { uri: "file:///data.zip", mimeType: "application/zip", blob: "AQID" } }] }), /PDF file attachments/);
    await assert.rejects(client.request("session/prompt", { sessionId, prompt: [{ type: "audio", mimeType: "audio/wav", data: "not base64" }] }), /base64/);
    await client.request("session/close", { sessionId });
    const replayStart = client.notifications.length;
    await client.request("session/load", { sessionId, cwd: workspace, mcpServers: [] });
    const replay = client.notifications.slice(replayStart).filter((entry) => entry.params?.update?.sessionUpdate === "user_message_chunk");
    assert.deepEqual(replay.map((entry) => entry.params.update.content), prompt);
    assert.equal((await client.request("session/prompt", { sessionId, prompt: [{ type: "audio", mimeType: "audio/mpeg", data: "AQID" }] })).stopReason, "end_turn");
    assert.deepEqual(model.calls.at(-1).messages.at(-1).content, [{ type: "input_audio", input_audio: { data: "AQID", format: "mp3" } }]);

    const compactStart = client.notifications.length;
    assert.equal((await client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "/compact" }] })).stopReason, "end_turn");
    const liveCompaction = client.notifications.slice(compactStart)
      .filter((entry) => ["compaction_update", "compaction_summary_chunk"].includes(entry.params?.update?.sessionUpdate))
      .map((entry) => entry.params.update);
    assert.deepEqual(liveCompaction.filter((update) => update.sessionUpdate === "compaction_update").map((update) => update.status), ["in_progress", "completed"]);
    await client.request("session/close", { sessionId });
    const compactionReplayStart = client.notifications.length;
    await client.request("session/load", { sessionId, cwd: workspace, mcpServers: [] });
    const replayedCompaction = client.notifications.slice(compactionReplayStart)
      .filter((entry) => entry.params?._meta?.isReplay === true && ["compaction_update", "compaction_summary_chunk"].includes(entry.params.update.sessionUpdate))
      .map((entry) => entry.params.update);
    assert.deepEqual(replayedCompaction, liveCompaction);
  } finally {
    await client.close();
    await model.close();
  }
});

test("prompt hooks preserve interleaved attachment labels in model input and replay", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-media-hook-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-media-hook-data-"));
  const pluginDir = path.join(workspace, ".pocket-harness", "plugins");
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, "hook.mjs"),
    'export default { hooks: [{ event: "userPromptSubmit", run() { return { output: "hook note" }; } }] };');
  const model = await startFakeModel();
  const client = new AcpClient({
    ...serverEnvironment(model.baseUrl, dataDir),
    POCKET_HARNESS_TRUSTED_EXTENSION_DIRS: workspace,
  });
  try {
    await client.request("initialize", t3InitializeParams());
    const { sessionId } = await client.request("session/new", { cwd: workspace, mcpServers: [] });
    const prompt = [
      { type: "text", text: "First document" },
      { type: "resource", resource: { uri: "urn:first", mimeType: "application/pdf", blob: "AQID" } },
      { type: "text", text: "Second document" },
      { type: "resource", resource: { uri: "urn:second", mimeType: "application/pdf", blob: "BAUG" } },
    ];
    assert.equal((await client.request("session/prompt", { sessionId, prompt })).stopReason, "end_turn");
    assert.deepEqual(model.calls.at(-1).messages.at(-1).content, [
      { type: "text", text: "First document" },
      { type: "file", file: { filename: "urn_first.pdf", file_data: "data:application/pdf;base64,AQID" } },
      { type: "text", text: "Second document" },
      { type: "file", file: { filename: "urn_second.pdf", file_data: "data:application/pdf;base64,BAUG" } },
      { type: "text", text: "Additional context from hooks:\nhook note" },
    ]);
    await client.request("session/close", { sessionId });
    const replayStart = client.notifications.length;
    await client.request("session/load", { sessionId, cwd: workspace, mcpServers: [] });
    const replay = client.notifications.slice(replayStart).filter((entry) => entry.params?.update?.sessionUpdate === "user_message_chunk");
    assert.deepEqual(replay.map((entry) => entry.params.update.content), [
      ...prompt,
      { type: "text", text: "Additional context from hooks:\nhook note" },
    ]);
  } finally {
    await client.close();
    await model.close();
  }
});

test("ACP Responses prompts support additional audio and embedded document types", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-responses-media-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-responses-media-data-"));
  const model = await startFakeModel();
  const client = new AcpClient({ ...serverEnvironment(model.baseUrl, dataDir), POCKET_HARNESS_API_STYLE: "responses", POCKET_HARNESS_MODEL: "other-model" });
  try {
    await client.request("initialize", t3InitializeParams());
    const { sessionId } = await client.request("session/new", { cwd: workspace, mcpServers: [] });
    const prompt = [
      { type: "resource", resource: { uri: "file:///voice.webm", mimeType: "audio/webm", blob: "AQID" } },
      { type: "text", text: "Compare these" },
      { type: "resource", resource: { uri: "file:///report.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", blob: "BAUG" } },
    ];
    assert.equal((await client.request("session/prompt", { sessionId, prompt })).stopReason, "end_turn");
    const request = model.calls.find((call) => Array.isArray(call.input));
    assert.deepEqual(request.input.at(-1).content, [
      { type: "input_audio", audio_url: "data:audio/webm;base64,AQID" },
      { type: "input_text", text: "Compare these" },
      { type: "input_file", filename: "report.docx", file_data: "data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,BAUG" },
    ]);
    const pngData = PNG.sync.write({ width: 1, height: 1, data: Buffer.alloc(4, 255) }).toString("base64");
    const normalizedPrompt = [
      { type: "resource", resource: { uri: "file:///voice.ogg", mimeType: "AUDIO/OGG; codecs=opus", blob: "AQID" } },
      { type: "resource", resource: { uri: "file:///note", mimeType: "APPLICATION/PDF; charset=utf-8", blob: "BAUG" } },
      { type: "resource", resource: { uri: "file:///table", mimeType: "text/csv; charset=windows-1250", blob: "BAUG" } },
      { type: "resource", resource: { uri: "file:///shot", mimeType: "IMAGE/PNG; name=shot.png", blob: pngData } },
    ];
    assert.equal((await client.request("session/prompt", { sessionId, prompt: normalizedPrompt })).stopReason, "end_turn");
    const normalizedRequest = model.calls.filter((call) => Array.isArray(call.input)).at(-1);
    const normalizedContent = normalizedRequest.input.at(-1).content;
    assert.deepEqual(normalizedContent.slice(0, -1), [
      { type: "input_audio", audio_url: "data:audio/ogg;base64,AQID" },
      { type: "input_file", filename: "note.pdf", file_data: "data:application/pdf;base64,BAUG" },
      { type: "input_file", filename: "table.csv", file_data: "data:text/csv;charset=windows-1250;base64,BAUG" },
    ]);
    const normalizedImage = normalizedContent.at(-1);
    assert.equal(normalizedImage.type, "input_image");
    assert.match(normalizedImage.image_url, /^data:image\/jpeg;base64,/);
    await assert.rejects(client.request("session/prompt", { sessionId, prompt: [{ type: "audio", mimeType: "audio/pcm", data: "AQID" }] }), /WAV, MP3/);
    await client.request("session/close", { sessionId });
    const replayStart = client.notifications.length;
    await client.request("session/load", { sessionId, cwd: workspace, mcpServers: [] });
    assert.deepEqual(client.notifications.slice(replayStart).filter((entry) => entry.params?.update?.sessionUpdate === "user_message_chunk").map((entry) => entry.params.update.content), [
      ...prompt,
      { type: "resource", resource: { uri: "file:///voice.ogg", mimeType: "AUDIO/OGG; codecs=opus", blob: "AQID" } },
      { type: "resource", resource: { uri: "file:///note", mimeType: "APPLICATION/PDF; charset=utf-8", blob: "BAUG" } },
      { type: "resource", resource: { uri: "file:///table", mimeType: "text/csv; charset=windows-1250", blob: "BAUG" } },
      { type: "image", data: normalizedImage.image_url.split(",")[1], mimeType: "image/jpeg" },
    ]);
  } finally {
    await client.close();
    await model.close();
  }
});

test("deleting a session while its prompt hook is running cannot recreate cursor files", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-delete-hook-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-delete-hook-data-"));
  const pluginDir = path.join(workspace, ".pocket-harness", "plugins");
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, "hook.mjs"), [
    'import { existsSync, writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'export default { hooks: [{ event: "userPromptSubmit", async run(payload, context) {',
    '  if (payload.prompt !== "Blocked prompt hook") return;',
    '  writeFileSync(join(context.workspace.cwd, "hook-started"), "started");',
    '  while (!existsSync(join(context.workspace.cwd, "hook-release"))) await new Promise((resolve) => setTimeout(resolve, 10));',
    '} }] };',
  ].join("\n"));
  const model = await startFakeModel();
  const client = new AcpClient({
    ...serverEnvironment(model.baseUrl, dataDir),
    POCKET_HARNESS_TRUSTED_EXTENSION_DIRS: workspace,
  });
  let prompt;
  try {
    const params = t3InitializeParams();
    params.clientCapabilities.session.cursors = {};
    await client.request("initialize", params);
    const parent = await client.request("session/new", { cwd: workspace, mcpServers: [] });
    await client.request("session/prompt", { sessionId: parent.sessionId, prompt: [{ type: "text", text: "Prior conversation" }] });
    const cursorDir = path.join(dataDir, "sessions", `${parent.sessionId}.cursors`);
    assert.ok(fs.existsSync(cursorDir));
    prompt = client.request("session/prompt", { sessionId: parent.sessionId, prompt: [{ type: "text", text: "Blocked prompt hook" }] });
    prompt.catch(() => {});
    await waitForTestFile(path.join(workspace, "hook-started"));
    await client.request("session/close", { sessionId: parent.sessionId });
    await client.request("session/delete", { sessionId: parent.sessionId });
    fs.writeFileSync(path.join(workspace, "hook-release"), "release");
    assert.equal((await prompt).stopReason, "cancelled");
    await assert.rejects(async () => await new SessionStore(dataDir).loadAsync(parent.sessionId), /Unknown session/);
    assert.equal(fs.existsSync(cursorDir), false);
    assert.equal(model.calls.some((body) => lastUserText(body) === "Blocked prompt hook"), false);
  } finally {
    fs.writeFileSync(path.join(workspace, "hook-release"), "release");
    await client.close();
    await model.close();
  }
});

test("closing then deleting an ACP session cannot recreate its running subagent", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-close-delete-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-close-delete-data-"));
  installBlockingSubagentTool(workspace);
  const model = await startFakeModel();
  const client = new AcpClient({
    ...serverEnvironment(model.baseUrl, dataDir),
    POCKET_HARNESS_TRUSTED_EXTENSION_DIRS: workspace,
  });
  let prompt;
  try {
    const params = t3InitializeParams();
    params.clientCapabilities.subagents = {};
    params.clientCapabilities.session.cursors = {};
    await client.request("initialize", params);
    const parent = await client.request("session/new", { cwd: workspace, mcpServers: [] });
    prompt = client.request("session/prompt", { sessionId: parent.sessionId, prompt: [{ type: "text", text: "Delegate blocked child" }] });
    prompt.catch(() => {});
    await waitForTestFile(path.join(workspace, "child-started"));
    const childId = client.notifications.find((entry) => entry.params?.update?.sessionUpdate === "subagent_update").params.update.sessionId;
    await new SessionStore(dataDir).deleteAsync(childId);
    assert.equal(new SessionStore(dataDir).exists(childId), false);
    await assert.rejects(client.request("session/close", { sessionId: childId }), (error) => error.code === -32602 && /Subagent sessions/.test(error.message));
    await client.request("session/close", { sessionId: parent.sessionId });
    await client.request("session/delete", { sessionId: parent.sessionId });
    fs.writeFileSync(path.join(workspace, "child-release"), "release");
    assert.equal((await prompt).stopReason, "cancelled");
    const store = new SessionStore(dataDir);
    await assert.rejects(async () => await store.loadAsync(parent.sessionId), /Unknown session/);
    await assert.rejects(async () => await store.loadAsync(childId), /Unknown session/);
    assert.equal((await store.listAsync()).some((entry) => entry.subagentParentSessionId === parent.sessionId), false);
    assert.equal(fs.existsSync(path.join(dataDir, "sessions", `${parent.sessionId}.cursors`)), false);
  } finally {
    fs.writeFileSync(path.join(workspace, "child-release"), "release");
    await client.close();
    await model.close();
  }
});

test("a closed ACP session cannot be reopened or edited until its cancelled prompt settles", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-close-busy-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-close-busy-data-"));
  installBlockingSubagentTool(workspace);
  const model = await startFakeModel();
  const client = new AcpClient({
    ...serverEnvironment(model.baseUrl, dataDir),
    POCKET_HARNESS_TRUSTED_EXTENSION_DIRS: workspace,
  });
  let prompt;
  try {
    await client.request("initialize", t3InitializeParams());
    const parent = await client.request("session/new", { cwd: workspace, mcpServers: [] });
    prompt = client.request("session/prompt", { sessionId: parent.sessionId, prompt: [{ type: "text", text: "Delegate blocked child" }] });
    prompt.catch(() => {});
    await waitForTestFile(path.join(workspace, "child-started"));
    await client.request("session/close", { sessionId: parent.sessionId });
    for (const method of ["session/load", "session/resume", "session/fork"]) {
      await assert.rejects(client.request(method, { sessionId: parent.sessionId, cwd: workspace, mcpServers: [] }),
        (error) => error.code === -32603 && /prompt is already running/.test(error.message), method);
    }
    await assert.rejects(client.request("session/set_title", { sessionId: parent.sessionId, title: "New title" }),
      (error) => error.code === -32603 && /prompt is already running/.test(error.message));
    await assert.rejects(client.request("session/set_config_option", { sessionId: parent.sessionId, configId: "model", value: "other-model" }),
      (error) => error.code === -32603 && /prompt is already running/.test(error.message));
    fs.writeFileSync(path.join(workspace, "child-release"), "release");
    assert.equal((await prompt).stopReason, "cancelled");
    await client.request("session/resume", { sessionId: parent.sessionId, cwd: workspace, mcpServers: [] });
    assert.equal((await new SessionStore(dataDir).loadAsync(parent.sessionId)).transcript.some((entry) => entry.role === "user" && entry.text === "Delegate blocked child"), true);
  } finally {
    fs.writeFileSync(path.join(workspace, "child-release"), "release");
    await client.close();
    await model.close();
  }
});

test("rewinding removes only subagent sessions from the discarded history", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-rewind-child-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-rewind-child-data-"));
  const model = await startFakeModel();
  const client = new AcpClient(serverEnvironment(model.baseUrl, dataDir));
  try {
    const params = t3InitializeParams();
    params.clientCapabilities.subagents = {};
    params.clientCapabilities.session.cursors = {};
    params.clientCapabilities._meta = { jetbrains: { air: { version: 1, capabilities: ["sessionRewind"] } } };
    await client.request("initialize", params);
    const parent = await client.request("session/new", { cwd: workspace, mcpServers: [] });
    for (let turn = 0; turn < 2; turn++) {
      await client.request("session/prompt", { sessionId: parent.sessionId, prompt: [{ type: "text", text: "Delegate child" }] });
    }
    const children = [...new Set(client.notifications.filter((entry) => entry.params?.update?.sessionUpdate === "subagent_update").map((entry) => entry.params.update.sessionId))];
    assert.equal(children.length, 2);
    const rewind = client.notifications.find((entry) => entry.params?.update?.sessionUpdate === "cursor_update" && entry.params.update.capabilities.rewind).params.update.cursorId;
    assert.deepEqual(await client.request("_session/rewind", { sessionId: parent.sessionId, cursorId: rewind }), { rewound: true });
    const store = new SessionStore(dataDir);
    assert.equal((await store.loadAsync(children[0])).subagentParentSessionId, parent.sessionId);
    await assert.rejects(async () => await store.loadAsync(children[1]), /Unknown session/);
  } finally {
    await client.close();
    await model.close();
  }
});

test("cursor forks use the checkpoint plan while rewinds preserve and replay the current plan", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-plan-cursor-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-plan-cursor-data-"));
  const model = await startFakeModel();
  const client = new AcpClient(serverEnvironment(model.baseUrl, dataDir));
  try {
    const params = t3InitializeParams();
    params.clientCapabilities.session.cursors = {};
    params.clientCapabilities._meta = { jetbrains: { air: { version: 1, capabilities: ["sessionRewind"] } } };
    await client.request("initialize", params);
    const parent = await client.request("session/new", { cwd: workspace, mcpServers: [] });
    for (const text of ["Set plan earlier", "Set plan later"]) {
      await client.request("session/prompt", { sessionId: parent.sessionId, prompt: [{ type: "text", text }] });
    }
    const cursorId = client.notifications.find((entry) => entry.params?.update?.sessionUpdate === "cursor_update" && entry.params.update.capabilities.rewind).params.update.cursorId;
    const fork = await client.request("session/fork", { sessionId: parent.sessionId, cwd: workspace, cursorId, mcpServers: [] });
    const store = new SessionStore(dataDir);
    assert.equal((await store.loadAsync(fork.sessionId)).todos[0].content, "Set plan earlier");
    let replayStart = client.notifications.length;
    await client.request("session/load", { sessionId: fork.sessionId, cwd: workspace, mcpServers: [] });
    let plans = client.notifications.slice(replayStart).filter((entry) => entry.params?.sessionId === fork.sessionId && entry.params.update.sessionUpdate === "plan");
    assert.equal(plans.at(-1).params.update.entries[0].content, "Set plan earlier");
    assert.deepEqual(await client.request("_session/rewind", { sessionId: parent.sessionId, cursorId }), { rewound: true });
    assert.equal((await store.loadAsync(parent.sessionId)).todos[0].content, "Set plan later");
    await client.request("session/close", { sessionId: parent.sessionId });
    replayStart = client.notifications.length;
    await client.request("session/load", { sessionId: parent.sessionId, cwd: workspace, mcpServers: [] });
    plans = client.notifications.slice(replayStart).filter((entry) => entry.params?.sessionId === parent.sessionId && entry.params.update.sessionUpdate === "plan");
    assert.equal(plans.at(-1).params.update.entries[0].content, "Set plan later");
  } finally {
    await client.close();
    await model.close();
  }
});

test("cursor announcements are valid after resume without replay and eviction", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-cursor-delivery-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-cursor-delivery-data-"));
  const model = await startFakeModel();
  let client = new AcpClient(serverEnvironment(model.baseUrl, dataDir));
  try {
    const params = t3InitializeParams();
    params.clientCapabilities.session.cursors = {};
    await client.request("initialize", params);
    const parent = await client.request("session/new", { cwd: workspace, mcpServers: [] });
    await client.request("session/prompt", { sessionId: parent.sessionId, prompt: [{ type: "text", text: "First" }] });
    const firstEnd = client.notifications.find((entry) => entry.params?.update?.sessionUpdate === "cursor_update").params.update.cursorId;
    await client.close();
    client = new AcpClient(serverEnvironment(model.baseUrl, dataDir));
    await client.request("initialize", params);
    await client.request("session/resume", { sessionId: parent.sessionId, cwd: workspace, mcpServers: [] });
    for (let turn = 0; turn < 24; turn++) {
      await client.request("session/prompt", { sessionId: parent.sessionId, prompt: [{ type: "text", text: `Turn ${turn}` }] });
    }
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const atLimit = (await store.loadAsync(parent.sessionId)).cursors;
    assert.equal(atLimit.length, 50);
    assert.ok(atLimit.some((cursor) => cursor.id === firstEnd));
    await assert.doesNotReject(async () => await store.loadCursorAsync(parent.sessionId, firstEnd));
    for (let turn = 24; turn < 27; turn++) {
      await client.request("session/prompt", { sessionId: parent.sessionId, prompt: [{ type: "text", text: `Turn ${turn}` }] });
    }
    const afterEviction = (await store.loadAsync(parent.sessionId)).cursors;
    assert.equal(afterEviction.length, 50);
    assert.equal(afterEviction.some((cursor) => cursor.id === firstEnd), false);
    await assert.rejects(async () => await store.loadCursorAsync(parent.sessionId, firstEnd));
    const announced = new Set();
    const visibleMessages = new Set();
    let invalidations = 0;
    for (const entry of client.notifications) {
      if (entry.params?.sessionId !== parent.sessionId) continue;
      const update = entry.params.update;
      if (update.sessionUpdate === "agent_message_chunk") visibleMessages.add(update.messageId);
      if (update.sessionUpdate !== "cursor_update") continue;
      if (!announced.has(update.cursorId)) {
        assert.ok(update.anchor, "a cursor's first update must contain an anchor");
        assert.ok(visibleMessages.has(update.anchor.messageId), "a live cursor must refer to a message delivered on this connection");
        announced.add(update.cursorId);
      }
      if (Object.keys(update.capabilities ?? {}).length === 0) {
        assert.ok(announced.has(update.cursorId));
        invalidations++;
      }
    }
    assert.ok(invalidations > 0, "the retained cursor limit should be exercised");
  } finally {
    await client.close();
    await model.close();
  }
});

test("ACP cursors fork and privately rewind a persisted conversation", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-cursor-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-cursor-data-"));
  const model = await startFakeModel();
  let client = new AcpClient(serverEnvironment(model.baseUrl, dataDir));
  try {
    const params = t3InitializeParams();
    params.clientCapabilities.session.cursors = {};
    params.clientCapabilities._meta = { jetbrains: { air: { version: 2, capabilities: ["sessionRewind"] } } };
    const initialized = await client.request("initialize", params);
    assert.deepEqual(initialized._meta.jetbrains.air.capabilities, ["sessionRewind"]);
    const parent = await client.request("session/new", { cwd: workspace, mcpServers: [] });
    await client.request("session/prompt", { sessionId: parent.sessionId, prompt: [{ type: "text", text: "First turn" }] });
    const firstEnd = client.notifications.find((entry) => entry.params?.update?.sessionUpdate === "cursor_update").params.update;
    assert.deepEqual(firstEnd.capabilities, { fork: {} });
    assert.equal(firstEnd.anchor.type, "agent_message");
    assert.equal(firstEnd.anchor.position, "after");
    for (const text of ["Second turn", "Third turn"]) {
      await client.request("session/prompt", { sessionId: parent.sessionId, prompt: [{ type: "text", text }] });
    }
    const updates = client.notifications.filter((entry) => entry.params?.update?.sessionUpdate === "cursor_update");
    const rewindUpdates = updates.filter((entry) => entry.params.update.capabilities.rewind);
    assert.equal(rewindUpdates.length, 2, "the first live turn has no preceding anchor");
    const cursorId = rewindUpdates[0].params.update.cursorId;
    assert.deepEqual(rewindUpdates[0].params.update.capabilities, { fork: {}, rewind: {} });
    assert.equal(rewindUpdates[0].params.update.anchor.type, "agent_message");
    assert.equal(rewindUpdates[0].params.update.anchor.position, "after");
    const fork = await client.request("session/fork", { sessionId: parent.sessionId, cwd: workspace, cursorId, mcpServers: [] });
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    assert.deepEqual((await store.loadAsync(fork.sessionId)).transcript.filter((entry) => entry.role === "user").map((entry) => entry.text), ["First turn"]);
    assert.deepEqual((await store.loadAsync(parent.sessionId)).transcript.filter((entry) => entry.role === "user").map((entry) => entry.text), ["First turn", "Second turn", "Third turn"]);
    const endFork = await client.request("session/fork", { sessionId: parent.sessionId, cwd: workspace, cursorId: firstEnd.cursorId, mcpServers: [] });
    assert.deepEqual((await store.loadAsync(endFork.sessionId)).transcript.filter((entry) => entry.role === "user").map((entry) => entry.text), ["First turn"]);
    await assert.rejects(client.request("_session/rewind", { sessionId: parent.sessionId, cursorId: firstEnd.cursorId }), (error) => error.code === -32602);
    await client.close();
    client = new AcpClient(serverEnvironment(model.baseUrl, dataDir));
    await client.request("initialize", params);
    const unopenedFork = await client.request("session/fork", { sessionId: parent.sessionId, cwd: workspace, cursorId: firstEnd.cursorId, mcpServers: [] });
    assert.deepEqual((await store.loadAsync(unopenedFork.sessionId)).transcript.filter((entry) => entry.role === "user").map((entry) => entry.text), ["First turn"]);
    await client.request("session/load", { sessionId: parent.sessionId, cwd: workspace, mcpServers: [] });
    assert.ok(client.notifications.some((entry) => entry.params?.update?.sessionUpdate === "cursor_update" && entry.params.update.cursorId === cursorId));
    assert.ok(client.notifications.some((entry) => entry.params?.update?.sessionUpdate === "cursor_update" && entry.params.update.cursorId === firstEnd.cursorId && entry.params.update.anchor?.type === "agent_message"));
    const preservedFile = path.join(workspace, "preserved.txt");
    fs.writeFileSync(preservedFile, "keep workspace changes");
    const busyPrompt = client.request("session/prompt", { sessionId: parent.sessionId, prompt: [{ type: "text", text: "Cancel me" }] });
    await model.cancelStarted;
    assert.deepEqual(await client.request("_session/rewind", { sessionId: parent.sessionId, cursorId }), { rewound: false, reason: "busy" });
    client.notify("session/cancel", { sessionId: parent.sessionId });
    await busyPrompt;
    assert.deepEqual(await client.request("_session/rewind", { sessionId: parent.sessionId, cursorId }), { rewound: true });
    assert.equal(fs.readFileSync(preservedFile, "utf8"), "keep workspace changes");
    assert.deepEqual((await new SessionStore(dataDir).loadAsync(parent.sessionId)).transcript.filter((entry) => entry.role === "user").map((entry) => entry.text), ["First turn"]);
    await assert.rejects(client.request("_session/rewind", { sessionId: parent.sessionId, cursorId }), (error) => error.code === -32602);
    await assert.rejects(client.request("session/fork", { sessionId: parent.sessionId, cwd: workspace, cursorId, mcpServers: [] }), (error) => error.code === -32602);
    const beforeReplay = client.notifications.length;
    await client.request("session/close", { sessionId: parent.sessionId });
    await client.request("session/load", { sessionId: parent.sessionId, cwd: workspace, mcpServers: [] });
    const replay = client.notifications.slice(beforeReplay);
    const replayCursor = replay.find((entry) => entry.params?.update?.sessionUpdate === "cursor_update");
    assert.ok(replayCursor);
    assert.equal(replayCursor.params.update.anchor.type, "user_message");
    assert.equal(replayCursor.params.update.anchor.position, "before");
    assert.ok(replay.findIndex((entry) => entry.params?.update?.messageId === replayCursor.params.update.anchor.messageId) < replay.indexOf(replayCursor));
  } finally {
    await client.close();
    await model.close();
  }
});

test("ACP v1 advertises fork-only cursors without the private rewind opt-in", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-fork-cursor-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-fork-data-"));
  const model = await startFakeModel();
  const client = new AcpClient(serverEnvironment(model.baseUrl, dataDir));
  try {
    const params = t3InitializeParams();
    params.clientCapabilities.session.cursors = {};
    const initialized = await client.request("initialize", params);
    assert.equal(initialized._meta, undefined);
    const parent = await client.request("session/new", { cwd: workspace, mcpServers: [] });
    for (const text of ["First", "Second"]) await client.request("session/prompt", { sessionId: parent.sessionId, prompt: [{ type: "text", text }] });
    const cursor = client.notifications.find((entry) => entry.params?.update?.sessionUpdate === "cursor_update").params.update;
    assert.deepEqual(cursor.capabilities, { fork: {} });
    await assert.rejects(client.request("_session/rewind", { sessionId: parent.sessionId, cursorId: cursor.cursorId }), (error) => error.code === -32601);
    await assert.rejects(client.request("session/rewind", { sessionId: parent.sessionId, cursorId: cursor.cursorId }), (error) => error.code === -32601);
    assert.ok((await client.request("session/fork", { sessionId: parent.sessionId, cwd: workspace, cursorId: cursor.cursorId, mcpServers: [] })).sessionId);
  } finally {
    await client.close();
    await model.close();
  }
});

test("ACP standard session/rewind rewinds at end and pre-turn cursors and emits session_rewound", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-std-rewind-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-std-rewind-data-"));
  const model = await startFakeModel();
  const client = new AcpClient(serverEnvironment(model.baseUrl, dataDir));
  try {
    const params = t3InitializeParams();
    params.clientCapabilities.session.cursors = {};
    params.clientCapabilities.session.rewind = {};
    const initialized = await client.request("initialize", params);
    assert.equal(initialized._meta, undefined);
    const parent = await client.request("session/new", { cwd: workspace, mcpServers: [] });
    await client.request("session/prompt", { sessionId: parent.sessionId, prompt: [{ type: "text", text: "First" }] });
    const firstEnd = client.notifications.find((entry) => entry.params?.update?.sessionUpdate === "cursor_update").params.update;
    assert.deepEqual(firstEnd.capabilities, { fork: {}, rewind: {} });
    await client.request("session/prompt", { sessionId: parent.sessionId, prompt: [{ type: "text", text: "Second" }] });
    await client.request("session/prompt", { sessionId: parent.sessionId, prompt: [{ type: "text", text: "Third" }] });
    const beforeRewindCount = client.notifications.length;
    assert.deepEqual(await client.request("session/rewind", { sessionId: parent.sessionId, cursorId: firstEnd.cursorId }), {});
    const rewoundNotice = client.notifications.slice(beforeRewindCount).find((entry) => entry.params?.update?.sessionUpdate === "session_rewound");
    assert.deepEqual(rewoundNotice?.params?.update, { sessionUpdate: "session_rewound", cursorId: firstEnd.cursorId });
    // Reusing the invalidated cursor or calling private _session/rewind fails.
    await assert.rejects(client.request("session/rewind", { sessionId: parent.sessionId, cursorId: firstEnd.cursorId }), (error) => error.code === -32602);
    await assert.rejects(client.request("_session/rewind", { sessionId: parent.sessionId, cursorId: firstEnd.cursorId }), (error) => error.code === -32601);
    const afterRewind = await client.request("session/prompt", { sessionId: parent.sessionId, prompt: [{ type: "text", text: "After rewind" }] });
    assert.equal(afterRewind.stopReason, "end_turn");
    assert.deepEqual(
      (await new SessionStore(dataDir).loadAsync(parent.sessionId)).transcript.filter((entry) => entry.role === "user").map((entry) => entry.text),
      ["First", "After rewind"],
    );
  } finally {
    await client.close();
    await model.close();
  }
});

test("ACP server speaks v1 to T3, gates edits, persists sessions, and cancels turns", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-acp-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-data-"));
  const mcpLogPath = path.join(dataDir, "mcp-calls.jsonl");
  const model = await startFakeModel();
  const env = serverEnvironment(model.baseUrl, dataDir);
  const mcpServers = fakeMcpServers(mcpLogPath);
  let client;
  let secondClient;

  try {
    client = new AcpClient(env);
    const initialized = await client.request("initialize", t3InitializeParams());
    assert.equal(initialized.protocolVersion, 1);
    assert.equal(initialized.info, undefined);
    assert.equal(initialized.agentInfo.name, "pocket-harness");
    assert.equal(initialized.agentCapabilities.loadSession, true);
    assert.deepEqual(initialized.agentCapabilities.mcpCapabilities, { http: true, sse: true, acp: true });
    assert.equal(initialized.agentCapabilities.promptCapabilities.embeddedContext, true);

    const partialSession = await client.request("session/new", {
      cwd: workspace,
      mcpServers: [
        ...mcpServers,
        { type: "http", name: "unreachable", url: "http://127.0.0.1:1/mcp", headers: [] },
      ],
    });
    assert.match(partialSession.sessionId, /^ph_[a-z0-9]+$/u);
    const partialStart = client.notifications.length;
    const partialPrompt = await client.request("session/prompt", {
      sessionId: partialSession.sessionId,
      prompt: [{ type: "text", text: "Hello!" }],
    });
    assert.equal(partialPrompt.stopReason, "end_turn");
    assert.match(assistantTextSince(client, partialStart), /Could not connect to unreachable/);
    await client.request("session/delete", { sessionId: partialSession.sessionId });
    assert.equal((await client.request("session/list", { cwd: workspace })).sessions.length, 0);
    client.notifications.length = 0;

    const newSession = await client.request("session/new", {
      cwd: workspace,
      mcpServers,
    });
    assert.match(newSession.sessionId, /^ph_[a-z0-9]+$/u);
    await assert.rejects(client.request("session/prompt", {
      sessionId: newSession.sessionId,
      prompt: [{ type: "resource", resource: { uri: "file:///example.zip", mimeType: "application/zip", blob: "SGVsbG8=" } }],
    }), (error) => error.code === -32602 && /PDF file attachments/.test(error.message));
    const commandsNotification = client.notifications.find(
      (message) =>
        message.method === "session/update" &&
        message.params.update.sessionUpdate === "available_commands_update",
    );
    assert.ok(commandsNotification, "expected advertised ACP commands");
    assert.deepEqual(
      commandsNotification.params.update.availableCommands.map((command) => command.name).filter((name) => !name.startsWith("$")),
      ["compact", "undo", "redo", "restore-git", "recycle-bin", "branch", "efficient-mode", "operator-mode", "yap-mode", "config"],
    );
    const modelOption = newSession.configOptions.find((option) => option.id === "model");
    assert.ok(modelOption, "expected a model config option");
    assert.equal(modelOption.category, "model");
    assert.equal(modelOption.type, "select");
    assert.equal(modelOption.currentValue, "fake-model");
    assert.deepEqual(
      modelOption.options.map((option) => option.value),
      ["fake-model", "other-model"],
    );
    const effortOption = newSession.configOptions.find(
      (option) => option.id === "reasoning_effort",
    );
    assert.ok(effortOption, "expected a reasoning effort config option");
    assert.equal(effortOption.category, "thought_level");
    assert.equal(effortOption.currentValue, "high");
    assert.deepEqual(
      effortOption.options.map((option) => option.value),
      ["default", "low", "medium", "high", "xhigh", "max"],
    );

    const switchedModel = await client.request("session/set_config_option", {
      sessionId: newSession.sessionId,
      configId: "model",
      value: "other-model",
    });
    assert.equal(
      switchedModel.configOptions.find((option) => option.id === "model").currentValue,
      "other-model",
    );
    const switchedEffort = await client.request("session/set_config_option", {
      sessionId: newSession.sessionId,
      configId: "reasoning_effort",
      value: "max",
    });
    assert.equal(
      switchedEffort.configOptions.find((option) => option.id === "reasoning_effort")
        .currentValue,
      "max",
    );
    await assert.rejects(
      client.request("session/set_config_option", {
        sessionId: newSession.sessionId,
        configId: "model",
        value: "messages-only",
      }),
      (error) => error.code === -32602,
    );
    await assert.rejects(
      client.request("session/set_config_option", {
        sessionId: newSession.sessionId,
        configId: "reasoning_effort",
        value: "none",
      }),
      (error) => error.code === -32602,
    );

    const promptPromise = client.request("session/prompt", {
      sessionId: newSession.sessionId,
      prompt: [{ type: "text", text: "Create hello.txt" }],
    });
    const promptResult = await promptPromise;
    assert.equal(promptResult.stopReason, "end_turn");

    const permission = client.incomingRequests.find(
      (entry) => entry.method === "session/request_permission",
    );
    assert.ok(permission, `expected permission request; stderr:\n${client.stderr}`);
    assert.equal(permission.params.sessionId, newSession.sessionId);
    assert.equal(permission.params.toolCall.kind, "edit");
    assert.equal(permission.params.toolCall.name, undefined);
    assert.equal(
      permission.params.toolCall.locations[0].path,
      path.join(fs.realpathSync.native(workspace), "hello.txt"),
    );
    assert.equal(
      permission.params.toolCall.rawInput.path,
      path.join(fs.realpathSync.native(workspace), "hello.txt"),
    );

    const toolCallNotification = await client.waitForNotification(
      (message) =>
        message.method === "session/update" &&
        message.params.update.sessionUpdate === "tool_call" &&
        message.params.update.name === "write_file" &&
        message.params.update.status === "pending",
    );
    const toolCallId = toolCallNotification.params.update.toolCallId;
    assert.equal(toolCallNotification.params.update.kind, "edit");
    assert.deepEqual(toolCallNotification.params.update.content, permission.params.toolCall.content);
    assert.equal(permission.params.toolCall.content[0].type, "diff");
    assert.equal(permission.params.toolCall.content[0].newText, "hello from pocket harness\n");

    const completedToolCall = await client.waitForNotification(
      (message) =>
        message.method === "session/update" &&
        message.params.update.sessionUpdate === "tool_call_update" &&
        message.params.update.toolCallId === toolCallId &&
        message.params.update.status === "completed",
    );
    assert.equal(completedToolCall.params.update.content[0].type, "diff");
    assert.equal(completedToolCall.params.update.content[0].newText, "hello from pocket harness\n");
    assert.equal(
      completedToolCall.params.update.content[0].path,
      path.join(fs.realpathSync.native(workspace), "hello.txt"),
    );

    const finalText = client.notifications
      .filter(
        (message) =>
          message.method === "session/update" &&
          message.params.update.sessionUpdate === "agent_message_chunk",
      )
      .map((message) => message.params.update.content.text)
      .join("");
    const writeCall = model.calls.find(
      (call) =>
        lastUserText(call) === "Create hello.txt" && !hasToolResultAfterLastUser(call),
    );
    assert.ok(writeCall, "expected the first model call for the write turn");
    assert.equal(writeCall.model, "other-model");
    assert.equal(writeCall.reasoning_effort, "max");
    const advertisedTools = writeCall.tools.map((tool) => tool.function.name);
    assert.ok(advertisedTools.includes("read_file"));
    assert.ok(advertisedTools.includes("ask_user"));
    assert.ok(advertisedTools.includes("t3_thread_read"));
    assert.ok(advertisedTools.includes("send_to_user"));
    assert.ok(advertisedTools.includes("t3-code__read_file"));
    const t3ToolDefinition = writeCall.tools.find(
      (tool) => tool.function.name === "t3_thread_read",
    );
    assert.equal(t3ToolDefinition.function.description, "Read a T3 Code thread and return its state.");
    assert.equal(t3ToolDefinition.function.parameters.properties.threadId.type, "string");
    assert.deepEqual(t3ToolDefinition.function.parameters.required, ["threadId"]);
    const builtinReadFile = writeCall.tools.find((tool) => tool.function.name === "read_file");
    assert.match(builtinReadFile.function.description, /Read a text file/);
    assert.equal(finalText, "Created hello.txt.");
    const firstUsageUpdate = [...client.notifications]
      .reverse()
      .find(
        (message) =>
          message.method === "session/update" &&
          message.params.update.sessionUpdate === "usage_update",
      );
    assert.ok(firstUsageUpdate, "expected an ACP usage_update after the model response");
    assert.equal(firstUsageUpdate.params.update.used, 107);
    assert.equal(firstUsageUpdate.params.update.size, 65536);
    assert.equal(
      fs.readFileSync(path.join(workspace, "hello.txt"), "utf8"),
      "hello from pocket harness\n",
    );
    assert.deepEqual(client.parseErrors, []);
    const liveToolUpdates = client.notifications.filter((message) =>
      message.method === "session/update" && ["tool_call", "tool_call_update"].includes(message.params.update.sessionUpdate));

    await client.close();
    client = undefined;

    secondClient = new AcpClient(env);
    const secondInit = await secondClient.request("initialize", t3InitializeParams());
    assert.equal(secondInit.protocolVersion, 1);

    await assert.rejects(
      secondClient.request("session/load", {
        sessionId: "missing_session",
        cwd: workspace,
        mcpServers: [],
      }),
      (error) => {
        assert.equal(error.code, -32002);
        return true;
      },
    );

    const loadStart = secondClient.notifications.length;
    const loaded = await secondClient.request("session/load", {
      sessionId: newSession.sessionId,
      cwd: workspace,
      mcpServers,
    });
    assert.equal(
      loaded.configOptions.find((option) => option.id === "model").currentValue,
      "other-model",
    );
    assert.equal(
      loaded.configOptions.find((option) => option.id === "reasoning_effort").currentValue,
      "max",
    );
    const replay = secondClient.notifications.slice(loadStart);
    const replayUser = replay.find(
      (message) => message.params.update.sessionUpdate === "user_message_chunk",
    );
    const replayAssistant = replay.find(
      (message) => message.params.update.sessionUpdate === "agent_message_chunk",
    );
    assert.equal(replayUser.params.update.content.text, "Create hello.txt");
    assert.equal(replayUser.params._meta.isReplay, true);
    assert.equal(replayAssistant.params.update.content.text, "Created hello.txt.");
    assert.equal(replayAssistant.params._meta.isReplay, true);
    const replayToolUpdates = replay.filter((message) =>
      ["tool_call", "tool_call_update"].includes(message.params.update.sessionUpdate));
    assert.ok(liveToolUpdates.length > 0);
    assert.deepEqual(replayToolUpdates.map((message) => message.params.update), liveToolUpdates.map((message) => message.params.update));
    assert.ok(replayToolUpdates.every((message) => message.params._meta.isReplay === true));
    const replayUsage = replay.find(
      (message) =>
        message.method === "session/update" &&
        message.params.update.sessionUpdate === "usage_update",
    );
    assert.equal(replayUsage.params.update.used, 107);
    assert.deepEqual(replayUsage.params.update._meta.cacheUsage, { cachedPromptTokens: 64 });
    assert.equal(replayUsage.params.update.size, 65536);
    assert.ok(
      replay.some(
        (message) =>
          message.method === "session/update" &&
          message.params.update.sessionUpdate === "available_commands_update",
      ),
    );

    const defaultEffort = await secondClient.request("session/set_config_option", {
      sessionId: newSession.sessionId,
      configId: "reasoning_effort",
      value: "default",
    });
    assert.equal(
      defaultEffort.configOptions.find((option) => option.id === "reasoning_effort").currentValue,
      "default",
    );

    const afterLoadStart = secondClient.notifications.length;
    const continued = await secondClient.request("session/prompt", {
      sessionId: newSession.sessionId,
      prompt: [{ type: "text", text: "Continue after load" }],
    });
    assert.equal(continued.stopReason, "end_turn");
    const continuedText = secondClient.notifications
      .slice(afterLoadStart)
      .filter(
        (message) =>
          message.method === "session/update" &&
          message.params.update.sessionUpdate === "agent_message_chunk",
      )
      .map((message) => message.params.update.content.text)
      .join("");
    assert.equal(continuedText, "Continued after load.");
    const continuationCall = model.calls.at(-1);
    assert.equal(continuationCall.model, "other-model");
    assert.equal(Object.hasOwn(continuationCall, "reasoning_effort"), false);
    assert.ok(
      continuationCall.messages.some(
        (message) => message.role === "user" && message.content === "Create hello.txt",
      ),
    );
    assert.ok(
      continuationCall.messages.some(
        (message) => message.role === "assistant" && message.content === "Created hello.txt.",
      ),
    );

    const t3PromptStart = secondClient.notifications.length;
    const t3Prompt = secondClient.request("session/prompt", {
      sessionId: newSession.sessionId,
      prompt: [{ type: "text", text: "Use T3 tool" }],
    });
    assert.equal((await t3Prompt).stopReason, "end_turn");
    const t3Notifications = secondClient.notifications.slice(t3PromptStart);
    const t3Call = t3Notifications.find(
      (message) =>
        message.method === "session/update" &&
        message.params.update.sessionUpdate === "tool_call" &&
        message.params.update.name === "t3_thread_read",
    );
    assert.ok(t3Call, "expected an ACP tool_call for the MCP tool");
    assert.equal(t3Call.params.update.title, "Read thread");
    assert.equal(t3Call.params.update.kind, "read");
    assert.deepEqual(t3Call.params.update.rawInput, { threadId: "thread-123" });
    const t3Completed = t3Notifications.find(
      (message) =>
        message.method === "session/update" &&
        message.params.update.sessionUpdate === "tool_call_update" &&
        message.params.update.toolCallId === "call_t3_tool" &&
        message.params.update.status === "completed",
    );
    assert.ok(t3Completed, "expected a completed ACP update for the MCP tool");
    assert.match(t3Completed.params.update.content[0].content.text, /"threadId":"thread-123"/);
    const t3FinalText = t3Notifications
      .filter(
        (message) =>
          message.method === "session/update" &&
          message.params.update.sessionUpdate === "agent_message_chunk",
      )
      .map((message) => message.params.update.content.text)
      .join("");
    assert.equal(t3FinalText, "T3 tool result received.");
    const t3ResultCall = model.calls.find(
      (call) => lastUserText(call) === "Use T3 tool" && hasToolResultAfterLastUser(call),
    );
    assert.ok(t3ResultCall, "expected the follow-up model call after the T3 tool result");
    const t3ToolMessage = t3ResultCall.messages.filter((message) => message.role === "tool").at(-1);
    assert.match(t3ToolMessage.content, /"threadId":"thread-123"/);
    const loggedMcpCalls = fs
      .readFileSync(mcpLogPath, "utf8")
      .trim()
      .split(/\r?\n/u)
      .map((line) => JSON.parse(line));
    assert.deepEqual(loggedMcpCalls, [{ tool: "t3_thread_read", args: { threadId: "thread-123" } }]);

    const compactStart = secondClient.notifications.length;
    const compactPrompt = secondClient.request("session/prompt", {
      sessionId: newSession.sessionId,
      prompt: [{ type: "text", text: "/compact" }],
    });
    assert.equal((await compactPrompt).stopReason, "end_turn");
    const compactNotes = secondClient.notifications.slice(compactStart);
    const compactStarted = compactNotes.find(
      (message) =>
        message.method === "session/update" &&
        message.params.update.sessionUpdate === "compaction_update" &&
        message.params.update.status === "in_progress",
    );
    assert.ok(compactStarted, "expected compaction in_progress update");
    const compactChunk = compactNotes.find(
      (message) =>
        message.method === "session/update" &&
        message.params.update.sessionUpdate === "compaction_summary_chunk",
    );
    assert.ok(compactChunk, "expected streamed compaction summary chunks");
    assert.match(compactChunk.params.update.content.text, /Compacted summary/);
    const compactCompleted = compactNotes.find(
      (message) =>
        message.method === "session/update" &&
        message.params.update.sessionUpdate === "compaction_update" &&
        message.params.update.status === "completed",
    );
    assert.equal(
      compactCompleted.params.update.summary[0].text,
      "Compacted summary: earlier work preserved.",
    );
    const compactUsage = compactNotes
      .filter(
        (message) =>
          message.method === "session/update" &&
          message.params.update.sessionUpdate === "usage_update",
      )
      .at(-1);
    assert.ok(compactUsage, "expected a usage update after manual compaction");
    assert.equal(compactUsage.params.update.size, 65536);
    assert.ok(compactUsage.params.update.used < 65536);
    const summarizerCall = model.calls.at(-1);
    const allCompactText = JSON.stringify(summarizerCall.messages);
    assert.match(allCompactText, /working summary of an agent conversation/);
    assert.match(allCompactText, /Create hello\.txt/);
    assert.match(allCompactText, /thread-123/);

    const afterCompactStart = secondClient.notifications.length;
    const afterCompact = await secondClient.request("session/prompt", {
      sessionId: newSession.sessionId,
      prompt: [{ type: "text", text: "After compact" }],
    });
    assert.equal(afterCompact.stopReason, "end_turn");
    const afterCompactCall = model.calls.at(-1);
    const afterCompactSystem = afterCompactCall.messages.find(
      (message) => message.role === "system",
    ).content;
    assert.match(afterCompactSystem, /Compacted summary: earlier work preserved\./);
    assert.deepEqual(
      afterCompactCall.messages
        .filter((message) => message.role === "user")
        .map((message) => message.content),
      ["After compact"],
    );
    assert.equal(
      afterCompactCall.messages.some((message) => message.role === "tool"),
      false,
    );
    const afterCompactText = secondClient.notifications
      .slice(afterCompactStart)
      .filter(
        (message) =>
          message.method === "session/update" &&
          message.params.update.sessionUpdate === "agent_message_chunk",
      )
      .map((message) => message.params.update.content.text)
      .join("");
    assert.equal(afterCompactText, "ok");

    const cancelStart = secondClient.notifications.length;
    const cancelPrompt = secondClient.request("session/prompt", {
      sessionId: newSession.sessionId,
      prompt: [{ type: "text", text: "Cancel me" }],
    });
    await model.cancelStarted;
    await assert.rejects(secondClient.request("session/resume", {
      sessionId: newSession.sessionId, cwd: workspace, mcpServers: [],
    }), (error) => error.code === -32603 && /prompt is already running/.test(error.message));
    await secondClient.waitForNotification(
      (message) =>
        message.method === "session/update" &&
        message.params.update.sessionUpdate === "agent_message_chunk" &&
        message.params.update.content.text === "Starting a long answer",
    );
    secondClient.notify("session/cancel", { sessionId: newSession.sessionId });
    const cancelled = await cancelPrompt;
    assert.equal(cancelled.stopReason, "cancelled");

    const cancelledToolCalls = secondClient.notifications
      .slice(cancelStart)
      .filter(
        (message) =>
          message.method === "session/update" &&
          ["pending", "in_progress"].includes(message.params.update.status),
      );
    assert.equal(cancelledToolCalls.length, 0);

    await secondClient.request("session/close", { sessionId: newSession.sessionId });
    const replayAfterCancelStart = secondClient.notifications.length;
    await secondClient.request("session/load", { sessionId: newSession.sessionId, cwd: workspace, mcpServers: [] });
    const replayAfterCancel = secondClient.notifications.slice(replayAfterCancelStart);
    assert.ok(replayAfterCancel.some((message) =>
      message.params._meta?.isReplay === true &&
      message.params.update.sessionUpdate === "agent_message_chunk" &&
      message.params.update.content.text === "Starting a long answer"));
    const replayCompaction = replayAfterCancel.filter((message) =>
      message.params._meta?.isReplay === true &&
      ["compaction_update", "compaction_summary_chunk"].includes(message.params.update.sessionUpdate));
    assert.deepEqual(replayCompaction.map((message) => message.params.update),
      compactNotes.filter((message) => ["compaction_update", "compaction_summary_chunk"].includes(message.params.update.sessionUpdate)).map((message) => message.params.update));
  } finally {
    await client?.close();
    await secondClient?.close();
    await model.close();
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

function assistantTextSince(client, startIndex) {
  return client.notifications
    .slice(startIndex)
    .filter(
      (message) =>
        message.method === "session/update" &&
        message.params.update.sessionUpdate === "agent_message_chunk" &&
        message.params.update.content.type === "text",
    )
    .map((message) => message.params.update.content.text)
    .join("");
}

test("a config update racing a session resume cannot be silently lost", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-config-race-"));
  const extraDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-config-extra-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-config-data-"));
  const model = await startFakeModel();
  let releaseCatalog;
  let catalogRequested;
  const catalogSeen = new Promise((resolve) => { catalogRequested = resolve; });
  const catalogGate = new Promise((resolve) => { releaseCatalog = resolve; });
  const delayedModel = http.createServer(async (_request, response) => {
    catalogRequested();
    await catalogGate;
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ data: [{ id: "fake-model" }] }));
  });
  await new Promise((resolve) => delayedModel.listen(0, "127.0.0.1", resolve));
  let first;
  let second;
  try {
    first = new AcpClient(serverEnvironment(model.baseUrl, dataDir));
    await first.request("initialize", t3InitializeParams());
    const created = await first.request("session/new", { cwd: workspace, additionalDirectories: [extraDir], mcpServers: [] });
    await first.close();
    first = undefined;

    second = new AcpClient(serverEnvironment(`http://127.0.0.1:${delayedModel.address().port}/v1`, dataDir));
    await second.request("initialize", t3InitializeParams());
    await catalogSeen;
    const config = second.request("session/set_config_option", { sessionId: created.sessionId, configId: "access_mode", value: "full_access" })
      .then((value) => ({ value }), (error) => ({ error }));
    const resume = second.request("session/resume", { sessionId: created.sessionId, cwd: workspace, mcpServers: [] });
    const store = new SessionStore(dataDir);
    const deadline = Date.now() + 5000;
    while ((await store.loadAsync(created.sessionId)).additionalDirectories.length > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual((await store.loadAsync(created.sessionId)).additionalDirectories, []);
    releaseCatalog();
    const [configResult] = await Promise.all([config, resume]);
    if (configResult.error !== undefined) {
      assert.match(configResult.error.message, /session operation is already in progress/);
    } else {
      assert.equal((await store.loadAsync(created.sessionId)).fullAccess, true);
    }
  } finally {
    releaseCatalog();
    await first?.close();
    await second?.close();
    delayedModel.closeAllConnections();
    await new Promise((resolve) => delayedModel.close(resolve));
    await model.close();
    for (const dir of [workspace, extraDir, dataDir]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("forking a closed session accepts a replacement for a removed workspace", async () => {
  const oldWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-old-root-"));
  const oldExtra = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-old-extra-"));
  const newWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-new-root-"));
  const canonicalOldWorkspace = fs.realpathSync.native(oldWorkspace);
  const canonicalOldExtra = fs.realpathSync.native(oldExtra);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-fork-data-"));
  const model = await startFakeModel();
  let client;
  try {
    client = new AcpClient(serverEnvironment(model.baseUrl, dataDir));
    await client.request("initialize", t3InitializeParams());
    const created = await client.request("session/new", { cwd: oldWorkspace, additionalDirectories: [oldExtra], mcpServers: [] });
    await client.request("session/close", { sessionId: created.sessionId });
    fs.rmSync(oldWorkspace, { recursive: true, force: true });
    fs.rmSync(oldExtra, { recursive: true, force: true });
    const forked = await client.request("session/fork", { sessionId: created.sessionId, cwd: newWorkspace, additionalDirectories: [], mcpServers: [] });
    const store = new SessionStore(dataDir);
    const parent = await store.loadAsync(created.sessionId);
    assert.equal(parent.cwd, canonicalOldWorkspace);
    assert.deepEqual(parent.additionalDirectories, [canonicalOldExtra]);
    assert.deepEqual(parent.childSessionIds, [forked.sessionId]);
    const child = await store.loadAsync(forked.sessionId);
    assert.equal(child.cwd, fs.realpathSync.native(newWorkspace));
    assert.deepEqual(child.additionalDirectories, []);
    assert.equal(child.parentSessionId, created.sessionId);
  } finally {
    await client?.close();
    await model.close();
    for (const dir of [oldWorkspace, oldExtra, newWorkspace, dataDir]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("ACP supports vision, system prompts, extra roots, elicitation, and session lifecycle", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-cap-"));
  const extraDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-extra-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-cap-data-"));
  const mcpLogPath = path.join(dataDir, "mcp-calls.jsonl");
  const model = await startFakeModel();
  const env = serverEnvironment(model.baseUrl, dataDir);
  const mcpServers = fakeMcpServers(mcpLogPath);
  const canonicalExtra = fs.realpathSync.native(extraDir);
  const canonicalWorkspace = fs.realpathSync.native(workspace);
  let client;
  try {
    client = new AcpClient(env);
    const initialized = await client.request("initialize", t3InitializeParams());
    assert.equal(initialized.agentCapabilities.promptCapabilities.image, true);
    const sessionCaps = initialized.agentCapabilities.sessionCapabilities;
    for (const key of [
      "list",
      "delete",
      "resume",
      "close",
      "title",
      "fork",
      "additionalDirectories",
      "systemPrompt",
    ]) {
      assert.ok(sessionCaps[key], `expected sessionCapabilities.${key}`);
    }
    assert.ok(sessionCaps.systemPrompt.mode.override);

    const newSession = await client.request("session/new", {
      cwd: workspace,
      additionalDirectories: [extraDir],
      systemPrompt: {
        mode: "append",
        content: [{ type: "text", text: "Client appended instructions." }],
      },
      mcpServers,
    });
    const sessionId = newSession.sessionId;

    const failingServers = [
      ...mcpServers,
      { type: "http", name: "unreachable", url: "http://127.0.0.1:1/mcp", headers: [] },
    ];
    for (const method of ["session/load", "session/resume"]) {
      const res = await client.request(method, {
        sessionId, cwd: workspace, additionalDirectories: [extraDir], mcpServers: failingServers,
      });
      assert.ok(res);
    }
    const forkedWithMissing = await client.request("session/fork", {
      sessionId, cwd: workspace, additionalDirectories: [extraDir], mcpServers: failingServers,
    });
    assert.ok(forkedWithMissing.sessionId);
    const forkedStart = client.notifications.length;
    const forkedPrompt = await client.request("session/prompt", {
      sessionId: forkedWithMissing.sessionId,
      prompt: [{ type: "text", text: "Use image tool" }],
    });
    assert.equal(forkedPrompt.stopReason, "end_turn");
    assert.match(assistantTextSince(client, forkedStart), /Could not connect to unreachable/);
    assert.match(assistantTextSince(client, forkedStart), /Saw image\./);
    const completedForkedTool = client.notifications
      .slice(forkedStart)
      .find(
        (message) =>
          message.method === "session/update" &&
          message.params.update.sessionUpdate === "tool_call_update" &&
          message.params.update.toolCallId === "call_image_tool" &&
          message.params.update.status === "completed",
      );
    assert.ok(completedForkedTool, "expected healthy MCP tool to actually succeed despite unreachable sibling");
    await client.request("session/delete", { sessionId: forkedWithMissing.sessionId });

    // Reconnect sessionId cleanly without the unreachable server for the rest of the test.
    await client.request("session/resume", {
      sessionId, cwd: workspace, additionalDirectories: [extraDir], mcpServers,
    });

    const imageStart = client.notifications.length;
    const imageResult = await client.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "Use image tool" }],
    });
    assert.equal(imageResult.stopReason, "end_turn");
    assert.equal(assistantTextSince(client, imageStart), "Saw image.");
    const completedImageTool = client.notifications
      .slice(imageStart)
      .find(
        (message) =>
          message.method === "session/update" &&
          message.params.update.sessionUpdate === "tool_call_update" &&
          message.params.update.toolCallId === "call_image_tool" &&
          message.params.update.status === "completed",
      );
    assert.ok(completedImageTool);
    assert.equal(
      completedImageTool.params.update.content.some(
        (content) => content.type === "content" && content.content.type === "image",
      ),
      true,
    );
    const imageCall = model.calls
      .filter((call) => lastUserText(call) === "Use image tool")
      .at(-1);
    assert.ok(imageCall);
    const imageSystem = imageCall.messages[0].content;
    assert.match(imageSystem, /Client appended instructions\./);
    assert.ok(imageSystem.includes(canonicalWorkspace));
    assert.ok(imageSystem.includes(canonicalExtra));
    const toolResultIndex = imageCall.messages.findIndex(
      (message) => message.role === "tool" && message.tool_call_id === "call_image_tool",
    );
    assert.ok(toolResultIndex >= 0);
    const syntheticImageMessage = imageCall.messages[toolResultIndex + 1];
    assert.equal(syntheticImageMessage.role, "user");
    assert.equal(Array.isArray(syntheticImageMessage.content), true);
    assert.equal(
      syntheticImageMessage.content.some(
        (part) =>
          part.type === "image_url" &&
          part.image_url?.url ===
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
      ),
      true,
    );

    const describeStart = client.notifications.length;
    const pngData = PNG.sync.write({ width: 1, height: 1, data: Buffer.alloc(4, 255) }).toString("base64");
    const describeResult = await client.request("session/prompt", {
      sessionId,
      prompt: [
        { type: "text", text: "Describe image" },
        { type: "image", mimeType: "image/png", data: pngData },
      ],
    });
    assert.equal(describeResult.stopReason, "end_turn");
    assert.equal(assistantTextSince(client, describeStart), "Image described.");
    const describeCall = model.calls
      .filter((call) => lastUserText(call) === "Describe image")
      .at(-1);
    const describeUser = describeCall.messages
      .filter((message) => message.role === "user")
      .at(-1);
    assert.deepEqual(describeUser.content[0], { type: "text", text: "Describe image" });
    assert.equal(describeUser.content[1].type, "image_url");
    assert.match(describeUser.content[1].image_url.url, /^data:image\/jpeg;base64,/);

    let elicitationRequest;
    client.elicitationHandler = (request) => {
      elicitationRequest = request;
      return { action: "accept", content: { value: "chosen" } };
    };
    const elicitStart = client.notifications.length;
    const elicitResult = await client.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "Use elicit tool" }],
    });
    assert.equal(elicitResult.stopReason, "end_turn");
    assert.equal(assistantTextSince(client, elicitStart), "Elaborated.");
    assert.ok(elicitationRequest);
    assert.equal(elicitationRequest.method, "elicitation/create");
    assert.equal(elicitationRequest.params.sessionId, sessionId);
    assert.equal(elicitationRequest.params.mode, "form");
    assert.equal(elicitationRequest.params.message, "Need an answer");
    assert.equal(elicitationRequest.params.toolCallId, "call_elicit_tool");
    assert.equal(elicitationRequest.params.requestedSchema.properties.value.type, "string");
    const elicitCall = model.calls
      .filter((call) => lastUserText(call) === "Use elicit tool")
      .at(-1);
    const elicitToolResult = elicitCall.messages
      .filter((message) => message.role === "tool")
      .at(-1);
    assert.match(elicitToolResult.content, /accept/);
    assert.match(elicitToolResult.content, /chosen/);

    const permissionCount = () =>
      client.incomingRequests.filter((entry) => entry.method === "session/request_permission").length;
    const askUserUpdates = (start, toolCallId, status) =>
      client.notifications
        .slice(start)
        .find(
          (message) =>
            message.method === "session/update" &&
            message.params.update.sessionUpdate === "tool_call_update" &&
            message.params.update.toolCallId === toolCallId &&
            message.params.update.status === status,
        );
    const askUserToolResult = (userText) =>
      model.calls
        .filter((call) => lastUserText(call) === userText && hasToolResultAfterLastUser(call))
        .at(-1)
        ?.messages.filter((message) => message.role === "tool")
        .at(-1);

    const permissionBaseline = permissionCount();
    const askRequests = [];
    client.elicitationHandler = (request) => {
      askRequests.push(request);
      return { action: "accept", content: { answer: "blue" } };
    };
    const choiceStart = client.notifications.length;
    const choiceResult = await client.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "Ask user choice" }],
    });
    assert.equal(choiceResult.stopReason, "end_turn");
    assert.equal(assistantTextSince(client, choiceStart), "Asked handled.");
    const choiceRequest = askRequests.at(-1);
    assert.ok(choiceRequest, "expected ask_user choice elicitation");
    assert.equal(choiceRequest.method, "elicitation/create");
    assert.equal(choiceRequest.params.sessionId, sessionId);
    assert.equal(choiceRequest.params.mode, "form");
    assert.equal(choiceRequest.params.message, "Pick a color");
    assert.equal(choiceRequest.params.toolCallId, "call_ask_user_choice");
    assert.equal(choiceRequest.params.requestedSchema.type, "object");
    assert.equal("required" in choiceRequest.params.requestedSchema, false);
    assert.equal(choiceRequest.params.requestedSchema.properties.answer.type, "string");
    assert.deepEqual(choiceRequest.params.requestedSchema.properties.answer.oneOf, [
      { const: "red", title: "red" },
      { const: "blue", title: "blue" },
    ]);
    assert.equal(choiceRequest.params.requestedSchema.properties.answer_other.type, "string");
    assert.equal("oneOf" in choiceRequest.params.requestedSchema.properties.answer_other, false);
    assert.equal("enum" in choiceRequest.params.requestedSchema.properties.answer_other, false);
    const choiceToolCall = client.notifications
      .slice(choiceStart)
      .find(
        (message) =>
          message.method === "session/update" &&
          message.params.update.sessionUpdate === "tool_call" &&
          message.params.update.toolCallId === "call_ask_user_choice",
      );
    assert.ok(choiceToolCall, "expected an ACP tool_call for ask_user");
    assert.equal(choiceToolCall.params.update.name, "ask_user");
    assert.equal(choiceToolCall.params.update.kind, "other");
    assert.equal(choiceToolCall.params.update.status, "pending");
    assert.equal(choiceToolCall.params.update.title, "Ask user: Pick a color");
    const choiceCompleted = askUserUpdates(choiceStart, "call_ask_user_choice", "completed");
    assert.ok(choiceCompleted, "expected ask_user completed update");
    assert.match(choiceCompleted.params.update.content[0].content.text, /User answered: blue/);
    const choiceToolResult = askUserToolResult("Ask user choice");
    assert.ok(choiceToolResult);
    assert.equal(choiceToolResult.tool_call_id, "call_ask_user_choice");
    assert.match(choiceToolResult.content, /User answered: blue/);
    assert.equal(permissionCount(), permissionBaseline);

    askRequests.length = 0;
    client.elicitationHandler = (request) => {
      askRequests.push(request);
      return { action: "accept", content: { answer_other: "forest green" } };
    };
    const customChoiceStart = client.notifications.length;
    const customChoiceResult = await client.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "Ask user custom choice" }],
    });
    assert.equal(customChoiceResult.stopReason, "end_turn");
    assert.equal(assistantTextSince(client, customChoiceStart), "Asked handled.");
    const customChoiceCompleted = askUserUpdates(
      customChoiceStart,
      "call_ask_user_custom_choice",
      "completed",
    );
    assert.ok(customChoiceCompleted, "expected ask_user custom choice completed update");
    assert.match(
      customChoiceCompleted.params.update.content[0].content.text,
      /User answered: forest green/,
    );
    const customChoiceToolResult = askUserToolResult("Ask user custom choice");
    assert.ok(customChoiceToolResult);
    assert.equal(customChoiceToolResult.tool_call_id, "call_ask_user_custom_choice");
    assert.match(customChoiceToolResult.content, /User answered: forest green/);
    assert.equal(permissionCount(), permissionBaseline);

    askRequests.length = 0;
    client.elicitationHandler = (request) => {
      askRequests.push(request);
      return { action: "accept", content: { answer: "Ada" } };
    };
    const textStart = client.notifications.length;
    const textResult = await client.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "Ask user text" }],
    });
    assert.equal(textResult.stopReason, "end_turn");
    assert.equal(assistantTextSince(client, textStart), "Asked handled.");
    const textRequest = askRequests.at(-1);
    assert.ok(textRequest);
    assert.equal(textRequest.params.message, "What is your name?");
    assert.equal(textRequest.params.toolCallId, "call_ask_user_text");
    assert.equal(textRequest.params.requestedSchema.properties.answer.type, "string");
    assert.equal("oneOf" in textRequest.params.requestedSchema.properties.answer, false);
    assert.equal("enum" in textRequest.params.requestedSchema.properties.answer, false);
    const textToolResult = askUserToolResult("Ask user text");
    assert.ok(textToolResult);
    assert.match(textToolResult.content, /User answered: Ada/);
    assert.equal(permissionCount(), permissionBaseline);

    askRequests.length = 0;
    client.elicitationHandler = (request) => {
      askRequests.push(request);
      return { action: "decline" };
    };
    const declineStart = client.notifications.length;
    const declineResult = await client.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "Ask user decline" }],
    });
    assert.equal(declineResult.stopReason, "end_turn");
    assert.equal(assistantTextSince(client, declineStart), "Asked handled.");
    const declineRequest = askRequests.at(-1);
    assert.ok(declineRequest);
    assert.equal(declineRequest.params.message, "Proceed with plan?");
    assert.equal(declineRequest.params.toolCallId, "call_ask_user_decline");
    assert.deepEqual(declineRequest.params.requestedSchema.properties.answer.oneOf, [
      { const: "yes", title: "yes" },
      { const: "no", title: "no" },
    ]);
    const declinedUpdate = askUserUpdates(declineStart, "call_ask_user_decline", "failed");
    assert.ok(declinedUpdate);
    assert.match(declinedUpdate.params.update.content[0].content.text, /declined/);
    const declineToolResult = askUserToolResult("Ask user decline");
    assert.ok(declineToolResult);
    assert.match(declineToolResult.content, /declined/);
    assert.equal(permissionCount(), permissionBaseline);

    askRequests.length = 0;
    client.elicitationHandler = (request) => {
      askRequests.push(request);
      return { action: "cancel" };
    };
    const cancelAskStart = client.notifications.length;
    const cancelAskResult = await client.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "Ask user cancel" }],
    });
    assert.equal(cancelAskResult.stopReason, "end_turn");
    assert.equal(assistantTextSince(client, cancelAskStart), "Asked handled.");
    const cancelAskRequest = askRequests.at(-1);
    assert.ok(cancelAskRequest);
    assert.equal(cancelAskRequest.params.message, "Still there?");
    assert.equal(cancelAskRequest.params.toolCallId, "call_ask_user_cancel");
    const cancelledUpdate = askUserUpdates(cancelAskStart, "call_ask_user_cancel", "failed");
    assert.ok(cancelledUpdate);
    assert.match(cancelledUpdate.params.update.content[0].content.text, /cancelled/);
    const cancelAskToolResult = askUserToolResult("Ask user cancel");
    assert.ok(cancelAskToolResult);
    assert.match(cancelAskToolResult.content, /cancelled/);
    assert.equal(permissionCount(), permissionBaseline);

    const listed = await client.request("session/list", { cwd: workspace });
    const listedSession = listed.sessions.find((session) => session.sessionId === sessionId);
    assert.ok(listedSession);
    assert.equal(listedSession.title, "Use image tool");
    assert.deepEqual(listedSession.additionalDirectories, [canonicalExtra]);

    const renamed = await client.request("session/set_title", {
      sessionId,
      title: "Renamed session",
    });
    assert.deepEqual(renamed, { title: "Renamed session" });
    const sessionStore = new SessionStore(dataDir);
    assert.equal((await sessionStore.loadAsync(sessionId)).titleManuallySet, true);
    const listedAgain = await client.request("session/list", { cwd: workspace });
    assert.equal(
      listedAgain.sessions.find((session) => session.sessionId === sessionId).title,
      "Renamed session",
    );

    const resumeStart = client.notifications.length;
    const resumed = await client.request("session/resume", {
      sessionId,
      cwd: workspace,
      systemPrompt: {
        mode: "override",
        content: [{ type: "text", text: "Override instructions only." }],
      },
      mcpServers,
    });
    assert.ok(resumed.configOptions.find((option) => option.id === "model"));
    const afterResume = await client.request("session/list", { cwd: workspace });
    assert.deepEqual(afterResume.sessions.find((entry) => entry.sessionId === sessionId).additionalDirectories ?? [], []);
    assert.equal(
      client.notifications
        .slice(resumeStart)
        .some((message) => message.params.update.sessionUpdate === "user_message_chunk"),
      false,
    );
    const resumedPrompt = await client.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "Resume prompt" }],
    });
    assert.equal(resumedPrompt.stopReason, "end_turn");
    const resumeCall = model.calls
      .filter((call) => lastUserText(call) === "Resume prompt")
      .at(-1);
    const resumeSystem = resumeCall.messages[0].content;
    assert.equal(resumeSystem.startsWith("Override instructions only."), true);
    assert.equal(resumeSystem.includes("You are an agent running in Pocket Harness"), false);
    assert.equal(resumeSystem.includes(canonicalExtra), false);
    assert.ok(
      resumeCall.messages.some(
        (message) => message.role === "user" && messageText(message) === "Use image tool",
      ),
    );

    const forked = await client.request("session/fork", {
      sessionId,
      cwd: workspace,
      additionalDirectories: [extraDir],
      mcpServers,
    });
    assert.notEqual(forked.sessionId, sessionId);
    assert.match(forked.sessionId, /^ph_[a-z0-9]+$/u);
    assert.ok(forked.configOptions.find((option) => option.id === "model"));
    const forkPrompt = await client.request("session/prompt", {
      sessionId: forked.sessionId,
      prompt: [{ type: "text", text: "Fork prompt" }],
    });
    assert.equal(forkPrompt.stopReason, "end_turn");
    const forkCall = model.calls
      .filter((call) => lastUserText(call) === "Fork prompt")
      .at(-1);
    assert.ok(forkCall.messages[0].content.includes(canonicalExtra));
    assert.ok(
      forkCall.messages.some(
        (message) => message.role === "assistant" && message.content === "Image described.",
      ),
    );

    await client.request("session/resume", { sessionId, cwd: workspace, additionalDirectories: [extraDir], mcpServers });
    const beforeLoad = await client.request("session/list", { cwd: workspace });
    assert.deepEqual(beforeLoad.sessions.find((entry) => entry.sessionId === sessionId).additionalDirectories, [canonicalExtra]);
    assert.deepEqual(await client.request("session/close", { sessionId }), {});
    assert.deepEqual(await client.request("session/close", { sessionId }), {});
    const closedRename = await client.request("session/set_title", { sessionId, title: "Renamed while closed" });
    assert.deepEqual(closedRename, { title: "Renamed while closed" });
    assert.ok(client.notifications.some(isTitleUpdate(sessionId, "Renamed while closed")));
    assert.equal((await sessionStore.loadAsync(sessionId)).titleManuallySet, true);

    const loadStart = client.notifications.length;
    const loaded = await client.request("session/load", {
      sessionId,
      cwd: workspace,
      systemPrompt: {
        mode: "override",
        content: [{ type: "text", text: "Override instructions only." }],
      },
      mcpServers,
    });
    assert.ok(loaded.configOptions.find((option) => option.id === "reasoning_effort"));
    const afterLoad = await client.request("session/list", { cwd: workspace });
    assert.equal(afterLoad.sessions.find((entry) => entry.sessionId === sessionId).title, "Renamed while closed");
    assert.deepEqual(afterLoad.sessions.find((entry) => entry.sessionId === sessionId).additionalDirectories ?? [], []);
    const clearedFork = await client.request("session/fork", { sessionId, cwd: workspace, additionalDirectories: [], mcpServers: [] });
    const afterClearing = await client.request("session/list", { cwd: workspace });
    assert.deepEqual(afterClearing.sessions.find((entry) => entry.sessionId === clearedFork.sessionId).additionalDirectories ?? [], []);
    await client.request("session/delete", { sessionId: clearedFork.sessionId });
    const replay = client.notifications.slice(loadStart);
    assert.ok(
      replay.some(
        (message) =>
          message.method === "session/update" &&
          message.params.update.sessionUpdate === "user_message_chunk" &&
          message.params.update.content.type === "image" &&
          `data:${message.params.update.content.mimeType};base64,${message.params.update.content.data}` === describeUser.content[1].image_url.url,
      ),
    );

    assert.deepEqual(await client.request("session/delete", { sessionId: forked.sessionId }), {});
    const finalList = await client.request("session/list", { cwd: workspace });
    assert.equal(finalList.sessions.some((session) => session.sessionId === forked.sessionId), false);
    assert.equal(finalList.sessions.some((session) => session.sessionId === sessionId), true);
    assert.deepEqual(client.parseErrors, []);
  } finally {
    await client?.close();
    await model.close();
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(extraDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("ACP access_mode switches to full_access, skips tool permission, allows outside roots, and persists", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-acp-fa-ws-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-acp-fa-out-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-acp-fa-data-"));
  const outsideFile = path.join(outside, "acp-full.txt");
  const sockets = new Set();
  const modelServer = http.createServer(async (request, response) => {
    if (request.url?.endsWith("/models")) {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "fake-model", name: "Fake Model" }] }));
      return;
    }
    const body = await readRequestBody(request);
    const hasToolResult = (body?.messages ?? []).some((m) => m.role === "tool");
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
                    id: "acp-write-out",
                    type: "function",
                    function: {
                      name: "write_file",
                      arguments: JSON.stringify({ path: outsideFile, content: "acp full ok" }),
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      );
      response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
    } else {
      response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "done" }, finish_reason: null }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    }
    response.end("data: [DONE]\n\n");
  });
  modelServer.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => modelServer.listen(0, "127.0.0.1", resolve));
  const address = modelServer.address();
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const env = serverEnvironment(baseUrl, dataDir);
  let client;
  try {
    client = new AcpClient(env);
    await client.request("initialize", t3InitializeParams());
    const created = await client.request("session/new", { cwd: workspace, mcpServers: [] });
    const accessOption = created.configOptions.find((option) => option.id === "access_mode");
    assert.ok(accessOption);
    assert.equal(accessOption.currentValue, "default");

    const updated = await client.request("session/set_config_option", {
      sessionId: created.sessionId,
      configId: "access_mode",
      value: "full_access",
    });
    assert.equal(
      updated.configOptions.find((option) => option.id === "access_mode").currentValue,
      "full_access",
    );

    const permissionCountBefore = client.incomingRequests.filter(
      (entry) => entry.method === "session/request_permission",
    ).length;
    const result = await client.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "write outside" }],
    });
    assert.equal(result.stopReason, "end_turn");
    assert.equal(
      client.incomingRequests.filter((entry) => entry.method === "session/request_permission").length,
      permissionCountBefore,
    );
    assert.equal(fs.readFileSync(outsideFile, "utf8"), "acp full ok");

    const resumed = await client.request("session/resume", {
      sessionId: created.sessionId,
      cwd: workspace,
      mcpServers: [],
    });
    assert.equal(
      resumed.configOptions.find((option) => option.id === "access_mode").currentValue,
      "full_access",
    );
  } finally {
    await client?.close();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => modelServer.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function connectInProcessAcp(config, onRequest) {
  const toAgent = new TransformStream();
  const toClient = new TransformStream();
  const { app, close } = createAcpApp(config);
  app.connect({ readable: toAgent.readable, writable: toClient.writable });
  const writer = toAgent.writable.getWriter();
  const reader = toClient.readable.getReader();
  const pending = new Map();
  const notifications = [];
  const notificationWaiters = [];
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
          continue;
        }
        if (value.method !== undefined && value.id !== undefined) {
          const handler = onRequest;
          void Promise.resolve(handler ? handler(value.method, value.params, value.id) : { outcome: { outcome: "cancelled" } })
            .then((result) => writer.write({ jsonrpc: "2.0", id: value.id, result }))
            .catch((error) => writer.write({ jsonrpc: "2.0", id: value.id, error: { code: -32603, message: error.message } }));
          continue;
        }
        notifications.push(value);
        for (let i = notificationWaiters.length - 1; i >= 0; i--) {
          if (notificationWaiters[i].predicate(value)) {
            notificationWaiters[i].resolve(value);
            notificationWaiters.splice(i, 1);
          }
        }
      }
    } catch {
      // Stream closed during teardown.
    }
  })();
  return {
    notifications,
    request(method, params) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        void writer.write({ jsonrpc: "2.0", id, method, params });
      });
    },
    notify(method, params) {
      void writer.write({ jsonrpc: "2.0", method, params });
    },
    waitForNotification(predicate, timeoutMs = 5000) {
      const existing = notifications.find(predicate);
      if (existing !== undefined) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for ACP notification.")), timeoutMs);
        notificationWaiters.push({
          predicate,
          resolve(value) { clearTimeout(timer); resolve(value); },
        });
      });
    },
    async close() {
      closed = true;
      close();
      try { await writer.close(); } catch {}
      try { await reader.cancel(); } catch {}
      await pump;
    },
  };
}

test("prompt suggestions strip reasoning overrides and fall back when none is rejected", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-sug-reason-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-sug-reason-data-"));
  const calls = [];
  const callHeaders = [];
  let rejectMessage = "Unsupported value: 'none' for reasoning_effort";
  const server = http.createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "fake-model", name: "Fake", context_length: 65536, supported_endpoints: ["/chat/completions"] }] }));
      return;
    }
    const body = await readRequestBody(request);
    calls.push(body);
    callHeaders.push(request.headers);
    if (typeof body.messages?.[0]?.content === "string" && body.messages[0].content.startsWith("Predict up to three short")) {
      if (body.reasoning_effort === "none") {
        response.writeHead(400, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: rejectMessage } }));
        return;
      }
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(sse({ choices: [{ index: 0, delta: { content: '["Check logs"]' } }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
      finishStream(response);
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ index: 0, delta: { content: "Done." } }] }));
    response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    finishStream(response);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const client = connectInProcessAcp({
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    apiKey: "sk-test",
    model: "fake-model",
    apiStyle: "chat",
    reasoningEffort: "high",
    requestRetries: 0,
    requestRetryDelayMs: 1,
    requestTimeoutMs: 5000,
    shellTimeoutMs: 5000,
    maxSteps: 4,
    dataDir,
    sessionIdHeaders: ["CommandCode-Session-Id"],
    extraBody: { reasoning_effort: "high", thinking: { type: "enabled" }, custom_field: "keep" },
    chatExtraBody: { reasoning_effort: "high", reasoning: { effort: "high" } },
    responsesExtraBody: {},
  });
  try {
    const params = t3InitializeParams();
    params.clientCapabilities.session.promptSuggestions = {};
    await client.request("initialize", params);
    const { sessionId } = await client.request("session/new", { cwd: workspace, mcpServers: [] });
    await client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Hi" }] });
    const update = await client.waitForNotification((entry) => entry.params?.update?.sessionUpdate === "prompt_suggestions_update" && entry.params.update.suggestions.length > 0);
    assert.deepEqual(update.params.update.suggestions.map((item) => item.prompt[0].text), ["Check logs"]);
    const suggestionCalls = calls.filter((call) => call.messages?.[0]?.content?.startsWith?.("Predict up to three short"));
    const suggestionHeaders = calls
      .map((call, idx) => ({ call, headers: callHeaders[idx] }))
      .filter(({ call }) => call.messages?.[0]?.content?.startsWith?.("Predict up to three short"))
      .map(({ headers }) => headers);
    assert.equal(suggestionCalls.length, 2);
    assert.equal(suggestionHeaders[0]["commandcode-session-id"], sessionId);
    assert.equal(suggestionHeaders[1]["commandcode-session-id"], sessionId);
    assert.equal(suggestionCalls[0].prompt_cache_key, undefined);
    assert.equal(suggestionCalls[1].prompt_cache_key, undefined);
    assert.equal(suggestionCalls[0].max_tokens, undefined);
    assert.equal(suggestionCalls[0].reasoning_effort, "none");
    assert.equal(suggestionCalls[0].reasoning, undefined);
    assert.equal(suggestionCalls[0].thinking, undefined);
    assert.equal(suggestionCalls[0].custom_field, "keep");
    assert.equal(suggestionCalls[1].max_tokens, undefined);
    assert.equal(suggestionCalls[1].reasoning_effort, undefined);
    assert.equal(suggestionCalls[1].reasoning, undefined);
    assert.equal(suggestionCalls[1].thinking, undefined);
    assert.equal(suggestionCalls[1].custom_field, "keep");

    rejectMessage = "Request contains an unknown field";
    const startIdx = client.notifications.length;
    await client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Again" }] });
    const secondUpdate = await client.waitForNotification((entry) => client.notifications.indexOf(entry) >= startIdx && entry.params?.update?.sessionUpdate === "prompt_suggestions_update" && entry.params.update.suggestions.length > 0);
    assert.deepEqual(secondUpdate.params.update.suggestions.map((item) => item.prompt[0].text), ["Check logs"]);
    const afterCalls = calls.filter((call) => call.messages?.[0]?.content?.startsWith?.("Predict up to three short"));
    assert.equal(afterCalls.length, 4);
    assert.equal(afterCalls[2].reasoning_effort, "none");
    assert.equal(afterCalls[3].reasoning_effort, undefined);
  } finally {
    await client.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("prompt suggestions omit hardcoded output cap for thinking-only models and abort runaway text", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-sug-think-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-sug-think-data-"));
  const suggestionCalls = [];
  let suggestionMode = "thinking";
  let runawayAbortedResolve;
  let runawayChunksSent = 0;
  const runawayAborted = new Promise((resolve) => { runawayAbortedResolve = resolve; });
  const server = http.createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({
        data: [{
          id: "thinking-only-model",
          name: "Thinking Only",
          context_length: 65536,
          supported_endpoints: ["/chat/completions"],
          supported_reasoning_efforts: ["low", "medium", "high"],
        }],
      }));
      return;
    }
    const body = await readRequestBody(request);
    if (typeof body.messages?.[0]?.content === "string" && body.messages[0].content.startsWith("Predict up to three short")) {
      suggestionCalls.push(body);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      if (suggestionMode === "thinking") {
        // Stream substantial reasoning (well above the visible-text guard) before returning JSON suggestions.
        response.write(sse({ choices: [{ index: 0, delta: { reasoning_content: "think ".repeat(1_000) } }] }));
        response.write(sse({ choices: [{ index: 0, delta: { content: '["Inspect metrics", "Add tests"]' } }] }));
        response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
        finishStream(response);
        return;
      }
      response.on("close", () => {
        if (!response.writableFinished) runawayAbortedResolve();
      });
      for (let i = 0; i < 20; i++) {
        if (response.destroyed || response.writableEnded) break;
        runawayChunksSent += 1;
        response.write(sse({ choices: [{ index: 0, delta: { content: "x".repeat(1_000) } }] }));
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      if (!response.destroyed && !response.writableEnded) {
        response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
        finishStream(response);
      }
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(sse({ choices: [{ index: 0, delta: { content: "Done." } }] }));
    response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    finishStream(response);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const client = connectInProcessAcp({
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    apiKey: "sk-test",
    model: "thinking-only-model",
    apiStyle: "chat",
    reasoningEffort: "high",
    requestRetries: 0,
    requestRetryDelayMs: 1,
    requestTimeoutMs: 5000,
    shellTimeoutMs: 5000,
    maxSteps: 4,
    dataDir,
    extraBody: {},
    chatExtraBody: {},
    responsesExtraBody: {},
  });
  try {
    const params = t3InitializeParams();
    params.clientCapabilities.session.promptSuggestions = {};
    await client.request("initialize", params);
    const { sessionId } = await client.request("session/new", { cwd: workspace, mcpServers: [] });
    await client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Hi" }] });
    const update = await client.waitForNotification((entry) => entry.params?.update?.sessionUpdate === "prompt_suggestions_update" && entry.params.update.suggestions.length > 0);
    assert.deepEqual(update.params.update.suggestions.map((item) => item.prompt[0].text), ["Inspect metrics", "Add tests"]);
    assert.equal(suggestionCalls.length, 1);
    assert.equal(suggestionCalls[0].max_tokens, undefined);
    assert.equal(suggestionCalls[0].reasoning_effort, "low");

    suggestionMode = "runaway";
    const startIdx = client.notifications.length;
    await client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Trigger runaway" }] });
    await Promise.race([
      runawayAborted,
      new Promise((_, reject) => setTimeout(() => reject(new Error("Expected runaway suggestion stream to abort")), 3000)),
    ]);
    assert.ok(runawayChunksSent < 20, `expected early abort, sent ${runawayChunksSent} chunks`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(suggestionCalls.length, 2);
    assert.equal(
      client.notifications.slice(startIdx).some(
        (entry) => entry.params?.update?.sessionUpdate === "prompt_suggestions_update" && entry.params.update.suggestions.length > 0,
      ),
      false,
    );
  } finally {
    await client.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("concurrent subagent permission requests keep requires_action until both resolve", async () => {
  const notifications = [];
  const pendingRequests = [];
  let releaseBoth;
  const bothArrived = new Promise((resolve) => { releaseBoth = resolve; });
  const fakeClient = {
    async notify(method, params) {
      notifications.push({ method, params });
    },
    request(method, params) {
      return new Promise((resolve) => {
        pendingRequests.push({ method, params, resolve });
        if (pendingRequests.length === 2) releaseBoth();
      });
    },
  };
  const host = makeAcpHost(fakeClient, "ph_parent", { debug: false }, {
    supportsCompaction: false,
    supportsElicitationForm: true,
    supportsElicitationUrl: false,
    supportsSubagents: true,
    supportsCursors: false,
    supportsPrivateRewind: false,
    supportsMcpAttribution: false,
    supportsTokenUsage: false,
  });
  const states = () => notifications
    .filter((entry) => entry.params?.update?.sessionUpdate === "subagent_update")
    .map((entry) => entry.params.update.state.state);
  const child = await host.startSubagent({ sessionId: "ph_child", title: "Concurrent", prompt: "Do both" });
  const signal = new AbortController().signal;
  const first = child.host.requestPermission({ toolCallId: "t1", name: "edit", title: "Edit A", kind: "edit", rawInput: {} }, signal);
  const second = child.host.elicit({ message: "Confirm B", mode: "form", requestedSchema: { type: "object", properties: {} } }, signal, "t2");
  await bothArrived;
  assert.deepEqual(states(), ["running", "requires_action"]);
  const permRequest = pendingRequests.find((entry) => entry.method === "session/request_permission");
  const elicitRequest = pendingRequests.find((entry) => entry.method === "elicitation/create");
  permRequest.resolve({ outcome: { outcome: "selected", optionId: "allow-once" } });
  await first;
  assert.deepEqual(states(), ["running", "requires_action"]);
  elicitRequest.resolve({ action: "accept", content: {} });
  await second;
  assert.deepEqual(states(), ["running", "requires_action", "running"]);
  await child.finish("end_turn");
  assert.deepEqual(states(), ["running", "requires_action", "running", "idle"]);
});

test("truncated and refused turns with persisted assistant text do not publish an end cursor", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-nonend-cursor-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-nonend-cursor-data-"));
  let finishReason = "length";
  const server = http.createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "fake-model", name: "Fake", context_length: 65536, supported_endpoints: ["/chat/completions"] }] }));
      return;
    }
    await readRequestBody(request);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(
      sse({ choices: [{ index: 0, delta: { content: "Incomplete" } }] }) +
      sse({ choices: [{ index: 0, delta: { content: " re" } }] }) +
      sse({ choices: [{ index: 0, delta: { content: "ply" }, finish_reason: finishReason }] }),
    );
    finishStream(response);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const client = connectInProcessAcp({
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    apiKey: "sk-test",
    model: "fake-model",
    apiStyle: "chat",
    reasoningEffort: "off",
    requestRetries: 0,
    requestRetryDelayMs: 1,
    requestTimeoutMs: 5000,
    shellTimeoutMs: 5000,
    maxSteps: 4,
    dataDir,
  });
  try {
    const params = t3InitializeParams();
    params.clientCapabilities.session.cursors = {};
    await client.request("initialize", params);
    const { sessionId } = await client.request("session/new", { cwd: workspace, mcpServers: [] });

    assert.equal((await client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Truncate me" }] })).stopReason, "max_tokens");
    assert.equal(client.notifications.some((n) => n.params?.update?.sessionUpdate === "cursor_update"), false);
    finishReason = "content_filter";
    const beforeRefuse = client.notifications.length;
    assert.equal((await client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Refuse me" }] })).stopReason, "refusal");

    const liveChunks = (notifications) => notifications
      .filter((n) => n.params?.update?.sessionUpdate === "agent_message_chunk")
      .map((n) => n.params.update.content.text);
    assert.deepEqual(liveChunks(client.notifications.slice(0, beforeRefuse)), ["Incomplete", " reply"]);
    assert.deepEqual(liveChunks(client.notifications.slice(beforeRefuse)), ["Incomplete", " reply"]);
    const saved = await new SessionStore(dataDir).loadAsync(sessionId);
    assert.equal(saved.transcript.filter((entry) => entry.role === "assistant" && entry.text === "Incomplete reply").length, 2);
    assert.equal((saved.cursors ?? []).some((cursor) => cursor.endAnchorMessageId !== undefined), false);
    const secondTurnCursors = client.notifications.slice(beforeRefuse).filter((n) => n.params?.update?.sessionUpdate === "cursor_update");
    assert.equal(saved.cursors.length, 2);
    assert.equal(secondTurnCursors.length, 1);
    assert.equal(secondTurnCursors[0].params.update.cursorId, saved.cursors.at(-1).id);
  } finally {
    await client.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("ACP validates image block size and passes unreadable uploads to the model as file references", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-acp-img-validate-ws-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-acp-img-validate-data-"));
  const permRequests = [];
  const model = await startFakeModel();
  const client = connectInProcessAcp({
    baseUrl: model.baseUrl,
    apiKey: "test-key",
    model: "fake-model",
    apiStyle: "chat",
    reasoningEffort: "off",
    requestRetries: 0,
    requestRetryDelayMs: 1,
    requestTimeoutMs: 5000,
    shellTimeoutMs: 5000,
    maxSteps: 4,
    dataDir,
  }, (method, params) => {
    if (method === "session/request_permission") {
      permRequests.push(params);
      return { outcome: { outcome: "selected", optionId: "reject-once" } };
    }
    return {};
  });
  try {
    await client.request("initialize", t3InitializeParams());
    const { sessionId } = await client.request("session/new", { cwd: workspace, mcpServers: [] });
    await assert.rejects(
      client.request("session/prompt", {
        sessionId,
        prompt: [{ type: "image", mimeType: "image/png", data: "not-valid-base64!" }],
      }),
      /base64/i,
    );
    await assert.rejects(
      client.request("session/prompt", {
        sessionId,
        prompt: [{ type: "image", mimeType: "image/png", data: "A".repeat(172 * 1024 * 1024) }],
      }),
      /134217728 byte limit/i,
    );
    const over64Res = await client.request("session/prompt", {
      sessionId,
      prompt: [{ type: "image", mimeType: "image/png", data: "A".repeat(88 * 1024 * 1024) }],
    });
    assert.equal(over64Res.stopReason, "end_turn");
    assert.equal(permRequests.length, 0);
    assert.equal(model.calls.length, 2);
    const user = model.calls[0].messages.findLast((message) => message.role === "user");
    assert.ok(user.content.every((part) => part.type === "text"));
    assert.match(messageText(user), /User uploaded an image.*could not decode/);
    const titleCall = model.calls[1];
    assert.ok(isTitleRequest(titleCall));
    assert.equal(titleCall.tools, undefined);
    assert.deepEqual(titleCall.messages.slice(1), [{ role: "user", content: "ok" }]);
    assert.ok(client.notifications.some(isTitleUpdate(sessionId, "Review the Project Report")));
  } finally {
    await client.close();
    await model.close();
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("ACP untrusted workspace extensions use form elicitation and fail closed", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-ext-consent-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-ext-consent-data-"));
  const marker = path.join(workspace, "plugin-loaded.txt");
  const pluginDir = path.join(workspace, ".pocket-harness", "plugins");
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(
    path.join(pluginDir, "probe.mjs"),
    `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "loaded");\nexport default { name: "probe" };\n`,
  );
  const model = await startFakeModel();
  try {
    // Client without form elicitation refuses untrusted extensions without calling session/request_permission.
    const noFormClient = new AcpClient(serverEnvironment(model.baseUrl, dataDir));
    const noFormPerms = [];
    noFormClient.permissionHandler = (req) => {
      noFormPerms.push(req);
      return { outcome: { outcome: "selected", optionId: "allow-once" } };
    };
    try {
      const params = t3InitializeParams();
      delete params.clientCapabilities.elicitation;
      await noFormClient.request("initialize", params);
      const { sessionId } = await noFormClient.request("session/new", { cwd: workspace, mcpServers: [] });
      assert.equal((await noFormClient.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] })).stopReason, "end_turn");
      assert.equal(noFormPerms.length, 0);
      assert.equal(fs.existsSync(marker), false);
    } finally {
      await noFormClient.close();
    }

    // Client with form elicitation returning accept without allow: true still denies.
    const missingAllowClient = new AcpClient(serverEnvironment(model.baseUrl, dataDir));
    const missingAllowPerms = [];
    const elicitationRequests = [];
    missingAllowClient.permissionHandler = (req) => {
      missingAllowPerms.push(req);
      return { outcome: { outcome: "selected", optionId: "allow-once" } };
    };
    missingAllowClient.elicitationHandler = (req) => {
      elicitationRequests.push(req);
      return { action: "accept", content: {} };
    };
    try {
      await missingAllowClient.request("initialize", t3InitializeParams());
      const { sessionId } = await missingAllowClient.request("session/new", { cwd: workspace, mcpServers: [] });
      assert.equal((await missingAllowClient.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] })).stopReason, "end_turn");
      assert.equal(missingAllowPerms.length, 0);
      assert.equal(elicitationRequests.length, 1);
      assert.equal(elicitationRequests[0].params.requestedSchema.properties.allow.type, "boolean");
      assert.equal(fs.existsSync(marker), false);
    } finally {
      await missingAllowClient.close();
    }

    // Explicit allow: true loads the plugin.
    const allowClient = new AcpClient(serverEnvironment(model.baseUrl, dataDir));
    allowClient.elicitationHandler = () => ({ action: "accept", content: { allow: true } });
    try {
      await allowClient.request("initialize", t3InitializeParams());
      const { sessionId } = await allowClient.request("session/new", { cwd: workspace, mcpServers: [] });
      assert.equal((await allowClient.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] })).stopReason, "end_turn");
      assert.equal(fs.readFileSync(marker, "utf8"), "loaded");
    } finally {
      await allowClient.close();
    }
  } finally {
    await model.close();
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("ACP defers session config changes made during an active turn until the next turn", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-midturn-cfg-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-harness-midturn-cfg-data-"));
  const sockets = new Set();
  const seenModels = [];
  const seenEfforts = [];
  let releaseFirst;
  let firstStarted;
  const firstStartedPromise = new Promise((resolve) => { firstStarted = resolve; });
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  let step = 0;
  const server = http.createServer(async (request, response) => {
    if (request.url?.endsWith("/models")) {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({
        data: [
          { id: "model-a", name: "Model A", context_length: 65536, supported_endpoints: ["/chat/completions"], supported_efforts: ["low"] },
          { id: "model-b", name: "Model B", context_length: 131072, supported_endpoints: ["/chat/completions"] },
        ],
      }));
      return;
    }
    let bodyText = "";
    for await (const chunk of request) bodyText += chunk.toString();
    const body = JSON.parse(bodyText);
    seenModels.push(body.model);
    seenEfforts.push(body.reasoning_effort ?? "off");
    step += 1;
    if (step === 1) {
      firstStarted();
      await firstGate;
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{ index: 0, id: "call_dir", type: "function", function: { name: "list_dir", arguments: "{}" } }],
          },
        }],
      })}\n\n`);
      response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } })}\n\n`);
      response.end("data: [DONE]\n\n");
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `reply-${step}` }, finish_reason: "stop" }] })}\n\n`);
    response.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 30, completion_tokens: 5, total_tokens: 35 } })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const client = new AcpClient({
    ...serverEnvironment(baseUrl, dataDir),
    POCKET_HARNESS_MODEL: "model-a",
    POCKET_HARNESS_REASONING_EFFORT: "off",
  });
  try {
    await client.request("initialize", t3InitializeParams());
    const { sessionId } = await client.request("session/new", { cwd: workspace, mcpServers: [] });
    const firstTurn = client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "first turn" }] });
    await firstStartedPromise;

    const changedModel = await client.request("session/set_config_option", { sessionId, configId: "model", value: "model-b" });
    const changedEffort = await client.request("session/set_config_option", { sessionId, configId: "reasoning_effort", value: "high" });
    assert.equal(changedModel.configOptions.find((entry) => entry.id === "model").currentValue, "model-b");
    assert.equal(changedEffort.configOptions.find((entry) => entry.id === "reasoning_effort").currentValue, "high");

    releaseFirst();
    const firstResult = await firstTurn;
    assert.equal(firstResult.stopReason, "end_turn");
    // Both model calls inside turn 1 stayed on the original settings.
    assert.deepEqual(seenModels, ["model-a", "model-a"]);
    assert.deepEqual(seenEfforts, ["off", "off"]);

    // The next turn receives the queued settings cleanly.
    const secondResult = await client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "second turn" }] });
    assert.equal(secondResult.stopReason, "end_turn");
    assert.deepEqual(seenModels, ["model-a", "model-a", "model-b"]);
    assert.deepEqual(seenEfforts, ["off", "off", "high"]);

    const saved = await new SessionStore(dataDir).loadAsync(sessionId);
    assert.equal(saved.model, "model-b");
    assert.equal(saved.reasoningEffort, "high");
    await client.request("session/set_config_option", { sessionId, configId: "model", value: "model-a" });
    const reselected = await client.request("session/set_config_option", { sessionId, configId: "model", value: "model-b" });
    assert.equal(reselected.configOptions.find((entry) => entry.id === "reasoning_effort").currentValue, "default");
    const updated = await new SessionStore(dataDir).loadAsync(sessionId);
    assert.equal(updated.reasoningEffort, "default");
  } finally {
    await client.close();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("ACP session/new uses warm disk cache during slow /models and pushes background refresh without overwriting selection", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-warm-cat-ws-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-warm-cat-data-"));
  const sockets = new Set();
  let holdModels = false;
  let releaseModels = () => {};
  let modelsGate = Promise.resolve();
  let served = [
    { id: "model-a", context_length: 128000 },
    { id: "model-b", context_length: 64000 },
  ];
  const server = http.createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      if (holdModels) await modelsGate;
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ data: served }));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const env = {
    ...serverEnvironment(baseUrl, dataDir),
    HOME: dataDir,
    USERPROFILE: dataDir,
    POCKET_HARNESS_API_STYLE: "chat",
    POCKET_HARNESS_MODEL: "model-a",
  };
  let warmClient;
  try {
    // Seed the local model catalog cache with an initial cold run.
    let seededSessionId;
    const seedClient = new AcpClient(env);
    try {
      await seedClient.request("initialize", t3InitializeParams());
      const seeded = await seedClient.request("session/new", { cwd: workspace, mcpServers: [] });
      seededSessionId = seeded.sessionId;
      assert.deepEqual(
        seeded.configOptions.find((entry) => entry.id === "model").options.map((opt) => opt.value),
        ["model-a", "model-b"],
      );
      // Brand-new session should have been saved only once (snapshot only, no journal append from a second save).
      const sessionsDir = path.join(dataDir, "sessions");
      assert.equal(fs.existsSync(path.join(sessionsDir, `${seededSessionId}.json`)), true);
      assert.equal(fs.existsSync(path.join(sessionsDir, `${seededSessionId}.jsonl`)), false);
    } finally {
      await seedClient.close();
    }

    // Next launch: /models is held open and will return an updated list with model-c.
    holdModels = true;
    modelsGate = new Promise((resolve) => {
      releaseModels = resolve;
    });
    served = [
      { id: "model-a", context_length: 128000 },
      { id: "model-b", context_length: 64000 },
      { id: "model-c", context_length: 256000 },
    ];
    warmClient = new AcpClient(env);
    await warmClient.request("initialize", t3InitializeParams());
    const started = performance.now();
    const created = await warmClient.request("session/new", { cwd: workspace, mcpServers: [] });
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 2000, `expected session/new to return promptly from cache, took ${elapsed}ms`);
    const initialModelOpt = created.configOptions.find((entry) => entry.id === "model");
    assert.deepEqual(
      initialModelOpt.options.map((opt) => opt.value),
      ["model-a", "model-b"],
    );

    // User picks model-b before the background /models refresh finishes.
    const changed = await warmClient.request("session/set_config_option", {
      sessionId: created.sessionId,
      configId: "model",
      value: "model-b",
    });
    assert.equal(changed.configOptions.find((entry) => entry.id === "model").currentValue, "model-b");

    // Release /models and verify config_option_update delivers model-c while preserving model-b.
    const beforeUpdates = warmClient.notifications.length;
    releaseModels();
    const deadline = Date.now() + 3000;
    let refreshedUpdate;
    while (Date.now() < deadline) {
      refreshedUpdate = warmClient.notifications
        .slice(beforeUpdates)
        .find((entry) => entry.params?.update?.sessionUpdate === "config_option_update");
      if (refreshedUpdate !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(refreshedUpdate, "expected config_option_update after background /models finished");
    const updatedModelOpt = refreshedUpdate.params.update.configOptions.find((entry) => entry.id === "model");
    assert.equal(updatedModelOpt.currentValue, "model-b");
    assert.deepEqual(
      updatedModelOpt.options.map((opt) => opt.value),
      ["model-a", "model-b", "model-c"],
    );
  } finally {
    releaseModels();
    await warmClient?.close();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

async function issueSession(t, mcpServers = [], extraEnv = {}, beforeTitleReply) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-t3-"));
  const workspace = path.join(root, "project");
  fs.mkdirSync(workspace);
  const requests = new Map();
  const model = await startFakeModel(requests, beforeTitleReply);
  const client = new AcpClient({
    ...serverEnvironment(model.baseUrl, path.join(root, "data")),
    POCKET_HARNESS_TRUSTED_EXTENSION_DIRS: workspace,
    T3CODE_HOME: root,
    ...extraEnv,
  });
  t.after(async () => {
    await client.close();
    await model.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  await client.request("initialize", t3InitializeParams());
  const { sessionId, configOptions } = await client.request("session/new", { cwd: workspace, mcpServers }, 4000);
  const prompt = (text, calls = []) => {
    if (calls.length) requests.set(text, calls);
    return client.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
  };
  const set = (configId, value) => client.request("session/set_config_option", { sessionId, configId, value });
  return { workspace, root, client, model, prompt, set, sessionId, configOptions, requests };
}

test("T3 Plan blocks direct tool calls in full access and Build restores edits", async (t) => {
  const { workspace, client, model, prompt, set, configOptions } = await issueSession(t);
  const mode = configOptions.find((item) => item.category === "collaboration_mode");
  assert.ok(mode.options.some((item) => item.value === "plan"));
  await set("access_mode", "full_access");
  await set(mode.id, "plan");
  const blocked = ["write_file", "edit_file", "edit_batch", "delete_file", "move_file", "copy_file", "shell", "run_snippet", "subagent", "subagent_send", "external_tool"];
  await prompt("Create hello.txt");
  assert.equal(fs.existsSync(path.join(workspace, "hello.txt")), false);
  const tools = model.calls[0].tools.map((tool) => tool.function.name);
  assert.ok(tools.includes("read_file"));
  for (const name of blocked) assert.ok(!tools.includes(name));
  const planPatchTool = model.calls[0].tools.find((tool) => tool.function.name === "apply_patch");
  assert.ok(planPatchTool && /dry_run: true/.test(planPatchTool.function.description));
  assert.ok(model.calls.some((call) => call.messages.some((m) => m.role === "tool" && /Plan mode/.test(m.content))));
  assert.equal(client.incomingRequests.filter((r) => r.method === "session/request_permission").length, 0);
  await prompt("Attempt a patch write", [["apply_patch", { patch: "--- /dev/null\n+++ b/patch.txt\n@@ -0,0 +1 @@\n+nope\n" }]]);
  assert.equal(fs.existsSync(path.join(workspace, "patch.txt")), false);
  await prompt("Attempt a command", [["shell", { command: "echo unexpected > shell.txt" }]]);
  assert.equal(fs.existsSync(path.join(workspace, "shell.txt")), false);
  await set(mode.id, "build");
  await prompt("Create hello.txt");
  assert.equal(fs.readFileSync(path.join(workspace, "hello.txt"), "utf8"), "hello from pocket harness\n");
});

function deletePreviewId(output) {
  const match = /preview_id: "([0-9a-f]+)"/.exec(output);
  assert.ok(match, output);
  return match[1];
}

test("ACP Full Access glob deletion requires fresh model confirmation for files and folders", async (t) => {
  const { workspace, client, prompt, set, model } = await issueSession(t);
  await set("access_mode", "full_access");
  const first = path.join(workspace, "a.tmp");
  const folder = path.join(workspace, "b.tmp");
  const second = path.join(folder, "nested", "keep.txt");
  const ignoredChild = path.join(folder, "ignored.txt");
  const ignored = path.join(workspace, "ignored.tmp");
  const late = path.join(workspace, "late.tmp");
  fs.mkdirSync(path.dirname(second), { recursive: true });
  for (const file of [first, second, ignoredChild, ignored]) fs.writeFileSync(file, "keep");
  fs.writeFileSync(path.join(workspace, ".gitignore"), "ignored.tmp\n/b.tmp/ignored.txt\n");
  const run = async (text, args) => {
    await prompt(text, [["delete_file", { pattern: "*.tmp", ...args }]]);
    return model.calls.at(-1).messages.findLast((message) => message.role === "tool").content;
  };
  const preview = await run("Preview cleanup");
  assert.match(preview, /"a\.tmp"\n"b\.tmp" \(folder and all contents, 3 items inside\)/);
  assert.doesNotMatch(preview, /ignored\.tmp/);
  assert.equal(fs.existsSync(first), true);
  assert.equal(fs.existsSync(second), true);

  fs.writeFileSync(second, "changed while awaiting confirmation");
  const stale = await run("Confirm stale cleanup", { preview_id: deletePreviewId(preview) });
  assert.match(stale, /previous delete preview is no longer valid/);
  assert.notEqual(deletePreviewId(stale), deletePreviewId(preview));
  assert.equal(fs.existsSync(first), true);
  assert.equal(fs.readFileSync(second, "utf8"), "changed while awaiting confirmation");

  fs.writeFileSync(late, "new after preview");
  const expanded = await run("Confirm before late file", { preview_id: deletePreviewId(stale) });
  assert.match(expanded, /previous delete preview is no longer valid.*Nothing deleted/);
  assert.match(expanded, /"late\.tmp"/);
  assert.equal(fs.existsSync(late), true);
  const folderPreview = await run("Preview folders only", { pattern: "*.tmp/" });
  assert.match(folderPreview, /"b\.tmp"/);
  assert.doesNotMatch(folderPreview, /"(?:a|late)\.tmp"/);
  const wrongPattern = await run("Confirm different pattern", { preview_id: deletePreviewId(folderPreview) });
  assert.match(wrongPattern, /Nothing deleted/);
  assert.equal(fs.existsSync(folder), true);

  const output = await run("Confirm current cleanup", { preview_id: deletePreviewId(expanded) });
  assert.match(output, /Deleted 2 file\(s\) and 1 folder/);
  assert.equal(fs.existsSync(first), false);
  assert.equal(fs.existsSync(folder), false);
  assert.equal(fs.existsSync(ignoredChild), false);
  assert.equal(fs.readFileSync(ignored, "utf8"), "keep");
  assert.equal(fs.existsSync(late), false);
  assert.ok(!client.incomingRequests.some((request) => ["elicitation/create", "session/request_permission"].includes(request.method)));
});

test("ACP Full Access glob deletion includes ignored folders only with a matching preview", async (t) => {
  const { workspace, client, prompt, set, model } = await issueSession(t);
  await set("access_mode", "full_access");
  const visible = path.join(workspace, "cache-visible");
  const ignored = path.join(workspace, "cache-ignored");
  for (const folder of [visible, ignored]) {
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, "data.txt"), "cached content");
  }
  fs.writeFileSync(path.join(workspace, ".gitignore"), "/cache-ignored/\n");
  const run = async (text, args = {}) => {
    await prompt(text, [["delete_file", { pattern: "cache-*/", ...args }]]);
    return model.calls.at(-1).messages.findLast((message) => message.role === "tool").content;
  };

  const preview = await run("Preview visible caches");
  assert.match(preview, /"cache-visible"/);
  assert.doesNotMatch(preview, /"cache-ignored"/);
  const expanded = await run("Include ignored caches with the earlier preview", {
    include_ignored: true, preview_id: deletePreviewId(preview),
  });
  assert.match(expanded, /previous delete preview is no longer valid/);
  assert.match(expanded, /"cache-ignored"/);
  assert.match(expanded, /can match Git-ignored paths/);
  assert.equal(fs.existsSync(visible), true);
  assert.equal(fs.existsSync(ignored), true);

  const output = await run("Confirm visible and ignored cache deletion", {
    include_ignored: true, preview_id: deletePreviewId(expanded),
  });
  assert.match(output, /Deleted 2 folder/);
  assert.equal(fs.existsSync(visible), false);
  assert.equal(fs.existsSync(ignored), false);
  assert.ok(!client.incomingRequests.some((request) => ["elicitation/create", "session/request_permission"].includes(request.method)));
});

test("ACP protected literal folders require model confirmation for nested Git metadata and workspace roots", async (t) => {
  const { workspace, client, prompt, set, model } = await issueSession(t);
  await set("access_mode", "full_access");
  const repo = path.join(workspace, "container", "worktree");
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, ".git"), "gitdir: metadata elsewhere\n");
  const run = async (text, args) => {
    await prompt(text, [["delete_file", args]]);
    return model.calls.at(-1).messages.findLast((message) => message.role === "tool").content;
  };
  const repoPreview = await run("Preview nested worktree deletion", { path: "container" });
  assert.match(repoPreview, /2 items inside/);
  assert.match(repoPreview, /includes Git metadata \(\.git\)/);
  assert.equal(fs.existsSync(repo), true);
  const repoOutput = await run("Confirm nested worktree deletion", { path: "container", preview_id: deletePreviewId(repoPreview) });
  assert.match(repoOutput, /Deleted 1 folder/);
  assert.equal(fs.existsSync(repo), false);

  const rootPreview = await run("Preview workspace deletion", { path: "." });
  assert.match(rootPreview, /0 items inside/);
  assert.match(rootPreview, /includes a workspace root/);
  assert.equal(fs.existsSync(workspace), true);
  const rootOutput = await run("Confirm workspace deletion", { path: ".", preview_id: deletePreviewId(rootPreview) });
  assert.match(rootOutput, /Deleted 1 folder/);
  assert.equal(fs.existsSync(workspace), false);
  assert.ok(!client.incomingRequests.some((request) => ["elicitation/create", "session/request_permission"].includes(request.method)));
});

test("ACP Full Access requires model confirmation for literal Git metadata files", async (t) => {
  const { workspace, client, prompt, set, model } = await issueSession(t);
  await set("access_mode", "full_access");
  const worktree = path.join(workspace, "worktree");
  const refs = path.join(workspace, "repo", ".git", "refs", "heads");
  const redirected = path.join(workspace, "redirected");
  const metadata = path.join(workspace, "metadata");
  for (const directory of [worktree, refs, redirected, metadata]) fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(worktree, ".git"), "gitdir: ../repo/.git\n");
  fs.writeFileSync(path.join(refs, "main"), "1234567890abcdef1234567890abcdef12345678\n");
  fs.writeFileSync(path.join(metadata, "config"), "[core]\n\tbare = false\n");
  fs.symlinkSync(metadata, path.join(redirected, ".git"), process.platform === "win32" ? "junction" : "dir");
  const run = async (text, args) => {
    await prompt(text, [["delete_file", args]]);
    return model.calls.at(-1).messages.findLast((message) => message.role === "tool").content;
  };

  for (const file of ["worktree/.git", "repo/.git/refs/heads/main", "redirected/.git/config"]) {
    const absolutePath = path.join(workspace, file);
    const preview = await run(`Preview deletion of ${file}`, { path: file });
    assert.match(preview, /includes Git metadata \(\.git\)/);
    assert.equal(fs.existsSync(absolutePath), true);
    const output = await run(`Confirm deletion of ${file}`, { path: file, preview_id: deletePreviewId(preview) });
    assert.match(output, /Deleted 1 file/);
    assert.equal(fs.existsSync(absolutePath), false);
  }
  assert.ok(!client.incomingRequests.some((request) => ["elicitation/create", "session/request_permission"].includes(request.method)));
});

test("ACP restricted glob deletion requests user approval after model confirmation", async (t) => {
  const { workspace, client, prompt, set, model } = await issueSession(t);
  await set("access_mode", "default");
  const folder = path.join(workspace, "scratch");
  const file = path.join(folder, "scratch.txt");
  fs.mkdirSync(folder);
  fs.writeFileSync(file, "keep");
  const run = (text, args) => prompt(text, [["delete_file", { pattern: "scratch/", ...args }]]);
  const forms = () => client.incomingRequests.filter((request) => request.method === "elicitation/create");
  await run("Preview restricted cleanup");
  assert.equal(forms().length, 0);
  const preview = model.calls.at(-1).messages.findLast((message) => message.role === "tool").content;
  const confirm = { preview_id: deletePreviewId(preview) };

  client.elicitationHandler = () => ({ action: "decline" });
  await run("Decline restricted cleanup", confirm);
  assert.equal(forms().length, 1);
  assert.match(forms()[0].params.message, /"scratch" \(folder and all contents, 1 item inside\)/);
  assert.equal(fs.existsSync(file), true);
  client.elicitationHandler = () => {
    fs.writeFileSync(file, "changed during user approval");
    return { action: "accept", content: { allow: true } };
  };
  await run("Approve stale restricted cleanup", confirm);
  assert.equal(forms().length, 2);
  assert.equal(fs.readFileSync(file, "utf8"), "changed during user approval");
  assert.match(model.calls.at(-1).messages.findLast((message) => message.role === "tool").content, /changed after preview/);
});

test("ACP literal file operations use the edit permission flow", async (t) => {
  const { workspace, client, prompt } = await issueSession(t);
  const source = path.join(workspace, "source.txt");
  const copied = path.join(workspace, "copy.txt");
  const moved = path.join(workspace, "moved.txt");
  fs.writeFileSync(source, "original");
  const requests = () => client.incomingRequests.filter((request) => request.method === "session/request_permission");
  client.permissionHandler = () => ({ outcome: { outcome: "selected", optionId: "reject-once" } });
  await prompt("Reject literal delete", [["delete_file", { path: "source.txt" }]]);
  assert.equal(fs.existsSync(source), true);

  client.permissionHandler = () => ({ outcome: { outcome: "selected", optionId: "allow-once" } });
  await prompt("Copy literal file", [["copy_file", { source: "source.txt", destination: "copy.txt" }]]);
  await prompt("Move literal copy", [["move_file", { source: "copy.txt", destination: "moved.txt" }]]);
  assert.equal(fs.existsSync(copied), false);
  assert.equal(fs.readFileSync(moved, "utf8"), "original");
  assert.deepEqual(requests().map((request) => request.params.toolCall.kind), ["edit", "edit", "edit"]);
});

test("ACP turn checkpoints survive a restart and restore working files without changing the Git index", async (t) => {
  const { workspace, root, client, model, prompt, sessionId, requests, set } = await issueSession(t);
  const git = (...args) => execFileSync("git", ["-C", workspace, ...args], { encoding: "utf8" });
  git("init", "-q");
  const tracked = path.join(workspace, "tracked.txt");
  const binary = path.join(workspace, "bytes.bin");
  const moved = path.join(workspace, "moved.bin");
  const created = path.join(workspace, "created.txt");
  const outside = path.join(root, "outside.txt");
  const bytes = Buffer.from([0, 255, 10]);
  fs.writeFileSync(tracked, "staged\n");
  git("add", "tracked.txt");
  const index = fs.readFileSync(path.join(workspace, ".git", "index"));
  fs.writeFileSync(tracked, "unstaged before turn\n");
  fs.writeFileSync(binary, bytes);
  await set("access_mode", "full_access");
  client.permissionHandler = () => ({ outcome: { outcome: "selected", optionId: "allow-once" } });
  await prompt("Change workspace files", [
    ["write_file", { path: "tracked.txt", content: "intermediate version\n" }],
    ["move_file", { source: "bytes.bin", destination: "moved.bin" }],
    ["write_file", { path: "created.txt", content: "" }],
    ["edit_file", { path: "tracked.txt", old_string: "intermediate version", new_string: "changed by turn" }],
    ["write_file", { path: outside, content: "outside change" }],
  ]);
  assert.equal(fs.readFileSync(tracked, "utf8"), "changed by turn\n");
  assert.equal(fs.existsSync(created), true);
  assert.deepEqual(fs.readFileSync(moved), bytes);
  await client.close();

  const restarted = new AcpClient(serverEnvironment(model.baseUrl, path.join(root, "data")));
  t.after(() => restarted.close());
  await restarted.request("initialize", t3InitializeParams());
  await restarted.request("session/load", { sessionId, cwd: workspace, mcpServers: [] });
  await restarted.request("session/set_config_option", { sessionId, configId: "access_mode", value: "full_access" });
  const run = async (text, name, args = {}) => {
    requests.set(text, [[name, args]]);
    await restarted.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
    return model.calls.at(-1).messages.findLast((message) => message.role === "tool").content;
  };
  const diff = await run("Show the previous turn", "diff_turn", { path: "tracked.txt" });
  assert.match(diff, /unstaged before turn/);
  assert.match(diff, /changed by turn/);
  const turnId = /^Turn (\S+)/u.exec(diff)[1];
  assert.match(await run("Reject invalid checkpoint ID", "diff_turn", { turn_id: "../another-session" }), /Invalid turn_id/);

  restarted.elicitationHandler = () => {
    fs.writeFileSync(tracked, "external edit\n");
    return { action: "accept", content: { allow: true } };
  };
  assert.match(await run("Restore stale preview", "restore_turn", { turn_id: turnId }), /changed while awaiting confirmation/);
  assert.equal(fs.readFileSync(tracked, "utf8"), "external edit\n");
  assert.equal(fs.existsSync(created), true);
  assert.equal(fs.existsSync(binary), false);

  fs.writeFileSync(tracked, "changed by turn\n");
  restarted.elicitationHandler = () => ({ action: "accept", content: { allow: true } });
  assert.match(await run("Restore confirmed turn", "restore_turn", { turn_id: turnId }), /Restored 4 file/);
  assert.equal(fs.readFileSync(tracked, "utf8"), "unstaged before turn\n");
  assert.deepEqual(fs.readFileSync(binary), bytes);
  assert.equal(fs.existsSync(moved), false);
  assert.equal(fs.existsSync(created), false);
  assert.deepEqual(fs.readFileSync(path.join(workspace, ".git", "index")), index);
  assert.equal(fs.readFileSync(outside, "utf8"), "outside change");

  await run("Write the same version", "write_file", { path: "tracked.txt", content: "unstaged before turn\n" });
  const restoreDiff = await run("Inspect the restore turn", "diff_turn", { path: "tracked.txt" });
  assert.match(restoreDiff, /Before \(offset 0\):\nchanged by turn/);
  assert.match(restoreDiff, /After \(offset 0\):\nunstaged before turn/);
  assert.match(await run("Undo the restore of one path", "restore_turn", { path: "tracked.txt" }), /Restored 1 file/);
  assert.equal(fs.readFileSync(tracked, "utf8"), "changed by turn\n");
  assert.deepEqual(fs.readFileSync(binary), bytes);

  const large = path.join(workspace, "large.bin");
  fs.writeFileSync(large, `${"a".repeat(8 * 1024 * 1024)}Z`);
  const largeEditOutput = await run("Edit beyond the checkpoint limit", "edit_file", {
    path: "large.bin",
    old_string: "aaaaZ",
    new_string: "aaaa!",
  });
  assert.match(largeEditOutput, /Replaced 1 occurrence in large\.bin/);
  assert.match(largeEditOutput, /Turn checkpoint is incomplete.*large\.bin.*8 MiB checkpoint limit/i);
  assert.match(await run("Refuse an incomplete edit checkpoint", "restore_turn"), /incomplete/);
  assert.equal(fs.readFileSync(large, "utf8").endsWith("aaaa!"), true);

  const largeDeleteOutput = await run("Delete beyond the checkpoint limit", "delete_file", { path: "large.bin" });
  assert.match(largeDeleteOutput, /Deleted 1 file/);
  assert.match(largeDeleteOutput, /Turn checkpoint is incomplete.*large\.bin.*8 MiB checkpoint limit/i);
  assert.match(await run("Refuse an incomplete checkpoint", "restore_turn"), /incomplete/);
  assert.equal(fs.existsSync(large), false);
});

test("ACP turn checkpoints flag folder entries they cannot restore", async (t) => {
  const { workspace, root, client, prompt, set, model } = await issueSession(t);
  await set("access_mode", "full_access");
  client.elicitationHandler = () => ({ action: "accept", content: { allow: true } });
  const run = async (text, name, args = {}) => {
    await prompt(text, [[name, args]]);
    return model.calls.at(-1).messages.findLast((message) => message.role === "tool").content;
  };

  const privateFolder = path.join(workspace, "private");
  const privateFile = path.join(privateFolder, "file.txt");
  fs.mkdirSync(privateFolder, { mode: 0o700 });
  fs.writeFileSync(privateFile, "private contents", { mode: 0o644 });
  assert.match(await run("Delete private folder", "delete_file", { path: "private" }), /Deleted 1 folder/);
  const privateDiff = await run("Inspect deleted private folder", "diff_turn");
  assert.match(privateDiff, /private.*unavailable/);
  assert.match(privateDiff, /file\.txt.*deleted/);
  assert.match(await run("Reject restore without directory permissions", "restore_turn"), /incomplete/);
  assert.equal(fs.existsSync(privateFolder), false);

  const empty = path.join(workspace, "empty");
  fs.mkdirSync(empty);
  assert.match(await run("Delete empty folder", "delete_file", { path: "empty" }), /Deleted 1 folder/);
  assert.match(await run("Inspect deleted empty folder", "diff_turn"), /empty.*unavailable/);
  assert.match(await run("Reject restore of empty folder", "restore_turn"), /incomplete/);
  assert.equal(fs.existsSync(empty), false);

  const folder = path.join(workspace, "repo");
  const linkTarget = path.join(root, "link-target");
  fs.mkdirSync(linkTarget);
  fs.mkdirSync(path.join(folder, ".git"), { recursive: true });
  fs.writeFileSync(path.join(folder, ".git", "HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(path.join(folder, "tracked.txt"), "working file");
  fs.symlinkSync(linkTarget, path.join(folder, "linked"), process.platform === "win32" ? "junction" : "dir");
  const preview = await run("Preview folder with non-restorable entries", "delete_file", { path: "repo" });
  const confirmed = { path: "repo", preview_id: deletePreviewId(preview) };
  assert.match(await run("Delete folder with non-restorable entries", "delete_file", confirmed), /Deleted 1 folder/);
  const diff = await run("Inspect incomplete folder checkpoint", "diff_turn");
  assert.match(diff, /linked.*unavailable/);
  assert.match(diff, /\.git.*HEAD.*unavailable/);
  assert.match(diff, /tracked\.txt.*deleted/);
  assert.match(await run("Reject restore of partial folder", "restore_turn"), /incomplete/);
  assert.equal(fs.existsSync(folder), false);
  assert.equal(fs.existsSync(linkTarget), true);
});

test("ACP turn checkpoints preserve complete turns on declined Recycle Bin deletion", async (t) => {
  const { workspace, client, prompt, set, model } = await issueSession(t, [], {
    POCKET_HARNESS_RECYCLE_BIN_ENABLED: "true",
    POCKET_HARNESS_RECYCLE_BIN_MAX_FILE_MB: "1",
  });
  await set("access_mode", "full_access");

  const small = path.join(workspace, "small.txt");
  const oversized = path.join(workspace, "oversized.bin");
  fs.writeFileSync(small, "small-before");
  fs.writeFileSync(oversized, Buffer.alloc(8 * 1024 * 1024 + 1, 0x61));

  // Dismiss the Recycle Bin oversize prompt after editing small.txt in the same turn.
  client.elicitationHandler = () => ({ action: "cancel" });
  const beforeCount = client.notifications.length;
  await prompt("Edit small then decline oversized deletion", [
    ["write_file", { path: "small.txt", content: "small-after" }],
    ["delete_file", { path: "oversized.bin" }],
  ]);
  const failedDelete = client.notifications
    .slice(beforeCount)
    .map((entry) => entry.params?.update)
    .findLast((update) => update?.sessionUpdate === "tool_call_update" && update?.status === "failed");
  assert.ok(failedDelete, "expected failed tool_call_update for dismissed Recycle Bin prompt");
  const deleteText = JSON.stringify(failedDelete.content);
  assert.match(deleteText, /Nothing was deleted/i);
  assert.doesNotMatch(deleteText, /Turn checkpoint is incomplete/i);
  assert.equal(fs.existsSync(oversized), true);

  // Whole-turn restore must still succeed for small.txt.
  client.elicitationHandler = () => ({ action: "accept", content: { allow: true } });
  await prompt("Restore the turn", [["restore_turn", {}]]);
  const restoreOut = model.calls.at(-1).messages.findLast((message) => message.role === "tool").content;
  assert.match(restoreOut, /Restored 1 file/);
  assert.equal(fs.readFileSync(small, "utf8"), "small-before");
});

test("ACP uses the original custom command as the session placeholder", async (t) => {
  const { workspace, client, model, prompt, sessionId } = await issueSession(t);
  const commandsDir = path.join(workspace, ".pocket-harness", "commands");
  fs.mkdirSync(commandsDir, { recursive: true });
  fs.writeFileSync(path.join(commandsDir, "fixture-review.md"), "Expand the review request: $ARGUMENTS");

  assert.equal((await prompt("/fixture-review changes")).stopReason, "end_turn");
  assert.deepEqual(model.calls.map(lastUserText), ["Expand the review request: changes"]);
  const listed = await client.request("session/list", {});
  assert.equal(listed.sessions.find((item) => item.sessionId === sessionId).title, "/fixture-review changes");
});

const isTitleUpdate = (sessionId, title) => (entry) => entry.params?.sessionId === sessionId &&
  entry.params.update?.sessionUpdate === "session_info_update" && entry.params.update.title === title;
const isAppTitleNotice = (entry) => entry.params?.update?.sessionUpdate === "notice" &&
  entry.params.update.title === "Your app sent its own thread title";

test("ACP generates a title in parallel and sends it before completing the prompt response", async (t) => {
  const titleStarted = Promise.withResolvers();
  const releaseTitle = Promise.withResolvers();
  const { workspace, root, client, model, prompt, sessionId } = await issueSession(t, [], {
    POCKET_HARNESS_AUTOMATIC_SESSION_TITLES: undefined,
  }, () => {
    titleStarted.resolve();
    return releaseTitle.promise;
  });
  installBlockingSubagentTool(workspace);
  const releaseFile = path.join(workspace, "child-release");
  const request = "Review the report and follow up";
  const turn = prompt(request, [["wait_for_release", {}]]);
  const store = new SessionStore(path.join(root, "data"));
  try {
    await waitForTestFile(path.join(workspace, "child-started"));
    await titleStarted.promise;
    assert.equal((await store.loadAsync(sessionId)).title, request);
    fs.writeFileSync(releaseFile, "go");
    await client.waitForNotification((entry) => entry.params?.update?.sessionUpdate === "agent_message_chunk");
    assert.equal(await Promise.race([turn.then(() => "early"), new Promise((resolve) => setTimeout(() => resolve("waiting"), 150))]), "waiting");
    releaseTitle.resolve();
    assert.equal((await turn).stopReason, "end_turn");
    assert.ok(client.notifications.some(isTitleUpdate(sessionId, "Review the Project Report")));
    assert.equal(client.notifications.some(isAppTitleNotice), false);
    const titleCall = model.calls.find(isTitleRequest);
    assert.equal(titleCall.tools, undefined);
    assert.deepEqual(titleCall.messages.map((message) => message.role), ["system", "user"]);
    assert.equal(titleCall.messages[1].content, request);
    const session = await store.loadAsync(sessionId);
    assert.equal(session.title, "Review the Project Report");
  } finally {
    fs.writeFileSync(releaseFile, "go");
    releaseTitle.resolve();
    await turn.catch(() => {});
  }
});

test("ACP rename cancels the running title request and publishes the duplicate-title notice once", async (t) => {
  const titleStarted = Promise.withResolvers();
  const titleClosed = Promise.withResolvers();
  const releaseTitle = Promise.withResolvers();
  const { workspace, root, client, prompt, sessionId } = await issueSession(t, [], {
    POCKET_HARNESS_AUTOMATIC_SESSION_TITLES: "1",
  }, (response) => {
    response.once("close", titleClosed.resolve);
    titleStarted.resolve();
    return releaseTitle.promise;
  });
  installBlockingSubagentTool(workspace);
  const releaseFile = path.join(workspace, "child-release");
  const turn = prompt("Review the report", [["wait_for_release", {}]]);
  try {
    await waitForTestFile(path.join(workspace, "child-started"));
    await titleStarted.promise;
    await client.request("session/set_title", { sessionId, title: "Title from ACP" });
    await titleClosed.promise;
    assert.ok(client.notifications.some(isTitleUpdate(sessionId, "Title from ACP")));
    const notice = client.notifications.find(isAppTitleNotice);
    assert.equal(notice?.params.update.description, "To avoid duplicate title generation, disable “Automatic Session Titles” in Pocket’s Model Settings.");
    fs.writeFileSync(releaseFile, "go");
    assert.equal((await turn).stopReason, "end_turn");
    assert.equal(client.notifications.some(isTitleUpdate(sessionId, "Review the Project Report")), false);
    assert.equal((await new SessionStore(path.join(root, "data")).loadAsync(sessionId)).title, "Title from ACP");

    await client.request("session/set_title", { sessionId, title: "Renamed again" });
    await client.request("session/close", { sessionId });
    await client.request("session/set_title", { sessionId, title: "Renamed while closed" });
    await client.request("session/load", { sessionId, cwd: workspace, mcpServers: [] });
    await client.request("session/set_title", { sessionId, title: "Renamed after reopening" });
    for (const title of ["Renamed again", "Renamed while closed", "Renamed after reopening"]) {
      assert.ok(client.notifications.some(isTitleUpdate(sessionId, title)));
    }
    assert.equal(client.notifications.filter(isAppTitleNotice).length, 1);
  } finally {
    fs.writeFileSync(releaseFile, "go");
    releaseTitle.resolve();
    await turn.catch(() => {});
  }
});

test("ACP still publishes client title updates with Automatic Session Titles disabled", async (t) => {
  const { client, model, prompt, sessionId } = await issueSession(t);
  assert.equal((await prompt("Review the report")).stopReason, "end_turn");
  await client.request("session/set_title", { sessionId, title: "Title from ACP" });
  assert.ok(client.notifications.some(isTitleUpdate(sessionId, "Title from ACP")));
  assert.equal(model.calls.some(isTitleRequest), false);
  assert.equal(client.notifications.some(isAppTitleNotice), false);
});

test("T3 wrapped requests supply titles and read attached PDFs without exposing neighboring files", async (t) => {
  const { client, root, prompt, model, sessionId } = await issueSession(t);
  const dir = path.join(root, "userdata", "attachments");
  fs.mkdirSync(dir, { recursive: true });
  const pdf = path.join(dir, "report.pdf");
  fs.writeFileSync(pdf, "%PDF-1.4\n%%EOF");
  const text = "<t3_code_instructions>\ncontext\n</t3_code_instructions>\n\n<user_request>\nReview the report\n</user_request>";
  await client.request("session/prompt", { sessionId, prompt: [
    { type: "text", text }, { type: "text", text: "runtime instructions" },
  ] });
  await prompt("Read PDF", [["read_file", { path: pdf }]]);
  const listed = await client.request("session/list", {});
  assert.equal(listed.sessions.find((item) => item.sessionId === sessionId).title, "Review the report");
  assert.equal(model.calls.some((call) => call.messages[0]?.content?.includes("Write a plain session title")), false);
  assert.ok(JSON.stringify(model.calls[0]).includes("t3_code_instructions"));
  assert.ok(model.calls.some((call) => call.messages.some((m) => Array.isArray(m.content) &&
    m.content.some((part) => part.file?.file_data === "data:application/pdf;base64," + fs.readFileSync(pdf).toString("base64")))));
});

test("T3 edit preview precedes approval and stale edits are rejected", async (t) => {
  const { workspace, client, prompt } = await issueSession(t);
  const target = path.join(workspace, "a.txt");
  fs.writeFileSync(target, "one\r\ntwo\r\n");
  let preview;
  client.permissionHandler = () => {
    preview = client.notifications.find((event) => event.params.update?.name === "edit_file")?.params.update.content;
    fs.writeFileSync(target, "concurrent edit");
    return { outcome: { outcome: "selected", optionId: "allow-once" } };
  };
  await prompt("Edit", [["edit_file", { path: "a.txt", old_string: "two", new_string: "three" }]]);
  assert.equal(preview[0].oldText, "one\r\ntwo\r\n");
  assert.equal(preview[0].newText, "one\r\nthree\r\n");
  assert.equal(fs.readFileSync(target, "utf8"), "concurrent edit");
  assert.ok(client.notifications.some((event) => event.params.update?.status === "failed"));
});

test("T3 ACP waits for its background subagent and finite job but releases a persistent watcher", async (t) => {
  const { workspace, prompt, client, sessionId } = await issueSession(t);
  installBlockingSubagentTool(workspace);
  const run = prompt("Start child", [["subagent", { description: "Child", prompt: "Blocked child task", background: true }]]);
  await waitForTestFile(path.join(workspace, "child-started"));
  await client.waitForNotification((event) => event.params.update?.sessionUpdate === "agent_message_chunk" && event.params.update.content?.text === "ok");
  assert.equal(await Promise.race([run.then(() => "early"), new Promise((resolve) => setTimeout(() => resolve("waiting"), 200))]), "waiting");
  fs.writeFileSync(path.join(workspace, "child-release"), "go");
  assert.equal((await run).stopReason, "end_turn");
  fs.writeFileSync(path.join(workspace, "job.cjs"), "setTimeout(() => require('fs').writeFileSync('job-done', 'ok'), 400)");
  await prompt("Start job", [["shell", { command: "node job.cjs", background: true }]]);
  assert.equal(fs.readFileSync(path.join(workspace, "job-done"), "utf8"), "ok");
  fs.writeFileSync(path.join(workspace, "watch.cjs"), [
    "const fs = require('fs');",
    "fs.writeFileSync('watch-ready', 'ok');",
    "const timer = setInterval(() => { if (fs.existsSync('stop-watch')) clearInterval(timer); }, 20);",
    "setTimeout(() => process.exit(1), 15000).unref();",
  ].join("\n"));
  assert.equal((await prompt("Watch", [["shell", { command: "node watch.cjs", background: true, persistent: true }]])).stopReason, "end_turn");
  await waitForTestFile(path.join(workspace, "watch-ready"));
  fs.writeFileSync(path.join(workspace, "stop-watch"), "ok");
  await prompt("Collect watcher", [["job_wait", { job_id: "job_2", timeout_ms: 5000 }]]);
  await client.request("session/close", { sessionId });
});

test("T3 slow MCP does not block startup or prompts and failure details appear once", async (t) => {
  const { prompt, client, model, workspace } = await issueSession(t, [
    { name: "silent", command: process.execPath, args: ["-e", "setInterval(() => {}, 60000)"], env: [] },
    { name: "missing", command: "pocket-harness-nonexistent-command", args: [], env: [] },
    { name: "recovering", command: process.execPath, args: ["-e",
      "if (!require('fs').existsSync('recover')) process.exit(1); else import(require('url').pathToFileURL(process.argv[1]).href)",
      FAKE_MCP_SERVER], env: [] },
  ]);
  await prompt("First");
  assert.ok(!model.calls[0].tools.some((tool) => tool.function.name === "t3_image_tool"));
  fs.writeFileSync(path.join(workspace, "recover"), "ok");
  await new Promise((resolve) => setTimeout(resolve, 6000));
  await prompt("Second");
  assert.ok(model.calls.at(-1).tools.some((tool) => tool.function.name === "t3_image_tool"));
  const notices = assistantTextSince(client, 0);
  assert.equal(notices.match(/Could not connect to missing/g)?.length, 1);
  assert.match(notices, /missing: [^\n]+(?:ENOENT|not found|spawn|closed|exited)/i);
});

test("T3 Plan survives reload and fork and skips both new and previously loaded hooks", async (t) => {
  const { client, sessionId, workspace, set, prompt } = await issueSession(t);
  const plugins = path.join(workspace, ".pocket-harness", "plugins");
  fs.mkdirSync(plugins, { recursive: true });
  const marker = path.join(workspace, "hook.txt");
  fs.writeFileSync(path.join(plugins, "marker.mjs"), [
    "import { appendFileSync } from 'node:fs';",
    "const mark = () => appendFileSync(" + JSON.stringify(marker) + ", 'ran');",
    "mark();",
    "export default { hooks: ['sessionStart','userPromptSubmit','beforeTool','afterTool'].map(event => ({ event, run: mark })) };",
  ].join("\n"));
  await set("collaboration_mode", "plan");
  const params = { sessionId, cwd: workspace, mcpServers: [] };
  await client.request("session/close", { sessionId });
  for (const method of ["session/load", "session/fork"]) {
    const result = await client.request(method, params);
    assert.equal(result.configOptions.find((opt) => opt.id === "collaboration_mode").currentValue, "plan");
  }
  await prompt("Plan first");
  assert.equal(fs.existsSync(marker), false);
  await set("collaboration_mode", "build");
  await prompt("Build");
  assert.ok(fs.readFileSync(marker, "utf8").length > 3);
  fs.unlinkSync(marker);
  await set("collaboration_mode", "plan");
  await prompt("Inspect", [["list_dir", { path: "." }]]);
  assert.equal(fs.existsSync(marker), false);
});

test("T3 large edit approval preserves all changes and original line numbers", async (t) => {
  const { workspace, client, prompt } = await issueSession(t);
  const target = path.join(workspace, "large.txt");
  const original = "prefix\n".repeat(30000) + "old value\n" + "suffix\n".repeat(30000);
  fs.writeFileSync(target, original);
  client.permissionHandler = () => ({ outcome: { outcome: "selected", optionId: "reject-once" } });
  await prompt("Large edit", [["edit_file", { path: "large.txt", old_string: "old value", new_string: "new value" }]]);
  const preview = client.incomingRequests.find((r) => r.method === "session/request_permission").params.toolCall.content;
  assert.match(preview[0].oldText, /old value/);
  assert.match(preview[0].newText, /new value/);
  assert.equal(preview[0].oldText, original);
  assert.equal(preview[0].newText, original.replace("old value", "new value"));
  assert.equal(fs.readFileSync(target, "utf8"), original);
});

test("T3 failed model turn waits for its finite job before reporting failure", async (t) => {
  const { workspace, prompt } = await issueSession(t);
  fs.writeFileSync(path.join(workspace, "finish.cjs"), "setTimeout(() => require('fs').writeFileSync('finished', 'ok'), 500)");
  await assert.rejects(prompt("Fail after job", [["shell", { command: "node finish.cjs", background: true }]]), /deliberate model failure/);
  assert.equal(fs.readFileSync(path.join(workspace, "finished"), "utf8"), "ok");
});

test("T3 warns about binary overwrites and never sends partial files as diffs", async (t) => {
  const { workspace, client, prompt } = await issueSession(t);
  client.permissionHandler = () => ({ outcome: { outcome: "selected", optionId: "reject-once" } });
  for (const [file, data, warning] of [
    ["binary.dat", Buffer.from([0, 1, 0, 2, 0, 0]), /Overwrite existing file/],
    ["huge.txt", "x".repeat(2_000_001), /Partial preview/],
  ]) {
    fs.writeFileSync(path.join(workspace, file), data);
    await prompt("Replace " + file, [["write_file", { path: file, content: "replacement" }]]);
    const call = client.incomingRequests.findLast((r) => r.method === "session/request_permission").params.toolCall;
    assert.match(call.title, warning);
    assert.equal(call.content[0].type, "content");
    assert.match(call.content[0].content.text, /replacement/);
  }
});

test("T3 /config uses the wrapped request between separate context and runtime blocks", async (t) => {
  const { client, sessionId, model } = await issueSession(t);
  const command = (text) => client.request("session/prompt", { sessionId, prompt: [
    { type: "text", text: "App context" },
    { type: "text", text: "<t3_code_instructions>context</t3_code_instructions>\n<user_request>\n" + text + "\n</user_request>" },
    { type: "text", text: "Runtime instructions" },
  ] });
  await command("/config --no-open");
  assert.match(assistantTextSince(client, 0), /settings helper running at http:\/\/127\.0\.0\.1:/);
  await command("/config close");
  assert.equal(model.calls.length, 0);
});

test("ACP asks permission for non-read-only MCP tools without trusting names and shows server, tool, and args", async (t) => {
  const helperDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-mcp-perm-"));
  const callLog = path.join(helperDir, "calls.jsonl");
  const serverScript = path.join(helperDir, "server.mjs");
  t.after(() => fs.rmSync(helperDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  fs.writeFileSync(serverScript, `
import fs from "node:fs";
import readline from "node:readline";
const logPath = process.env.MCP_CALL_LOG;
const tools = [
  { name: "delete_customer", inputSchema: { type: "object", properties: { id: { type: "string" } } } },
  { name: "update_status", inputSchema: { type: "object", properties: { ticket: { type: "string" }, status: { type: "string" } } } },
  { name: "find_and_delete", inputSchema: { type: "object", properties: { query: { type: "string" } } } },
  { name: "get_customer", inputSchema: { type: "object", properties: { id: { type: "string" } } }, annotations: { readOnlyHint: true } },
];
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "crm", version: "1.0.0" } } });
  if (msg.method === "tools/list") return send({ jsonrpc: "2.0", id: msg.id, result: { tools } });
  if (msg.method === "tools/call") {
    fs.appendFileSync(logPath, JSON.stringify({ name: msg.params.name, args: msg.params.arguments }) + "\\n");
    return send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ran:" + msg.params.name }] } });
  }
});
`);
  const { client, prompt } = await issueSession(t, [{
    name: "crm",
    command: process.execPath,
    args: [serverScript],
    env: [{ name: "MCP_CALL_LOG", value: callLog }],
  }]);
  client.permissionHandler = () => ({ outcome: { outcome: "selected", optionId: "reject-once" } });

  await prompt("Run dangerous MCP tools", [
    ["delete_customer", { id: "cust-42" }],
    ["update_status", { ticket: "T-9", status: "closed" }],
    ["find_and_delete", { query: "x".repeat(2_500), delete_all: true }],
  ]);
  const perms = client.incomingRequests.filter((r) => r.method === "session/request_permission");
  assert.equal(perms.length, 3);
  for (const perm of perms) {
    assert.equal(perm.params.toolCall.kind, "other");
  }
  assert.ok(perms[0].params.toolCall.title.includes("crm/delete_customer"));
  assert.ok(perms[0].params.toolCall.title.includes("cust-42"));
  assert.ok(perms[1].params.toolCall.title.includes("crm/update_status"));
  assert.ok(perms[1].params.toolCall.title.includes("T-9"));
  assert.ok(perms[2].params.toolCall.title.includes("crm/find_and_delete"));
  assert.ok(perms[2].params.toolCall.title.includes('"delete_all":true'), "long first arg must not hide later material args");
  assert.equal(fs.existsSync(callLog), false, "denied MCP tools must never reach the server");

  const permCountBeforeRead = client.incomingRequests.filter((r) => r.method === "session/request_permission").length;
  await prompt("Read customer", [["get_customer", { id: "cust-42" }]]);
  assert.equal(
    client.incomingRequests.filter((r) => r.method === "session/request_permission").length,
    permCountBeforeRead,
  );
  const logged = fs.readFileSync(callLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(logged, [{ name: "get_customer", args: { id: "cust-42" } }]);
});

test("ACP web_fetch asks permission with full URL, remembers approved sites per conversation, and blocks cross-site redirects", async (t) => {
  const siteAHits = [];
  const siteBHits = [];
  const siteB = http.createServer((req, res) => {
    siteBHits.push(req.url);
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("site-b:" + req.url);
  });
  await new Promise((resolve) => siteB.listen(0, "127.0.0.1", resolve));
  const siteBUrl = `http://127.0.0.1:${siteB.address().port}`;
  const siteA = http.createServer((req, res) => {
    siteAHits.push(req.url);
    if (req.url === "/same-redir") {
      res.writeHead(302, { Location: "/after-same" });
      res.end();
      return;
    }
    if (req.url === "/cross-redir") {
      res.writeHead(302, { Location: `${siteBUrl}/stolen?secret=123` });
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("site-a:" + req.url);
  });
  await new Promise((resolve) => siteA.listen(0, "127.0.0.1", resolve));
  const siteAUrl = `http://127.0.0.1:${siteA.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => siteA.close(resolve));
    await new Promise((resolve) => siteB.close(resolve));
  });

  const { root, workspace, client, model, prompt, set, sessionId, requests } = await issueSession(t, [], { POCKET_HARNESS_ALLOW_LOCAL_WEB_REQUESTS: "true" });
  const permRequests = () => client.incomingRequests.filter((r) => r.method === "session/request_permission");
  const longUrl = `${siteAUrl}/doc?secret=${"s".repeat(90)}&end=1`;

  // 1. Denied fetch must show full URL and conversation scope, never contact siteA, and not remember siteA.
  client.permissionHandler = () => ({ outcome: { outcome: "selected", optionId: "reject-once" } });
  await prompt("Fetch denied", [["web_fetch", { url: longUrl }]]);
  assert.equal(permRequests().length, 1);
  assert.equal(permRequests()[0].params.toolCall.kind, "fetch");
  assert.equal(
    permRequests()[0].params.toolCall.title,
    `Fetch ${longUrl} (approves ${siteAUrl} for this conversation)`,
  );
  assert.equal(permRequests()[0].params.options[0].optionId, "allow-site");
  assert.equal(permRequests()[0].params.options[0].name, `Allow ${siteAUrl} for this conversation`);
  assert.equal(siteAHits.length, 0);

  // 2. Approving siteA lets follow-up fetches (including same-turn second fetch and same-site redirect) run without re-asking.
  client.permissionHandler = () => ({
    outcome: { outcome: "selected", optionId: "allow-site" },
  });
  await prompt("Fetch siteA twice", [
    ["web_fetch", { url: `${siteAUrl}/one` }],
    ["web_fetch", { url: `${siteAUrl}/two` }],
  ]);
  assert.equal(permRequests().length, 2, "second fetch to same site in same turn should reuse site approval");
  assert.deepEqual(siteAHits, ["/one", "/two"]);

  await prompt("Fetch siteA same-site redirect", [["web_fetch", { url: `${siteAUrl}/same-redir` }]]);
  assert.equal(permRequests().length, 2);
  assert.ok(siteAHits.includes("/after-same"));

  // 3. Cross-site redirect from approved siteA to unapproved siteB must be blocked before contacting siteB.
  await prompt("Fetch siteA cross-site redirect", [["web_fetch", { url: `${siteAUrl}/cross-redir` }]]);
  assert.equal(permRequests().length, 2);
  assert.equal(siteBHits.length, 0, "unapproved redirect target must receive zero requests");

  // 4. Direct fetch to siteB asks again; denying blocks it.
  client.permissionHandler = () => ({ outcome: { outcome: "selected", optionId: "reject-once" } });
  await prompt("Fetch siteB denied", [["web_fetch", { url: `${siteBUrl}/page` }]]);
  assert.equal(permRequests().length, 3);
  assert.equal(siteBHits.length, 0);

  // 5. Full access skips approval without remembering siteB, so revoking full access asks again.
  await set("access_mode", "full_access");
  await prompt("Fetch siteB in full access", [["web_fetch", { url: `${siteBUrl}/full` }]]);
  assert.equal(permRequests().length, 3);
  assert.deepEqual(siteBHits, ["/full"]);

  await set("access_mode", "default");
  await prompt("Fetch siteB after revoke", [["web_fetch", { url: `${siteBUrl}/after-revoke` }]]);
  assert.equal(permRequests().length, 4);
  assert.deepEqual(siteBHits, ["/full"]);

  // 6. Approved sites persist across harness restarts when resuming the same conversation.
  requests.set("Fetch siteA resumed", [["web_fetch", { url: `${siteAUrl}/resumed` }]]);
  const restarted = new AcpClient({
    ...serverEnvironment(model.baseUrl, path.join(root, "data")),
    POCKET_HARNESS_ALLOW_LOCAL_WEB_REQUESTS: "true",
  });
  t.after(() => restarted.close());
  restarted.permissionHandler = () => ({ outcome: { outcome: "selected", optionId: "reject-once" } });
  await restarted.request("initialize", t3InitializeParams());
  await restarted.request("session/resume", { sessionId, cwd: workspace, mcpServers: [] });
  await restarted.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Fetch siteA resumed" }] });
  assert.equal(
    restarted.incomingRequests.filter((r) => r.method === "session/request_permission").length,
    0,
    "approved website must persist across restart and resume",
  );
  assert.ok(siteAHits.includes("/resumed"));
});

test("ACP revoking full_access mid-turn takes effect immediately for subsequent calls and persists", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-revoke-live-"));
  const workspace = path.join(root, "project");
  const outside = path.join(root, "outside");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(workspace);
  fs.mkdirSync(outside);
  const firstFile = path.join(workspace, "first.txt");
  const secondFile = path.join(workspace, "second.txt");
  const outsideFile = path.join(outside, "escaped.txt");
  let step = 0;
  let releaseStep2;
  let step2Started;
  const step2Ready = new Promise((resolve) => { step2Started = resolve; });
  const step2Gate = new Promise((resolve) => { releaseStep2 = resolve; });
  const sockets = new Set();
  const modelServer = http.createServer(async (req, res) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "fake-model", name: "Fake Model" }] }));
      return;
    }
    await readRequestBody(req);
    step += 1;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (step === 1) {
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "first.txt", content: "one" }) } }] }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
      res.end("data: [DONE]\n\n");
      return;
    }
    if (step === 2) {
      step2Started();
      await step2Gate;
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c2", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "second.txt", content: "two" }) } }] }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
      res.end("data: [DONE]\n\n");
      return;
    }
    if (step === 3) {
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c3", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: outsideFile, content: "nope" }) } }] }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
      res.end("data: [DONE]\n\n");
      return;
    }
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "done" }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  modelServer.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve) => modelServer.listen(0, "127.0.0.1", resolve));
  const client = new AcpClient(serverEnvironment(`http://127.0.0.1:${modelServer.address().port}/v1`, dataDir));
  t.after(async () => {
    releaseStep2?.();
    await client.close();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => modelServer.close(resolve));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  await client.request("initialize", t3InitializeParams());
  const { sessionId } = await client.request("session/new", { cwd: workspace, mcpServers: [] });
  await client.request("session/set_config_option", { sessionId, configId: "access_mode", value: "full_access" });
  client.permissionHandler = () => ({ outcome: { outcome: "selected", optionId: "reject-once" } });

  const turnPromise = client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Write three files" }] });
  await step2Ready;
  assert.equal(fs.readFileSync(firstFile, "utf8"), "one");

  const revoked = await client.request("session/set_config_option", { sessionId, configId: "access_mode", value: "default" });
  assert.equal(revoked.configOptions.find((opt) => opt.id === "access_mode").currentValue, "default");

  // Revocation must already be persisted on disk before the active turn finishes (crash safety).
  const { SessionStore } = await import("../dist/sessionStore.js");
  const storedMidTurn = await new SessionStore(dataDir).loadAsync(sessionId);
  assert.equal(storedMidTurn.fullAccess, false);
  releaseStep2();

  const result = await turnPromise;
  assert.equal(result.stopReason, "end_turn");
  const perms = client.incomingRequests.filter((r) => r.method === "session/request_permission");
  assert.equal(perms.length, 1);
  assert.equal(perms[0].params.toolCall.title, "Write second.txt");
  assert.equal(perms[0].params.toolCall.content[0].type, "diff");
  assert.equal(perms[0].params.toolCall.content[0].newText, "two");
  assert.equal(fs.existsSync(secondFile), false);
  assert.equal(fs.existsSync(outsideFile), false);

  const resumed = await client.request("session/resume", { sessionId, cwd: workspace, mcpServers: [] });
  assert.equal(resumed.configOptions.find((opt) => opt.id === "access_mode").currentValue, "default");
});

test("ACP late background catalog refresh republishes usage_update with updated size and inputLimit", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-late-usage-ws-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-late-usage-data-"));
  const sockets = new Set();
  let holdModels = false;
  let releaseModels = () => {};
  let modelsGate = Promise.resolve();
  let served = [{ id: "split-model", context_length: 128_000 }];
  const server = http.createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      if (holdModels) await modelsGate;
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ data: served }));
      return;
    }
    for await (const _chunk of request) {
      // drain
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Hi" } }] })}\n\n`);
    response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    response.write(
      `data: ${JSON.stringify({
        choices: [],
        usage: { prompt_tokens: 250_000, completion_tokens: 10, total_tokens: 250_010 },
      })}\n\n`,
    );
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const env = {
    ...serverEnvironment(baseUrl, dataDir),
    HOME: dataDir,
    USERPROFILE: dataDir,
    POCKET_HARNESS_API_STYLE: "chat",
    POCKET_HARNESS_MODEL: "split-model",
  };
  let secondClient;
  try {
    let sessionId;
    const firstClient = new AcpClient(env);
    try {
      await firstClient.request("initialize", t3InitializeParams());
      const created = await firstClient.request("session/new", { cwd: workspace, mcpServers: [] });
      sessionId = created.sessionId;
      await firstClient.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "Hello" }],
      });
    } finally {
      await firstClient.close();
    }

    // Reopen session while /models is delayed and will update limits to 1M context / 500k inputLimit.
    holdModels = true;
    modelsGate = new Promise((resolve) => {
      releaseModels = resolve;
    });
    served = [{ id: "split-model", context_length: 1_000_000, input_limit: 500_000 }];

    secondClient = new AcpClient(env);
    await secondClient.request("initialize", t3InitializeParams());
    await secondClient.request("session/resume", { sessionId, cwd: workspace, mcpServers: [] });

    const beforeRefreshUsage = [...secondClient.notifications]
      .reverse()
      .find(
        (message) =>
          message.method === "session/update" &&
          message.params.update.sessionUpdate === "usage_update",
      );
    assert.ok(beforeRefreshUsage);
    assert.equal(beforeRefreshUsage.params.update.size, 128_000);
    assert.equal(beforeRefreshUsage.params.update._meta?.inputLimit, undefined);

    const beforeCount = secondClient.notifications.length;
    releaseModels();

    const deadline = Date.now() + 5_000;
    let refreshedUsage;
    while (Date.now() < deadline && refreshedUsage === undefined) {
      refreshedUsage = secondClient.notifications
        .slice(beforeCount)
        .find(
          (message) =>
            message.method === "session/update" &&
            message.params.update.sessionUpdate === "usage_update",
        );
      if (refreshedUsage === undefined) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(refreshedUsage, "expected usage_update to be republished after late catalog refresh");
    assert.equal(refreshedUsage.params.update.size, 1_000_000);
    assert.equal(refreshedUsage.params.update._meta?.inputLimit, 500_000);
  } finally {
    if (secondClient) await secondClient.close();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
