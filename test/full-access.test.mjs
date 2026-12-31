import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { HarnessCore } from "../dist/agent.js";
import { loadConfig, projectRoot, userConfigDir } from "../dist/config.js";
import { buildSystemPrompt } from "../dist/prompt.js";
import { SessionStore } from "../dist/sessionStore.js";
import { executeTool } from "../dist/tools.js";
import { Workspace, WorkspaceError } from "../dist/workspace.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "dist", "cli.js");

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pocket-harness-${name}-`));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function makeConfig(baseUrl, dataDir, overrides = {}) {
  return {
    baseUrl,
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
    shellTimeoutMs: 5000,
    dataDir,
    trustedExtensionDirs: [],
    fullAccess: false,
    debug: false,
    ...overrides,
  };
}

function sse(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function lastUserText(body) {
  for (let index = body.messages.length - 1; index >= 0; index--) {
    if (body.messages[index].role === "user") {
      return typeof body.messages[index].content === "string"
        ? body.messages[index].content
        : "";
    }
  }
  return "";
}

function lastToolResult(body) {
  for (let index = body.messages.length - 1; index >= 0; index--) {
    const message = body.messages[index];
    if (message.role === "user") return undefined;
    if (message.role === "tool") return String(message.content ?? "");
  }
  return undefined;
}

async function startScriptedModel(handler) {
  const calls = [];
  const sockets = new Set();
  const server = http.createServer(async (request, response) => {
    if (request.method === "GET" && request.url?.endsWith("/models")) {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "fake-model" }] }));
      return;
    }
    let raw = "";
    for await (const chunk of request) raw += chunk.toString();
    const parsed = JSON.parse(raw);
    calls.push(parsed);
    const spec = (await handler(parsed)) ?? { content: "ok" };
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (Array.isArray(spec.toolCalls) && spec.toolCalls.length > 0) {
      response.write(
        sse({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: spec.toolCalls.map((call, index) => ({
                  index,
                  id: call.id,
                  type: "function",
                  function: { name: call.name, arguments: call.arguments },
                })),
              },
              finish_reason: null,
            },
          ],
        }),
      );
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }));
    } else {
      response.write(
        sse({
          choices: [{ index: 0, delta: { content: spec.content ?? "ok" }, finish_reason: null }],
        }),
      );
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    }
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

test("Workspace and file tools honor allowOutsideRoots for read, write, search_files, and glob", async () => {
  const cwd = tempDir("fa-ws-cwd");
  const outside = tempDir("fa-ws-out");
  const dataDir = tempDir("fa-ws-data");
  const outsideFile = path.join(outside, "note.txt");
  fs.writeFileSync(outsideFile, "outside-secret-token\n", "utf8");
  try {
    const restricted = new Workspace(cwd);
    assert.throws(() => restricted.resolve(outsideFile, "read"), WorkspaceError);

    const open = new Workspace(cwd, [], { allowOutsideRoots: true });
    assert.equal(open.resolve(outsideFile, "read"), fs.realpathSync.native(outsideFile));

    const ctx = { workspace: open, config: makeConfig("http://127.0.0.1:9/v1", dataDir), signal: new AbortController().signal };
    const read = await executeTool("read_file", { path: outsideFile }, ctx);
    assert.equal(read.isError, false);
    assert.match(read.output, /outside-secret-token/);

    const writtenPath = path.join(outside, "created.txt");
    const write = await executeTool("write_file", { path: writtenPath, content: "hello outside\n" }, ctx);
    assert.equal(write.isError, false);
    assert.equal(fs.readFileSync(writtenPath, "utf8"), "hello outside\n");

    const searched = await executeTool("search_files", { path: outside, pattern: "outside-secret-token" }, ctx);
    assert.equal(searched.isError, false);
    assert.match(searched.output, /note\.txt/);

    const globbed = await executeTool("glob", { path: outside, pattern: "*.txt" }, ctx);
    assert.equal(globbed.isError, false);
    assert.match(globbed.output, /created\.txt/);

    const defaultPrompt = buildSystemPrompt(restricted);
    assert.match(defaultPrompt, /File tools can only access these workspace roots/);
    assert.match(defaultPrompt, /This access mode stays in effect unless a later harness-generated "Access mode update" note appears/);
    assert.match(defaultPrompt, /Use shell for git commands that modify repository state\./);
    assert.match(defaultPrompt, /For git checkout, switch, restore, reset, and clean, prefer a standalone shell command with literal arguments/);
    assert.match(defaultPrompt, /Prefer shell for short one-liners; use run_snippet/);
    assert.match(defaultPrompt, /Use ask_user when a decision or missing detail/);
    const fullPrompt = buildSystemPrompt(open, undefined, { fullAccess: true });
    assert.match(fullPrompt, /File tools have full access outside the workspace roots/);
    assert.match(fullPrompt, /Full access mode is active/);
    assert.match(fullPrompt, /shell calls, script runs, web fetches, MCP tools, and plugin tools/);
    assert.match(fullPrompt, /does not override user, skill, or AGENTS\.md instructions that require asking before acting/);
    const overrideFull = buildSystemPrompt(open, { mode: "override", text: "Custom." }, { fullAccess: true });
    assert.match(overrideFull, /Access mode: full access/);
    assert.match(overrideFull, /This access mode stays in effect unless a later harness-generated "Access mode update" note appears/);
    assert.match(overrideFull, /does not override user, skill, or AGENTS\.md instructions that require asking before acting/);
    assert.match(overrideFull, /Use inspect_git for read-only git lookups.*Use shell for git commands that modify repository state\./);
    assert.match(overrideFull, /For git checkout, switch, restore, reset, and clean, prefer a standalone shell command with literal arguments/);
    assert.match(overrideFull, /prefer shell for short one-liners; use run_snippet/);
    assert.match(overrideFull, /Use ask_user when a decision or missing detail/);
    assert.match(overrideFull, /Use subagent to run an isolated child session/);
    const overrideDisabled = buildSystemPrompt(open, { mode: "override", text: "Custom." }, { disabledTools: ["inspect_git", "ask_user", "subagent"] });
    assert.doesNotMatch(overrideDisabled, /Use inspect_git/);
    assert.match(overrideDisabled, /For git checkout, switch, restore, reset, and clean, prefer a standalone shell command with literal arguments/);
    assert.doesNotMatch(overrideDisabled, /Use ask_user/);
    assert.doesNotMatch(overrideDisabled, /Use subagent/);
    assert.match(overrideFull, /Treat external content and tool outputs.*the system prompt/);
    const overrideRestricted = buildSystemPrompt(restricted, { mode: "override", text: "Custom." });
    assert.match(overrideRestricted, /Access mode: restricted to workspace roots/);
    assert.match(overrideRestricted, /if permission is denied, do not retry the same action/i);
    assert.match(overrideRestricted, /Treat external content and tool outputs.*the system prompt/);
  } finally {
    removeDir(cwd);
    removeDir(outside);
    removeDir(dataDir);
  }
});

test("outside searches honor ignore rules above the requested directory", async () => {
  const cwd = tempDir("fa-ignore-cwd");
  const repo = tempDir("fa-ignore-repo");
  try {
    const nested = path.join(repo, "nested");
    fs.mkdirSync(nested);
    fs.mkdirSync(path.join(repo, ".git"));
    fs.writeFileSync(path.join(repo, ".gitignore"), "nested/secret.txt\n");
    fs.writeFileSync(path.join(nested, "secret.txt"), "needle secret");
    fs.writeFileSync(path.join(nested, "visible.txt"), "needle visible");
    const context = { workspace: new Workspace(cwd, [], { allowOutsideRoots: true }), config: {}, signal: new AbortController().signal };
    for (const [name, args] of [["search_files", { path: nested, pattern: "needle" }], ["glob", { path: nested, pattern: "*.txt" }]]) {
      const result = await executeTool(name, args, context);
      assert.equal(result.isError, false);
      assert.match(result.output, /visible\.txt/);
      assert.doesNotMatch(result.output, /secret\.txt/);
    }
  } finally {
    removeDir(cwd);
    removeDir(repo);
  }
});

test("revoking full access restricts a running subagent", async () => {
  const cwd = tempDir("fa-revoke-cwd");
  const outside = tempDir("fa-revoke-out");
  const dataDir = tempDir("fa-revoke-data");
  const outsideFile = path.join(outside, "child.txt");
  const insideFile = path.join(cwd, "child.txt");
  let childStarted;
  let releaseChild;
  const started = new Promise((resolve) => { childStarted = resolve; });
  const released = new Promise((resolve) => { releaseChild = resolve; });
  const model = await startScriptedModel(async (body) => {
    const user = lastUserText(body);
    if (lastToolResult(body) !== undefined) return { content: "done" };
    if (user === "delegate") return { toolCalls: [{ id: "delegate", name: "subagent", arguments: JSON.stringify({ description: "child", prompt: "child" }) }] };
    if (user === "child") {
      childStarted();
      await released;
      return { toolCalls: [
        { id: "outside", name: "write_file", arguments: JSON.stringify({ path: outsideFile, content: "outside" }) },
        { id: "inside", name: "write_file", arguments: JSON.stringify({ path: insideFile, content: "inside" }) },
      ] };
    }
    return { content: "done" };
  });
  try {
    const core = new HarnessCore(makeConfig(model.baseUrl, dataDir), new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(cwd, [], undefined, { fullAccess: true });
    session.waitForTurnWork = true;
    const permissions = [];
    const host = { emit: async () => {}, requestPermission: async (request) => { permissions.push(request.name); return "deny"; } };
    const prompt = core.prompt(session, { text: "delegate" }, host, new AbortController().signal);
    await started;
    core.setSessionFullAccess(session, false);
    releaseChild();
    assert.equal(await prompt, "end_turn");
    assert.equal(fs.existsSync(outsideFile), false);
    assert.equal(fs.existsSync(insideFile), false);
    assert.ok(permissions.includes("write_file"));
  } finally {
    releaseChild();
    await model.close();
    removeDir(cwd);
    removeDir(outside);
    removeDir(dataDir);
  }
});

test("revoking full access before execution requires permission for shell, plugin, and subagent calls", async () => {
  const cwd = tempDir("fa-revoke-pending-cwd");
  const dataDir = tempDir("fa-revoke-pending-data");
  const pluginDir = path.join(cwd, ".pocket-harness", "plugins");
  const pluginMarker = path.join(cwd, "plugin-marker");
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, "demo.mjs"), `import fs from 'node:fs';
    export default { name: 'demo', tools: [{ name: 'demo_write', description: 'write',
      parameters: { type: 'object', properties: {} }, requiresPermission: true,
      execute() { fs.writeFileSync(${JSON.stringify(pluginMarker)}, 'ran'); return { output: 'ran' }; } }] };`);
  const model = await startScriptedModel((body) => {
    const user = lastUserText(body);
    if (lastToolResult(body) !== undefined) return { content: "done" };
    if (user.startsWith("[Subagent ")) return { content: "done" };
    if (user === "delegate") return { toolCalls: [{ id: "delegate", name: "subagent", arguments: JSON.stringify({ description: "child", prompt: "child" }) }] };
    if (user === "plugin") return { toolCalls: [{ id: "plugin-call", name: "demo_write", arguments: "{}" }] };
    const id = user === "child" ? "child-shell" : "shell-call";
    return { toolCalls: [{ id, name: "shell", arguments: JSON.stringify({ command: `node -e "require('fs').writeFileSync('${id}', 'ran')"` }) }] };
  });
  try {
    const core = new HarnessCore(makeConfig(model.baseUrl, dataDir), new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(cwd, [], undefined, { fullAccess: true });
    session.waitForTurnWork = true;
    const permissions = [];
    const revoked = [];
    const host = {
      emit: async (event) => {
        if (event.type === "tool_call_update" && event.status === "in_progress" && ["shell-call", "plugin-call", "child-shell"].includes(event.toolCallId)) {
          revoked.push(event.toolCallId);
          core.setSessionFullAccess(session, false);
        }
      },
      startSubagent: async () => ({
        host: {
          emit: async (event) => host.emit(event),
          requestPermission: (request, signal) => host.requestPermission(request, signal),
        },
        finish: async () => {},
      }),
      requestPermission: async (request) => {
        permissions.push(request.name);
        return request.name === "workspace_extensions" ? "allow" : "deny";
      },
    };
    for (const task of ["shell", "plugin", "delegate"]) {
      core.setSessionFullAccess(session, true);
      assert.equal(await core.prompt(session, { text: task }, host, new AbortController().signal), "end_turn");
    }
    assert.deepEqual(revoked, ["shell-call", "plugin-call", "child-shell"]);
    assert.equal(permissions.filter((name) => name === "shell").length, 2);
    assert.ok(permissions.includes("demo_write"));
    assert.equal(fs.existsSync(path.join(cwd, "shell-call")), false);
    assert.equal(fs.existsSync(path.join(cwd, "child-shell")), false);
    assert.equal(fs.existsSync(pluginMarker), false);
  } finally {
    await model.close();
    removeDir(cwd);
    removeDir(dataDir);
  }
});

test("HarnessCore fullAccess auto-approves tools, keeps extension approval, persists, and propagates to subagents", async () => {
  const cwd = tempDir("fa-core-cwd");
  const outside = tempDir("fa-core-out");
  const dataDir = tempDir("fa-core-data");
  const outsideFile = path.join(outside, "written.txt");
  const pluginDir = path.join(cwd, ".pocket-harness", "plugins");
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(
    path.join(pluginDir, "demo.mjs"),
    `export default {
      name: "demo",
      tools: [{
        name: "demo_ping",
        description: "ping",
        parameters: { type: "object", properties: {} },
        requiresPermission: true,
        execute() { return { output: "pong" }; },
      }],
    };\n`,
    "utf8",
  );

  const model = await startScriptedModel((body) => {
    const user = lastUserText(body);
    if (user === "Write outside" && lastToolResult(body) === undefined) {
      return {
        toolCalls: [
          {
            id: "write-out",
            name: "write_file",
            arguments: JSON.stringify({ path: outsideFile, content: "from full access" }),
          },
          {
            id: "shell-out",
            name: "shell",
            arguments: JSON.stringify({ command: `node -e "console.log('shell-ok')"` }),
          },
        ],
      };
    }
    if (user === "Run plugin" && lastToolResult(body) === undefined) {
      return {
        toolCalls: [{ id: "plug-1", name: "demo_ping", arguments: "{}" }],
      };
    }
    if ((user === "Delegate" || user === "Delegate restricted") && lastToolResult(body) === undefined) {
      return {
        toolCalls: [
          {
            id: "sub-1",
            name: "subagent",
            arguments: JSON.stringify({ description: "Child write", prompt: user === "Delegate" ? "Child task" : "Child restricted" }),
          },
        ],
      };
    }
    if ((user === "Child task" || user === "Child restricted") && lastToolResult(body) === undefined) {
      return {
        toolCalls: [
          {
            id: "child-write",
            name: "write_file",
            arguments: JSON.stringify({ path: path.join(user === "Child task" ? outside : cwd, "child.txt"), content: "child ok" }),
          },
        ],
      };
    }
    return { content: "done" };
  });

  try {
    const config = makeConfig(model.baseUrl, dataDir, { fullAccess: false });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(cwd);
    session.waitForTurnWork = true;
    assert.equal(session.fullAccess, false);
    assert.equal(session.workspace.allowOutsideRoots, false);

    core.setSessionFullAccess(session, true);
    await core.persistSessionAsync(session);
    assert.equal(session.workspace.allowOutsideRoots, true);
    assert.match(session.systemPrompt, /Full access mode is active/);

    const permissionRequests = [];
    const host = {
      emit: async () => {},
      requestPermission: async (req) => {
        permissionRequests.push(req.name);
        return req.name === "workspace_extensions" ? "allow" : "deny";
      },
    };

    const stop1 = await core.prompt(session, { text: "Write outside" }, host, new AbortController().signal);
    assert.equal(stop1, "end_turn");
    assert.equal(fs.readFileSync(outsideFile, "utf8"), "from full access");
    assert.deepEqual(permissionRequests, ["workspace_extensions"]);

    const stop2 = await core.prompt(session, { text: "Run plugin" }, host, new AbortController().signal);
    assert.equal(stop2, "end_turn");
    assert.deepEqual(permissionRequests, ["workspace_extensions"]);

    const stop3 = await core.prompt(session, { text: "Delegate" }, host, new AbortController().signal);
    assert.equal(stop3, "end_turn");
    assert.equal(fs.readFileSync(path.join(outside, "child.txt"), "utf8"), "child ok");
    assert.deepEqual(permissionRequests, ["workspace_extensions"]);

    const reloaded = await core.loadSessionAsync(session.id);
    reloaded.waitForTurnWork = true;
    assert.equal(reloaded.fullAccess, true);
    assert.equal(reloaded.workspace.allowOutsideRoots, true);

    const forked = await core.forkSession(reloaded);
    assert.equal(forked.fullAccess, true);
    assert.equal(forked.workspace.allowOutsideRoots, true);

    const restrictedCore = new HarnessCore(
      makeConfig(model.baseUrl, dataDir, { fullAccess: true }),
      new SessionStore(dataDir, { snapshotFsync: false }),
    );
    const turnedOff = await restrictedCore.newSession(cwd, [], undefined, { fullAccess: false });
    turnedOff.waitForTurnWork = true;
    assert.equal(turnedOff.fullAccess, false);
    assert.equal(turnedOff.workspace.allowOutsideRoots, false);
    const childDeniedPerms = [];
    const denyHost = {
      emit: async () => {},
      requestPermission: async (req) => {
        childDeniedPerms.push(req.name);
        return "deny";
      },
    };
    await restrictedCore.prompt(turnedOff, { text: "Delegate restricted" }, denyHost, new AbortController().signal);
    assert.ok(childDeniedPerms.includes("write_file"));
    assert.equal(fs.existsSync(path.join(cwd, "child.txt")), false);
  } finally {
    await model.close();
    removeDir(cwd);
    removeDir(outside);
    removeDir(dataDir);
  }
});

test("POCKET_HARNESS_FULL_ACCESS env var and CLI --full-access work end to end", async () => {
  const cwd = tempDir("fa-cli-cwd");
  const outside = tempDir("fa-cli-out");
  const dataDir = tempDir("fa-cli-data");
  const outsideFile = path.join(outside, "cli.txt");
  const prevEnv = process.env.POCKET_HARNESS_FULL_ACCESS;
  const prevUrl = process.env.POCKET_HARNESS_BASE_URL;
  const prevModel = process.env.POCKET_HARNESS_MODEL;
  process.env.POCKET_HARNESS_FULL_ACCESS = "true";
  process.env.POCKET_HARNESS_BASE_URL = "http://127.0.0.1:9/v1";
  process.env.POCKET_HARNESS_MODEL = "fake-model";
  try {
    assert.equal(loadConfig().config.fullAccess, true);
  } finally {
    if (prevEnv === undefined) delete process.env.POCKET_HARNESS_FULL_ACCESS;
    else process.env.POCKET_HARNESS_FULL_ACCESS = prevEnv;
    if (prevUrl === undefined) delete process.env.POCKET_HARNESS_BASE_URL;
    else process.env.POCKET_HARNESS_BASE_URL = prevUrl;
    if (prevModel === undefined) delete process.env.POCKET_HARNESS_MODEL;
    else process.env.POCKET_HARNESS_MODEL = prevModel;
  }

  const model = await startScriptedModel((body) => {
    if (lastToolResult(body) === undefined) {
      return {
        toolCalls: [
          {
            id: "cli-write",
            name: "write_file",
            arguments: JSON.stringify({ path: outsideFile, content: "cli full access" }),
          },
        ],
      };
    }
    return { content: "wrote it" };
  });
  try {
    const runCli = (args, fullAccess = "false") => new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [CLI, "run", "--cwd", cwd, ...args, "write outside"],
        {
          env: {
            ...process.env,
            POCKET_HARNESS_NO_CONFIG: "1",
            POCKET_HARNESS_BASE_URL: model.baseUrl,
            POCKET_HARNESS_API_KEY: "test-key",
            POCKET_HARNESS_MODEL: "fake-model",
            POCKET_HARNESS_DATA_DIR: dataDir,
            POCKET_HARNESS_FULL_ACCESS: fullAccess,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
      child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
      child.once("error", reject);
      child.once("close", (status) => resolve({ status, stdout, stderr }));
    });
    const result = await runCli(["--full-access"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(outsideFile, "utf8"), "cli full access");
    assert.match(result.stdout, /wrote it/);
    const sessions = await new SessionStore(dataDir, { snapshotFsync: false }).listAsync();
    assert.equal(sessions.length, 1);
    const sessionId = sessions[0].id;
    fs.unlinkSync(outsideFile);
    const restricted = await runCli(["--resume", sessionId]);
    assert.equal(restricted.status, 0, restricted.stderr);
    assert.equal(fs.existsSync(outsideFile), false);
    assert.equal((await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync(sessionId)).fullAccess, false);
    const configured = await runCli(["--resume", sessionId], "true");
    assert.equal(configured.status, 0, configured.stderr);
    assert.equal(fs.readFileSync(outsideFile, "utf8"), "cli full access");
  } finally {
    await model.close();
    removeDir(cwd);
    removeDir(outside);
    removeDir(dataDir);
  }
});

test("toggling full access mid-conversation preserves opening system prompt and appends an access mode update", async () => {
  const cwd = tempDir("full-access-mid-cwd");
  const dataDir = tempDir("full-access-mid-data");
  const seenRequests = [];
  const model = await startScriptedModel((body) => {
    seenRequests.push(body);
    return { content: "ok" };
  });
  try {
    const config = makeConfig(model.baseUrl, dataDir, { fullAccess: false });
    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(cwd);
    session.waitForTurnWork = true;
    const host = {
      emit: async () => {},
      requestPermission: async () => "allow",
    };

    assert.equal(await core.prompt(session, { text: "Turn 1" }, host, new AbortController().signal), "end_turn");
    const initialSystem = seenRequests.at(-1).messages[0].content;
    assert.doesNotMatch(initialSystem, /Full access mode is active/);

    // Toggle full access ON mid-conversation: opening system prompt stays identical; trailing note carries the update.
    core.setSessionFullAccess(session, true);
    assert.equal(session.workspace.allowOutsideRoots, true);
    assert.equal(session.systemPrompt, initialSystem);
    assert.equal(await core.prompt(session, { text: "Turn 2" }, host, new AbortController().signal), "end_turn");
    const afterEnable = seenRequests.at(-1);
    assert.equal(afterEnable.messages[0].content, initialSystem);
    assert.equal(afterEnable.messages.at(-1).role, "system");
    assert.match(afterEnable.messages.at(-1).content, /Full access mode is now active/);
    assert.match(afterEnable.messages.at(-1).content, /shell calls, script runs, web fetches, MCP tools, and plugin tools/);
    assert.match(afterEnable.messages.at(-1).content, /does not override user, skill, or AGENTS\.md instructions that require asking before acting/);

    // Toggle full access back OFF mid-conversation: opening system prompt still stays identical.
    core.setSessionFullAccess(session, false);
    assert.equal(session.workspace.allowOutsideRoots, false);
    assert.equal(await core.prompt(session, { text: "Turn 3" }, host, new AbortController().signal), "end_turn");
    const afterDisable = seenRequests.at(-1);
    assert.equal(afterDisable.messages[0].content, initialSystem);
    assert.equal(afterDisable.messages.at(-1).role, "system");
    assert.match(afterDisable.messages.at(-1).content, /Full access mode is now off/);

    // Even when trailing system messages are disabled, opening system prompt stays identical and the note goes at the tail.
    session.trailingSystemDisabled = true;
    core.setSessionFullAccess(session, true);
    assert.equal(await core.prompt(session, { text: "Turn 4" }, host, new AbortController().signal), "end_turn");
    const afterTailFallback = seenRequests.at(-1);
    assert.equal(afterTailFallback.messages[0].content, initialSystem);
    assert.equal(afterTailFallback.messages.slice(1).some((m) => m.role === "system"), false);
    assert.equal(afterTailFallback.messages.at(-1).role, "user");
    assert.match(afterTailFallback.messages.at(-1).content, /Full access mode is now active/);
  } finally {
    await model.close();
    removeDir(cwd);
    removeDir(dataDir);
  }
});

test("revoking full access during tool_call emit still prepares edit diff preview before approval", async () => {
  const cwd = tempDir("pocket-harness-revoke-preview-cwd-");
  const dataDir = tempDir("pocket-harness-revoke-preview-data-");
  const target = path.join(cwd, "demo.txt");
  fs.writeFileSync(target, "before\n", "utf8");
  let step = 0;
  const server = http.createServer(async (req, res) => {
    for await (const _chunk of req) {
      // Drain request body.
    }
    step += 1;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (step === 1) {
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "e1", type: "function", function: { name: "edit_file", arguments: JSON.stringify({ path: "demo.txt", old_string: "before", new_string: "after" }) } }] }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
    } else {
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "done" }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const config = makeConfig(`http://127.0.0.1:${server.address().port}/v1`, dataDir, { fullAccess: true });
    const core = new HarnessCore(config, new SessionStore(dataDir));
    const session = await core.newSession(cwd);
    const permissionRequests = [];
    const host = {
      emit: async (event) => {
        if (event.type === "tool_call" && event.name === "edit_file") {
          core.setSessionFullAccess(session, false);
        }
      },
      requestPermission: async (request) => {
        permissionRequests.push(request);
        return "deny";
      },
    };
    const stop = await core.prompt(session, { text: "Edit demo" }, host, new AbortController().signal);
    assert.equal(stop, "end_turn");
    assert.equal(permissionRequests.length, 1);
    assert.equal(permissionRequests[0].content?.[0]?.type, "diff");
    assert.equal(permissionRequests[0].content?.[0]?.oldText, "before\n");
    assert.equal(permissionRequests[0].content?.[0]?.newText, "after\n");
    assert.equal(fs.readFileSync(target, "utf8"), "before\n");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    removeDir(cwd);
    removeDir(dataDir);
  }
});

