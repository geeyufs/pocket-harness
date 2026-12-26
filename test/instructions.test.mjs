import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { HarnessCore } from "../dist/agent.js";
import { formatConfigForDoctor, loadConfig } from "../dist/config.js";
import { normalizeEffectiveValue, validateAndSanitizePatch } from "../dist/configUi/validation.js";
import {
  collectAmbientInstructions,
  discoverNestedInstructions,
  discoverSubfolderInstructionPaths,
  expandAtImports,
  fetchConfiguredRemoteInstructions,
  isDirectoryWithinWorkspace,
  MAX_INSTRUCTION_FILE_BYTES,
  renderInstructionUpdate,
} from "../dist/instructions.js";
import { buildSystemPrompt, EFFICIENT_MODE_INSTRUCTION } from "../dist/prompt.js";
import { SessionStore } from "../dist/sessionStore.js";
import { Workspace } from "../dist/workspace.js";

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pocket-harness-${prefix}-`));
}

function removeDir(target) {
  fs.rmSync(target, { recursive: true, force: true });
}

function writeFile(root, relativePath, content) {
  const fullPath = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, "utf8");
  return fullPath;
}

function makeConfig(baseUrl, dataDir, extra = {}) {
  return {
    ...loadConfig({ noConfig: true }).config,
    baseUrl,
    apiKey: "test-key",
    model: "test-model",
    apiStyle: "chat",
    requestRetries: 0,
    requestRetryDelayMs: 10,
    requestTimeoutMs: 5_000,
    shellTimeoutMs: 5_000,
    dataDir,
    debug: false,
    ...extra,
  };
}

function makeHost(events = []) {
  return {
    emit: async (event) => {
      events.push(event);
    },
    requestPermission: async () => "allow",
  };
}

async function startScriptedModel(handler) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      calls.push(body);
      const reply = handler(body, calls.length - 1);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (reply.toolCalls) {
        const delta = {
          role: "assistant",
          tool_calls: reply.toolCalls.map((tc, idx) => ({
            index: idx,
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: tc.arguments },
          })),
        };
        res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { role: "assistant", content: reply.content ?? "ok" } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    calls,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("global instructions load from Pocket Harness dataDir with CLAUDE.md fallback and never read ~/.claude/CLAUDE.md", () => {
  const fakeHome = tempDir("global-home");
  const dataDir = path.join(fakeHome, ".pocket-harness");
  const repo = path.join(fakeHome, "repo");
  try {
    writeFile(fakeHome, ".claude/CLAUDE.md", "FORBIDDEN CLAUDE HOME RULE");
    writeFile(repo, ".git/config", "");
    writeFile(repo, "AGENTS.md", "Project root rule.");

    // 1. Neither AGENTS.md nor CLAUDE.md in dataDir -> ~/.claude/CLAUDE.md must NOT load.
    const ws = new Workspace(repo);
    const noGlobal = buildSystemPrompt(ws, undefined, { dataDir, homeDir: fakeHome });
    assert.match(noGlobal, /Project root rule\./u);
    assert.doesNotMatch(noGlobal, /FORBIDDEN CLAUDE HOME RULE/u);

    // 2. CLAUDE.md fallback in dataDir loads before project rules.
    writeFile(dataDir, "CLAUDE.md", "Global CLAUDE fallback rule.");
    const withClaudeFallback = buildSystemPrompt(ws, undefined, { dataDir, homeDir: fakeHome });
    assert.match(withClaudeFallback, /Global CLAUDE fallback rule\./u);
    assert.ok(
      withClaudeFallback.indexOf("Global CLAUDE fallback rule.") <
        withClaudeFallback.indexOf("Project root rule."),
    );

    // 3. AGENTS.md in dataDir wins over CLAUDE.md in dataDir.
    writeFile(dataDir, "AGENTS.md", "Global AGENTS primary rule.");
    const withAgentsPrimary = buildSystemPrompt(ws, undefined, { dataDir, homeDir: fakeHome });
    assert.match(withAgentsPrimary, /Global AGENTS primary rule\./u);
    assert.doesNotMatch(withAgentsPrimary, /Global CLAUDE fallback rule\./u);

    // 4. Empty AGENTS.md in dataDir falls back to CLAUDE.md.
    writeFile(dataDir, "AGENTS.md", "   \n\t  ");
    const withEmptyAgents = buildSystemPrompt(ws, undefined, { dataDir, homeDir: fakeHome });
    assert.match(withEmptyAgents, /Global CLAUDE fallback rule\./u);
  } finally {
    removeDir(fakeHome);
  }
});

test("CLAUDE.md fallback works in project ancestors, subfolder index, and nested discovery with AGENTS.md precedence", (t) => {
  const root = tempDir("claude-fallback");
  try {
    writeFile(root, ".git/config", "");
    writeFile(root, "CLAUDE.md", "Root CLAUDE fallback.");
    writeFile(root, "pkg-a/CLAUDE.md", "Package A CLAUDE rules.");
    writeFile(root, "pkg-a/file.ts", "export const a = 1;");
    writeFile(root, "pkg-b/AGENTS.md", "Package B AGENTS rules.");
    writeFile(root, "pkg-b/CLAUDE.md", "Package B shadowed CLAUDE.");
    writeFile(root, "pkg-b/file.ts", "export const b = 2;");

    const ws = new Workspace(root);
    const prompt = buildSystemPrompt(ws);
    assert.match(prompt, /Root CLAUDE fallback\./u);
    assert.match(prompt, /pkg-a\/CLAUDE\.md/u);
    assert.match(prompt, /pkg-b\/AGENTS\.md/u);
    assert.doesNotMatch(prompt, /pkg-b\/CLAUDE\.md/u);

    // Nested discovery falls back to CLAUDE.md in pkg-a.
    const nestedA = discoverNestedInstructions(ws, "pkg-a/file.ts");
    assert.deepEqual(nestedA.map((item) => item.text), ["Package A CLAUDE rules."]);

    // Reading pkg-b/AGENTS.md directly must neither re-inject itself nor fall back to pkg-b/CLAUDE.md.
    const directB = discoverNestedInstructions(ws, "pkg-b/AGENTS.md");
    assert.deepEqual(directB, []);

    // Reading pkg-b/file.ts loads only AGENTS.md, never the shadowed CLAUDE.md.
    const nestedB = discoverNestedInstructions(ws, "pkg-b/file.ts");
    assert.deepEqual(nestedB.map((item) => item.text), ["Package B AGENTS rules."]);

    // Symlinked CLAUDE.md -> AGENTS.md loads once.
    writeFile(root, "pkg-c/AGENTS.md", "Shared linked rules.");
    writeFile(root, "pkg-c/file.ts", "export const c = 3;");
    try {
      fs.symlinkSync(path.join(root, "pkg-c/AGENTS.md"), path.join(root, "pkg-c/CLAUDE.md"), "file");
    } catch (error) {
      if (error.code === "EPERM" || error.code === "EACCES") {
        t.diagnostic("Symlink creation unavailable on this host");
        return;
      }
      throw error;
    }
    const nestedC = discoverNestedInstructions(ws, "pkg-c/file.ts");
    assert.deepEqual(nestedC.map((item) => item.text), ["Shared linked rules."]);
  } finally {
    removeDir(root);
  }
});

test("512 KiB per-file limit loads large files intact and skips files over 512 KiB instead of truncating", () => {
  const root = tempDir("size-limit");
  try {
    const largeOk = "START-OK " + "a".repeat(60_000) + " END-OK";
    writeFile(root, "AGENTS.md", largeOk);
    writeFile(root, "huge/AGENTS.md", "H".repeat(MAX_INSTRUCTION_FILE_BYTES + 128));
    writeFile(root, "huge/file.txt", "hello");

    const ws = new Workspace(root);
    const prompt = buildSystemPrompt(ws);
    assert.match(prompt, /START-OK/u);
    assert.match(prompt, /END-OK/u);
    assert.doesNotMatch(prompt, /truncated/u);

    // Oversized nested file (> 512 KiB) is skipped cleanly.
    const nested = discoverNestedInstructions(ws, "huge/file.txt");
    assert.deepEqual(nested, []);
    // Oversized file is also omitted from the subfolder path list.
    assert.deepEqual(discoverSubfolderInstructionPaths(ws).paths, []);
  } finally {
    removeDir(root);
  }
});

test("@-import expansion handles relative, home, escaped spaces, code blocks, cycles, depth cap, and missing files", () => {
  const root = tempDir("at-imports");
  const fakeHome = path.join(root, "home");
  try {
    writeFile(root, "project/docs/style.md", "Use strict TypeScript.");
    writeFile(root, "project/docs/my rules.md", "Always write tests.");
    writeFile(fakeHome, "shared/global.md", "Home shared rule.");
    writeFile(root, "project/chain/a.md", "A -> @b.md");
    writeFile(root, "project/chain/b.md", "B -> @c.md");
    writeFile(root, "project/chain/c.md", "C -> @d.md");
    writeFile(root, "project/chain/d.md", "D -> @e.md");
    writeFile(root, "project/chain/e.md", "E -> @f.md");
    writeFile(root, "project/chain/f.md", "F-DEEP");
    writeFile(root, "project/cycle/x.md", "X -> @y.md");
    writeFile(root, "project/cycle/y.md", "Y -> @x.md");

    const agentsPath = writeFile(
      root,
      "project/AGENTS.md",
      [
        "Follow @docs/style.md.",
        "Also follow @docs/my\\ rules.md and @~/shared/global.md!",
        "Contact user@example.com or git@github.com.",
        "Inline code: `npm install @docs/style.md` stays literal.",
        "```bash",
        "# Fenced code stays literal",
        "cat @docs/style.md",
        "```",
        "~~~md",
        "@docs/style.md",
        "~~~",
        "Missing file @docs/does-not-exist.md stays untouched.",
        "Cycle: @cycle/x.md",
        "Depth: @chain/a.md",
      ].join("\n"),
    );

    const expanded = expandAtImports(fs.readFileSync(agentsPath, "utf8"), agentsPath, {
      homeDir: fakeHome,
    });
    assert.match(expanded, /Follow Use strict TypeScript\./u);
    assert.match(expanded, /Also follow Always write tests\. and Home shared rule\.!/u);
    assert.match(expanded, /Contact user@example\.com or git@github\.com\./u);
    assert.match(expanded, /Inline code: `npm install @docs\/style\.md` stays literal\./u);
    assert.match(expanded, /cat @docs\/style\.md/u);
    assert.match(expanded, /~~~md\n@docs\/style\.md\n~~~/u);
    assert.match(expanded, /Missing file @docs\/does-not-exist\.md stays untouched\./u);
    // Cycle breaks silently on back-edge to x.md.
    assert.match(expanded, /Cycle: X -> Y -> @x\.md/u);
    // Max depth 5: AGENTS -> a (1) -> b (2) -> c (3) -> d (4) -> e (5) stops before expanding @f.md.
    assert.match(expanded, /Depth: A -> B -> C -> D -> E -> @f\.md/u);
  } finally {
    removeDir(root);
  }
});

