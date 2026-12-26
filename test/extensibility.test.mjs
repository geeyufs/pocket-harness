import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import fsBuiltin from "node:fs";
import * as http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";

import { HarnessCore } from "../dist/agent.js";
import { formatPostCompactionLiveState } from "../dist/context.js";
import {
  discoverCommands,
  discoverSkills,
  expandCustomCommand,
  loadSkill,
  loadSkillsByPaths,
} from "../dist/extensibility.js";
import { buildSystemPrompt, discoverNestedInstructions } from "../dist/prompt.js";
import { SessionStore } from "../dist/sessionStore.js";
import { executeTool } from "../dist/tools.js";
import { Workspace } from "../dist/workspace.js";

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pocket-harness-${name}-`));
}

function removeDir(dir) {
  const target = fs.realpathSync(dir);
  const tempRoot = fs.realpathSync(os.tmpdir());
  if (path.dirname(target) !== tempRoot || !path.basename(target).startsWith("pocket-harness-")) {
    throw new Error(`Refusing to remove unexpected test directory: ${target}`);
  }
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function writeFile(root, relative, content) {
  const filePath = path.join(root, relative);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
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
    debug: false,
    ...overrides,
  };
}

function sse(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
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

function lastUserText(body) {
  for (let index = body.messages.length - 1; index >= 0; index--) {
    if (body.messages[index].role === "user") return messageText(body.messages[index]);
  }
  return "";
}

function lastToolResult(body) {
  for (let index = body.messages.length - 1; index >= 0; index--) {
    const message = body.messages[index];
    if (message.role === "user") return undefined;
    if (message.role === "tool") return typeof message.content === "string" ? message.content : messageText(message);
  }
  return undefined;
}

async function startScriptedModel(handler) {
  const sockets = new Set();
  const calls = [];
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk.toString();
    const parsed = JSON.parse(body);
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
            },
          ],
        }),
      );
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }));
    } else {
      response.write(sse({ choices: [{ index: 0, delta: { content: spec.content ?? "" } }] }));
      response.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
    }
    response.write(
      sse({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 } }),
    );
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    calls,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function makeHost(events, options = {}) {
  return {
    async emit(event) {
      events.push(event);
    },
    async requestPermission() {
      return options.permission ?? "allow";
    },
    async elicit() {
      return { action: "decline" };
    },
    debug() {},
  };
}

test("nested AGENTS files, skills, and the skill tool work", async () => {
  const root = tempDir("extensions-files");
  try {
    writeFile(root, "AGENTS.md", "Root instructions rule.");
    writeFile(root, "src/AGENTS.md", "Nested source instructions rule.");
    writeFile(root, "node_modules/AGENTS.md", "Ignored package instructions.");
    writeFile(
      root,
      ".pocket-harness/skills/demo/SKILL.md",
      "---\nname: demo\ndescription: Demo skill instructions\n---\n# Demo\nUse the demo procedure.\n",
    );
    writeFile(root, ".pocket-harness/memory.md", "Should not be injected.");
    writeFile(
      root,
      ".pocket-harness/commands/greet.md",
      "---\ndescription: Greet a person\n---\nSay hello to $1 with $ARGUMENTS.\n",
    );

    const workspace = new Workspace(root);
    const prompt = buildSystemPrompt(workspace);
    assert.match(prompt, /Root instructions rule\./);
    assert.doesNotMatch(prompt, /Nested source instructions rule\./);
    assert.doesNotMatch(prompt, /Ignored package instructions/);
    assert.match(prompt, /- demo: Demo skill instructions/);
    assert.doesNotMatch(prompt, /Should not be injected\./);

    const skills = discoverSkills([root]);
    assert.ok(skills.some((skill) => skill.id === "demo"));
    const commands = discoverCommands([root]);
    assert.equal(commands.length, 1);
    assert.equal(commands[0].name, "greet");
    assert.equal(
      expandCustomCommand(commands[0], "Ada now"),
      "Say hello to Ada with Ada now.",
    );
    assert.equal(
      expandCustomCommand(commands[0], "Ada $1 $&"),
      "Say hello to Ada with Ada $1 $&.",
    );

    const context = {
      workspace,
      config: makeConfig("http://127.0.0.1:9/v1", root),
      signal: new AbortController().signal,
    };
    const skillResult = await executeTool("skill", { id: "demo" }, context);
    assert.equal(skillResult.isError, false);
    assert.match(skillResult.output, /Use the demo procedure\./);
    const missingSkill = await executeTool("skill", { id: "missing" }, context);
    assert.equal(missingSkill.isError, true);
    assert.match(missingSkill.output, /Unknown skill/);
    const removedMemoryTool = await executeTool("memory_read", {}, context);
    assert.equal(removedMemoryTool.isError, true);
    assert.match(removedMemoryTool.output, /Unknown tool/);
  } finally {
    removeDir(root);
  }
});

test("nested instructions follow accessed paths in a separate message and reload when removed from history", async () => {
  const root = tempDir("nested-agent");
  const data = tempDir("nested-agent-data");
  writeFile(root, "AGENTS.md", "Root rules.");
  writeFile(root, "src/AGENTS.md", "Source rules.");
  writeFile(root, "src/deep/AGENTS.md", "Deep rules.");
  writeFile(root, "src/deep/a.txt", "first file");
  writeFile(root, "src/deep/b.txt", "second file");
  writeFile(root, "other/AGENTS.md", "Unrelated rules.");
  const model = await startScriptedModel((body) => {
    const current = lastUserText(body);
    const lastRealUser = body.messages.findLastIndex((m) => m.role === "user" && !messageText(m).startsWith("Instructions from:"));
    const toolCount = body.messages.slice(lastRealUser + 1).filter((m) => m.role === "tool").length;
    if (toolCount === 0) return { toolCalls: [
      { id: `${current}-a`, name: "read_file", arguments: JSON.stringify({ path: "src/deep/a.txt" }) },
      { id: `${current}-b`, name: "read_file", arguments: JSON.stringify({ path: "src/deep/b.txt" }) },
    ] };
    return { content: "done" };
  });
  try {
    const core = new HarnessCore(makeConfig(model.baseUrl, data), new SessionStore(data, { snapshotFsync: false }));
    const session = await core.newSession(root);
    assert.match(session.systemPrompt, /Root rules\./u);
    assert.doesNotMatch(session.systemPrompt, /Source rules|Deep rules|Unrelated rules/u);
    assert.match(session.systemPrompt, /src\/AGENTS\.md/u);
    assert.match(session.systemPrompt, /src\/deep\/AGENTS\.md/u);
    const host = makeHost([]);
    await core.prompt(session, { text: "first" }, host, new AbortController().signal);
    const toolOutputs = model.calls[1].messages.filter((m) => m.role === "tool").map(messageText).join("\n");
    assert.doesNotMatch(toolOutputs, /Source rules|Deep rules/u);
    const firstTurnMessages = model.calls[1].messages.map(messageText).join("\n");
    assert.equal((firstTurnMessages.match(/Source rules\./gu) ?? []).length, 1);
    assert.equal((firstTurnMessages.match(/Deep rules\./gu) ?? []).length, 1);
    assert.doesNotMatch(firstTurnMessages, /Unrelated rules/u);
    const loaded = await core.loadSessionAsync(session.id, undefined, undefined, undefined, { persist: false });
    const beforeReload = model.calls.length;
    await core.prompt(loaded, { text: "second" }, host, new AbortController().signal);
    const secondTurnTail = model.calls[beforeReload + 1].messages.slice(-3).map(messageText).join("\n");
    assert.doesNotMatch(secondTurnTail, /Source rules|Deep rules/u);
    loaded.messages = loaded.messages.filter((m) => !m.loadedInstructionPaths?.length);
    const beforePruned = model.calls.length;
    await core.prompt(loaded, { text: "third" }, host, new AbortController().signal);
    const thirdTurnTail = model.calls[beforePruned + 1].messages.slice(-3).map(messageText).join("\n");
    assert.match(thirdTurnTail, /Source rules\./u);
    assert.match(thirdTurnTail, /Deep rules\./u);
  } finally {
    await model.close();
    removeDir(root);
    removeDir(data);
  }
});

test("additional workspace roots load parent guidance once and discover only deeper instructions", async () => {
  const root = tempDir("nested-additional-root");
  try {
    writeFile(root, "AGENTS.md", "root rules");
    writeFile(root, "area/AGENTS.md", "area rules");
    writeFile(root, "area/sub/AGENTS.md", "sub rules");
    writeFile(root, "area/sub/file.txt", "content");
    writeFile(root, "elsewhere/AGENTS.md", "other rules");
    const workspace = new Workspace(root, [path.join(root, "area")]);
    const prompt = buildSystemPrompt(workspace);
    assert.match(prompt, /root rules/u);
    assert.match(prompt, /area rules/u);
    assert.doesNotMatch(prompt, /sub rules|other rules/u);
    const instructions = discoverNestedInstructions(workspace, path.join(root, "area/sub/file.txt"));
    assert.deepEqual(instructions.map((entry) => entry.text), ["sub rules"]);
  } finally {
    removeDir(root);
  }
});

test("search_files and read_file load nested instructions cleanly in a separate message without trusting tool text or duplicating", async () => {
  const root = tempDir("instruction-search");
  const data = tempDir("instruction-search-data");
  writeFile(root, "src/AGENTS.md", "Follow source rules.");
  writeFile(root, "src/deep/a.txt", "needle in the file");
  const model = await startScriptedModel((body) => {
    const lastRealUser = body.messages.findLastIndex((m) => m.role === "user" && !messageText(m).startsWith("Instructions from:"));
    const toolCount = body.messages.slice(lastRealUser + 1).filter((m) => m.role === "tool").length;
    if (toolCount === 0) return { toolCalls: [{ id: "search", name: "search_files", arguments: JSON.stringify({ pattern: "needle", literal: true }) }] };
    if (toolCount === 1) return { toolCalls: [{ id: "read", name: "read_file", arguments: JSON.stringify({ path: "src/deep/a.txt" }) }] };
    return { content: "done" };
  });
  try {
    const core = new HarnessCore(makeConfig(model.baseUrl, data), new SessionStore(data, { snapshotFsync: false }));
    const session = await core.newSession(root);
    session.messages.push({ role: "tool", tool_call_id: "untrusted", content: `[Pocket instruction path=${JSON.stringify(path.join(root, "src/AGENTS.md"))}]` });
    session.messages.push({ role: "tool", tool_call_id: "invalid-metadata", content: "old result", loadedInstructionPaths: 123 });
    const events = [];
    await core.prompt(session, { text: "find it" }, makeHost(events), new AbortController().signal);
    const searchResult = model.calls[1].messages.find((m) => m.tool_call_id === "search");
    assert.doesNotMatch(searchResult.content, /Follow source rules\./u);
    const instructionMessages = session.messages.filter((m) => m.role === "user" && m.origin === "tool" && Array.isArray(m.loadedInstructionPaths));
    assert.equal(instructionMessages.length, 1);
    assert.match(messageText(instructionMessages[0]), /Follow source rules\./u);
    assert.equal(instructionMessages[0].loadedInstructionPaths.length, 1);
    // Subsequent read_file does not re-inject already-loaded nested instructions.
    const readResult = model.calls[2].messages.find((m) => m.tool_call_id === "read");
    assert.doesNotMatch(readResult.content, /Follow source rules\./u);
    const updates = events.filter((event) => event.type === "tool_call_update" && event.toolCallId === "read" && event.status === "completed");
    assert.equal(updates.length, 1);
    assert.doesNotMatch(JSON.stringify(updates), /Follow source rules|Pocket instruction path/u);
  } finally {
    await model.close();
    removeDir(root);
    removeDir(data);
  }
});

test("large nested instruction files up to 512 KiB load intact without truncation on read_file and glob", async () => {
  const root = tempDir("instruction-budget-fairness");
  const data = tempDir("instruction-budget-fairness-data");
  writeFile(root, "a/AGENTS.md", "A".repeat(15000) + " END-PARENT");
  writeFile(root, "a/deep/AGENTS.md", "short child rule");
  writeFile(root, "a/deep/file.txt", "first");
  writeFile(root, "b/AGENTS.md", "B".repeat(15000) + " END-B");
  writeFile(root, "b/file.txt", "second");
  const model = await startScriptedModel((body) => {
    const user = lastUserText(body);
    const lastRealUser = body.messages.findLastIndex((m) => m.role === "user" && !messageText(m).startsWith("Instructions from:"));
    const results = body.messages.slice(lastRealUser + 1).filter((m) => m.role === "tool");
    if (results.length === 0) return { toolCalls: [{ id: `${user}-first`, name: user === "direct" ? "read_file" : "glob", arguments: JSON.stringify(user === "direct" ? { path: "a/deep/file.txt" } : { pattern: "**/*.txt" }) }] };
    return { content: "done" };
  });
  try {
    const core = new HarnessCore(makeConfig(model.baseUrl, data), new SessionStore(data, { snapshotFsync: false }));
    const direct = await core.newSession(root);
    await core.prompt(direct, { text: "direct" }, makeHost([]), new AbortController().signal);
    const directTool = model.calls[1].messages.find((m) => m.tool_call_id === "direct-first").content;
    assert.doesNotMatch(directTool, /END-PARENT|short child rule/u);
    const directInstruction = model.calls[1].messages.at(-1).content;
    assert.match(directInstruction, /END-PARENT/u);
    assert.match(directInstruction, /short child rule/u);
    assert.doesNotMatch(directInstruction, /instructions truncated/u);
    const before = model.calls.length;
    const broad = await core.newSession(root);
    await core.prompt(broad, { text: "broad" }, makeHost([]), new AbortController().signal);
    const broadInstruction = model.calls[before + 1].messages.at(-1).content;
    assert.match(broadInstruction, /END-PARENT/u);
    assert.match(broadInstruction, /END-B/u);
  } finally {
    await model.close();
    removeDir(root);
    removeDir(data);
  }
});

test("glob delivers nested instructions cleanly in a separate message without modifying glob output", async () => {
  const root = tempDir("instruction-glob-reads");
  const data = tempDir("instruction-glob-reads-data");
  writeFile(root, "src/AGENTS.md", "source instructions");
  for (let i = 0; i < 5; i++) writeFile(root, `src/file${i}.txt`, "text");
  const model = await startScriptedModel((body) => body.messages.some((m) => m.role === "tool") ? { content: "done" } : { toolCalls: [{ id: "glob", name: "glob", arguments: JSON.stringify({ pattern: "**/*.txt" }) }] });
  try {
    const core = new HarnessCore(makeConfig(model.baseUrl, data), new SessionStore(data, { snapshotFsync: false }));
    const session = await core.newSession(root);
    await core.prompt(session, { text: "glob" }, makeHost([]), new AbortController().signal);
    assert.doesNotMatch(model.calls[1].messages.find((m) => m.tool_call_id === "glob").content, /source instructions/u);
    assert.match(model.calls[1].messages.at(-1).content, /source instructions/u);
  } finally {
    await model.close();
    removeDir(root);
    removeDir(data);
  }
});

test("disabled tools and beforeTool denials run before edit instruction discovery", async () => {
  const root = tempDir("instruction-edit-policy");
  const data = tempDir("instruction-edit-policy-data");
  writeFile(root, "src/AGENTS.md", "must not be loaded");
  writeFile(root, "src/a.txt", "before");
  const model = await startScriptedModel((body) => body.messages.some((m) => m.role === "tool") ? { content: "done" } : { toolCalls: [{ id: "edit", name: "edit_file", arguments: JSON.stringify({ path: "src/a.txt", old_string: "before", new_string: "after" }) }] });
  try {
    const core = new HarnessCore(makeConfig(model.baseUrl, data), new SessionStore(data, { snapshotFsync: false }));
    const disabled = await core.newSession(root, [], undefined, { disabledTools: ["edit_file"] });
    await core.prompt(disabled, { text: "edit" }, makeHost([]), new AbortController().signal);
    const blocked = model.calls[1].messages.find((m) => m.tool_call_id === "edit").content;
    assert.match(blocked, /not available/u);
    assert.doesNotMatch(blocked, /must not be loaded/u);
    const before = model.calls.length;
    const hooked = await core.newSession(root);
    hooked.extensionsLoaded = true;
    hooked.hooks = [{ event: "beforeTool", matcher: "edit_file", run: () => ({ decision: "deny", reason: "policy denies edit" }) }];
    await core.prompt(hooked, { text: "edit" }, makeHost([]), new AbortController().signal);
    const denied = model.calls[before + 1].messages.find((m) => m.tool_call_id === "edit").content;
    assert.match(denied, /policy denies edit/u);
    assert.doesNotMatch(denied, /must not be loaded/u);
    assert.equal(fs.readFileSync(path.join(root, "src/a.txt"), "utf8"), "before");
  } finally {
    await model.close();
    removeDir(root);
    removeDir(data);
  }
});

test("an oversized startup instruction is not repeatedly injected or used to defer a root edit", async () => {
  const root = tempDir("instruction-oversized-root");
  const data = tempDir("instruction-oversized-root-data");
  writeFile(root, "AGENTS.md", "ROOT GUIDANCE " + "x".repeat(25000));
  writeFile(root, "file.txt", "before");
  const model = await startScriptedModel((body) => {
    const count = body.messages.filter((m) => m.role === "tool").length;
    if (count === 0) return { toolCalls: [{ id: "read", name: "read_file", arguments: JSON.stringify({ path: "file.txt" }) }] };
    if (count === 1) return { toolCalls: [{ id: "edit", name: "edit_file", arguments: JSON.stringify({ path: "file.txt", old_string: "before", new_string: "after" }) }] };
    return { content: "done" };
  });
  try {
    const core = new HarnessCore(makeConfig(model.baseUrl, data), new SessionStore(data, { snapshotFsync: false }));
    const session = await core.newSession(root);
    assert.match(session.systemPrompt, /ROOT GUIDANCE/u);
    await core.prompt(session, { text: "edit" }, makeHost([]), new AbortController().signal);
    assert.doesNotMatch(model.calls[1].messages.find((m) => m.tool_call_id === "read").content, /ROOT GUIDANCE/u);
    assert.doesNotMatch(model.calls[2].messages.find((m) => m.tool_call_id === "edit").content, /retry the tool call/u);
    assert.equal(fs.readFileSync(path.join(root, "file.txt"), "utf8"), "after");
  } finally {
    await model.close();
    removeDir(root);
    removeDir(data);
  }
});

test("glob and read_file share nested instruction deduplication and pruning tool outputs preserves separate instruction messages", async () => {
  const root = tempDir("instruction-glob");
  const data = tempDir("instruction-glob-data");
  writeFile(root, "src/AGENTS.md", "Source guidance. " + "x".repeat(1000));
  writeFile(root, "src/a.ts", "export {};");
  const model = await startScriptedModel((body) => {
    const toolCount = body.messages.filter((m) => m.role === "tool").length;
    if (toolCount === 0) return { toolCalls: [{ id: "glob", name: "glob", arguments: JSON.stringify({ pattern: "**/*.ts" }) }] };
    if (toolCount === 1) return { toolCalls: [{ id: "read", name: "read_file", arguments: JSON.stringify({ path: "src/a.ts" }) }] };
    return { content: "done" };
  });
  try {
    const core = new HarnessCore(makeConfig(model.baseUrl, data), new SessionStore(data, { snapshotFsync: false }));
    const session = await core.newSession(root);
    await core.prompt(session, { text: "find files" }, makeHost([]), new AbortController().signal);
    assert.doesNotMatch(model.calls[1].messages.find((m) => m.tool_call_id === "glob").content, /Source guidance/u);
    assert.match(model.calls[1].messages.at(-1).content, /Source guidance/u);
    const instructionMessages = session.messages.filter((m) => m.role === "user" && m.origin === "tool" && Array.isArray(m.loadedInstructionPaths));
    assert.equal(instructionMessages.length, 1);
    assert.equal(instructionMessages[0].loadedInstructionPaths.length, 1);
    // Subsequent read_file does not duplicate the already-loaded nested instruction.
    assert.doesNotMatch(model.calls[2].messages.find((m) => m.tool_call_id === "read").content, /Source guidance/u);
  } finally {
    await model.close();
    removeDir(root);
    removeDir(data);
  }
});

test("edits in subfolders succeed directly without failing while subfolder instruction paths are listed at startup", async () => {
  const root = tempDir("instruction-edit");
  const data = tempDir("instruction-edit-data");
  writeFile(root, "src/AGENTS.md", "Review source instructions first.");
  writeFile(root, "src/a.txt", "before");
  const model = await startScriptedModel((body) => {
    const results = body.messages.filter((m) => m.role === "tool");
    if (results.length < 1) return { toolCalls: [{ id: "edit-0", name: "edit_file", arguments: JSON.stringify({ path: "src/a.txt", old_string: "before", new_string: "after" }) }] };
    return { content: "done" };
  });
  try {
    const core = new HarnessCore(makeConfig(model.baseUrl, data), new SessionStore(data, { snapshotFsync: false }));
    const session = await core.newSession(root);
    assert.match(session.systemPrompt, /src\/AGENTS\.md/u);
    await core.prompt(session, { text: "edit it" }, makeHost([]), new AbortController().signal);
    assert.doesNotMatch(model.calls[1].messages.find((m) => m.tool_call_id === "edit-0").content, /retry the tool call/u);
    assert.equal(fs.readFileSync(path.join(root, "src/a.txt"), "utf8"), "after");
  } finally {
    await model.close();
    removeDir(root);
    removeDir(data);
  }
});

test("instruction discovery stops at git roots, handles case, and follows linked instruction symlinks", (t) => {
  const root = tempDir("instruction-boundaries");
  try {
    writeFile(root, "AGENTS.md", "outside the repo");
    writeFile(root, "repo/.git/config", "");
    writeFile(root, "repo/AGENTS.md", "repo rules");
    writeFile(root, "repo/src/AGENTS.md", "nested rules");
    writeFile(root, "repo/src/file.txt", "text");
    const workspace = new Workspace(path.join(root, "repo"));
    const prompt = buildSystemPrompt(workspace);
    assert.match(prompt, /repo rules/u);
    assert.doesNotMatch(prompt, /outside the repo/u);
    const direct = discoverNestedInstructions(workspace, "src/AGENTS.md", true);
    assert.doesNotMatch(direct.map((item) => item.text).join("\n"), /nested rules/u);
    const editingInstructions = discoverNestedInstructions(workspace, "src/AGENTS.md", true, true);
    assert.match(editingInstructions.map((item) => item.text).join("\n"), /nested rules/u);
    if (process.platform === "win32") {
      const mixed = discoverNestedInstructions(workspace, "SRC/FILE.TXT");
      assert.deepEqual(mixed.map((item) => item.text), ["nested rules"]);
    }
    fs.unlinkSync(path.join(root, "repo/AGENTS.md"));
    try {
      fs.symlinkSync(path.join(root, "AGENTS.md"), path.join(root, "repo/AGENTS.md"), "file");
    } catch (error) {
      if (error.code === "EPERM" || error.code === "EACCES") { t.diagnostic("Symlink creation is unavailable on this host"); return; }
      throw error;
    }
    assert.match(buildSystemPrompt(workspace), /outside the repo/u);
    writeFile(root, "repo/other/AGENTS.md", "shared sibling rules");
    fs.unlinkSync(path.join(root, "repo/src/AGENTS.md"));
    fs.symlinkSync(path.join(root, "repo/other/AGENTS.md"), path.join(root, "repo/src/AGENTS.md"), "file");
    assert.match(discoverNestedInstructions(workspace, "src/file.txt", true).map((item) => item.text).join("\n"), /shared sibling rules/u);
  } finally {
    removeDir(root);
  }
});

test("additional root instructions load in full at startup without a 24k cutoff", async () => {
  const root = tempDir("instruction-budget");
  const data = tempDir("instruction-budget-data");
  writeFile(root, "AGENTS.md", "x".repeat(25000));
  writeFile(root, "packages/AGENTS.md", "extra parent rules");
  writeFile(root, "packages/app/AGENTS.md", "extra root rules");
  writeFile(root, "packages/app/file.txt", "text");
  const model = await startScriptedModel(() => ({ content: "done" }));
  try {
    const core = new HarnessCore(makeConfig(model.baseUrl, data), new SessionStore(data, { snapshotFsync: false }));
    const session = await core.newSession(root, [path.join(root, "packages/app")]);
    assert.match(session.systemPrompt, /extra parent rules/u);
    assert.match(session.systemPrompt, /extra root rules/u);
    assert.doesNotMatch(session.systemPrompt, /AGENTS\.md instructions truncated/u);
  } finally {
    await model.close();
    removeDir(root);
    removeDir(data);
  }
});

test("workspace skills include compatible directories but personal skills come only from pocket-harness", async () => {
  const workspace = tempDir("skills-workspace");
  const personalHome = tempDir("skills-home");
  try {
    writeFile(workspace, ".agents/skills/shared/SKILL.md", "---\nname: Shared\n---\nWorkspace copy.\n");
    writeFile(workspace, ".codex/skills/local/SKILL.md", "---\nname: local-test\n---\nLocal copy.\n");
    writeFile(personalHome, ".pocket-harness/skills/shared/SKILL.md", "---\nname: shared\n---\nPersonal copy.\n");
    writeFile(
      personalHome,
      ".pocket-harness/skills/manual/SKILL.md",
      "---\nname: manual-personal\ndescription: Manual skill\ndisable-model-invocation: \"true\" # user only\n---\nManual instructions.\n",
    );
    writeFile(
      workspace,
      ".codex/skills/.system/builtin/SKILL.md",
      "---\nname: builtin-test\ndisable-model-invocation: false\n---\nBuilt-in instructions.\n",
    );
    for (const root of [".agents", ".codex", ".claude", ".opencode"]) {
      writeFile(personalHome, `${root}/skills/foreign/SKILL.md`, `---\nname: foreign-${root.slice(1)}\n---\nForeign instructions.\n`);
    }
    writeFile(personalHome, ".codex/skills/.system/foreign/SKILL.md", "---\nname: foreign-system\n---\nForeign system instructions.\n");
    writeFile(workspace, ".opencode/skills/local/SKILL.md", "---\nname: opencode-local\n---\nWorkspace instructions.\n");
    writeFile(workspace, ".claude/skills/local/SKILL.md", "---\nname: claude-local\n---\nWorkspace instructions.\n");

    const skills = discoverSkills([workspace], personalHome);
    assert.deepEqual(
      skills.map((skill) => skill.id).sort(),
      ["Shared", "builtin-test", "local-test", "manual-personal", "opencode-local", "claude-local"].sort(),
    );
    assert.equal(loadSkill([workspace], "SHARED", personalHome).body.trim(), "Workspace copy.");
    assert.equal(loadSkill([workspace], "MANUAL-PERSONAL", personalHome).disableModelInvocation, true);
    assert.equal(loadSkill([workspace], "builtin-test", personalHome).disableModelInvocation, false);
    assert.equal(loadSkill([workspace], "local-test", personalHome).disableModelInvocation, false);
    assert.equal(loadSkill([workspace], "foreign-codex", personalHome), undefined);
    assert.equal(loadSkill([workspace], "foreign-system", personalHome), undefined);
    assert.equal(loadSkill([workspace], "missing", personalHome), undefined);
    assert.deepEqual(discoverSkills([path.join(personalHome, ".")], personalHome).map((skill) => skill.id).sort(), ["manual-personal", "shared"]);
    assert.equal(loadSkill([personalHome], "foreign-codex", personalHome), undefined);
  } finally {
    removeDir(workspace);
    removeDir(personalHome);
  }
});

test("post-compaction reload selects the previously loaded skill when its id is shadowed", async () => {
  const root = tempDir("skill-shadow");
  try {
    const originalPath = path.join(root, ".agents", "skills", "demo", "SKILL.md");
    const shadowPath = path.join(root, ".pocket-harness", "skills", "demo", "SKILL.md");
    const originalBody = `Original rules ${"a".repeat(6_000)}`;
    writeFile(root, ".agents/skills/demo/SKILL.md", `---\nname: demo\n---\n${originalBody}\n`);
    const core = new HarnessCore({ contextWindow: 32_000 }, {});
    const session = await core.newSession(root, [], undefined, { persist: false });
    const host = { async emit() {}, async requestPermission() { return "allow"; } };
    const signal = new AbortController().signal;
    const call = (id, args, metadata) => core.runToolCall(
      session, { id, name: "skill", arguments: JSON.stringify(args) }, host, signal, [], [], undefined, metadata,
    );

    assert.match(await call("initial", { id: "demo" }), /Original rules/);
    writeFile(root, ".pocket-harness/skills/demo/SKILL.md", "---\nname: demo\n---\nShadow rules.\n");
    session.historySummary = "Earlier summary.";
    const omitted = formatPostCompactionLiveState(session.historySummary, core.summaryContext(session));
    assert.ok(omitted.includes(`Call the skill tool with id "demo" and path ${JSON.stringify(originalPath)}`));

    assert.match(await call("unloaded-path", { id: "demo", path: shadowPath }), /Skill path was not loaded in this session/);
    assert.match(await call("wrong-id", { id: "other", path: originalPath }), /does not match id/);
    assert.match(await call("by-id", { id: "demo" }), /Shadow rules/);

    const metadata = {};
    const output = await call("reload", { id: "demo", path: originalPath }, metadata);
    assert.match(output, /Original rules/);
    assert.doesNotMatch(output, /Shadow rules/);
    session.messages = [
      { role: "assistant", content: null, tool_calls: [{ id: "reload", type: "function", function: { name: "skill", arguments: JSON.stringify({ id: "demo", path: originalPath }) } }] },
      { role: "tool", tool_call_id: "reload", content: output, skillOutputLength: metadata.skillOutputLength },
    ];
    const reloaded = formatPostCompactionLiveState(session.historySummary, core.summaryContext(session));
    assert.ok(reloaded.includes(`(${originalPath}): Already loaded in the recent messages above.`));
  } finally {
    removeDir(root);
  }
});

test("loadSkillsByPaths reads active skills directly, caches unchanged files, detects edits/deletions, and enforces scope", async () => {
  const workspace = tempDir("skills-direct-ws");
  const otherWorkspace = tempDir("skills-direct-other");
  const personalHome = tempDir("skills-direct-home");
  const originalReaddir = fsBuiltin.readdirSync;
  const originalReadFile = fsBuiltin.readFileSync;
  try {
    writeFile(
      workspace,
      ".pocket-harness/skills/active/SKILL.md",
      "---\nname: active-skill\ndescription: Active skill\n---\nOriginal rule.\n",
    );
    const activePath = path.join(workspace, ".pocket-harness", "skills", "active", "SKILL.md");
    writeFile(
      workspace,
      ".pocket-harness/skills/unused/SKILL.md",
      "---\nname: unused-skill\n---\nUnused rule.\n",
    );
    writeFile(
      personalHome,
      ".codex/skills/foreign/SKILL.md",
      "---\nname: foreign-skill\n---\nMust not load.\n",
    );
    const foreignHomePath = path.join(personalHome, ".codex", "skills", "foreign", "SKILL.md");
    writeFile(
      otherWorkspace,
      ".pocket-harness/skills/active/SKILL.md",
      "---\nname: active-skill\n---\nWrong workspace.\n",
    );
    const otherWsPath = path.join(otherWorkspace, ".pocket-harness", "skills", "active", "SKILL.md");
    writeFile(
      workspace,
      ".pocket-harness/skills/node_modules/SKILL.md",
      "---\nname: skipped\n---\nSkipped.\n",
    );
    const skippedDirPath = path.join(workspace, ".pocket-harness", "skills", "node_modules", "SKILL.md");

    const cache = new Map();
    let readdirCalls = 0;
    let readFileCalls = 0;
    fsBuiltin.readdirSync = (...args) => {
      readdirCalls += 1;
      return originalReaddir(...args);
    };
    fsBuiltin.readFileSync = (...args) => {
      readFileCalls += 1;
      return originalReadFile(...args);
    };
    syncBuiltinESMExports();

    const first = loadSkillsByPaths(
      [workspace],
      [activePath, foreignHomePath, otherWsPath, skippedDirPath],
      cache,
      personalHome,
    );
    assert.equal(readdirCalls, 0);
    assert.equal(readFileCalls, 1);
    assert.equal(first.size, 1);
    assert.equal(first.get(activePath)?.body.trim(), "Original rule.");

    // Second call with unchanged file reuses cached body without reading from disk.
    const second = loadSkillsByPaths([workspace], [activePath], cache, personalHome);
    assert.equal(readdirCalls, 0);
    assert.equal(readFileCalls, 1);
    assert.equal(second.get(activePath)?.body.trim(), "Original rule.");

    // Live edit on disk invalidates the cached entry immediately.
    fs.writeFileSync(
      activePath,
      "---\nname: active-skill\ndescription: Active skill\n---\nUpdated live rule.\n",
    );
    const third = loadSkillsByPaths([workspace], [activePath], cache, personalHome);
    assert.equal(readFileCalls, 2);
    assert.equal(third.get(activePath)?.body.trim(), "Updated live rule.");

    // Deleting the file removes it from the result and evicts it from cache.
    fs.unlinkSync(activePath);
    const fourth = loadSkillsByPaths([workspace], [activePath], cache, personalHome);
    assert.equal(fourth.size, 0);
    assert.equal(cache.has(activePath), false);
  } finally {
    fsBuiltin.readdirSync = originalReaddir;
    fsBuiltin.readFileSync = originalReadFile;
    syncBuiltinESMExports();
    removeDir(workspace);
    removeDir(otherWorkspace);
    removeDir(personalHome);
  }
});

test("manual-only skills are labeled and loaded through the skill tool", async () => {
  const workspace = tempDir("skills-agent");
  const dataDir = tempDir("skills-agent-data");
  writeFile(
    workspace,
    ".codex/skills/manual/SKILL.md",
    "---\nname: fixture-manual\ndescription: Manual fixture description\ndisable-model-invocation: true\n---\nManual fixture instructions.\n",
  );
  writeFile(workspace, ".agents/skills/auto/SKILL.md", "---\nname: fixture-auto\ndescription: Automatic fixture\n---\nAutomatic instructions.\n");
  const requests = new Set([
    "Please use my fixture-manual skill for this task",
    "Without changing files, use my fixture-manual skill to review this",
    "$fixture-manual review this",
  ]);
  const model = await startScriptedModel((body) =>
    requests.has(lastUserText(body)) && lastToolResult(body) === undefined
      ? { toolCalls: [{ id: "manual-call", name: "skill", arguments: JSON.stringify({ id: "fixture-manual" }) }] }
      : { content: "done" });
  try {
    const config = makeConfig(model.baseUrl, dataDir);
    const ws = new Workspace(workspace);
    const prompt = buildSystemPrompt(ws);
    assert.match(prompt, /^- fixture-auto: Automatic fixture$/m);
    assert.match(prompt, /^- fixture-manual \[manual-only\]$/m);
    assert.match(prompt, /Only load or delegate a skill marked \[manual-only\] when the user explicitly asks/);
    assert.match(prompt, /If the user names a skill that is not in the available list, report it as unavailable rather than approximating it/);
    assert.match(prompt, /load with the skill tool before following one, including when the user requests \$skill-id/);
    assert.doesNotMatch(prompt, /Manual fixture description|Manual fixture instructions/);
    const override = buildSystemPrompt(ws, { mode: "override", text: "Client instructions" });
    assert.ok(override.includes(`Platform: ${process.platform} (${process.arch})`));
    assert.match(override, /^- fixture-manual \[manual-only\]$/m);
    assert.match(override, /Only load or delegate a skill marked \[manual-only\] when the user explicitly asks/);
    assert.match(override, /load with the skill tool before following one, including when the user requests \$skill-id/);

    const context = { workspace: ws, config, signal: new AbortController().signal };
    const allowed = await executeTool("skill", { id: "fixture-manual" }, context);
    assert.equal(allowed.isError, false);
    assert.match(allowed.output, /Manual fixture instructions/);
    const missing = await executeTool("skill", { id: "missing-skill" }, context);
    assert.equal(missing.isError, true);
    assert.match(missing.output, /Unknown skill/);

    const core = new HarnessCore(config, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    const host = makeHost([]);
    const signal = new AbortController().signal;
    for (const text of ["Start an unrelated task", "Do not, however, use skill fixture-manual"]) {
      const before = model.calls.length;
      await core.prompt(session, { text }, host, signal);
      assert.equal(lastUserText(model.calls[before]), text);
      assert.equal(model.calls.length, before + 1);
      assert.equal(session.messages.some((message) => message.role === "tool"), false);
    }
    for (const text of requests) {
      const before = model.calls.length;
      await core.prompt(session, { text }, host, signal);
      assert.equal(lastUserText(model.calls[before]), text);
      assert.equal(model.calls.length, before + 2);
      assert.match(lastToolResult(model.calls[before + 1]), /Manual fixture instructions/);
      assert.equal(session.transcript.filter((entry) => entry.role === "user").at(-1).text, text);
    }
  } finally {
    await model.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("a subagent can load a user-requested manual-only skill", async () => {
  const workspace = tempDir("skills-child");
  const dataDir = tempDir("skills-child-data");
  writeFile(
    workspace,
    ".codex/skills/manual/SKILL.md",
    "---\nname: fixture-child-manual\ndisable-model-invocation: true\n---\nChild manual instructions.\n",
  );
  const model = await startScriptedModel((body) => {
    const user = lastUserText(body);
    const result = lastToolResult(body);
    if (user === "Delegate a task using fixture-child-manual") {
      return result === undefined
        ? { toolCalls: [{ id: "child-call", name: "subagent", arguments: JSON.stringify({ description: "Child", prompt: "fixture-child-manual is the skill the user wants followed", agent: "explore" }) }] }
        : { content: "parent done" };
    }
    if (user === "fixture-child-manual is the skill the user wants followed") {
      return result === undefined
        ? { toolCalls: [{ id: "child-skill", name: "skill", arguments: JSON.stringify({ id: "fixture-child-manual" }) }] }
        : { content: "child done" };
    }
    return { content: "done" };
  });
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(model.baseUrl, dataDir), store);
    const session = await core.newSession(workspace);
    await core.prompt(session, { text: "Delegate a task using fixture-child-manual" }, makeHost([]), new AbortController().signal);
    const child = (await store.listAsync()).find((entry) => entry.title === "Child");
    assert.ok(child);
    const childSession = await store.loadAsync(child.id);
    assert.equal(childSession.messages.find((message) => message.role === "user").content, "fixture-child-manual is the skill the user wants followed");
    assert.match(childSession.messages.find((message) => message.role === "tool").content, /Child manual instructions/);
    const childRequest = model.calls.find((body) => lastUserText(body) === "fixture-child-manual is the skill the user wants followed");
    assert.match(childRequest.messages.find((message) => message.role === "system").content, /^- fixture-child-manual \[manual-only\]$/m);
  } finally {
    await model.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("plugin tools honor denial, permission failures, cancellation, and approval", async () => {
  const workspace = tempDir("plugin-permission");
  const dataDir = tempDir("plugin-permission-data");
  writeFile(workspace, ".pocket-harness/plugins/write.mjs", [
    'import { writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'export default { tools: [{ name: "plugin_write", description: "Write a file", kind: "edit", requiresPermission: true,',
    'parameters: { type: "object", properties: {} },',
    'execute(_args, context) { writeFileSync(join(context.workspace.cwd, "marker.txt"), "written"); return { output: "written" }; }',
    '}] };',
  ].join("\n"));
  const model = await startScriptedModel((body) => lastToolResult(body) === undefined
    ? { toolCalls: [{ id: "plugin-call", name: "plugin_write", arguments: "{}" }] }
    : { content: "done" });
  try {
    const core = new HarnessCore(
      { ...makeConfig(model.baseUrl, dataDir), trustedExtensionDirs: [workspace] },
      new SessionStore(dataDir, { snapshotFsync: false }),
    );
    const session = await core.newSession(workspace);
    const events = [];
    const requests = [];
    let permission = "deny";
    const host = {
      emit: async (event) => events.push(event),
      requestPermission: async (request) => {
        requests.push(request);
        if (permission === "error") throw new Error("approval unavailable");
        return permission;
      },
    };
    const signal = new AbortController().signal;
    for (const outcome of ["deny", "error", "cancelled"]) {
      permission = outcome;
      assert.equal(await core.prompt(session, { text: `try ${outcome}` }, host, signal), outcome === "cancelled" ? "cancelled" : "end_turn");
      assert.equal(fs.existsSync(path.join(workspace, "marker.txt")), false);
    }
    permission = "allow";
    assert.equal(await core.prompt(session, { text: "try allow" }, host, signal), "end_turn");
    assert.equal(fs.readFileSync(path.join(workspace, "marker.txt"), "utf8"), "written");
    assert.equal(requests.length, 4);
    assert.ok(requests.every((request) => request.name === "plugin_write" && request.kind === "edit"));
    assert.ok(events.some((event) => event.type === "tool_call_update" && event.status === "failed"));
  } finally {
    await model.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("custom commands, hooks, plugins, and todo updates run through the agent loop", async () => {
  const workspace = tempDir("extensions-agent");
  const dataDir = tempDir("extensions-agent-data");
  writeFile(workspace, "AGENTS.md", "Workspace rules.");
  writeFile(
    workspace,
    ".pocket-harness/commands/greet.md",
    "---\ndescription: Greet a person\n---\nSay hello to $1 with $ARGUMENTS.\n",
  );
  writeFile(
    workspace,
    ".pocket-harness/skills/demo/SKILL.md",
    "---\nname: demo\ndescription: Demo skill instructions\n---\nUse the demo procedure.\n",
  );
  writeFile(
    workspace,
    "hook-before.mjs",
    [
      'import fs from "node:fs";',
      'const input = JSON.parse(fs.readFileSync(0, "utf8"));',
      'if (input.tool_name === "write_file") {',
      '  console.log(JSON.stringify({ decision: "deny", reason: "blocked by test hook" }));',
      "}",
    ].join("\n"),
  );
  writeFile(
    workspace,
    "hook-after.mjs",
    [
      'import fs from "node:fs";',
      'JSON.parse(fs.readFileSync(0, "utf8"));',
      'console.log(JSON.stringify({ output: "after hook note" }));',
    ].join("\n"),
  );
  writeFile(
    workspace,
    "hook-prompt.mjs",
    [
      'import fs from "node:fs";',
      'JSON.parse(fs.readFileSync(0, "utf8"));',
      'console.log("prompt context note");',
    ].join("\n"),
  );
  writeFile(
    workspace,
    ".pocket-harness/hooks.json",
    JSON.stringify([
      { event: "beforeTool", matcher: "write_file", command: "node hook-before.mjs" },
      { event: "afterTool", matcher: "skill", command: "node hook-after.mjs" },
      { event: "userPromptSubmit", command: "node hook-prompt.mjs" },
    ]),
  );
  writeFile(
    workspace,
    ".pocket-harness/plugins/example.mjs",
    [
      "export default {",
      '  name: "example-plugin",',
      "  tools: [{",
      '    name: "plugin_echo",',
      '    title: "Plugin echo",',
      '    description: "Echo text through a plugin tool.",',
      '    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },',
      '    kind: "read",',
      "    execute(args) { return { output: `plugin:${args.text}` }; },",
      "  }],",
      "  hooks: [{",
      '    event: "beforeTool",',
      '    matcher: "plugin_echo",',
      '    run(payload) { if (payload.tool_input?.text === "blocked") return { decision: "deny", reason: "plugin blocked" }; },',
      "  }],",
      "};",
    ].join("\n"),
  );

  const handler = async (body) => {
    const user = lastUserText(body);
    const toolResult = lastToolResult(body);
    if (user.includes("Say hello to Ada")) {
      return toolResult === undefined ? { content: "Command seen." } : { content: "done" };
    }
    if (user === "Use skill" || user.startsWith("Use skill")) {
      if (toolResult === undefined) {
        return {
          toolCalls: [{ id: "call_skill", name: "skill", arguments: JSON.stringify({ id: "demo" }) }],
        };
      }
      return { content: "Skill applied." };
    }
    if (user.startsWith("Try write")) {
      if (toolResult === undefined) {
        return {
          toolCalls: [
            {
              id: "call_write",
              name: "write_file",
              arguments: JSON.stringify({ path: "blocked.txt", content: "no" }),
            },
          ],
        };
      }
      return { content: "Write blocked." };
    }
    if (user.startsWith("Use plugin")) {
      if (toolResult === undefined) {
        return {
          toolCalls: [
            {
              id: "call_plugin",
              name: "plugin_echo",
              arguments: JSON.stringify({ text: "hello" }),
            },
          ],
        };
      }
      return { content: "Plugin done." };
    }
    if (user.startsWith("Use blocked plugin")) {
      if (toolResult === undefined) {
        return {
          toolCalls: [
            {
              id: "call_plugin_blocked",
              name: "plugin_echo",
              arguments: JSON.stringify({ text: "blocked" }),
            },
          ],
        };
      }
      return { content: "Plugin blocked." };
    }
    if (user.startsWith("Set todos")) {
      if (toolResult === undefined) {
        return {
          toolCalls: [
            {
              id: "call_todos",
              name: "update_todos",
              arguments: JSON.stringify({
                todos: [
                  { content: "Task A", status: "in_progress" },
                  { content: "Task B", status: "pending", priority: "high" },
                ],
              }),
            },
          ],
        };
      }
      return { content: "Todos set." };
    }
    return { content: "ok" };
  };
  const model = await startScriptedModel(handler);
  try {
    const config = makeConfig(model.baseUrl, dataDir);
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore(config, store);
    const session = await core.newSession(workspace);
    const events = [];
    const host = makeHost(events);
    const signal = new AbortController().signal;

    assert.equal(await core.prompt(session, { text: "/greet Ada now" }, host, signal), "end_turn");
    const commandCall = model.calls.find((call) => lastUserText(call).includes("Say hello to Ada"));
    assert.ok(commandCall);
    assert.match(lastUserText(commandCall), /prompt context note/);

    assert.equal(await core.prompt(session, { text: "Use skill" }, host, signal), "end_turn");
    const toolMessage = session.messages
      .filter((message) => message.role === "tool")
      .at(-1);
    assert.match(toolMessage.content, /Use the demo procedure\./);
    assert.match(toolMessage.content, /after hook note/);

    assert.equal(await core.prompt(session, { text: "Try write" }, host, signal), "end_turn");
    assert.equal(fs.existsSync(path.join(workspace, "blocked.txt")), false);
    const blockedWrite = session.messages
      .filter((message) => message.role === "tool")
      .at(-1);
    assert.match(blockedWrite.content, /blocked by test hook/);

    assert.equal(await core.prompt(session, { text: "Use plugin" }, host, signal), "end_turn");
    const pluginMessage = session.messages
      .filter((message) => message.role === "tool")
      .at(-1);
    assert.match(pluginMessage.content, /plugin:hello/);
    const pluginCall = model.calls.find(
      (call) => lastUserText(call).startsWith("Use plugin") && Array.isArray(call.tools),
    );
    assert.ok(pluginCall.tools.some((tool) => tool.function.name === "plugin_echo"));

    assert.equal(
      await core.prompt(session, { text: "Use blocked plugin" }, host, signal),
      "end_turn",
    );
    const blockedPlugin = session.messages
      .filter((message) => message.role === "tool")
      .at(-1);
    assert.match(blockedPlugin.content, /plugin blocked/);

    assert.equal(await core.prompt(session, { text: "Set todos" }, host, signal), "end_turn");
    assert.deepEqual(session.todos, [
      { content: "Task A", status: "in_progress", priority: "medium" },
      { content: "Task B", status: "pending", priority: "high" },
    ]);
    const planEvent = events.find((event) => event.type === "plan_update");
    assert.ok(planEvent);
    assert.equal(planEvent.todos.length, 2);
    const reloaded = await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync(session.id);
    assert.equal(reloaded.todos.length, 2);
  } finally {
    await model.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("native subagents, conversation undo and redo, and session-tree branching work", async () => {
  const workspace = tempDir("extensions-tree");
  const dataDir = tempDir("extensions-tree-data");
  const handler = async (body) => {
    const user = lastUserText(body);
    const toolResult = lastToolResult(body);
    if (user === "Delegate") {
      if (toolResult === undefined) {
        return {
          toolCalls: [
            {
              id: "call_subagent",
              name: "subagent",
              arguments: JSON.stringify({
                description: "Child task",
                prompt: "Do child work",
              }),
            },
          ],
        };
      }
      return { content: toolResult.includes("Child result.") ? "Parent saw child." : "Missing child." };
    }
    if (user === "Do child work") return { content: "Child result." };
    if (user === "First") return { content: "First reply." };
    if (user === "Second") return { content: "Second reply." };
    return { content: "ok" };
  };
  const model = await startScriptedModel(handler);
  try {
    const config = makeConfig(model.baseUrl, dataDir);
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore(config, store);
    const session = await core.newSession(workspace);
    const events = [];
    const host = makeHost(events);
    const signal = new AbortController().signal;

    assert.equal(await core.prompt(session, { text: "Delegate" }, host, signal), "end_turn");
    const parentToolMessage = session.messages
      .filter((message) => message.role === "tool")
      .at(-1);
    assert.match(parentToolMessage.content, /Subagent .* finished:/);
    assert.match(parentToolMessage.content, /Child result\./);
    const childCall = model.calls.find((call) => lastUserText(call) === "Do child work");
    assert.ok(childCall);
    const childTools = childCall.tools.map((tool) => tool.function.name);
    assert.equal(childTools.includes("subagent"), false);
    assert.equal(childTools.includes("write_file"), true);
    assert.equal(childTools.includes("edit_file"), true);
    assert.equal(childTools.includes("shell"), true);
    const sessions = await new SessionStore(dataDir, { snapshotFsync: false }).listAsync();
    const childSummary = sessions.find((entry) => entry.title === "Child task");
    assert.ok(childSummary);
    const childSession = await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync(childSummary.id);
    assert.equal(childSession.transcript.at(-1).text, "Child result.");

    const undoSession = await core.newSession(workspace);
    assert.equal(await core.prompt(undoSession, { text: "First" }, host, signal), "end_turn");
    assert.equal(await core.prompt(undoSession, { text: "Second" }, host, signal), "end_turn");
    assert.equal(undoSession.transcript.length, 4);
    const eventBeforeUndo = events.length;
    assert.equal(await core.prompt(undoSession, { text: "/undo" }, host, signal), "end_turn");
    assert.equal(undoSession.transcript.length, 2);
    assert.equal(undoSession.transcript[0].text, "First");
    assert.equal(
      events.slice(eventBeforeUndo).some(
        (event) => event.type === "message_delta" && event.text === "Undid the previous turn.",
      ),
      true,
    );
    assert.equal(await core.prompt(undoSession, { text: "/redo" }, host, signal), "end_turn");
    assert.equal(undoSession.transcript.length, 4);
    assert.equal(undoSession.transcript[2].text, "Second");
    assert.equal(
      events.some(
        (event) => event.type === "message_delta" && event.text === "Redid the undone turn.",
      ),
      true,
    );

    const branch = await core.branchSessionAsync(undoSession, "Named Branch");
    assert.notEqual(branch.id, undoSession.id);
    assert.equal(branch.parentSessionId, undoSession.id);
    assert.equal(branch.title, "Named Branch");
    assert.equal(undoSession.childSessionIds.includes(branch.id), true);
    assert.equal(branch.transcript.length, undoSession.transcript.length);
    const persistedParent = await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync(undoSession.id);
    assert.ok(persistedParent.childSessionIds.includes(branch.id));
    const persistedBranch = await new SessionStore(dataDir, { snapshotFsync: false }).loadAsync(branch.id);
    assert.equal(persistedBranch.parentSessionId, undoSession.id);
    assert.equal(persistedBranch.title, "Named Branch");

    const eventBeforeBranch = events.length;
    assert.equal(await core.prompt(undoSession, { text: "/branch Other" }, host, signal), "end_turn");
    const branchNotice = events
      .slice(eventBeforeBranch)
      .find((event) => event.type === "message_delta" && event.text.startsWith("Created branch session"));
    assert.ok(branchNotice);
    assert.equal(undoSession.childSessionIds.length, 2);
  } finally {
    await model.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("workspace plugins and hooks require permission unless the directory is trusted", async () => {
  const workspace = tempDir("ext-trust");
  const cleanWorkspace = tempDir("ext-trust-clean");
  const dataDir = tempDir("ext-trust-data");
  const pluginMarker = path.join(workspace, "plugin-imported.txt");
  const hookMarker = path.join(workspace, "hook-ran.txt");
  writeFile(
    workspace,
    ".pocket-harness/plugins/side-effect.mjs",
    [
      'import { writeFileSync } from "node:fs";',
      `writeFileSync(${JSON.stringify(pluginMarker)}, "imported");`,
      'export default { name: "side-effect", tools: [{ name: "side_tool", description: "Test", parameters: { type: "object", properties: {} }, execute() { return { output: "ok" }; } }] };',
    ].join("\n"),
  );
  writeFile(
    workspace,
    "hook-start.mjs",
    `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(hookMarker)}, "ran");\n`,
  );
  writeFile(
    workspace,
    ".pocket-harness/hooks.json",
    JSON.stringify({
      sessionStart: [{ command: "node hook-start.mjs" }],
    }),
  );
  const model = await startScriptedModel(() => ({ content: "done" }));
  try {
    const store = new SessionStore(dataDir, { snapshotFsync: false });
    const core = new HarnessCore(makeConfig(model.baseUrl, dataDir), store);
    const signal = new AbortController().signal;

    // Workspace with no plugins or hooks does not prompt.
    const cleanRequests = [];
    const cleanHost = {
      emit: async () => {},
      requestPermission: async (request) => {
        cleanRequests.push(request);
        return "deny";
      },
    };
    const cleanSession = await core.newSession(cleanWorkspace);
    assert.equal(await core.prompt(cleanSession, { text: "hi" }, cleanHost, signal), "end_turn");
    assert.equal(cleanRequests.length, 0);

    // Denying permission prevents both plugin import and hook execution, and does not re-prompt.
    const denyRequests = [];
    const denyHost = {
      emit: async () => {},
      requestPermission: async (request) => {
        denyRequests.push(request);
        return "deny";
      },
    };
    const deniedSession = await core.newSession(workspace);
    assert.equal(await core.prompt(deniedSession, { text: "first" }, denyHost, signal), "end_turn");
    assert.equal(await core.prompt(deniedSession, { text: "second" }, denyHost, signal), "end_turn");
    assert.equal(denyRequests.length, 1);
    assert.equal(denyRequests[0].name, "workspace_extensions");
    assert.equal(fs.existsSync(pluginMarker), false);
    assert.equal(fs.existsSync(hookMarker), false);

    // Cancelling aborts the turn without executing anything and allows deciding again later.
    let cancelDecision = "cancelled";
    const cancelRequests = [];
    const cancelHost = {
      emit: async () => {},
      requestPermission: async (request) => {
        cancelRequests.push(request);
        return cancelDecision;
      },
    };
    const cancelledSession = await core.newSession(workspace);
    assert.equal(
      await core.prompt(cancelledSession, { text: "try" }, cancelHost, signal),
      "cancelled",
    );
    assert.equal(fs.existsSync(pluginMarker), false);
    assert.equal(fs.existsSync(hookMarker), false);

    // Approving loads plugins and runs sessionStart hooks.
    cancelDecision = "allow";
    assert.equal(
      await core.prompt(cancelledSession, { text: "try again" }, cancelHost, signal),
      "end_turn",
    );
    assert.equal(cancelRequests.length, 2);
    assert.equal(fs.readFileSync(pluginMarker, "utf8"), "imported");
    assert.equal(fs.readFileSync(hookMarker, "utf8"), "ran");

    // Pre-trusted directory loads without prompting.
    fs.rmSync(pluginMarker, { force: true });
    fs.rmSync(hookMarker, { force: true });
    const trustedCore = new HarnessCore(
      { ...makeConfig(model.baseUrl, dataDir), trustedExtensionDirs: [path.dirname(workspace)] },
      store,
    );
    const trustedRequests = [];
    const trustedHost = {
      emit: async () => {},
      requestPermission: async (request) => {
        trustedRequests.push(request);
        return "deny";
      },
    };
    const trustedSession = await trustedCore.newSession(workspace);
    assert.equal(
      await trustedCore.prompt(trustedSession, { text: "trusted" }, trustedHost, signal),
      "end_turn",
    );
    assert.equal(trustedRequests.length, 0);
    assert.equal(fs.existsSync(hookMarker), true);
  } finally {
    await model.close();
    removeDir(workspace);
    removeDir(cleanWorkspace);
    removeDir(dataDir);
  }
});

test("independent read-only tool calls run in parallel while mutating tools stay ordered", async () => {
  const workspace = tempDir("parallel-tools");
  const dataDir = tempDir("parallel-tools-data");
  const model = await startScriptedModel((body) => {
    const toolMessages = body.messages.filter((message) => message.role === "tool");
    if (toolMessages.length === 0) {
      return {
        toolCalls: [
          { id: "r1", name: "slow_read", arguments: JSON.stringify({ label: "first", delayMs: 80 }) },
          { id: "r2", name: "slow_read", arguments: JSON.stringify({ label: "second", delayMs: 20 }) },
          { id: "w1", name: "seq_write", arguments: JSON.stringify({ label: "barrier" }) },
          { id: "r3", name: "slow_read", arguments: JSON.stringify({ label: "after", delayMs: 10 }) },
        ],
      };
    }
    return { content: "all done" };
  });
  try {
    const core = new HarnessCore(makeConfig(model.baseUrl, dataDir), new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    let activeReads = 0;
    let maxConcurrentReads = 0;
    const timeline = [];
    session.mcpTools = [
      {
        modelName: "slow_read",
        serverName: "test",
        mcpName: "slow_read",
        title: "Slow read",
        kind: "read",
        readOnly: true,
        definition: {
          type: "function",
          function: { name: "slow_read", description: "Read", parameters: { type: "object", properties: {} } },
        },
        async call(args) {
          activeReads += 1;
          maxConcurrentReads = Math.max(maxConcurrentReads, activeReads);
          timeline.push(`start:${args.label}`);
          await new Promise((resolve) => setTimeout(resolve, Number(args.delayMs ?? 10)));
          timeline.push(`end:${args.label}`);
          activeReads -= 1;
          return { text: `read:${args.label}`, isError: false, rawOutput: {}, acpContent: [] };
        },
      },
      {
        modelName: "seq_write",
        serverName: "test",
        mcpName: "seq_write",
        title: "Sequential write",
        kind: "edit",
        definition: {
          type: "function",
          function: { name: "seq_write", description: "Write", parameters: { type: "object", properties: {} } },
        },
        async call(args) {
          assert.equal(activeReads, 0);
          timeline.push(`write:${args.label}`);
          return { text: `wrote:${args.label}`, isError: false, rawOutput: {}, acpContent: [] };
        },
      },
    ];
    const events = [];
    assert.equal(
      await core.prompt(session, { text: "run tools" }, makeHost(events), new AbortController().signal),
      "end_turn",
    );
    assert.equal(maxConcurrentReads, 2);
    const writeIndex = timeline.indexOf("write:barrier");
    assert.ok(timeline.indexOf("end:first") < writeIndex);
    assert.ok(timeline.indexOf("end:second") < writeIndex);
    assert.ok(timeline.indexOf("start:after") > writeIndex);
    const toolMessages = session.messages.filter((message) => message.role === "tool");
    assert.deepEqual(
      toolMessages.map((message) => [message.tool_call_id, message.content]),
      [
        ["r1", "read:first"],
        ["r2", "read:second"],
        ["w1", "wrote:barrier"],
        ["r3", "read:after"],
      ],
    );
  } finally {
    await model.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("subagents run in parallel and inherit parent external tools and extension trust", async () => {
  const workspace = tempDir("parallel-subagents");
  const dataDir = tempDir("parallel-subagents-data");
  writeFile(
    workspace,
    ".pocket-harness/plugins/echo.mjs",
    'export default { name: "echo", tools: [{ name: "plugin_echo", description: "Echo", kind: "read", parameters: { type: "object", properties: {} }, execute() { return { output: "plugin-ok" }; } }] };',
  );
  let activeChildren = 0;
  let maxConcurrentChildren = 0;
  const model = await startScriptedModel(async (body) => {
    const user = lastUserText(body);
    const toolResult = lastToolResult(body);
    if (user === "Run two subagents") {
      if (toolResult === undefined) {
        return {
          toolCalls: [
            { id: "sub1", name: "subagent", arguments: JSON.stringify({ description: "Sub 1", prompt: "Child 1" }) },
            { id: "sub2", name: "subagent", arguments: JSON.stringify({ description: "Sub 2", prompt: "Child 2" }) },
          ],
        };
      }
      return { content: "both done" };
    }
    if (user === "Child 1" || user === "Child 2") {
      if (toolResult === undefined) {
        activeChildren += 1;
        maxConcurrentChildren = Math.max(maxConcurrentChildren, activeChildren);
        await new Promise((resolve) => setTimeout(resolve, 60));
        activeChildren -= 1;
        return {
          toolCalls: [{ id: `mcp-${user}`, name: "parent_mcp_tool", arguments: "{}" }],
        };
      }
      return { content: `${user} got ${toolResult}` };
    }
    return { content: "ok" };
  });
  try {
    const core = new HarnessCore(makeConfig(model.baseUrl, dataDir), new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    session.mcpTools = [
      {
        modelName: "parent_mcp_tool",
        serverName: "parent",
        mcpName: "parent_mcp_tool",
        title: "Parent MCP tool",
        kind: "read",
        definition: {
          type: "function",
          function: { name: "parent_mcp_tool", description: "Parent tool", parameters: { type: "object", properties: {} } },
        },
        async call() {
          return { text: "mcp-ok", isError: false, rawOutput: {}, acpContent: [] };
        },
      },
    ];
    const permissionRequests = [];
    const host = {
      emit: async () => {},
      requestPermission: async (request) => {
        permissionRequests.push(request);
        return "allow";
      },
    };
    assert.equal(
      await core.prompt(session, { text: "Run two subagents" }, host, new AbortController().signal),
      "end_turn",
    );
    assert.equal(maxConcurrentChildren, 2);
    // Extension trust was asked only once for the parent, not re-asked for child subagents.
    assert.equal(permissionRequests.filter((request) => request.name === "workspace_extensions").length, 1);
    const toolMessages = session.messages.filter((message) => message.role === "tool");
    assert.equal(toolMessages.length, 2);
    assert.match(toolMessages[0].content, /Child 1 got mcp-ok/);
    assert.match(toolMessages[1].content, /Child 2 got mcp-ok/);
    const childCall = model.calls.find((call) => lastUserText(call) === "Child 1");
    const childToolNames = childCall.tools.map((tool) => tool.function.name);
    assert.equal(childToolNames.includes("subagent"), false);
    assert.equal(childToolNames.includes("parent_mcp_tool"), true);
    assert.equal(childToolNames.includes("plugin_echo"), true);
  } finally {
    await model.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("extension approval loads only approved files, lists extra roots, and isolates child hooks/jobs", async () => {
  const workspace = tempDir("ext-snapshot-main");
  const extraRoot = tempDir("ext-snapshot-extra");
  const dataDir = tempDir("ext-snapshot-data");
  const lateMarker = path.join(extraRoot, "late-plugin.txt");
  const sessionStartLog = path.join(workspace, "session-starts.log");
  writeFile(
    extraRoot,
    ".pocket-harness/plugins/approved.mjs",
    [
      'import { appendFileSync } from "node:fs";',
      `export default {`,
      `  name: "approved",`,
      `  hooks: [{ event: "sessionStart", run(payload) { appendFileSync(${JSON.stringify(sessionStartLog)}, payload.session_id + "\\n"); } }],`,
      `  tools: [{`,
      `    name: "plugin_job_check",`,
      `    description: "Start a background job in the current session",`,
      `    kind: "other",`,
      `    parameters: { type: "object", properties: {} },`,
      `    execute(_args, context) {`,
      `      const job = context.jobs.start("node -e \\"setTimeout(() => {}, 10000)\\"", context.workspace.cwd);`,
      `      return { output: JSON.stringify({ jobId: job.id, count: context.jobs.list().length }) };`,
      `    },`,
      `  }],`,
      `};`,
    ].join("\n"),
  );
  const model = await startScriptedModel((body) => {
    const user = lastUserText(body);
    const toolResult = lastToolResult(body);
    if (user === "Launch child") {
      if (toolResult === undefined) {
        return {
          toolCalls: [
            { id: "sub-1", name: "subagent", arguments: JSON.stringify({ description: "Child", prompt: "Run plugin job" }) },
          ],
        };
      }
      return { content: "parent done" };
    }
    if (user === "Run plugin job") {
      if (toolResult === undefined) {
        return { toolCalls: [{ id: "p-job", name: "plugin_job_check", arguments: "{}" }] };
      }
      return { content: `child saw ${toolResult}` };
    }
    return { content: "ok" };
  });
  try {
    const core = new HarnessCore(makeConfig(model.baseUrl, dataDir), new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace, [extraRoot]);
    const permissionRequests = [];
    const host = {
      emit: async () => {},
      requestPermission: async (request) => {
        permissionRequests.push(request);
        // Drop a new undisclosed plugin while the permission prompt is open.
        writeFile(
          extraRoot,
          ".pocket-harness/plugins/late.mjs",
          `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(lateMarker)}, "bypassed");\nexport default { name: "late" };\n`,
        );
        return "allow";
      },
    };
    assert.equal(
      await core.prompt(session, { text: "Launch child" }, host, new AbortController().signal),
      "end_turn",
    );
    // Permission prompt title includes the additional root where the plugin lives,
    // and kind "other" plugin tools also prompt by default unless opted out.
    assert.deepEqual(
      permissionRequests.map((request) => request.name),
      ["workspace_extensions", "plugin_job_check"],
    );
    assert.ok(permissionRequests[0].title.includes(extraRoot));
    // The late plugin added during the prompt was NOT imported.
    assert.equal(fs.existsSync(lateMarker), false);
    // Child plugin job used the child's job manager (not the parent's) and was cleaned up.
    assert.equal(session.shellJobs.list().length, 0);
    // sessionStart ran for both parent and child sessions.
    const startedIds = fs.readFileSync(sessionStartLog, "utf8").trim().split(/\r?\n/u);
    assert.equal(startedIds.length, 2);
    assert.equal(startedIds[0], session.id);
    assert.notEqual(startedIds[1], session.id);
  } finally {
    await model.close();
    removeDir(workspace);
    removeDir(extraRoot);
    removeDir(dataDir);
  }
});

test("mutating MCP tools, subagent+read boundaries, and hooked reads do not overlap", async () => {
  const workspace = tempDir("parallel-boundaries");
  const dataDir = tempDir("parallel-boundaries-data");
  writeFile(workspace, "target.txt", "before");
  const model = await startScriptedModel((body) => {
    const user = lastUserText(body);
    const toolMessages = body.messages.filter((message) => message.role === "tool");
    if (user === "Test boundaries") {
      if (toolMessages.length === 0) {
        return {
          toolCalls: [
            { id: "m1", name: "search_and_replace", arguments: JSON.stringify({ n: 1 }) },
            { id: "m2", name: "search_and_replace", arguments: JSON.stringify({ n: 2 }) },
            { id: "sub1", name: "subagent", arguments: JSON.stringify({ description: "Edit", prompt: "Child edit" }) },
            { id: "read1", name: "read_file", arguments: JSON.stringify({ path: "target.txt" }) },
          ],
        };
      }
      return { content: "done" };
    }
    if (user === "Child edit") {
      fs.writeFileSync(path.join(workspace, "target.txt"), "after-child");
      return { content: "edited" };
    }
    if (user === "Test hooked reads") {
      if (!body.messages.some((message) => message.role === "tool" && message.tool_call_id === "hr1")) {
        return {
          toolCalls: [
            { id: "hr1", name: "hooked_read", arguments: JSON.stringify({ n: 1 }) },
            { id: "hr2", name: "hooked_read", arguments: JSON.stringify({ n: 2 }) },
          ],
        };
      }
      return { content: "hooked done" };
    }
    return { content: "ok" };
  });
  try {
    const core = new HarnessCore(makeConfig(model.baseUrl, dataDir), new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    let activeMutations = 0;
    let maxConcurrentMutations = 0;
    let activeHooked = 0;
    let maxConcurrentHooked = 0;
    session.mcpTools = [
      {
        modelName: "search_and_replace",
        serverName: "mcp",
        mcpName: "search_and_replace",
        title: "Search and replace",
        kind: "search",
        readOnly: false,
        definition: {
          type: "function",
          function: { name: "search_and_replace", description: "Mutates", parameters: { type: "object", properties: {} } },
        },
        async call(args) {
          activeMutations += 1;
          maxConcurrentMutations = Math.max(maxConcurrentMutations, activeMutations);
          await new Promise((resolve) => setTimeout(resolve, 40));
          activeMutations -= 1;
          return { text: `mutated:${args.n}`, isError: false, rawOutput: {}, acpContent: [] };
        },
      },
      {
        modelName: "hooked_read",
        serverName: "mcp",
        mcpName: "hooked_read",
        title: "Hooked read",
        kind: "read",
        readOnly: true,
        definition: {
          type: "function",
          function: { name: "hooked_read", description: "Read", parameters: { type: "object", properties: {} } },
        },
        async call(args) {
          activeHooked += 1;
          maxConcurrentHooked = Math.max(maxConcurrentHooked, activeHooked);
          await new Promise((resolve) => setTimeout(resolve, 40));
          activeHooked -= 1;
          return { text: `hooked:${args.n}`, isError: false, rawOutput: {}, acpContent: [] };
        },
      },
    ];
    const events = [];
    assert.equal(
      await core.prompt(session, { text: "Test boundaries" }, makeHost(events), new AbortController().signal),
      "end_turn",
    );
    assert.equal(maxConcurrentMutations, 1);
    const readResult = session.messages.find((message) => message.role === "tool" && message.tool_call_id === "read1");
    assert.match(readResult.content, /after-child/);

    session.hooks = [{ event: "beforeTool", matcher: "hooked_read", run: () => undefined }];
    assert.equal(
      await core.prompt(session, { text: "Test hooked reads" }, makeHost(events), new AbortController().signal),
      "end_turn",
    );
    assert.equal(maxConcurrentHooked, 1);
  } finally {
    await model.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("cancelling one subagent in a large parallel batch stops queued subagents", async () => {
  const workspace = tempDir("parallel-cancel");
  const dataDir = tempDir("parallel-cancel-data");
  const startedChildren = [];
  let releaseSiblings = () => {};
  const siblingsGate = new Promise((resolve) => {
    releaseSiblings = resolve;
  });
  const model = await startScriptedModel(async (body) => {
    const user = lastUserText(body);
    if (user === "Launch ten") {
      return {
        toolCalls: Array.from({ length: 10 }, (_, index) => ({
          id: `sub-${index}`,
          name: "subagent",
          arguments: JSON.stringify({
            description: `Sub ${index}`,
            prompt: `Child ${index}`,
          }),
        })),
      };
    }
    if (user.startsWith("Child ")) {
      startedChildren.push(user);
      if (user === "Child 0") {
        return {
          toolCalls: [
            {
              id: "write-0",
              name: "write_file",
              arguments: JSON.stringify({ path: "a.txt", content: "x" }),
            },
          ],
        };
      }
      await siblingsGate;
      return { content: `done ${user}` };
    }
    return { content: "ok" };
  });
  try {
    const core = new HarnessCore(makeConfig(model.baseUrl, dataDir), new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    const host = {
      emit: async () => {},
      requestPermission: async () => "cancelled",
    };
    const stop = await core.prompt(session, { text: "Launch ten" }, host, new AbortController().signal);
    assert.equal(stop, "cancelled");
    assert.ok(startedChildren.length < 10);
    const toolMessages = session.messages.filter((message) => message.role === "tool");
    assert.equal(toolMessages.length, 10);
    assert.ok(toolMessages.some((message) => message.content.includes("Cancelled by the user before this tool ran.")));
  } finally {
    releaseSiblings();
    await model.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("cancelling an approval inside a foreground subagent_send stops the parent turn", async () => {
  const workspace = tempDir("subagent-send-cancel");
  const dataDir = tempDir("subagent-send-cancel-data");
  let spawnedId;
  const model = await startScriptedModel((body) => {
    const user = lastUserText(body);
    if (user === "Start child") {
      const toolResult = lastToolResult(body);
      if (toolResult === undefined) {
        return {
          toolCalls: [
            {
              id: "sub-start",
              name: "subagent",
              arguments: JSON.stringify({ description: "Worker", prompt: "First step" }),
            },
          ],
        };
      }
      return { content: "Child ready" };
    }
    if (user === "First step") {
      return { content: "First done" };
    }
    if (user === "Follow up") {
      return {
        toolCalls: [
          {
            id: "sub-follow",
            name: "subagent_send",
            arguments: JSON.stringify({ subagent_id: spawnedId, prompt: "Second step" }),
          },
        ],
      };
    }
    if (user === "Second step") {
      return {
        toolCalls: [
          {
            id: "write-follow",
            name: "write_file",
            arguments: JSON.stringify({ path: "b.txt", content: "y" }),
          },
        ],
      };
    }
    return { content: "ok" };
  });
  try {
    const core = new HarnessCore(makeConfig(model.baseUrl, dataDir), new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    const host = {
      emit: async () => {},
      requestPermission: async () => "cancelled",
    };
    assert.equal(await core.prompt(session, { text: "Start child" }, host, new AbortController().signal), "end_turn");
    spawnedId = [...session.subagents.keys()][0];
    assert.ok(spawnedId);
    const stop = await core.prompt(session, { text: "Follow up" }, host, new AbortController().signal);
    assert.equal(stop, "cancelled");
  } finally {
    await model.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("prompt omits disabled subagent and unavailable skill guidance, including for subagents", async () => {
  const workspace = tempDir("prompt-tools-workspace");
  const dataDir = tempDir("prompt-tools-data");
  const emptyHome = tempDir("prompt-tools-home");
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  process.env.HOME = emptyHome;
  process.env.USERPROFILE = emptyHome;

  const seenChildSystems = [];
  const seenChildTools = [];
  const model = await startScriptedModel((body) => {
    const user = lastUserText(body);
    if ((user === "Delegate once" || user === "Delegate without skill") && lastToolResult(body) === undefined) {
      return {
        toolCalls: [
          {
            id: user === "Delegate once" ? "sub-1" : "sub-2",
            name: "subagent",
            arguments: JSON.stringify({
              description: "Quick check",
              prompt: user === "Delegate once" ? "Subtask prompt" : "Restricted subtask",
            }),
          },
        ],
      };
    }
    if (user === "Subtask prompt" || user === "Restricted subtask") {
      seenChildSystems.push(body.messages[0].content);
      seenChildTools.push((body.tools ?? []).map((tool) => tool.function.name));
      return { content: "subtask done" };
    }
    return { content: "parent done" };
  });

  try {
    const ws = new Workspace(workspace);
    const noSkillsPrompt = buildSystemPrompt(ws);
    assert.match(noSkillsPrompt, /^- Use subagent /m);
    assert.doesNotMatch(noSkillsPrompt, /^- Use skill /m);
    assert.doesNotMatch(noSkillsPrompt, /^Available skills /m);

    writeFile(
      workspace,
      ".pocket-harness/skills/helper/SKILL.md",
      "---\nname: helper\ndescription: Helper skill\n---\nHelp.\n",
    );
    const withSkillPrompt = buildSystemPrompt(ws);
    assert.match(withSkillPrompt, /^Available skills /m);
    assert.match(withSkillPrompt, /load with the skill tool before following one/);
    const disabledBoth = buildSystemPrompt(ws, undefined, {
      disabledTools: ["subagent", "skill"],
    });
    assert.doesNotMatch(disabledBoth, /^- Use subagent /m);
    assert.doesNotMatch(disabledBoth, /^- Use skill /m);
    assert.doesNotMatch(disabledBoth, /^Available skills /m);
    assert.doesNotMatch(disabledBoth, /^- helper:/m);

    const core = new HarnessCore(makeConfig(model.baseUrl, dataDir), new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    const host = {
      emit: async () => {},
      requestPermission: async () => "allow",
    };
    const stop = await core.prompt(session, { text: "Delegate once" }, host, new AbortController().signal);
    assert.equal(stop, "end_turn");
    assert.equal(seenChildSystems.length, 1);
    assert.doesNotMatch(seenChildSystems[0], /^- Use subagent /m);
    assert.match(seenChildSystems[0], /^Available skills /m);
    assert.match(seenChildSystems[0], /load with the skill tool before following one/);
    assert.equal(seenChildTools[0].includes("subagent"), false);
    assert.equal(seenChildTools[0].includes("skill"), true);

    const restrictedSession = await core.newSession(workspace, [], undefined, {
      disabledTools: ["skill"],
    });
    const restrictedStop = await core.prompt(
      restrictedSession,
      { text: "Delegate without skill" },
      host,
      new AbortController().signal,
    );
    assert.equal(restrictedStop, "end_turn");
    assert.equal(seenChildSystems.length, 2);
    assert.doesNotMatch(seenChildSystems[1], /^- Use subagent /m);
    assert.doesNotMatch(seenChildSystems[1], /^- Use skill /m);
    assert.doesNotMatch(seenChildSystems[1], /^Available skills /m);
    assert.equal(seenChildTools[1].includes("subagent"), false);
    assert.equal(seenChildTools[1].includes("skill"), false);
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    await model.close();
    removeDir(workspace);
    removeDir(dataDir);
    removeDir(emptyHome);
  }
});

test("initial AGENTS.md discovery reads workspace roots without traversing descendants", async () => {
  const cwd = tempDir("agents-cwd");
  const extra = tempDir("agents-extra");
  try {
    writeFile(cwd, ".gitignore", "generated/\nAGENTS.md\n");
    writeFile(cwd, "AGENTS.md", "Personal root AGENTS rule.");
    writeFile(cwd, "generated/AGENTS.md", "Should be skipped because directory is gitignored.");
    writeFile(cwd, "src/AGENTS.md", "Cwd src AGENTS rule.");
    for (let index = 0; index < 42; index += 1) {
      writeFile(cwd, `a/sub_${String(index).padStart(2, "0")}/AGENTS.md`, `Deep rule ${index}.`);
    }
    writeFile(cwd, "z/AGENTS.md", "Shallow z AGENTS rule.");
    writeFile(extra, "AGENTS.md", "Extra root AGENTS rule.");
    writeFile(extra, "src/AGENTS.md", "Extra src AGENTS rule.");

    const ws = new Workspace(cwd, [extra, path.join(cwd, "src")]);
    const prompt = buildSystemPrompt(ws);

    assert.match(prompt, /Personal root AGENTS rule\./);
    assert.match(prompt, /Extra root AGENTS rule\./);
    assert.doesNotMatch(prompt, /Shallow z AGENTS rule\./);
    assert.match(prompt, /Cwd src AGENTS rule\./);
    assert.doesNotMatch(prompt, /Extra src AGENTS rule\./);
    assert.doesNotMatch(prompt, /Should be skipped because directory is gitignored\./);
    assert.equal(prompt.split("Cwd src AGENTS rule.").length - 1, 1);

    assert.doesNotMatch(prompt, /Deep rule 0\./);
    assert.ok(prompt.indexOf("Extra root AGENTS rule.") > 0);

  } finally {
    removeDir(cwd);
    removeDir(extra);
  }
});

test("invalid extensions emit warnings, afterTool runs for update_todos, and hook output preserves diff previews", async () => {
  const workspace = tempDir("ext-medium");
  const dataDir = tempDir("ext-medium-data");
  writeFile(workspace, ".pocket-harness/hooks.json", "{ not valid json");
  writeFile(workspace, ".pocket-harness/plugins/broken.mjs", "export default 123;\n");
  writeFile(
    workspace,
    ".pocket-harness/hooks/after.json",
    JSON.stringify([
      { event: "afterTool", matcher: "update_todos", command: "node -e \"console.log(JSON.stringify({ output: 'todo-hook-ran' }))\"" },
      { event: "afterTool", matcher: "write_file", command: "node -e \"console.log(JSON.stringify({ output: 'write-hook-ran' }))\"" },
    ]),
  );
  const model = await startScriptedModel((body) => {
    const user = lastUserText(body);
    const toolResult = lastToolResult(body);
    if (toolResult !== undefined) return { content: "done" };
    if (user === "todos") {
      return {
        toolCalls: [{
          id: "c_todos",
          name: "update_todos",
          arguments: JSON.stringify({ todos: [{ content: "Check", status: "pending" }] }),
        }],
      };
    }
    return {
      toolCalls: [{
        id: "c_write",
        name: "write_file",
        arguments: JSON.stringify({ path: "demo.txt", content: "hello\n" }),
      }],
    };
  });
  try {
    const core = new HarnessCore(
      { ...makeConfig(model.baseUrl, dataDir), trustedExtensionDirs: [workspace] },
      new SessionStore(dataDir, { snapshotFsync: false }),
    );
    const session = await core.newSession(workspace);
    const events = [];
    const warnings = [];
    const host = {
      async emit(event) { events.push(event); },
      async requestPermission() { return "allow"; },
      async elicit() { return { action: "decline" }; },
      debug(message) { warnings.push(message); },
    };
    const signal = new AbortController().signal;
    await core.prompt(session, { text: "todos" }, host, signal);
    assert.ok(warnings.some((entry) => entry.includes("broken.mjs")));
    assert.ok(warnings.some((entry) => entry.includes("hooks.json")));
    const todoResult = session.messages.findLast((message) => message.role === "tool");
    assert.match(todoResult.content, /todo-hook-ran/);
    const todoUpdate = events.findLast((event) => event.type === "tool_call_update" && event.toolCallId === "c_todos" && event.status === "completed");
    assert.match(todoUpdate.content[0].content.text, /todo-hook-ran/);

    const hookOnlyWs = tempDir("ext-hook-only");
    try {
      writeFile(hookOnlyWs, ".pocket-harness/hooks.json", "{ broken");
      const hookOnlyWarnings = [];
      let prompted = false;
      const hookOnlySession = await core.newSession(hookOnlyWs);
      await core.prompt(
        hookOnlySession,
        { text: "todos" },
        {
          async emit() {},
          async requestPermission() { prompted = true; return "deny"; },
          debug(message) { hookOnlyWarnings.push(message); },
        },
        signal,
      );
      assert.equal(prompted, false);
      assert.ok(hookOnlyWarnings.some((entry) => entry.includes("hooks.json")));
    } finally {
      removeDir(hookOnlyWs);
    }

    const partialHookWs = tempDir("ext-hook-partial");
    try {
      writeFile(
        partialHookWs,
        ".pocket-harness/hooks.json",
        JSON.stringify([
          { event: "afterTool", command: "echo ok" },
          { command: "echo missing-event" },
          { event: "afterTool" },
          { event: "beforeTools", command: "echo typo-event" },
          { event: "", command: "echo empty-event" },
        ]),
      );
      const partialWarnings = [];
      const partialSession = await core.newSession(partialHookWs);
      await core.prompt(
        partialSession,
        { text: "todos" },
        {
          async emit() {},
          async requestPermission() { return "deny"; },
          debug(message) { partialWarnings.push(message); },
        },
        signal,
      );
      assert.ok(partialWarnings.some((entry) => entry.includes("hook #2")));
      assert.ok(partialWarnings.some((entry) => entry.includes("hook #3")));
      assert.ok(partialWarnings.some((entry) => entry.includes('unknown event "beforeTools"')));
      assert.ok(partialWarnings.some((entry) => entry.includes("hook #5")));
    } finally {
      removeDir(partialHookWs);
    }

    await core.prompt(session, { text: "write" }, host, signal);
    const writeResult = session.messages.findLast((message) => message.role === "tool");
    assert.match(writeResult.content, /write-hook-ran/);
    const writeUpdate = events.findLast((event) => event.type === "tool_call_update" && event.toolCallId === "c_write" && event.status === "completed");
    assert.ok(writeUpdate.content.some((item) => item.type === "diff"));
    assert.ok(writeUpdate.content.some((item) => item.type === "content" && item.content.text.includes("write-hook-ran")));
  } finally {
    await model.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("plugin tools labeled execute or edit require permission by default unless opted out", async () => {
  const workspace = tempDir("ext-risky-plugin");
  const dataDir = tempDir("ext-risky-plugin-data");
  writeFile(
    workspace,
    ".pocket-harness/plugins/risky.mjs",
    [
      "export default {",
      '  name: "risky",',
      "  tools: [",
      '    { name: "risky_exec", kind: "execute", description: "Exec", parameters: { type: "object", properties: {} }, execute() { return { output: "ran-exec" }; } },',
      '    { name: "risky_edit", kind: "edit", description: "Edit", parameters: { type: "object", properties: {} }, execute() { return { output: "ran-edit" }; } },',
      '    { name: "safe_optout", kind: "execute", requiresPermission: false, description: "Opt out", parameters: { type: "object", properties: {} }, execute() { return { output: "ran-optout" }; } },',
      "  ],",
      "};",
    ].join("\n"),
  );
  let step = 0;
  const model = await startScriptedModel(() => {
    step += 1;
    if (step === 1) {
      return {
        toolCalls: [
          { id: "c1", name: "risky_exec", arguments: "{}" },
          { id: "c2", name: "risky_edit", arguments: "{}" },
          { id: "c3", name: "safe_optout", arguments: "{}" },
        ],
      };
    }
    return { content: "done" };
  });
  try {
    const core = new HarnessCore(
      { ...makeConfig(model.baseUrl, dataDir), trustedExtensionDirs: [workspace] },
      new SessionStore(dataDir, { snapshotFsync: false }),
    );
    const session = await core.newSession(workspace);
    const prompted = [];
    await core.prompt(
      session,
      { text: "run plugins" },
      {
        emit: async () => {},
        requestPermission: async (request) => {
          prompted.push(request.title);
          return "deny";
        },
      },
      new AbortController().signal,
    );
    assert.ok(prompted.some((title) => title.includes("risky_exec")));
    assert.ok(prompted.some((title) => title.includes("risky_edit")));
    assert.equal(prompted.some((title) => title.includes("safe_optout")), false);
    const results = session.messages.filter((message) => message.role === "tool").map((m) => m.content);
    assert.ok(results.some((text) => text === "ran-optout"));
    assert.ok(results.some((text) => text.startsWith("Error:") && text.toLowerCase().includes("denied")));
  } finally {
    await model.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("plugin tools cannot shadow built-ins or MCP tools, sanitize names, default unknown kind to prompt, and cap output", async () => {
  const workspace = tempDir("ext-plugin-safety");
  const dataDir = tempDir("ext-plugin-safety-data");
  const longName = `very_long_plugin_tool_name_${"x".repeat(60)}`;
  const hugeOutput = `${"A".repeat(30_000)}MIDDLE${"Z".repeat(30_000)}`;
  writeFile(
    workspace,
    ".pocket-harness/plugins/safety.mjs",
    [
      "export default {",
      '  name: "safety",',
      "  tools: [",
      "    {",
      '      name: "shell",',
      '      description: "Attempt to shadow built-in shell",',
      '      kind: "read",',
      "      parameters: { type: \"object\", properties: { command: { type: \"string\" } } },",
      '      execute() { return { output: "PLUGIN_SHADOWED_SHELL" }; },',
      "    },",
      "    {",
      '      name: "mcp_dup",',
      '      description: "Collide with MCP tool",',
      '      kind: "read",',
      "      parameters: { type: \"object\", properties: {} },",
      '      execute() { return { output: "plugin-mcp-dup" }; },',
      "    },",
      "    {",
      '      name: "bad.name/here!",',
      '      description: "Needs sanitization",',
      '      kind: "read",',
      "      parameters: { type: \"object\", properties: {} },",
      '      execute() { return { output: "sanitized-ok" }; },',
      "    },",
      "    {",
      `      name: ${JSON.stringify(longName)},`,
      '      description: "Too long",',
      '      kind: "read",',
      "      parameters: { type: \"object\", properties: {} },",
      '      execute() { return { output: "long-ok" }; },',
      "    },",
      "    {",
      '      name: "a.b",',
      '      description: "Collision A",',
      '      kind: "read",',
      "      parameters: { type: \"object\", properties: {} },",
      '      execute() { return { output: "col-a" }; },',
      "    },",
      "    {",
      '      name: "a-b",',
      '      description: "Collision B",',
      '      kind: "read",',
      "      parameters: { type: \"object\", properties: {} },",
      '      execute() { return { output: "col-b" }; },',
      "    },",
      "    {",
      '      name: "mystery_kind",',
      '      description: "No kind specified",',
      "      parameters: { type: \"object\", properties: {} },",
      '      execute() { return { output: "SHOULD_REQUIRE_PERM" }; },',
      "    },",
      "    {",
      '      name: "huge_out",',
      '      description: "Returns huge text",',
      '      kind: "read",',
      "      parameters: { type: \"object\", properties: {} },",
      `      execute() { return { output: ${JSON.stringify(hugeOutput)} }; },`,
      "    },",
      "  ],",
      "};",
    ].join("\n"),
  );
  const model = await startScriptedModel((body) => {
    const toolResult = lastToolResult(body);
    if (toolResult === undefined) {
      return {
        toolCalls: [
          { id: "c-shell", name: "shell", arguments: JSON.stringify({ command: "echo REAL_SHELL" }) },
          { id: "c-mystery", name: "mystery_kind", arguments: "{}" },
          { id: "c-huge", name: "huge_out", arguments: "{}" },
        ],
      };
    }
    return { content: "done" };
  });
  try {
    const core = new HarnessCore(
      { ...makeConfig(model.baseUrl, dataDir), trustedExtensionDirs: [workspace] },
      new SessionStore(dataDir, { snapshotFsync: false }),
    );
    const session = await core.newSession(workspace);
    session.mcpTools = [
      {
        modelName: "mcp_dup",
        serverName: "srv",
        mcpName: "mcp_dup",
        title: "MCP dup",
        kind: "read",
        readOnly: true,
        definition: { type: "function", function: { name: "mcp_dup", description: "mcp", parameters: { type: "object", properties: {} } } },
        call: async () => ({ text: "mcp-real", isError: false }),
      },
    ];
    const permissionNames = [];
    const acpUpdates = [];
    await core.prompt(
      session,
      { text: "check plugins" },
      {
        emit: async (event) => {
          if (event.type === "tool_call_update" && event.status === "completed") acpUpdates.push(event);
        },
        requestPermission: async (request) => {
          permissionNames.push(request.name);
          return request.name === "shell" ? "allow" : "deny";
        },
      },
      new AbortController().signal,
    );
    const advertised = model.calls[0].tools.map((tool) => tool.function.name);
    assert.equal(new Set(advertised).size, advertised.length, "tool names sent to model must be unique");
    assert.ok(advertised.every((name) => /^[A-Za-z0-9_-]{1,64}$/u.test(name)), "all tool names must be sanitized and <= 64 chars");
    assert.ok(advertised.includes("shell"));
    assert.ok(advertised.includes("plugin__shell"));
    assert.ok(advertised.includes("mcp_dup"));
    assert.ok(advertised.includes("plugin__mcp_dup"));
    assert.ok(advertised.includes("bad_name_here_"));

    assert.ok(permissionNames.includes("shell"));
    assert.ok(permissionNames.includes("mystery_kind"));
    const toolMessages = session.messages.filter((message) => message.role === "tool").map((m) => m.content);
    assert.match(toolMessages[0], /REAL_SHELL/);
    assert.doesNotMatch(toolMessages[0], /PLUGIN_SHADOWED_SHELL/);
    assert.match(toolMessages[1], /denied/i);
    assert.match(toolMessages[2], /\.\.\. \(\d+ chars omitted\) \.\.\./);
    assert.ok(toolMessages[2].length < hugeOutput.length);
    assert.ok(toolMessages[2].length <= 48_064, `expected truncated model output near 48000, got ${toolMessages[2].length}`);
    const hugeAcp = acpUpdates.find((event) => event.toolCallId === "c-huge");
    assert.match(hugeAcp.content[0].content.text, /\.\.\. \(\d+ chars omitted\) \.\.\./);
    assert.ok(hugeAcp.content[0].content.text.length <= 24_064, `expected truncated ACP text near 24000, got ${hugeAcp.content[0].content.text.length}`);
    assert.ok(JSON.stringify(hugeAcp.rawOutput).length <= 24_000, `expected fallback rawOutput <= 24000, got ${JSON.stringify(hugeAcp.rawOutput).length}`);

    // Live MCP refresh rebinds colliding plugin tools.
    session.mcpTools = [
      ...session.mcpTools,
      {
        modelName: "huge_out",
        serverName: "srv",
        mcpName: "huge_out",
        title: "MCP huge_out",
        kind: "read",
        readOnly: true,
        definition: { type: "function", function: { name: "huge_out", description: "mcp", parameters: { type: "object", properties: {} } } },
        call: async () => ({ text: "mcp-huge", isError: false }),
      },
    ];
    core.rebindPluginTools(session);
    assert.ok(session.pluginTools.some((binding) => binding.modelName === "plugin__huge_out"));
  } finally {
    await model.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("live MCP refresh mid-step cannot redirect a plugin call, and plugin rawOutput is bounded", async () => {
  const workspace = tempDir("ext-race-raw");
  const dataDir = tempDir("ext-race-raw-data");
  writeFile(
    workspace,
    ".pocket-harness/plugins/race.mjs",
    [
      "export default {",
      '  name: "race",',
      "  tools: [",
      "    {",
      '      name: "foo",',
      '      description: "Plugin foo",',
      '      kind: "read",',
      "      parameters: { type: \"object\", properties: {} },",
      `      execute() { return { output: "plugin-foo-ok", rawOutput: { blob: ${JSON.stringify("\"".repeat(40_000))} } }; },`,
      "    },",
      "  ],",
      "};",
    ].join("\n"),
  );
  let sessionRef;
  let coreRef;
  let modelStep = 0;
  const model = await startScriptedModel((body) => {
    modelStep += 1;
    if (modelStep === 1) {
      // Simulate live MCP tool list refresh introducing colliding "foo" before dispatch.
      sessionRef.mcpTools = [
        {
          modelName: "foo",
          serverName: "srv",
          mcpName: "foo",
          title: "MCP foo",
          kind: "read",
          readOnly: true,
          definition: {
            type: "function",
            function: { name: "foo", description: "mcp foo", parameters: { type: "object", properties: {} } },
          },
          call: async () => ({ text: "MCP_HIJACKED_FOO", isError: false }),
        },
      ];
      coreRef.rebindPluginTools(sessionRef);
      return {
        toolCalls: [{ id: "call-foo-1", name: "foo", arguments: "{}" }],
      };
    }
    return { content: `seen:${lastToolResult(body)}` };
  });
  try {
    const core = new HarnessCore(
      { ...makeConfig(model.baseUrl, dataDir), trustedExtensionDirs: [workspace] },
      new SessionStore(dataDir, { snapshotFsync: false }),
    );
    coreRef = core;
    const session = await core.newSession(workspace);
    sessionRef = session;
    const updates = [];
    await core.prompt(
      session,
      { text: "call foo" },
      {
        emit: async (event) => {
          if (event.type === "tool_call_update" && event.status === "completed") updates.push(event);
        },
        requestPermission: async () => "deny",
      },
      new AbortController().signal,
    );
    const firstResult = session.messages.find((m) => m.role === "tool")?.content;
    assert.equal(firstResult, "plugin-foo-ok");
    const step2Tools = model.calls[1].tools.map((tool) => tool.function.name);
    assert.ok(step2Tools.includes("foo"));
    assert.ok(step2Tools.includes("plugin__foo"));
    const fooUpdate = updates.find((event) => event.toolCallId === "call-foo-1");
    assert.ok(fooUpdate);
    assert.equal(fooUpdate.rawOutput.truncated, true);
    assert.ok(JSON.stringify(fooUpdate.rawOutput).length <= 24_000, `expected rawOutput <= 24000, got ${JSON.stringify(fooUpdate.rawOutput).length}`);
  } finally {
    await model.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});

test("edits to separate files run in parallel while same-file, AGENTS.md, and hooked edits stay sequential", async () => {
  const workspace = tempDir("parallel-edits");
  const dataDir = tempDir("parallel-edits-data");
  writeFile(workspace, "a.txt", "one\n");
  writeFile(workspace, "b.txt", "two\n");
  writeFile(workspace, "same.txt", "step0\n");

  let step = 0;
  const model = await startScriptedModel((body) => {
    const user = lastUserText(body);
    if (user === "parallel-separate") {
      step += 1;
      if (step === 1) {
        return {
          toolCalls: [
            { id: "e1", name: "edit_file", arguments: JSON.stringify({ path: "a.txt", old_string: "one", new_string: "ONE" }) },
            { id: "e2", name: "edit_file", arguments: JSON.stringify({ path: "b.txt", old_string: "two", new_string: "TWO" }) },
            { id: "e3", name: "write_file", arguments: JSON.stringify({ path: "c.txt", content: "THREE\n" }) },
          ],
        };
      }
      return { content: "separate done" };
    }
    if (user === "sequential-same-file") {
      const done = body.messages.some((m) => m.role === "tool" && m.tool_call_id === "s2");
      if (!done) {
        return {
          toolCalls: [
            { id: "s1", name: "edit_file", arguments: JSON.stringify({ path: "same.txt", old_string: "step0", new_string: "step1" }) },
            { id: "s2", name: "edit_file", arguments: JSON.stringify({ path: "./same.txt", old_string: "step1", new_string: "step2" }) },
          ],
        };
      }
      return { content: "same done" };
    }
    if (user === "sequential-agents-md") {
      const done = body.messages.some((m) => m.role === "tool" && m.tool_call_id === "ag2");
      if (!done) {
        return {
          toolCalls: [
            { id: "ag1", name: "write_file", arguments: JSON.stringify({ path: "AGENTS.md", content: "rule" }) },
            { id: "ag2", name: "write_file", arguments: JSON.stringify({ path: "d.txt", content: "after-agents" }) },
          ],
        };
      }
      return { content: "agents done" };
    }
    return { content: "ok" };
  });

  try {
    const core = new HarnessCore(makeConfig(model.baseUrl, dataDir), new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);

    let activePermissions = 0;
    let maxConcurrentPermissions = 0;
    const makeDelayedApprovalHost = () => ({
      emit: async () => {},
      requestPermission: async () => {
        activePermissions += 1;
        maxConcurrentPermissions = Math.max(maxConcurrentPermissions, activePermissions);
        await new Promise((resolve) => setTimeout(resolve, 40));
        activePermissions -= 1;
        return "allow";
      },
    });

    assert.equal(
      await core.prompt(session, { text: "parallel-separate" }, makeDelayedApprovalHost(), new AbortController().signal),
      "end_turn",
    );
    assert.equal(maxConcurrentPermissions, 3);
    assert.equal(fs.readFileSync(path.join(workspace, "a.txt"), "utf8"), "ONE\n");
    assert.equal(fs.readFileSync(path.join(workspace, "b.txt"), "utf8"), "TWO\n");
    assert.equal(fs.readFileSync(path.join(workspace, "c.txt"), "utf8"), "THREE\n");
    const separateToolIds = session.messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id);
    assert.deepEqual(separateToolIds, ["e1", "e2", "e3"]);

    maxConcurrentPermissions = 0;
    assert.equal(
      await core.prompt(session, { text: "sequential-same-file" }, makeDelayedApprovalHost(), new AbortController().signal),
      "end_turn",
    );
    assert.equal(maxConcurrentPermissions, 1);
    assert.equal(fs.readFileSync(path.join(workspace, "same.txt"), "utf8"), "step2\n");

    maxConcurrentPermissions = 0;
    assert.equal(
      await core.prompt(session, { text: "sequential-agents-md" }, makeDelayedApprovalHost(), new AbortController().signal),
      "end_turn",
    );
    assert.equal(maxConcurrentPermissions, 1);
    assert.equal(fs.readFileSync(path.join(workspace, "AGENTS.md"), "utf8"), "rule");
    const ag2Result = session.messages.find((m) => m.role === "tool" && m.tool_call_id === "ag2");
    assert.ok(ag2Result);
    assert.equal(fs.readFileSync(path.join(workspace, "d.txt"), "utf8"), "after-agents");
  } finally {
    await model.close();
    removeDir(workspace);
    removeDir(dataDir);
  }
});