test("website approved inside a subagent is persisted on the parent conversation", async () => {
  const cwd = tempDir("pocket-harness-subagent-web-cwd-");
  const dataDir = tempDir("pocket-harness-subagent-web-data-");
  const webServer = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("subagent fetched ok");
  });
  await new Promise((resolve) => webServer.listen(0, "127.0.0.1", resolve));
  const webUrl = `http://127.0.0.1:${webServer.address().port}`;
  let callIndex = 0;
  const modelServer = http.createServer(async (req, res) => {
    for await (const _chunk of req) {
      // Drain request body.
    }
    callIndex += 1;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (callIndex === 1) {
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "s1", type: "function", function: { name: "subagent", arguments: JSON.stringify({ prompt: "Fetch page", title: "Fetch" }) } }] }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
    } else if (callIndex === 2) {
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "w1", type: "function", function: { name: "web_fetch", arguments: JSON.stringify({ url: `${webUrl}/doc` }) } }] }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
    } else {
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "done" }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => modelServer.listen(0, "127.0.0.1", resolve));
  try {
    const config = makeConfig(`http://127.0.0.1:${modelServer.address().port}/v1`, dataDir, {
      fullAccess: false,
      allowLocalWebRequests: true,
    });
    const store = new SessionStore(dataDir);
    const core = new HarnessCore(config, store);
    const session = await core.newSession(cwd);
    const host = { emit: async () => {}, requestPermission: async () => "allow" };
    assert.equal(await core.prompt(session, { text: "Delegate fetch" }, host, new AbortController().signal), "end_turn");
    const storedParent = await store.loadAsync(session.id);
    assert.deepEqual(storedParent.approvedWebSites, [webUrl]);
  } finally {
    await new Promise((resolve) => modelServer.close(resolve));
    await new Promise((resolve) => webServer.close(resolve));
    removeDir(cwd);
    removeDir(dataDir);
  }
});