test("configured instructions load relative paths, globs, home paths, absolute paths, and remote URLs safely", async () => {
  const root = tempDir("configured-instructions");
  const fakeHome = path.join(root, "home");
  const repo = path.join(root, "repo");
  const dataDir = path.join(root, "data");
  writeFile(repo, ".git/config", "");
  writeFile(repo, "CONTRIBUTING.md", "Contribution rules.");
  writeFile(repo, "docs/rules/01-api.md", "API rule.");
  writeFile(repo, "docs/rules/02-ui.md", "UI rule.");
  writeFile(fakeHome, "personal/extra.md", "Personal home rule.");
  writeFile(root, "abs-rule.md", "Absolute path rule.");

  const server = http.createServer((req, res) => {
    if (req.url === "/remote.md") {
      res.writeHead(200, { "Content-Type": "text/markdown" });
      // Remote URL must NOT expand local filesystem @-imports.
      res.end(`Remote rule content. Ref @${path.join(root, "abs-rule.md")}`);
      return;
    }
    if (req.url === "/oversized.md") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("Z".repeat(MAX_INSTRUCTION_FILE_BYTES + 64));
      return;
    }
    res.writeHead(404);
    res.end("Not found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const remoteBase = `http://127.0.0.1:${server.address().port}`;
  try {
    const entries = [
      "CONTRIBUTING.md",
      "docs/rules/*.md",
      "~/personal/extra.md",
      path.join(root, "abs-rule.md"),
      `${remoteBase}/remote.md`,
      `${remoteBase}/oversized.md`,
      `${remoteBase}/missing.md`,
      "does-not-exist.md",
    ];

    // Local URL is blocked when allowLocalWebRequests is false.
    const blockedRemotes = await fetchConfiguredRemoteInstructions(entries, {
      allowLocalWebRequests: false,
    });
    assert.equal(blockedRemotes.size, 0);

    // Local URL succeeds when allowLocalWebRequests is true; oversized and 404 are skipped.
    const remotes = await fetchConfiguredRemoteInstructions(entries, {
      allowLocalWebRequests: true,
    });
    assert.equal(remotes.size, 1);
    assert.ok(remotes.has(`${remoteBase}/remote.md`));

    const ws = new Workspace(path.join(repo, "docs"));
    const ambient = collectAmbientInstructions(ws, {
      dataDir,
      homeDir: fakeHome,
      instructions: entries,
      remoteInstructions: [...remotes.values()],
    });
    const combined = ambient.files.map((f) => f.content).join("\n---\n");
    assert.match(combined, /Contribution rules\./u);
    assert.match(combined, /API rule\./u);
    assert.match(combined, /UI rule\./u);
    assert.match(combined, /Personal home rule\./u);
    assert.match(combined, /Absolute path rule\./u);
    assert.match(combined, /Remote rule content\./u);
    // Remote instruction must keep its literal @path reference unexpanded.
    assert.match(combined, /Ref @.*abs-rule\.md/u);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
  }
});

test("liveInstructionUpdates defaults to off, and when enabled injects incremental diffs without rewriting systemPrompt", async () => {
  const root = tempDir("live-updates");
  const data = tempDir("live-updates-data");
  writeFile(root, ".git/config", "");
  const baseLines = Array.from({ length: 30 }, (_, idx) => `Rule ${idx + 1}: follow repository coding standard number ${idx + 1}.`);
  const agentsFile = writeFile(root, "AGENTS.md", baseLines.join("\n"));

  const model = await startScriptedModel(() => ({ content: "acknowledged" }));
  try {
    // 1. Default off: editing AGENTS.md mid-session sends no live update.
    const offCore = new HarnessCore(makeConfig(model.baseUrl, data), new SessionStore(data, { snapshotFsync: false }));
    const offSession = await offCore.newSession(root);
    const originalPrompt = offSession.systemPrompt;
    await offCore.prompt(offSession, { text: "turn 1" }, makeHost(), new AbortController().signal);
    const offChanged = [...baseLines];
    offChanged[2] = "Rule 3: CHANGED";
    fs.writeFileSync(agentsFile, offChanged.join("\n"), "utf8");
    await offCore.prompt(offSession, { text: "turn 2" }, makeHost(), new AbortController().signal);
    assert.equal(offSession.systemPrompt, originalPrompt);
    assert.doesNotMatch(JSON.stringify(model.calls[1].messages), /Rule 3: CHANGED/u);

    // 2. Enabled: editing AGENTS.md mid-session appends incremental diff while keeping systemPrompt byte-identical.
    fs.writeFileSync(agentsFile, baseLines.join("\n"), "utf8");
    const onCore = new HarnessCore(
      makeConfig(model.baseUrl, data, { liveInstructionUpdates: true }),
      new SessionStore(data, { snapshotFsync: false }),
    );
    const onSession = await onCore.newSession(root);
    const onInitialSystem = onSession.systemPrompt;
    await onCore.prompt(onSession, { text: "first" }, makeHost(), new AbortController().signal);
    const callIdxAfterFirst = model.calls.length;

    // No-op turn sends no update.
    await onCore.prompt(onSession, { text: "second" }, makeHost(), new AbortController().signal);
    assert.doesNotMatch(
      JSON.stringify(model.calls[callIdxAfterFirst].messages.slice(-2)),
      /instructions.*changed|no longer apply/iu,
    );

    // Modify one line -> compact diff injected; systemPrompt unchanged.
    const editedLines = [...baseLines];
    editedLines[2] = "Rule 3: EDITED";
    fs.writeFileSync(agentsFile, editedLines.join("\n"), "utf8");
    const callIdxBeforeEdit = model.calls.length;
    await onCore.prompt(onSession, { text: "third" }, makeHost(), new AbortController().signal);
    assert.equal(onSession.systemPrompt, onInitialSystem);
    assert.equal(model.calls[callIdxBeforeEdit].messages[0].content, onInitialSystem);
    const editUpdateMsg = model.calls[callIdxBeforeEdit].messages.at(-1).content;
    assert.match(editUpdateMsg, /changed\. Here's the diff:/u);
    assert.match(editUpdateMsg, /\+Rule 3: EDITED/u);

    // Undo back before turn 3 reverts ambient snapshot so re-prompting sends the update again.
    await onCore.prompt(onSession, { text: "/undo" }, makeHost(), new AbortController().signal);
    const callIdxAfterUndo = model.calls.length;
    await onCore.prompt(onSession, { text: "after undo" }, makeHost(), new AbortController().signal);
    assert.match(model.calls[callIdxAfterUndo].messages.at(-1).content, /\+Rule 3: EDITED/u);

    // Removing all ambient instruction files notifies the session.
    fs.unlinkSync(agentsFile);
    const callIdxAfterDelete = model.calls.length;
    await onCore.prompt(onSession, { text: "after delete" }, makeHost(), new AbortController().signal);
    assert.match(
      model.calls[callIdxAfterDelete].messages.at(-1).content,
      /Previously loaded instructions no longer apply\./u,
    );
  } finally {
    await model.close();
    removeDir(root);
    removeDir(data);
  }
});

test("renderInstructionUpdate handles additions, removals, diffs, and full replacements cleanly", () => {
  assert.equal(renderInstructionUpdate([], []), undefined);
  assert.equal(
    renderInstructionUpdate([{ path: "/a/AGENTS.md", content: "old" }], [{ path: "/a/AGENTS.md", content: "old" }]),
    undefined,
  );
  assert.equal(
    renderInstructionUpdate([{ path: "/a/AGENTS.md", content: "old" }], []),
    "Previously loaded instructions no longer apply.",
  );
  const added = renderInstructionUpdate([], [{ path: "/a/AGENTS.md", content: "hello" }]);
  assert.match(added, /New instructions apply from:/u);
  assert.match(added, /Instructions from: \/a\/AGENTS\.md\nhello/u);

  const partialRemove = renderInstructionUpdate(
    [{ path: "/a/AGENTS.md", content: "a" }, { path: "/b/AGENTS.md", content: "b" }],
    [{ path: "/a/AGENTS.md", content: "a" }],
  );
  assert.equal(partialRemove, "The instructions from /b/AGENTS.md no longer apply.");

  // Tiny file edits use full replacement when shorter than a unified diff.
  const shortReplace = renderInstructionUpdate(
    [{ path: "/a/AGENTS.md", content: "old" }],
    [{ path: "/a/AGENTS.md", content: "new" }],
  );
  assert.equal(shortReplace, "The instructions changed:\nInstructions from: /a/AGENTS.md\nnew");
});

test("config, doctor, and config UI validation support instructions and liveInstructionUpdates", () => {
  const savedEnv = {
    POCKET_HARNESS_INSTRUCTIONS: process.env.POCKET_HARNESS_INSTRUCTIONS,
    POCKET_HARNESS_LIVE_INSTRUCTION_UPDATES: process.env.POCKET_HARNESS_LIVE_INSTRUCTION_UPDATES,
  };
  try {
    delete process.env.POCKET_HARNESS_INSTRUCTIONS;
    delete process.env.POCKET_HARNESS_LIVE_INSTRUCTION_UPDATES;
    const defaults = loadConfig({ noConfig: true });
    assert.deepEqual(defaults.config.instructions, []);
    assert.equal(defaults.config.liveInstructionUpdates, false);

    process.env.POCKET_HARNESS_INSTRUCTIONS = JSON.stringify(["CONTRIBUTING.md", "docs/*.md"]);
    process.env.POCKET_HARNESS_LIVE_INSTRUCTION_UPDATES = "true";
    const loaded = loadConfig({ noConfig: true });
    assert.deepEqual(loaded.config.instructions, ["CONTRIBUTING.md", "docs/*.md"]);
    assert.equal(loaded.config.liveInstructionUpdates, true);
    const doctor = formatConfigForDoctor(loaded);
    assert.match(doctor, /instructions:\s+CONTRIBUTING\.md, docs\/\*\.md/u);
    assert.match(doctor, /liveInstructionUpdates:\s+true/u);

    const validated = validateAndSanitizePatch({
      instructions: ["CONTRIBUTING.md", "https://example.com/rules.md"],
      liveInstructionUpdates: true,
    });
    assert.deepEqual(validated.errors, []);
    assert.deepEqual(validated.sanitized.instructions, ["CONTRIBUTING.md", "https://example.com/rules.md"]);
    assert.equal(validated.sanitized.liveInstructionUpdates, true);

    const invalid = validateAndSanitizePatch({ liveInstructionUpdates: "not-a-bool" });
    assert.ok(invalid.errors.length > 0);

    // JSON-array env values with inner commas (e.g. brace globs) must not be split at commas.
    const envJson = JSON.stringify(["docs/{a,b}.md", "https://example.com/rules.md"]);
    assert.deepEqual(normalizeEffectiveValue("instructions", envJson, true), [
      "docs/{a,b}.md",
      "https://example.com/rules.md",
    ]);
    const fromJsonString = validateAndSanitizePatch({ instructions: envJson });
    assert.deepEqual(fromJsonString.errors, []);
    assert.deepEqual(fromJsonString.sanitized.instructions, [
      "docs/{a,b}.md",
      "https://example.com/rules.md",
    ]);
  } finally {
    if (savedEnv.POCKET_HARNESS_INSTRUCTIONS === undefined) delete process.env.POCKET_HARNESS_INSTRUCTIONS;
    else process.env.POCKET_HARNESS_INSTRUCTIONS = savedEnv.POCKET_HARNESS_INSTRUCTIONS;
    if (savedEnv.POCKET_HARNESS_LIVE_INSTRUCTION_UPDATES === undefined) delete process.env.POCKET_HARNESS_LIVE_INSTRUCTION_UPDATES;
    else process.env.POCKET_HARNESS_LIVE_INSTRUCTION_UPDATES = savedEnv.POCKET_HARNESS_LIVE_INSTRUCTION_UPDATES;
  }
});

test("live updates survive compaction and resume/fork never pair fresh rules with stale updates", async () => {
  const root = tempDir("live-compact-resume");
  const data = tempDir("live-compact-resume-data");
  writeFile(root, ".git/config", "");
  const agentsFile = writeFile(root, "AGENTS.md", "Opening rule A.");

  const model = await startScriptedModel(() => ({ content: "Summary of work." }));
  try {
    const core = new HarnessCore(
      makeConfig(model.baseUrl, data, { liveInstructionUpdates: true, autoCompact: false, keepRecentTokens: 0 }),
      new SessionStore(data, { snapshotFsync: false }),
    );
    const session = await core.newSession(root);
    const openingSystem = session.systemPrompt;
    await core.prompt(session, { text: "turn 1" }, makeHost(), new AbortController().signal);

    // Edit to rule B and prompt -> live update reaches model.
    fs.writeFileSync(agentsFile, "Updated lasting rule B.", "utf8");
    await core.prompt(session, { text: "turn 2" }, makeHost(), new AbortController().signal);
    assert.match(JSON.stringify(model.calls.at(-1).messages), /Updated lasting rule B\./u);

    // Compact -> opening system prompt stays untouched, and next request re-emits the active rule B update.
    await core.prompt(session, { text: "/compact" }, makeHost(), new AbortController().signal);
    assert.equal(session.systemPrompt, openingSystem);
    await core.prompt(session, { text: "turn 3" }, makeHost(), new AbortController().signal);
    assert.equal(session.systemPrompt, openingSystem);
    const postCompactMessages = model.calls.at(-1).messages;
    assert.ok(
      postCompactMessages.some(
        (m) => m.role === "user" && typeof m.content === "string" && m.content.includes("Updated lasting rule B."),
      ),
    );

    // Edit again to B2 (live update in messages), save, then edit offline to C before resuming/forking.
    fs.writeFileSync(agentsFile, "Intermediate rule B2.", "utf8");
    await core.prompt(session, { text: "turn 4" }, makeHost(), new AbortController().signal);
    assert.ok(session.messages.some((m) => m.instructionUpdate === true));
    fs.writeFileSync(agentsFile, "Fresh offline rule C.", "utf8");

    const resumed = await core.loadSessionAsync(session.id);
    assert.match(resumed.systemPrompt, /Fresh offline rule C\./u);
    assert.doesNotMatch(JSON.stringify(resumed.messages), /Intermediate rule B2\./u);

    const forked = await core.forkSession(session);
    assert.match(forked.systemPrompt, /Fresh offline rule C\./u);
    assert.doesNotMatch(JSON.stringify(forked.messages), /Intermediate rule B2\./u);
  } finally {
    await model.close();
    removeDir(root);
    removeDir(data);
  }
});

test("live updates refresh unchanged configured URLs on edits, recovery, and 404 removal", async () => {
  const root = tempDir("live-url");
  const data = tempDir("live-url-data");
  writeFile(root, ".git/config", "");

  let remoteMode = "fail";
  let remoteBody = "Remote rule v1";
  let requestCount = 0;
  const remoteServer = http.createServer((_req, res) => {
    requestCount += 1;
    if (remoteMode === "fail") {
      res.writeHead(500);
      res.end("temporary error");
      return;
    }
    if (remoteMode === "missing") {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/markdown" });
    res.end(remoteBody);
  });
  await new Promise((resolve) => remoteServer.listen(0, "127.0.0.1", resolve));
  const remoteUrl = `http://127.0.0.1:${remoteServer.address().port}/rules.md`;

  const model = await startScriptedModel(() => ({ content: "ok" }));
  try {
    const core = new HarnessCore(
      makeConfig(model.baseUrl, data, {
        instructions: [remoteUrl],
        allowLocalWebRequests: true,
        liveInstructionUpdates: true,
      }),
      new SessionStore(data, { snapshotFsync: false }),
    );
    const session = await core.newSession(root);
    assert.equal(requestCount, 1);

    // Server recovers -> next turn picks up Remote rule v1.
    remoteMode = "ok";
    await core.prompt(session, { text: "turn 1" }, makeHost(), new AbortController().signal);
    assert.ok(requestCount >= 2);
    assert.match(model.calls.at(-1).messages.at(-1).content, /Remote rule v1/u);

    // Content at the same URL changes -> next turn picks up Remote rule v2.
    remoteBody = "Remote rule v2";
    await core.prompt(session, { text: "turn 2" }, makeHost(), new AbortController().signal);
    assert.match(model.calls.at(-1).messages.at(-1).content, /Remote rule v2/u);

    // Server returns 404 -> removal notice is emitted.
    remoteMode = "missing";
    await core.prompt(session, { text: "turn 3" }, makeHost(), new AbortController().signal);
    assert.match(
      model.calls.at(-1).messages.at(-1).content,
      /Previously loaded instructions no longer apply\./u,
    );
  } finally {
    await model.close();
    remoteServer.closeAllConnections();
    await new Promise((resolve) => remoteServer.close(resolve));
    removeDir(root);
    removeDir(data);
  }
});

test("live updates track active subfolder instructions across edits, CLAUDE.md switches, and deletions", async () => {
  const root = tempDir("live-nested");
  const data = tempDir("live-nested-data");
  writeFile(root, ".git/config", "");
  const pkgAgents = writeFile(root, "pkg/AGENTS.md", "Subfolder v1.");
  writeFile(root, "pkg/file.ts", "export const x = 1;");

  let turn = 0;
  const model = await startScriptedModel((body) => {
    const toolCount = body.messages.filter((m) => m.role === "tool").length;
    if (turn === 0 && toolCount === 0) {
      turn = 1;
      return {
        toolCalls: [{ id: "r1", name: "read_file", arguments: JSON.stringify({ path: "pkg/file.ts" }) }],
      };
    }
    return { content: "done" };
  });
  try {
    const core = new HarnessCore(
      makeConfig(model.baseUrl, data, { liveInstructionUpdates: true }),
      new SessionStore(data, { snapshotFsync: false }),
    );
    const session = await core.newSession(root);
    await core.prompt(session, { text: "read pkg" }, makeHost(), new AbortController().signal);
    assert.match(model.calls[1].messages.at(-1).content, /Subfolder v1\./u);

    // Edit pkg/AGENTS.md -> live update delivers Subfolder v2.
    fs.writeFileSync(pkgAgents, "Subfolder v2.", "utf8");
    const beforeEditCall = model.calls.length;
    await core.prompt(session, { text: "after edit" }, makeHost(), new AbortController().signal);
    assert.match(model.calls[beforeEditCall].messages.at(-1).content, /Subfolder v2\./u);

    // Delete pkg/AGENTS.md and add pkg/CLAUDE.md -> old removed, CLAUDE.md added.
    fs.unlinkSync(pkgAgents);
    const pkgClaude = writeFile(root, "pkg/CLAUDE.md", "Subfolder CLAUDE fallback.");
    const beforeSwitchCall = model.calls.length;
    await core.prompt(session, { text: "after switch" }, makeHost(), new AbortController().signal);
    const switchMsg = model.calls[beforeSwitchCall].messages.at(-1).content;
    assert.match(switchMsg, /AGENTS\.md no longer apply/u);
    assert.match(switchMsg, /Subfolder CLAUDE fallback\./u);

    // Delete pkg/CLAUDE.md -> per-file removal notice.
    fs.unlinkSync(pkgClaude);
    const beforeDeleteCall = model.calls.length;
    await core.prompt(session, { text: "after delete" }, makeHost(), new AbortController().signal);
    assert.match(model.calls[beforeDeleteCall].messages.at(-1).content, /CLAUDE\.md no longer apply/u);
  } finally {
    await model.close();
    removeDir(root);
    removeDir(data);
  }
});

test("startup index matches nested discovery, honors parent .gitignore, survives overlong patterns, and flags truncation", () => {
  const root = tempDir("index-consistency");
  try {
    writeFile(root, ".git/config", "");
    writeFile(root, ".gitignore", "/pkg/generated/\n/pkg/gitignored-file/AGENTS.md\n");
    writeFile(root, "pkg/generated/AGENTS.md", "Ignored dir rule.");
    writeFile(root, "pkg/generated/a.txt", "a");
    writeFile(root, "pkg/ws-empty/AGENTS.md", "   \n  ");
    writeFile(root, "pkg/ws-empty/CLAUDE.md", "Fallback after whitespace AGENTS.");
    writeFile(root, "pkg/ws-empty/a.txt", "a");
    writeFile(root, "pkg/gitignored-file/AGENTS.md", "Ignored file AGENTS.");
    writeFile(root, "pkg/gitignored-file/CLAUDE.md", "Non-ignored CLAUDE.");
    writeFile(root, "pkg/gitignored-file/a.txt", "a");
    writeFile(root, "pkg/d1/d2/d3/d4/d5/d6/d7/AGENTS.md", "Too deep rule.");

    // Start inside repo/pkg so parent repo/.gitignore must still exclude pkg/generated/ and /pkg/gitignored-file/AGENTS.md.
    const ws = new Workspace(path.join(root, "pkg"));
    const index = discoverSubfolderInstructionPaths(ws);
    assert.equal(index.truncated, true);
    assert.ok(!index.paths.some((p) => p.includes("generated")));
    assert.ok(index.paths.includes("ws-empty/CLAUDE.md"));
    assert.ok(!index.paths.includes("ws-empty/AGENTS.md"));
    assert.ok(!index.paths.includes("gitignored-file/AGENTS.md"));
    assert.ok(index.paths.includes("gitignored-file/CLAUDE.md"));

    // Nested discovery selects the exact same files and skips ignored dirs/files consistently.
    assert.deepEqual(discoverNestedInstructions(ws, "generated/a.txt"), []);
    assert.deepEqual(
      discoverNestedInstructions(ws, "ws-empty/a.txt").map((item) => path.basename(item.path)),
      ["CLAUDE.md"],
    );
    assert.deepEqual(
      discoverNestedInstructions(ws, "gitignored-file/a.txt").map((item) => path.basename(item.path)),
      ["CLAUDE.md"],
    );

    const prompt = buildSystemPrompt(ws);
    assert.match(prompt, /Index truncated due to repository depth or size/u);

    // One overlong .gitignore rule must be skipped without disabling valid rules in the same file.
    writeFile(root, "pkg/local-ignored/AGENTS.md", "Local ignored rule.");
    writeFile(root, "pkg/.gitignore", "/local-ignored/\n" + "a".repeat(5000) + "*\n");
    const afterBadRule = discoverSubfolderInstructionPaths(ws);
    assert.ok(!afterBadRule.paths.some((p) => p.includes("local-ignored")));
  } finally {
    removeDir(root);
  }
});

test("direct read_file of an instruction file with @-imports delivers expanded imports and per-file 512 KiB budget applies per file", () => {
  const root = tempDir("direct-read-imports");
  try {
    writeFile(root, "pkg/rules.md", "Imported subfolder guidance.");
    writeFile(root, "pkg/AGENTS.md", "See @rules.md");
    writeFile(root, "plain/AGENTS.md", "No imports here.");

    const ws = new Workspace(root);
    // Direct read of pkg/AGENTS.md returns expanded imports; plain/AGENTS.md returns empty (no duplicate).
    const withImports = discoverNestedInstructions(ws, "pkg/AGENTS.md");
    assert.equal(withImports.length, 1);
    assert.match(withImports[0].text, /Imported subfolder guidance\./u);
    assert.deepEqual(discoverNestedInstructions(ws, "plain/AGENTS.md"), []);

    // Per-file 512 KiB limit: 280 KiB parent importing 270 KiB child both succeed.
    const childPath = writeFile(root, "big/child.md", "CHILD-START " + "c".repeat(270_000) + " CHILD-END");
    const parentPath = writeFile(root, "big/AGENTS.md", "PARENT-START " + "p".repeat(280_000) + " @child.md");
    const expanded = expandAtImports(fs.readFileSync(parentPath, "utf8"), parentPath);
    assert.ok(fs.existsSync(childPath));
    assert.match(expanded, /CHILD-START/u);
    assert.match(expanded, /CHILD-END/u);
  } finally {
    removeDir(root);
  }
});

test("symlinked instructions preserve logical package scope, relative globs narrow prefix, and ~/.claude/CLAUDE.md never auto-loads", (t) => {
  const root = tempDir("symlink-scope-and-glob");
  const fakeHome = path.join(root, "home");
  try {
    // Workspace inside ~/.claude/subproject must never auto-load ~/.claude/CLAUDE.md.
    writeFile(fakeHome, ".claude/CLAUDE.md", "FORBIDDEN PERSONAL CLAUDE");
    writeFile(fakeHome, ".claude/subproject/file.txt", "hello");
    const claudeSubWs = new Workspace(path.join(fakeHome, ".claude/subproject"));
    assert.doesNotMatch(buildSystemPrompt(claudeSubWs, undefined, { homeDir: fakeHome }), /FORBIDDEN PERSONAL CLAUDE/u);

    // Relative glob with explicit literal prefix works even with >500 earlier sibling directories.
    const bigRepo = path.join(root, "big-repo");
    writeFile(bigRepo, ".git/config", "");
    for (let i = 0; i < 510; i++) {
      fs.mkdirSync(path.join(bigRepo, `dir_${String(i).padStart(4, "0")}`), { recursive: true });
    }
    writeFile(bigRepo, "z_lateDocs/guide.md", "Late docs rule.");
    const bigAmbient = collectAmbientInstructions(new Workspace(bigRepo), {
      instructions: ["z_lateDocs/*.md"],
    });
    assert.match(bigAmbient.files.map((f) => f.content).join("\n"), /Late docs rule\./u);

    // Two package symlinks to a shared external rules file keep both logical paths and note restricted access.
    const sharedOutside = writeFile(root, "shared-rules.md", "Shared package rule.");
    const repo = path.join(root, "repo");
    writeFile(repo, ".git/config", "");
    writeFile(repo, "pkg-a/a.ts", "export const a = 1;");
    writeFile(repo, "pkg-b/b.ts", "export const b = 2;");
    try {
      fs.symlinkSync(sharedOutside, path.join(repo, "pkg-a/AGENTS.md"), "file");
      fs.symlinkSync(sharedOutside, path.join(repo, "pkg-b/AGENTS.md"), "file");
    } catch (error) {
      if (error.code === "EPERM" || error.code === "EACCES") {
        t.diagnostic("Symlink creation unavailable on this host");
        return;
      }
      throw error;
    }
    const restrictedWs = new Workspace(repo, [], { allowOutsideRoots: false });
    const index = discoverSubfolderInstructionPaths(restrictedWs);
    assert.ok(index.paths.some((p) => p.startsWith("pkg-a/AGENTS.md") && p.includes("loaded automatically")));
    assert.ok(index.paths.some((p) => p.startsWith("pkg-b/AGENTS.md") && p.includes("loaded automatically")));
    const nestedA = discoverNestedInstructions(restrictedWs, "pkg-a/a.ts");
    const nestedB = discoverNestedInstructions(restrictedWs, "pkg-b/b.ts");
    assert.ok(nestedA[0].path.endsWith(path.join("pkg-a", "AGENTS.md")));
    assert.ok(nestedB[0].path.endsWith(path.join("pkg-b", "AGENTS.md")));
  } finally {
    removeDir(root);
  }
});

test("search_files and glob emit instructionTargets only for searched roots and actually rendered matches", async () => {
  const { executeTool } = await import("../dist/tools.js");
  const root = tempDir("search-targets");
  try {
    writeFile(root, ".git/config", "");
    writeFile(root, ".gitignore", "ignored/\n");
    writeFile(root, "ignored/AGENTS.md", "Ignored rule.");
    writeFile(root, "ignored/hit.txt", "needle");
    writeFile(root, "empty-sub/file.txt", "nothing here");
    for (let i = 0; i < 60; i++) {
      const folder = `dir_${String(i).padStart(3, "0")}`;
      writeFile(root, `${folder}/file.txt`, `needle ${"x".repeat(400)}\n`.repeat(4));
    }
    const ws = new Workspace(root);
    const context = {
      workspace: ws,
      config: loadConfig({ noConfig: true }).config,
      signal: new AbortController().signal,
    };

    // Content-mode search truncated by output budget must only include targets actually rendered.
    const contentRes = await executeTool(
      "search_files",
      { pattern: "needle", literal: true, output_mode: "content", max_results: 250 },
      context,
    );
    assert.equal(contentRes.isError, false);
    const nonRootTargets = (contentRes.instructionTargets ?? []).filter((t) => path.resolve(ws.cwd, t) !== ws.cwd);
    for (const target of nonRootTargets) {
      assert.ok(contentRes.output.includes(target), `expected rendered output to contain target ${target}`);
    }

    // Searching an ignored root must NOT emit that ignored root as an instructionTarget.
    const ignoredRes = await executeTool(
      "search_files",
      { pattern: "needle", literal: true, path: "ignored" },
      context,
    );
    assert.deepEqual(ignoredRes.instructionTargets ?? [], []);

    // Zero-match glob on a searched non-ignored subfolder still emits that subfolder root.
    const zeroGlob = await executeTool(
      "glob",
      { pattern: "*.nomatch", path: "empty-sub" },
      context,
    );
    assert.ok((zeroGlob.instructionTargets ?? []).some((t) => t.endsWith("empty-sub")));
  } finally {
    removeDir(root);
  }
});

test("round-two regressions: responses resume cursor, undo after compact, recreated subfolder, fork isolation, direct reads, HTTP 500 body, and per-file imports", async (t) => {
  const root = tempDir("r2-regressions");
  const data = tempDir("r2-regressions-data");
  const fakeHome = path.join(root, "home");
  const repoA = path.join(root, "repoA");
  const repoB = path.join(root, "repoB");
  writeFile(fakeHome, ".claude/CLAUDE.md", "SECRET PERSONAL CLAUDE");
  writeFile(repoA, ".git/config", "");
  writeFile(repoB, ".git/config", "");
  const rootAgents = writeFile(repoA, "AGENTS.md", "Rule A.");
  const pkgAgents = writeFile(repoA, "pkg/AGENTS.md", "Pkg v1.");
  writeFile(repoA, "pkg/a.ts", "export const a = 1;");

  // 1. @-import must never expand ~/.claude/CLAUDE.md, and 9 <=512 KiB imports must all expand (no 4 MiB aggregate cap).
  const refClaude = writeFile(repoA, "ref-claude.md", "Try @~/.claude/CLAUDE.md");
  const claudeExpanded = expandAtImports(fs.readFileSync(refClaude, "utf8"), refClaude, { homeDir: fakeHome });
  assert.doesNotMatch(claudeExpanded, /SECRET PERSONAL CLAUDE/u);
  assert.match(claudeExpanded, /@~\/\.claude\/CLAUDE\.md/u);

  const importRefs = [];
  for (let i = 0; i < 9; i++) {
    writeFile(repoA, `chunks/part${i}.md`, `PART-${i}-` + "x".repeat(480_000));
    importRefs.push(`@chunks/part${i}.md`);
  }
  const bigParent = writeFile(repoA, "big-parent.md", importRefs.join("\n"));
  const bigExpanded = expandAtImports(fs.readFileSync(bigParent, "utf8"), bigParent);
  assert.match(bigExpanded, /PART-8-/u);

  // 2. HTTP 500 whose body mentions "404" must preserve cached remote instruction rather than deleting it.
  let httpMode = "ok";
  const remoteServer = http.createServer((_req, res) => {
    if (httpMode === "500-with-404-body") {
      res.writeHead(500);
      res.end("Upstream error: Web request failed with HTTP 404 Not Found");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("Cached remote rule.");
  });
  await new Promise((resolve) => remoteServer.listen(0, "127.0.0.1", resolve));
  const remoteUrl = `http://127.0.0.1:${remoteServer.address().port}/r.md`;

  const model = await startScriptedModel((body) => {
    const lastUser = [...body.messages].reverse().find((m) => m.role === "user");
    const lastText = typeof lastUser?.content === "string" ? lastUser.content : "";
    const hasTool = body.messages.some((m) => m.role === "tool");
    if (lastText === "read-direct-plain" && !hasTool) {
      return { toolCalls: [{ id: "rd1", name: "read_file", arguments: JSON.stringify({ path: "pkg/AGENTS.md" }) }] };
    }
    return { content: "done" };
  });

  try {
    const initialCache = await fetchConfiguredRemoteInstructions([remoteUrl], { allowLocalWebRequests: true });
    assert.equal(initialCache.size, 1);
    httpMode = "500-with-404-body";
    const after500 = await fetchConfiguredRemoteInstructions([remoteUrl], {
      allowLocalWebRequests: true,
      previousCache: initialCache,
    });
    assert.equal(after500.size, 1);
    assert.equal(after500.get(remoteUrl).content, "Cached remote rule.");

    // 3. Undo after /compact aligns ambient snapshot with opening prompt (preserving efficientMode),
    //    so reverting disk back to Rule A emits the Rule B -> Rule A correction on the next turn.
    const store = new SessionStore(data, { snapshotFsync: false });
    const core = new HarnessCore(
      makeConfig(model.baseUrl, data, { liveInstructionUpdates: true, autoCompact: false, keepRecentTokens: 0 }),
      store,
    );
    const session = await core.newSession(repoA);
    const initialSystem = session.systemPrompt;
    await core.prompt(session, { text: "turn 1" }, makeHost(), new AbortController().signal);
    core.setSessionEfficientMode(session, true);
    assert.ok(session.systemPrompt.startsWith(EFFICIENT_MODE_INSTRUCTION));
    fs.writeFileSync(rootAgents, "Rule B.", "utf8");
    await core.prompt(session, { text: "turn 2" }, makeHost(), new AbortController().signal);
    await core.prompt(session, { text: "/compact" }, makeHost(), new AbortController().signal);
    assert.equal(session.systemPrompt, `${EFFICIENT_MODE_INSTRUCTION}\n${initialSystem}`);
    await core.prompt(session, { text: "/undo" }, makeHost(), new AbortController().signal);
    assert.ok(session.systemPrompt.startsWith(EFFICIENT_MODE_INSTRUCTION));
    fs.writeFileSync(rootAgents, "Rule A.", "utf8");
    await core.prompt(session, { text: "after undo restore A" }, makeHost(), new AbortController().signal);
    assert.doesNotMatch(JSON.stringify(model.calls.at(-1).messages.slice(-2)), /Rule B\./u);

    // 3b. Cursor-based fork to repoB retains repoB's opening prompt and rules.
    writeFile(repoB, "AGENTS.md", "Repo B destination rules.");
    const sourceCheckpoint = session.undoStack?.at(-1);
    const cursorForked = await core.forkSession(session, repoB, [], undefined, { persist: false });
    if (sourceCheckpoint !== undefined) {
      core.applyCursorCheckpoint(cursorForked, sourceCheckpoint);
    }
    assert.match(cursorForked.systemPrompt, /Repo B destination rules\./u);
    assert.doesNotMatch(cursorForked.systemPrompt, /Rule A\.|Rule B\./u);

    // 4. Resuming a session with stripped live-update messages clears stale providerResponseState.
    const storedBefore = await store.loadAsync(session.id);
    storedBefore.messages.push({ role: "user", origin: "tool", instructionUpdate: true, content: "stale update" });
    storedBefore.providerResponseId = "resp_stale";
    storedBefore.providerResponseNextInputIndex = storedBefore.messages.length;
    await store.saveAsync(storedBefore);
    const resumedResponses = await core.loadSessionAsync(session.id, undefined, undefined, undefined, { persist: false });
    assert.equal(resumedResponses.providerResponseState, undefined);

    // 5. Direct read_file of plain pkg/AGENTS.md tracks it for live updates, deletion, recreation, and fork isolation.
    const directSession = await core.newSession(repoA);
    await core.prompt(directSession, { text: "read-direct-plain" }, makeHost(), new AbortController().signal);
    fs.writeFileSync(pkgAgents, "Pkg v2 after direct read.", "utf8");
    await core.prompt(directSession, { text: "check edit" }, makeHost(), new AbortController().signal);
    assert.match(model.calls.at(-1).messages.at(-1).content, /Pkg v2 after direct read\./u);

    // Delete and recreate pkg/AGENTS.md -> removal followed by re-addition on recreate.
    fs.unlinkSync(pkgAgents);
    await core.prompt(directSession, { text: "check delete" }, makeHost(), new AbortController().signal);
    assert.match(model.calls.at(-1).messages.at(-1).content, /no longer apply/u);

    // Fork to repoB must NOT pick up later edits in repoA/pkg/AGENTS.md.
    const forkedB = await core.forkSession(directSession, repoB);
    fs.writeFileSync(pkgAgents, "Pkg v3 recreated.", "utf8");
    await core.prompt(forkedB, { text: "in repoB" }, makeHost(), new AbortController().signal);
    assert.doesNotMatch(JSON.stringify(model.calls.at(-1).messages), /Pkg v3 recreated\./u);

    // Original session in repoA DOES pick up the recreated pkg/AGENTS.md (and after resume too!).
    const resumedDirect = await core.loadSessionAsync(directSession.id, undefined, undefined, undefined, { persist: false });
    await core.prompt(resumedDirect, { text: "after recreate" }, makeHost(), new AbortController().signal);
    assert.match(model.calls.at(-1).messages.at(-1).content, /Pkg v3 recreated\./u);

    // 6. In-workspace symlink to a file with @-imports expands on direct read_file.
    writeFile(repoA, "shared/extra.md", "Expanded via symlink import.");
    const sharedTarget = writeFile(repoA, "shared/rules.md", "Base rule @extra.md");
    fs.mkdirSync(path.join(repoA, "linked-pkg"), { recursive: true });
    try {
      fs.symlinkSync(sharedTarget, path.join(repoA, "linked-pkg/AGENTS.md"), "file");
    } catch (error) {
      if (error.code === "EPERM" || error.code === "EACCES") {
        t.diagnostic("Symlink creation unavailable on this host");
        return;
      }
      throw error;
    }
    const wsA = new Workspace(repoA);
    const linkedDirect = discoverNestedInstructions(wsA, "linked-pkg/AGENTS.md");
    assert.equal(linkedDirect.length, 1);
    assert.match(linkedDirect[0].text, /Expanded via symlink import\./u);
    assert.ok(linkedDirect[0].path.endsWith(path.join("linked-pkg", "AGENTS.md")));
  } finally {
    await model.close();
    remoteServer.closeAllConnections();
    await new Promise((resolve) => remoteServer.close(resolve));
    removeDir(root);
    removeDir(data);
  }
});

test("round-three regressions: git-ignored live refresh, offline nested edit after live update, metadata_only read, symlink dir containment, and global/configured ~/.claude exclusion", async (t) => {
  const root = tempDir("r3-regressions");
  const data = tempDir("r3-regressions-data");
  const fakeHome = path.join(root, "home");
  const repo = path.join(root, "repo");
  const outsideDir = path.join(root, "outside");
  writeFile(fakeHome, ".claude/CLAUDE.md", "FORBIDDEN PERSONAL CLAUDE");
  writeFile(outsideDir, "AGENTS.md", "Outside dir rule.");
  writeFile(repo, ".git/config", "");
  writeFile(repo, ".gitignore", "/ignored-pkg/AGENTS.md\n");
  writeFile(repo, "ignored-pkg/AGENTS.md", "Ignored AGENTS rule.");
  writeFile(repo, "ignored-pkg/CLAUDE.md", "Eligible CLAUDE rule.");
  writeFile(repo, "ignored-pkg/a.ts", "export const a = 1;");
  const nestedFile = writeFile(repo, "meta-pkg/AGENTS.md", "Meta pkg rule v1.");
  writeFile(repo, "meta-pkg/file.ts", "export const b = 2;");

  // 1. Configured glob matching ~/.claude/CLAUDE.md must never load it.
  const configuredClaude = collectAmbientInstructions(new Workspace(repo), {
    dataDir: data,
    homeDir: fakeHome,
    instructions: ["~/.claude/*.md"],
  });
  assert.doesNotMatch(configuredClaude.files.map((f) => f.content).join("\n"), /FORBIDDEN PERSONAL CLAUDE/u);

  let step = 0;
  const model = await startScriptedModel((body) => {
    const lastUser = [...body.messages].reverse().find((m) => m.role === "user");
    const lastText = typeof lastUser?.content === "string" ? lastUser.content : "";
    const toolCount = body.messages.filter((m) => m.role === "tool").length;
    if (lastText === "read-ignored-pkg" && toolCount === 0) {
      return { toolCalls: [{ id: "ig1", name: "read_file", arguments: JSON.stringify({ path: "ignored-pkg/a.ts" }) }] };
    }
    if (lastText === "meta-then-read") {
      if (step === 0) {
        step = 1;
        return { toolCalls: [{ id: "m1", name: "read_file", arguments: JSON.stringify({ path: "meta-pkg/AGENTS.md", metadata_only: true }) }] };
      }
      if (step === 1) {
        step = 2;
        return { toolCalls: [{ id: "m2", name: "read_file", arguments: JSON.stringify({ path: "meta-pkg/file.ts" }) }] };
      }
    }
    return { content: "ok" };
  });

  try {
    const store = new SessionStore(data, { snapshotFsync: false });
    const core = new HarnessCore(
      makeConfig(model.baseUrl, data, { liveInstructionUpdates: true }),
      store,
    );

    // 2. Live refresh must NOT replace eligible CLAUDE.md with git-ignored AGENTS.md.
    const igSession = await core.newSession(repo);
    await core.prompt(igSession, { text: "read-ignored-pkg" }, makeHost(), new AbortController().signal);
    assert.match(model.calls[1].messages.at(-1).content, /Eligible CLAUDE rule\./u);
    const beforeNext = model.calls.length;
    await core.prompt(igSession, { text: "follow up" }, makeHost(), new AbortController().signal);
    assert.doesNotMatch(JSON.stringify(model.calls[beforeNext].messages), /Ignored AGENTS rule\./u);

    // 3. metadata_only read of meta-pkg/AGENTS.md must NOT suppress delivery on reading meta-pkg/file.ts.
    const metaSession = await core.newSession(repo);
    await core.prompt(metaSession, { text: "meta-then-read" }, makeHost(), new AbortController().signal);
    assert.match(JSON.stringify(model.calls.at(-1).messages), /Meta pkg rule v1\./u);

    // 4. Nested live update emits full self-contained text, and resuming after a second offline edit delivers the offline edit.
    fs.writeFileSync(nestedFile, "Meta pkg rule v2 (in-session).", "utf8");
    await core.prompt(metaSession, { text: "after in-session edit" }, makeHost(), new AbortController().signal);
    assert.match(model.calls.at(-1).messages.at(-1).content, /Instructions from: .*AGENTS\.md\nMeta pkg rule v2 \(in-session\)\./u);

    fs.writeFileSync(nestedFile, "Meta pkg rule v3 (offline).", "utf8");
    const resumedMeta = await core.loadSessionAsync(metaSession.id, undefined, undefined, undefined, { persist: false });
    await core.prompt(resumedMeta, { text: "after offline edit" }, makeHost(), new AbortController().signal);
    assert.match(model.calls.at(-1).messages.at(-1).content, /Meta pkg rule v3 \(offline\)\./u);

    // 5. Global symlink dataDir/AGENTS.md -> ~/.claude/CLAUDE.md is blocked, and symlink dir escaping workspace is rejected.
    try {
      fs.symlinkSync(path.join(fakeHome, ".claude/CLAUDE.md"), path.join(data, "AGENTS.md"), "file");
      fs.symlinkSync(outsideDir, path.join(repo, "linked-outside"), "junction");
    } catch (error) {
      if (error.code === "EPERM" || error.code === "EACCES") {
        t.diagnostic("Symlink creation unavailable on this host");
        return;
      }
      throw error;
    }
    const globalSymlink = collectAmbientInstructions(new Workspace(repo), {
      dataDir: data,
      homeDir: fakeHome,
    });
    assert.doesNotMatch(globalSymlink.files.map((f) => f.content).join("\n"), /FORBIDDEN PERSONAL CLAUDE/u);
    assert.equal(isDirectoryWithinWorkspace(path.join(repo, "linked-outside"), new Workspace(repo, [], { allowOutsideRoots: false })), false);
  } finally {
    await model.close();
    removeDir(root);
    removeDir(data);
  }
});

test("round-four regressions: unchanged sibling reload after compact, clipped 75KB direct read, and padded 12-line resume", async () => {
  const root = tempDir("r4-regressions");
  const data = tempDir("r4-regressions-data");
  writeFile(root, ".git/config", "");
  const pkgAAgents = writeFile(root, "pkg-a/AGENTS.md", "Pkg A v1.");
  writeFile(root, "pkg-a/a.ts", "export const a = 1;");
  writeFile(root, "pkg-b/AGENTS.md", "Pkg B unchanged.");
  writeFile(root, "pkg-b/b.ts", "export const b = 2;");
  const big75k = Array.from({ length: 1500 }, (_, i) => `Rule line ${i + 1}: ${"x".repeat(40)}`).join("\n") + "\nFINAL-75K-RULE";
  writeFile(root, "big-pkg/AGENTS.md", big75k);
  const twelveLines = Array.from({ length: 12 }, (_, i) => `Twelve line ${i + 1}`).join("\n");
  writeFile(root, "twelve/AGENTS.md", twelveLines);

  let step = 0;
  const model = await startScriptedModel((body) => {
    const lastUser = [...body.messages].reverse().find((m) => m.role === "user");
    const lastText = typeof lastUser?.content === "string" ? lastUser.content : "";
    const toolCount = body.messages.filter((m) => m.role === "tool").length;
    if (lastText === "load-both" && toolCount === 0) {
      return {
        toolCalls: [
          { id: "ra", name: "read_file", arguments: JSON.stringify({ path: "pkg-a/a.ts" }) },
          { id: "rb", name: "read_file", arguments: JSON.stringify({ path: "pkg-b/b.ts" }) },
        ],
      };
    }
    if (lastText === "reread-b" && step === 0) {
      step = 1;
      return { toolCalls: [{ id: "rb2", name: "read_file", arguments: JSON.stringify({ path: "pkg-b/b.ts" }) }] };
    }
    if (lastText === "read-75k" && toolCount === 0) {
      return { toolCalls: [{ id: "r75", name: "read_file", arguments: JSON.stringify({ path: "big-pkg/AGENTS.md" }) }] };
    }
    if (lastText === "read-12" && toolCount === 0) {
      return { toolCalls: [{ id: "r12", name: "read_file", arguments: JSON.stringify({ path: "twelve/AGENTS.md" }) }] };
    }
    return { content: "ok" };
  });

  try {
    const store = new SessionStore(data, { snapshotFsync: false });
    const core = new HarnessCore(
      makeConfig(model.baseUrl, data, { liveInstructionUpdates: true, autoCompact: false, keepRecentTokens: 0 }),
      store,
    );

    // 1. Updating pkg-a must NOT mark unchanged pkg-b in the update's loadedInstructionPaths.
    const sibSession = await core.newSession(root);
    await core.prompt(sibSession, { text: "load-both" }, makeHost(), new AbortController().signal);
    fs.writeFileSync(pkgAAgents, "Pkg A v2.", "utf8");
    await core.prompt(sibSession, { text: "edit-a" }, makeHost(), new AbortController().signal);
    const updateMsg = sibSession.messages.find(
      (m) => typeof m.content === "string" && m.content.includes("Pkg A v2."),
    );
    assert.ok(updateMsg);
    assert.equal(updateMsg.loadedInstructionPaths.length, 1);
    assert.ok(updateMsg.loadedInstructionPaths[0].endsWith(path.join("pkg-a", "AGENTS.md")));
    // Simulate compaction keeping only the pkg-a update message (dropping original pkg-a/pkg-b load).
    sibSession.messages = [updateMsg];
    await core.prompt(sibSession, { text: "reread-b" }, makeHost(), new AbortController().signal);
    assert.match(model.calls.at(-1).messages.at(-1).content, /Pkg B unchanged\./u);

    // 2. Direct read_file of a 75 KB AGENTS.md clipped by read_file delivers complete guidance including FINAL-75K-RULE.
    const bigSession = await core.newSession(root);
    await core.prompt(bigSession, { text: "read-75k" }, makeHost(), new AbortController().signal);
    const bigToolOut = model.calls.at(-1).messages.find((m) => m.tool_call_id === "r75").content;
    assert.doesNotMatch(bigToolOut, /FINAL-75K-RULE/u);
    assert.match(model.calls.at(-1).messages.at(-1).content, /FINAL-75K-RULE/u);

    // 3. Resuming after a direct full read_file of an unchanged 12-line AGENTS.md emits no spurious change.
    const twelveSession = await core.newSession(root);
    await core.prompt(twelveSession, { text: "read-12" }, makeHost(), new AbortController().signal);
    const resumedTwelve = await core.loadSessionAsync(twelveSession.id, undefined, undefined, undefined, { persist: false });
    const beforeResumeCall = model.calls.length;
    await core.prompt(resumedTwelve, { text: "no change" }, makeHost(), new AbortController().signal);
    assert.doesNotMatch(
      JSON.stringify(model.calls[beforeResumeCall].messages.slice(-2)),
      /instructions changed/iu,
    );
  } finally {
    await model.close();
    removeDir(root);
    removeDir(data);
  }
});

test("round-five regressions: compaction omits live updates from summarizer, cursor continuation is not treated as full read, CRLF direct read, and literal Instructions from header", async () => {
  const root = tempDir("r5-regressions");
  const data = tempDir("r5-regressions-data");
  writeFile(root, ".git/config", "");
  const rootAgents = writeFile(root, "AGENTS.md", "Root rule A.");
  writeFile(root, "crlf-pkg/AGENTS.md", "First CRLF line\r\nSecond CRLF line\r\n");
  writeFile(root, "literal-pkg/AGENTS.md", "Outer guidance.\n\nInstructions from: example.md\nInner example.");
  writeFile(root, "literal-pkg/a.ts", "export const a = 1;");
  const longLine = "START-SINGLE-LINE " + "z".repeat(52_000) + " END-SINGLE-LINE";
  writeFile(root, "cursor-pkg/AGENTS.md", longLine);
  writeFile(root, "cursor-pkg/x.ts", "export const x = 1;");

  let capturedCompactionPrompt = "";
  let savedCursor = "";
  let cursorPhase = 0;
  const model = await startScriptedModel((body) => {
    const sys = typeof body.messages[0]?.content === "string" ? body.messages[0].content : "";
    if (sys.includes("Summarize") || sys.includes("compaction")) {
      capturedCompactionPrompt = JSON.stringify(body.messages);
      return { content: "Clean summary." };
    }
    const lastUser = [...body.messages].reverse().find((m) => m.role === "user");
    const lastText = typeof lastUser?.content === "string" ? lastUser.content : "";
    const toolCount = body.messages.filter((m) => m.role === "tool").length;
    if (lastText === "read-crlf" && toolCount === 0) {
      return { toolCalls: [{ id: "rc1", name: "read_file", arguments: JSON.stringify({ path: "crlf-pkg/AGENTS.md" }) }] };
    }
    if (lastText === "read-literal" && toolCount === 0) {
      return { toolCalls: [{ id: "rl1", name: "read_file", arguments: JSON.stringify({ path: "literal-pkg/a.ts" }) }] };
    }
    if (lastText === "read-cursor-cont" && cursorPhase === 0) {
      cursorPhase = 1;
      return { toolCalls: [{ id: "rcur", name: "read_file", arguments: JSON.stringify({ path: "cursor-pkg/AGENTS.md", cursor: savedCursor }) }] };
    }
    return { content: "ok" };
  });

  try {
    const store = new SessionStore(data, { snapshotFsync: false });
    const core = new HarnessCore(
      makeConfig(model.baseUrl, data, { liveInstructionUpdates: true, autoCompact: false, keepRecentTokens: 0 }),
      store,
    );

    // 1. Summarizer must not receive transient ambient live-update messages (preventing reverted rule B leaking into summary).
    const compactSession = await core.newSession(root);
    await core.prompt(compactSession, { text: "turn 1" }, makeHost(), new AbortController().signal);
    fs.writeFileSync(rootAgents, "Temporary rule B.", "utf8");
    await core.prompt(compactSession, { text: "turn 2" }, makeHost(), new AbortController().signal);
    fs.writeFileSync(rootAgents, "Root rule A.", "utf8");
    await core.prompt(compactSession, { text: "turn 3" }, makeHost(), new AbortController().signal);
    await core.prompt(compactSession, { text: "/compact" }, makeHost(), new AbortController().signal);
    assert.doesNotMatch(capturedCompactionPrompt, /Temporary rule B\./u);

    // 2. Resuming after a full direct read of an unchanged CRLF AGENTS.md emits no spurious change.
    const crlfSession = await core.newSession(root);
    await core.prompt(crlfSession, { text: "read-crlf" }, makeHost(), new AbortController().signal);
    const resumedCrlf = await core.loadSessionAsync(crlfSession.id, undefined, undefined, undefined, { persist: false });
    const beforeCrlf = model.calls.length;
    await core.prompt(resumedCrlf, { text: "check crlf" }, makeHost(), new AbortController().signal);
    assert.doesNotMatch(JSON.stringify(model.calls[beforeCrlf].messages.slice(-2)), /instructions changed/iu);

    // 3. Nested AGENTS.md containing a literal "Instructions from:" paragraph resumes cleanly without false change.
    const literalSession = await core.newSession(root);
    await core.prompt(literalSession, { text: "read-literal" }, makeHost(), new AbortController().signal);
    const resumedLiteral = await core.loadSessionAsync(literalSession.id, undefined, undefined, undefined, { persist: false });
    const beforeLiteral = model.calls.length;
    await core.prompt(resumedLiteral, { text: "check literal" }, makeHost(), new AbortController().signal);
    assert.doesNotMatch(JSON.stringify(model.calls[beforeLiteral].messages.slice(-2)), /instructions changed/iu);

    // 4. Cursor continuation of a 52 KB single-line AGENTS.md must NOT mark the file as loaded.
    const { executeTool } = await import("../dist/tools.js");
    const firstChunk = await executeTool(
      "read_file",
      { path: "cursor-pkg/AGENTS.md" },
      { workspace: new Workspace(root), config: loadConfig({ noConfig: true }).config, signal: new AbortController().signal },
    );
    savedCursor = firstChunk.rawOutput?.nextCursor ?? /"cursor":"([^"]+)"/u.exec(firstChunk.output)?.[1] ?? "";
    assert.ok(typeof savedCursor === "string" && savedCursor.length > 0);
    const cursorSession = await core.newSession(root);
    await core.prompt(cursorSession, { text: "read-cursor-cont" }, makeHost(), new AbortController().signal);
    const cursorToolMsg = cursorSession.messages.find((m) => m.tool_call_id === "rcur");
    assert.equal(cursorToolMsg?.loadedInstructionPaths, undefined);
  } finally {
    await model.close();
    removeDir(root);
    removeDir(data);
  }
});

test("round-six regressions: multi-file nested update resume baseline and compaction omits deleted nested rules from summarizer", async () => {
  const root = tempDir("r6-regressions");
  const data = tempDir("r6-regressions-data");
  writeFile(root, ".git/config", "");
  const pkgA = writeFile(root, "pkg-a/AGENTS.md", "Pkg A v1.");
  writeFile(root, "pkg-a/a.ts", "export const a = 1;");
  const pkgB = writeFile(root, "pkg-b/AGENTS.md", "Pkg B v1.");
  writeFile(root, "pkg-b/b.ts", "export const b = 2;");

  let capturedSummaryInput = "";
  const model = await startScriptedModel((body) => {
    const sys = typeof body.messages[0]?.content === "string" ? body.messages[0].content : "";
    if (sys.includes("Summarize") || sys.includes("compaction")) {
      capturedSummaryInput = JSON.stringify(body.messages);
      return { content: "Summary without obsolete nested rules." };
    }
    const lastUser = [...body.messages].reverse().find((m) => m.role === "user");
    const lastText = typeof lastUser?.content === "string" ? lastUser.content : "";
    const toolCount = body.messages.filter((m) => m.role === "tool").length;
    if (lastText === "load-both" && toolCount === 0) {
      return {
        toolCalls: [
          { id: "ra", name: "read_file", arguments: JSON.stringify({ path: "pkg-a/a.ts" }) },
          { id: "rb", name: "read_file", arguments: JSON.stringify({ path: "pkg-b/b.ts" }) },
        ],
      };
    }
    return { content: "ok" };
  });

  try {
    const store = new SessionStore(data, { snapshotFsync: false });
    const core = new HarnessCore(
      makeConfig(model.baseUrl, data, { liveInstructionUpdates: true, autoCompact: false, keepRecentTokens: 0 }),
      store,
    );

    // 1. Update BOTH pkg-a and pkg-b in one turn, keep only the combined update message, edit pkg-b offline, and resume.
    const session = await core.newSession(root);
    await core.prompt(session, { text: "load-both" }, makeHost(), new AbortController().signal);
    fs.writeFileSync(pkgA, "Pkg A v2.", "utf8");
    fs.writeFileSync(pkgB, "Pkg B v2.", "utf8");
    await core.prompt(session, { text: "update-both" }, makeHost(), new AbortController().signal);

    // Keep only the combined update message in stored history to simulate earlier load compacted away.
    const stored = await store.loadAsync(session.id);
    const updateIdx = stored.messages.findIndex(
      (m) => typeof m.content === "string" && m.content.includes("Pkg A v2.") && m.content.includes("Pkg B v2."),
    );
    assert.ok(updateIdx >= 0);
    stored.messages = stored.messages.slice(updateIdx);
    await store.saveAsync(stored);

    // Edit pkg-b offline -> resume MUST detect Pkg B v3!
    fs.writeFileSync(pkgB, "Pkg B v3 offline.", "utf8");
    const resumed = await core.loadSessionAsync(session.id, undefined, undefined, undefined, { persist: false });
    await core.prompt(resumed, { text: "after-offline-b" }, makeHost(), new AbortController().signal);
    assert.match(model.calls.at(-1).messages.at(-1).content, /Pkg B v3 offline\./u);

    // 2. Delete pkg-a, trigger removal, then /compact -> summarizer must NOT receive obsolete Pkg A rules.
    fs.unlinkSync(pkgA);
    await core.prompt(session, { text: "after-delete-a" }, makeHost(), new AbortController().signal);
    await core.prompt(session, { text: "/compact" }, makeHost(), new AbortController().signal);
    assert.doesNotMatch(capturedSummaryInput, /Pkg A v1\.|Pkg A v2\./u);
  } finally {
    await model.close();
    removeDir(root);
    removeDir(data);
  }
});

test("round-seven regressions: direct read_file instruction omitted from summarizer and active-turn compaction reconciles dropped removal notice", async () => {
  const root = tempDir("r7-regressions");
  const data = tempDir("r7-regressions-data");
  writeFile(root, ".git/config", "");
  const pkgAgents = writeFile(root, "pkg/AGENTS.md", "Direct read obsolete rule.");
  writeFile(root, "pkg/a.ts", "export const a = 1;");

  let capturedSummaryInput = "";
  const model = await startScriptedModel((body) => {
    const sys = typeof body.messages[0]?.content === "string" ? body.messages[0].content : "";
    if (sys.includes("Summarize") || sys.includes("compaction")) {
      capturedSummaryInput = JSON.stringify(body.messages);
      return { content: "Summary without deleted direct-read rule." };
    }
    const lastUser = [...body.messages].reverse().find((m) => m.role === "user");
    const lastText = typeof lastUser?.content === "string" ? lastUser.content : "";
    const toolCount = body.messages.filter((m) => m.role === "tool").length;
    if (lastText === "direct-read" && toolCount === 0) {
      return { toolCalls: [{ id: "dr1", name: "read_file", arguments: JSON.stringify({ path: "pkg/AGENTS.md" }) }] };
    }
    return { content: "ok" };
  });

  try {
    const store = new SessionStore(data, { snapshotFsync: false });
    const core = new HarnessCore(
      makeConfig(model.baseUrl, data, { liveInstructionUpdates: true, autoCompact: false, keepRecentTokens: 0 }),
      store,
    );

    // 1. Direct read_file of pkg/AGENTS.md -> delete -> /compact -> summarizer must NOT receive deleted rule body.
    const session = await core.newSession(root);
    await core.prompt(session, { text: "direct-read" }, makeHost(), new AbortController().signal);
    fs.unlinkSync(pkgAgents);
    await core.prompt(session, { text: "after-delete" }, makeHost(), new AbortController().signal);
    assert.match(model.calls.at(-1).messages.at(-1).content, /no longer apply/u);

    // 2. Simulate active-turn compaction dropping the removal notice while keeping the earlier direct-read message.
    const keptWithoutRemoval = session.messages.filter((m) => !Array.isArray(m.removedInstructionPaths));
    session.messages = [
      ...keptWithoutRemoval,
      { role: "assistant", activeTurnSummary: true, content: "Working summary." },
    ];
    core.rt.context.recordCompaction(session, "auto", 1, session.messages);
    // Tracker must now see pkg/AGENTS.md as still active in history, so next prompt re-emits the removal notice!
    const beforeReconcile = model.calls.length;
    await core.prompt(session, { text: "reconcile-removal" }, makeHost(), new AbortController().signal);
    assert.ok(
      model.calls[beforeReconcile].messages.some(
        (m) => m.role === "user" && typeof m.content === "string" && m.content.includes("no longer apply"),
      ),
    );

    // Now compact cleanly and verify summarizer does NOT see the deleted direct-read rule text.
    await core.prompt(session, { text: "/compact" }, makeHost(), new AbortController().signal);
    assert.doesNotMatch(capturedSummaryInput, /Direct read obsolete rule\./u);
  } finally {
    await model.close();
    removeDir(root);
    removeDir(data);
  }
});

test("round-eight regression: clipped 75KB read_file excerpt of deleted AGENTS.md is omitted from compaction summarizer", async () => {
  const root = tempDir("r8-regression");
  const data = tempDir("r8-regression-data");
  writeFile(root, ".git/config", "");
  const bigAgents = writeFile(
    root,
    "big/AGENTS.md",
    "CLIPPED-EXCERPT-RULE-TO-DELETE\n" + Array.from({ length: 1500 }, (_, i) => `Padding line ${i + 1}: ${"y".repeat(40)}`).join("\n"),
  );

  let capturedSummaryInput = "";
  const model = await startScriptedModel((body) => {
    const sys = typeof body.messages[0]?.content === "string" ? body.messages[0].content : "";
    if (sys.includes("Summarize") || sys.includes("compaction")) {
      capturedSummaryInput = JSON.stringify(body.messages);
      return { content: "Clean summary." };
    }
    const toolCount = body.messages.filter((m) => m.role === "tool").length;
    if (toolCount === 0) {
      return { toolCalls: [{ id: "big1", name: "read_file", arguments: JSON.stringify({ path: "big/AGENTS.md" }) }] };
    }
    return { content: "ok" };
  });

  try {
    const store = new SessionStore(data, { snapshotFsync: false });
    const core = new HarnessCore(
      makeConfig(model.baseUrl, data, { liveInstructionUpdates: true, autoCompact: false, keepRecentTokens: 0 }),
      store,
    );
    const session = await core.newSession(root);
    await core.prompt(session, { text: "read big agents" }, makeHost(), new AbortController().signal);
    fs.unlinkSync(bigAgents);
    await core.prompt(session, { text: "after delete" }, makeHost(), new AbortController().signal);
    await core.prompt(session, { text: "/compact" }, makeHost(), new AbortController().signal);
    assert.doesNotMatch(capturedSummaryInput, /CLIPPED-EXCERPT-RULE-TO-DELETE/u);
  } finally {
    await model.close();
    removeDir(root);
    removeDir(data);
  }
});

test("round-nine regression: mixed read_file slices redacts only AGENTS.md while preserving source excerpts in compaction summary", async () => {
  const root = tempDir("r9-regression");
  const data = tempDir("r9-regression-data");
  writeFile(root, ".git/config", "");
  writeFile(root, "pkg/AGENTS.md", "SECRET-INSTRUCTION-EXCERPT");
  writeFile(root, "pkg/app.ts", "export const IMPORTANT_SOURCE_TOKEN = 42;");

  let capturedSummaryInput = "";
  const model = await startScriptedModel((body) => {
    const sys = typeof body.messages[0]?.content === "string" ? body.messages[0].content : "";
    if (sys.includes("Summarize") || sys.includes("compaction")) {
      capturedSummaryInput = JSON.stringify(body.messages);
      return { content: "Summary with source preserved." };
    }
    const toolCount = body.messages.filter((m) => m.role === "tool").length;
    if (toolCount === 0) {
      return {
        toolCalls: [
          {
            id: "mix1",
            name: "read_file",
            arguments: JSON.stringify({
              slices: [
                { path: "pkg/AGENTS.md", offset: 1, limit: 10 },
                { path: "pkg/app.ts", offset: 1, limit: 10 },
              ],
            }),
          },
        ],
      };
    }
    return { content: "ok" };
  });

  try {
    const store = new SessionStore(data, { snapshotFsync: false });
    const core = new HarnessCore(
      makeConfig(model.baseUrl, data, { liveInstructionUpdates: true, autoCompact: false, keepRecentTokens: 0 }),
      store,
    );
    const session = await core.newSession(root);
    await core.prompt(session, { text: "read mixed slices" }, makeHost(), new AbortController().signal);
    await core.prompt(session, { text: "/compact" }, makeHost(), new AbortController().signal);
    assert.doesNotMatch(capturedSummaryInput, /SECRET-INSTRUCTION-EXCERPT/u);
    assert.match(capturedSummaryInput, /IMPORTANT_SOURCE_TOKEN/u);
  } finally {
    await model.close();
    removeDir(root);
    removeDir(data);
  }
});

test("round-ten regression: mixed read_file slices redacts parenthesized directory names and symlinked AGENTS.md targets", async (t) => {
  const root = tempDir("r10-regression");
  const data = tempDir("r10-regression-data");
  writeFile(root, ".git/config", "");
  writeFile(root, "pkg (legacy)/AGENTS.md", "LEGACY-PAREN-INSTRUCTION");
  const sharedTarget = writeFile(root, "shared/rules.md", "SYMLINKED-TARGET-INSTRUCTION");
  writeFile(root, "src/app.ts", "export const PRESERVED_SOURCE_VALUE = 99;");
  fs.mkdirSync(path.join(root, "linked-pkg"), { recursive: true });
  let hasSymlink = true;
  try {
    fs.symlinkSync(sharedTarget, path.join(root, "linked-pkg/AGENTS.md"), "file");
  } catch (error) {
    if (error.code === "EPERM" || error.code === "EACCES") {
      hasSymlink = false;
      t.diagnostic("Symlink creation unavailable on this host");
    } else {
      throw error;
    }
  }

  let capturedSummaryInput = "";
  const model = await startScriptedModel((body) => {
    const sys = typeof body.messages[0]?.content === "string" ? body.messages[0].content : "";
    if (sys.includes("Summarize") || sys.includes("compaction")) {
      capturedSummaryInput = JSON.stringify(body.messages);
      return { content: "Summary." };
    }
    const toolCount = body.messages.filter((m) => m.role === "tool").length;
    if (toolCount === 0) {
      const slices = [
        { path: "pkg (legacy)/AGENTS.md", offset: 1, limit: 10 },
        ...(hasSymlink ? [{ path: "linked-pkg/AGENTS.md", offset: 1, limit: 10 }] : []),
        { path: "src/app.ts", offset: 1, limit: 10 },
      ];
      return {
        toolCalls: [{ id: "mix2", name: "read_file", arguments: JSON.stringify({ slices }) }],
      };
    }
    return { content: "ok" };
  });

  try {
    const store = new SessionStore(data, { snapshotFsync: false });
    const core = new HarnessCore(
      makeConfig(model.baseUrl, data, { liveInstructionUpdates: true, autoCompact: false, keepRecentTokens: 0 }),
      store,
    );
    const session = await core.newSession(root);
    await core.prompt(session, { text: "read mixed special" }, makeHost(), new AbortController().signal);
    await core.prompt(session, { text: "/compact" }, makeHost(), new AbortController().signal);
    assert.doesNotMatch(capturedSummaryInput, /LEGACY-PAREN-INSTRUCTION/u);
    if (hasSymlink) {
      assert.doesNotMatch(capturedSummaryInput, /SYMLINKED-TARGET-INSTRUCTION/u);
    }
    assert.match(capturedSummaryInput, /PRESERVED_SOURCE_VALUE/u);
  } finally {
    await model.close();
    removeDir(root);
    removeDir(data);
  }
});

test("round-eleven regression: middle-truncated mixed paths outline preserves surviving source outlines and redacts surviving instruction blocks", async () => {
  const root = tempDir("r11-regression");
  const data = tempDir("r11-regression-data");
  writeFile(root, ".git/config", "");
  // Create 12 TypeScript files whose outlines exceed MAX_MODEL_OUTPUT_CHARS (48,000) so read_file truncates the middle,
  // with AGENTS.md placed in the omitted middle and another AGENTS.md placed near the surviving tail.
  const paths = [];
  for (let i = 0; i < 12; i++) {
    const rel = `src/mod${String(i).padStart(2, "0")}.ts`;
    const decls = Array.from(
      { length: 120 },
      (_, j) => `export function mod${String(i).padStart(2, "0")}_fn_${String(j).padStart(3, "0")}(value: string): string { return value; }`,
    ).join("\n");
    writeFile(root, rel, decls);
    paths.push(rel);
    if (i === 5) {
      writeFile(root, "mid/AGENTS.md", "# MID-TRUNCATED-RULE\n");
      paths.push("mid/AGENTS.md");
    }
  }
  writeFile(root, "tail/AGENTS.md", "# TAIL-SURVIVING-RULE\n");
  paths.push("tail/AGENTS.md");

  let capturedSummaryInput = "";
  let toolOutputText = "";
  const model = await startScriptedModel((body) => {
    const sys = typeof body.messages[0]?.content === "string" ? body.messages[0].content : "";
    if (sys.includes("Summarize") || sys.includes("compaction")) {
      capturedSummaryInput = JSON.stringify(body.messages);
      return { content: "Summary." };
    }
    const toolMsgs = body.messages.filter((m) => m.role === "tool");
    if (toolMsgs.length === 0) {
      return {
        toolCalls: [{ id: "out1", name: "read_file", arguments: JSON.stringify({ paths, outline: true }) }],
      };
    }
    toolOutputText = typeof toolMsgs[0].content === "string" ? toolMsgs[0].content : "";
    return { content: "ok" };
  });

  try {
    const store = new SessionStore(data, { snapshotFsync: false });
    const core = new HarnessCore(
      makeConfig(model.baseUrl, data, { liveInstructionUpdates: true, autoCompact: false, keepRecentTokens: 0 }),
      store,
    );
    const session = await core.newSession(root);
    await core.prompt(session, { text: "outline mixed batch" }, makeHost(), new AbortController().signal);
    assert.match(toolOutputText, /\.\.\. \(\d+ chars omitted\) \.\.\./u, "expected middle truncation in batch outline");
    await core.prompt(session, { text: "/compact" }, makeHost(), new AbortController().signal);

    // Every surviving TypeScript outline header from the tail must survive compaction summarization intact.
    assert.match(capturedSummaryInput, /src\/mod00\.ts/u);
    assert.match(capturedSummaryInput, /src\/mod10\.ts/u);
    assert.match(capturedSummaryInput, /src\/mod11\.ts/u);
    assert.match(capturedSummaryInput, /mod11_fn_119/u);
    // Neither the middle nor the tail AGENTS.md content may leak into the summarizer.
    assert.doesNotMatch(capturedSummaryInput, /MID-TRUNCATED-RULE/u);
    assert.doesNotMatch(capturedSummaryInput, /TAIL-SURVIVING-RULE/u);
  } finally {
    await model.close();
    removeDir(root);
    removeDir(data);
  }
});