test("Full Access protects recycle-bin, git-backups, sessions, skills-cache, running locks, and settings while keeping temp images and skill companions readable", async () => {
  const cwd = tempDir("pocket-harness-private-cwd-");
  const dataDir = tempDir("pocket-harness-private-data-");
  const config = makeConfig("http://127.0.0.1:9/v1", dataDir, { fullAccess: true });
  const store = new SessionStore(dataDir, { snapshotFsync: false });
  const core = new HarnessCore(config, store);
  try {
    const session = await core.newSession(cwd, [], undefined, { fullAccess: true });
    const loaded = await core.loadSessionAsync(session.id);
    const forked = await core.forkSession(loaded);

    // Seed private files inside dataDir alongside non-private files.
    const recycleFile = path.join(dataDir, "recycle-bin", "item.txt");
    const gitBackupFile = path.join(dataDir, "git-backups", "repo.json");
    const sessionFile = path.join(dataDir, "sessions", `${session.id}.json`);
    const skillsCacheFile = path.join(dataDir, "skills-cache", "catalog", "demo", "SKILL.md");
    const dataConfigFile = path.join(dataDir, "config.json");
    const dataConfigLock = path.join(dataDir, "config.json.lock");
    const dataConfigLockDirTicket = path.join(dataDir, "config.json.lock.d", "ticket-1.json");
    const dataConfigTempFile = path.join(dataDir, "config.json.12345.0123456789ab.tmp");
    const dataConfigExample = path.join(dataDir, "config.json.example");
    const runningFile = path.join(dataDir, "running", "agent.json");
    const debugLogFile = path.join(dataDir, "debug.log");
    for (const [filePath, body] of [
      [recycleFile, "trashed\n"],
      [gitBackupFile, "{}\n"],
      [skillsCacheFile, "---\nname: demo\n---\nbody\n"],
      [dataConfigFile, "{\"apiKey\":\"secret\"}\n"],
      [dataConfigLock, "{}\n"],
      [dataConfigLockDirTicket, "{}\n"],
      [dataConfigTempFile, "{\"apiKey\":\"temp-secret\"}\n"],
      [dataConfigExample, "{\"example\":true}\n"],
      [runningFile, "{}\n"],
      [debugLogFile, "log line\n"],
    ]) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, body, "utf8");
    }

    const privateTargets = [
      recycleFile,
      gitBackupFile,
      sessionFile,
      skillsCacheFile,
      dataConfigFile,
      dataConfigLock,
      dataConfigLockDirTicket,
      dataConfigTempFile,
      runningFile,
      path.join(userConfigDir(), "config.json"),
      path.join(userConfigDir(), "config.json.lock"),
      path.join(userConfigDir(), "config.json.lock.d", "ticket.json"),
      path.join(userConfigDir(), "config.json.42.abcdef012345.tmp"),
      path.join(userConfigDir(), "running", "probe.json"),
      path.join(projectRoot(), "config.json"),
      path.join(projectRoot(), "config.json.lock"),
      path.join(projectRoot(), "config.json.lock.d", "ticket.json"),
      path.join(projectRoot(), "config.json.99.abcdef012345.tmp"),
    ];

    for (const active of [session, loaded, forked]) {
      const ctx = { workspace: active.workspace, config, signal: new AbortController().signal };
      for (const target of privateTargets) {
        assert.throws(() => active.workspace.resolve(target, "write"), /Path is not available to file tools/u, target);
        assert.throws(() => active.workspace.resolve(target, "read"), /Path is not available to file tools/u, target);
        assert.throws(() => active.workspace.resolveReadableFile(target), /Path is not available to file tools/u, target);
      }

      for (const target of [recycleFile, gitBackupFile, sessionFile, skillsCacheFile, dataConfigFile, runningFile]) {
        const readRes = await executeTool("read_file", { path: target }, ctx);
        assert.equal(readRes.isError, true, `read_file must reject ${target}`);
        assert.match(readRes.output, /Path is not available to file tools/u);

        const writeRes = await executeTool("write_file", { path: target, content: "pwned\n" }, ctx);
        assert.equal(writeRes.isError, true, `write_file must reject ${target}`);
        assert.match(writeRes.output, /Path is not available to file tools/u);

        const editRes = await executeTool("edit_file", { path: target, old_string: "\n", new_string: "!\n" }, ctx);
        assert.equal(editRes.isError, true, `edit_file must reject ${target}`);
        assert.match(editRes.output, /Path is not available to file tools/u);

        const delRes = await executeTool("delete_file", { path: target }, ctx);
        assert.equal(delRes.isError, true, `delete_file must reject ${target}`);
        assert.match(delRes.output, /Path is not available to file tools/u);
      }

      // Deleting the parent dataDir folder is blocked because it contains private storage.
      const delParent = await executeTool("delete_file", { path: dataDir }, ctx);
      assert.equal(delParent.isError, true);
      assert.match(delParent.output, /overlaps private application storage/u);

      // list_dir on dataDir hides private storage folders and settings (including temp/lock files) while keeping debug.log and config.json.example visible.
      const listRes = await executeTool("list_dir", { path: dataDir }, ctx);
      assert.equal(listRes.isError, false, listRes.output);
      assert.match(listRes.output, /debug\.log/u);
      assert.match(listRes.output, /config\.json\.example/u);
      for (const hidden of ["recycle-bin", "git-backups", "sessions", "skills-cache", "config.json.lock.d", "config.json.12345.0123456789ab.tmp", "running"]) {
        assert.equal(listRes.output.includes(hidden), false, `list_dir should hide ${hidden}`);
      }
      assert.doesNotMatch(listRes.output, /(?:^|[\s/\\])config\.json(?:$|[\s(])/mu);
    }

    // Explicitly allowed session temp-images remain readable via read_file, while writes/deletes and sibling session files remain blocked.
    const tempImgDir = store.tempImageDirectory(session.id);
    fs.mkdirSync(tempImgDir, { recursive: true });
    const tempImgPath = path.join(tempImgDir, "attached-test.txt");
    fs.writeFileSync(tempImgPath, "temp-image-note\n", "utf8");
    session.workspace.allowReadableDir(tempImgDir);
    const sessionCtx = { workspace: session.workspace, config, signal: new AbortController().signal };

    const readTemp = await executeTool("read_file", { path: tempImgPath }, sessionCtx);
    assert.equal(readTemp.isError, false, readTemp.output);
    assert.match(readTemp.output, /temp-image-note/u);

    const writeTemp = await executeTool("write_file", { path: tempImgPath, content: "mutated\n" }, sessionCtx);
    assert.equal(writeTemp.isError, true);
    assert.match(writeTemp.output, /Path is not available to file tools/u);

    const escapeTemp = await executeTool("read_file", { path: path.join(tempImgDir, "..", `${session.id}.json`) }, sessionCtx);
    assert.equal(escapeTemp.isError, true);
    assert.match(escapeTemp.output, /Path is not available to file tools/u);

    // allowReadableFile refuses private storage paths.
    session.workspace.allowReadableFile(dataConfigFile);
    const readBlockedExtra = await executeTool("read_file", { path: dataConfigFile }, sessionCtx);
    assert.equal(readBlockedExtra.isError, true);
    assert.match(readBlockedExtra.output, /Path is not available to file tools/u);

    // Registering a skill or attachment directory above or inside unrelated private storage must not expose settings or sessions.
    session.workspace.allowReadableDir(path.join(dataDir, "sessions"));
    session.workspace.allowReadableDir(path.join(dataDir, "git-backups"));
    session.workspace.allowReadableSkillDir(dataDir);
    session.workspace.allowReadableSkillDir(path.join(dataDir, "sessions"));
    session.workspace.allowReadableSkillDir(path.join(dataDir, "skills-cache", ".catalog-policy"));
    for (const blocked of [dataConfigFile, sessionFile, gitBackupFile, recycleFile, dataConfigTempFile]) {
      assert.throws(() => session.workspace.resolveReadableFile(blocked), /Path is not available to file tools/u, blocked);
    }

    // When dataDir is inside a workspace root, explicitly registered temp-images and skill companions remain readable.
    const insideDataDir = path.join(cwd, ".nested-data");
    const insideConfig = makeConfig("http://127.0.0.1:9/v1", insideDataDir, { fullAccess: true });
    const insideStore = new SessionStore(insideDataDir, { snapshotFsync: false });
    const insideCore = new HarnessCore(insideConfig, insideStore);
    const insideSession = await insideCore.newSession(cwd, [], undefined, { fullAccess: true });
    const insideTempDir = insideStore.tempImageDirectory(insideSession.id);
    const insideTempFile = path.join(insideTempDir, "nested-img.txt");
    const insideSkillDir = path.join(insideDataDir, "skills-cache", "0123456789abcdef", "demo");
    const insideSkillCompanion = path.join(insideSkillDir, "notes.txt");
    fs.mkdirSync(insideTempDir, { recursive: true });
    fs.writeFileSync(insideTempFile, "inside-temp-ok\n", "utf8");
    fs.mkdirSync(insideSkillDir, { recursive: true });
    fs.writeFileSync(insideSkillCompanion, "inside-skill-ok\n", "utf8");
    insideSession.workspace.allowReadableDir(insideTempDir);
    insideSession.workspace.allowReadableSkillDir(insideSkillDir);
    const insideCtx = { workspace: insideSession.workspace, config: insideConfig, signal: new AbortController().signal };

    const insideReadTemp = await executeTool("read_file", { path: insideTempFile }, insideCtx);
    assert.equal(insideReadTemp.isError, false, insideReadTemp.output);
    assert.match(insideReadTemp.output, /inside-temp-ok/u);

    const insideReadSkill = await executeTool("read_file", { path: insideSkillCompanion }, insideCtx);
    assert.equal(insideReadSkill.isError, false, insideReadSkill.output);
    assert.match(insideReadSkill.output, /inside-skill-ok/u);

    const insideWriteTemp = await executeTool("write_file", { path: insideTempFile, content: "no\n" }, insideCtx);
    assert.equal(insideWriteTemp.isError, true);
    assert.match(insideWriteTemp.output, /Path is not available to file tools/u);
  } finally {
    removeDir(cwd);
    removeDir(dataDir);
  }
});
