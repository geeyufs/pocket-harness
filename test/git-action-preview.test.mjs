import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { HarnessCore } from "../dist/agent.js";
import { SessionStore } from "../dist/sessionStore.js";
import {
  TOOL_DEFINITIONS,
  ToolInputError,
  classifyShellGitCommand,
  describeToolCall,
  evaluateGitCommandPreview,
  unquoteGitPath,
} from "../dist/tools.js";
import { Workspace } from "../dist/workspace.js";

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pocket-harness-${name}-`));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function git(cwd, args, allowFailure = false) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (error) {
    if (allowFailure) return error.stdout?.toString() ?? "";
    throw error;
  }
}

function initRepo(root) {
  git(root, ["init", "-b", "main"]);
  git(root, ["config", "user.name", "Test User"]);
  git(root, ["config", "user.email", "test@example.com"]);
  git(root, ["config", "core.autocrlf", "false"]);
  fs.writeFileSync(path.join(root, ".gitignore"), "ignored.log\n");
  fs.writeFileSync(path.join(root, "app.txt"), "line 1\nline 2\n");
  fs.writeFileSync(path.join(root, "other.txt"), "hello\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "initial"]);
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

function startFakeLlmServer(responder) {
  let turn = 0;
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    requests.push(body);
    const currentTurn = turn++;
    const reply = responder(currentTurn, body);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const delta = {};
    if (reply.content !== undefined) delta.content = reply.content;
    if (reply.toolCalls !== undefined) {
      delta.tool_calls = reply.toolCalls.map((tc, index) => ({
        index,
        id: tc.id,
        type: "function",
        function: {
          name: tc.name,
          arguments: JSON.stringify(tc.arguments),
        },
      }));
    }
    res.write(
      `data: ${JSON.stringify({
        id: `chatcmpl-${currentTurn}`,
        object: "chat.completion.chunk",
        model: "fake-model",
        choices: [{ index: 0, delta, finish_reason: null }],
      })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        id: `chatcmpl-${currentTurn}`,
        object: "chat.completion.chunk",
        model: "fake-model",
        choices: [{ index: 0, delta: {}, finish_reason: reply.toolCalls ? "tool_calls" : "stop" }],
      })}\n\n`,
    );
    res.write("data: [DONE]\n\n");
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        requests,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function extractPreviewId(text) {
  const match = /^preview_id:\s*(\S+)$/mu.exec(text);
  assert.ok(match, `Expected preview_id in:\n${text}`);
  return match[1];
}

test("shell tool schema and descriptor accept optional non-empty preview_id", () => {
  const root = tempDir("git-preview-schema");
  try {
    const workspace = new Workspace(root);
    const shellDef = TOOL_DEFINITIONS.find((tool) => tool.function.name === "shell");
    assert.ok(shellDef);
    assert.ok("preview_id" in shellDef.function.parameters.properties);

    const desc = describeToolCall(
      "shell",
      { command: "git reset --hard", preview_id: "gitprev_abc123" },
      workspace,
    );
    assert.equal(desc.rawInput.preview_id, "gitprev_abc123");

    assert.throws(
      () => describeToolCall("shell", { command: "git reset --hard", preview_id: "   " }, workspace),
      ToolInputError,
    );
  } finally {
    removeDir(root);
  }
});

test("classifyShellGitCommand distinguishes direct, complex, and non-matching commands", () => {
  const directReset = classifyShellGitCommand("git -C sub -c core.autocrlf=false reset --hard HEAD~1 2>&1");
  assert.equal(directReset.kind, "direct");
  assert.equal(directReset.subcommand, "reset");
  assert.deepEqual(directReset.targetDirs, ["sub"]);
  assert.deepEqual(directReset.args, ["--hard", "HEAD~1"]);
  assert.equal(directReset.hasDynamicExpansion, false);

  const psCall = classifyShellGitCommand("& git.exe switch main");
  assert.equal(psCall.kind, "direct");
  assert.equal(psCall.subcommand, "switch");

  const envWrapped = classifyShellGitCommand("FOO=bar env GIT_PAGER=cat git restore src/a.ts");
  assert.equal(envWrapped.kind, "direct");
  assert.equal(envWrapped.subcommand, "restore");

  const dynamicVar = classifyShellGitCommand("git checkout $TARGET_BRANCH");
  assert.equal(dynamicVar.kind, "direct");
  assert.equal(dynamicVar.hasDynamicExpansion, true);

  const chained = classifyShellGitCommand("git add . && git reset --hard");
  assert.equal(chained.kind, "complex");
  assert.deepEqual(chained.subcommands, ["reset"]);

  const subshell = classifyShellGitCommand("(git clean -fd)");
  assert.equal(subshell.kind, "complex");
  assert.deepEqual(subshell.subcommands, ["clean"]);

  const cmdSubst = classifyShellGitCommand("git checkout $(cat branch.txt)");
  assert.equal(cmdSubst.kind, "complex");
  assert.deepEqual(cmdSubst.subcommands, ["checkout"]);

  // Non-matching commands should not falsely trigger
  assert.equal(classifyShellGitCommand('echo "git reset --hard"').kind, "none");
  assert.equal(classifyShellGitCommand('git commit -m "avoid git checkout"').kind, "none");
  assert.equal(classifyShellGitCommand("git status").kind, "none");
  assert.equal(classifyShellGitCommand("git diff --stat").kind, "none");
  assert.equal(classifyShellGitCommand("git --version").kind, "none");
  assert.equal(classifyShellGitCommand("git help reset").kind, "none");
  assert.equal(classifyShellGitCommand("npm test").kind, "none");
});

test("evaluateGitCommandPreview passes safe commands through and pauses on risky or uncertain commands", async () => {
  const root = tempDir("git-preview-smart");
  const nonRepo = tempDir("git-preview-nonrepo");
  try {
    initRepo(root);
    git(root, ["checkout", "-b", "feature"]);
    fs.writeFileSync(path.join(root, "feature.txt"), "feature content\n");
    git(root, ["add", "feature.txt"]);
    git(root, ["commit", "-m", "add feature file"]);
    git(root, ["checkout", "main"]);

    const workspace = new Workspace(root);
    const signal = new AbortController().signal;
    const store = new Map();

    // Clean safe commands pass right through without pausing
    for (const safeCommand of [
      "git switch feature",
      "git checkout feature",
      "git switch -c fresh-branch",
      "git clean -n",
      "git clean --dry-run -fd",
      "git clean -fd",
      "git restore app.txt",
      "git reset",
      "git reset --hard HEAD",
      "git reset --help",
    ]) {
      const outcome = await evaluateGitCommandPreview({
        sessionId: "sess_1",
        workspace,
        command: safeCommand,
        background: false,
        persistent: false,
        timeoutMs: 10_000,
        signal,
        store,
      });
      assert.equal(outcome.action, "execute", `Expected safe command to execute directly: ${safeCommand}`);
    }

    // Direct command outside a git repository passes through
    const nonRepoOutcome = await evaluateGitCommandPreview({
      sessionId: "sess_1",
      workspace: new Workspace(nonRepo),
      command: "git reset --hard",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(nonRepoOutcome.action, "execute");

    // Detaching HEAD pauses even on a clean repo
    const detachOutcome = await evaluateGitCommandPreview({
      sessionId: "sess_1",
      workspace,
      command: "git checkout HEAD~0",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(detachOutcome.action, "preview");
    assert.match(detachOutcome.output, /detached/i);

    // Untracked file colliding with target branch pauses on switch
    fs.writeFileSync(path.join(root, "feature.txt"), "untracked collision\n");
    const collisionOutcome = await evaluateGitCommandPreview({
      sessionId: "sess_1",
      workspace,
      command: "git switch feature",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(collisionOutcome.action, "preview");
    assert.match(collisionOutcome.output, /Untracked files collide/i);
    assert.match(collisionOutcome.output, /feature\.txt/);

    // git clean -fd pauses and lists untracked file without deleting it
    const cleanOutcome = await evaluateGitCommandPreview({
      sessionId: "sess_1",
      workspace,
      command: "git clean -fd",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(cleanOutcome.action, "preview");
    assert.match(cleanOutcome.output, /feature\.txt/);
    assert.ok(fs.existsSync(path.join(root, "feature.txt")), "Preview must not delete files");

    // Removing the untracked file makes git clean -fd pass through again
    fs.rmSync(path.join(root, "feature.txt"));

    // Dirty working tree + staged changes pause on reset --hard, restore, and switch
    fs.writeFileSync(path.join(root, "app.txt"), "edited working tree\n");
    fs.writeFileSync(path.join(root, "other.txt"), "staged edit\n");
    git(root, ["add", "other.txt"]);

    const resetOutcome = await evaluateGitCommandPreview({
      sessionId: "sess_1",
      workspace,
      command: "git reset --hard",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(resetOutcome.action, "preview");
    assert.match(resetOutcome.output, /app\.txt/);
    assert.match(resetOutcome.output, /other\.txt/);

    const restoreOutcome = await evaluateGitCommandPreview({
      sessionId: "sess_1",
      workspace,
      command: "git restore app.txt",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(restoreOutcome.action, "preview");
    assert.match(restoreOutcome.output, /app\.txt/);

    // Unrelated clean file passes through on scoped git restore
    const restoreStagedOutcome = await evaluateGitCommandPreview({
      sessionId: "sess_1",
      workspace,
      command: "git restore --staged other.txt",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(restoreStagedOutcome.action, "preview");
    assert.match(restoreStagedOutcome.output, /other\.txt/);

    // Force-overwriting an existing branch pauses
    const forceBranchOutcome = await evaluateGitCommandPreview({
      sessionId: "sess_1",
      workspace,
      command: "git switch -C feature",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(forceBranchOutcome.action, "preview");
    assert.match(forceBranchOutcome.output, /reset existing local branch "feature"/i);

    // Chained command pauses with explicit uncertainty
    const chainedOutcome = await evaluateGitCommandPreview({
      sessionId: "sess_1",
      workspace,
      command: "git add . && git reset --hard",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(chainedOutcome.action, "preview");
    assert.match(chainedOutcome.output, /Uncertainty:/);
    assert.match(chainedOutcome.output, /chains multiple shell steps/i);
  } finally {
    removeDir(root);
    removeDir(nonRepo);
  }
});

test("preview_id is single-use, strictly bound, refreshes on relevant state change, and ignores unrelated ignored files", async () => {
  const root = tempDir("git-preview-binding");
  try {
    initRepo(root);
    fs.writeFileSync(path.join(root, "app.txt"), "dirty v1\n");

    const workspace = new Workspace(root);
    const signal = new AbortController().signal;
    const store = new Map();

    // 1. Generate preview for git restore app.txt
    const first = await evaluateGitCommandPreview({
      sessionId: "sess_A",
      workspace,
      command: "git restore app.txt",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(first.action, "preview");

    // Wrong command does NOT consume or execute
    const wrongCmd = await evaluateGitCommandPreview({
      sessionId: "sess_A",
      workspace,
      command: "git reset --hard",
      background: false,
      persistent: false,
      previewId: first.previewId,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(wrongCmd.action, "preview");
    assert.match(wrongCmd.output, /does not match/i);

    // Wrong session does NOT execute
    const wrongSession = await evaluateGitCommandPreview({
      sessionId: "sess_B",
      workspace,
      command: "git restore app.txt",
      background: false,
      persistent: false,
      previewId: first.previewId,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(wrongSession.action, "preview");
    assert.match(wrongSession.output, /does not match/i);

    // Wrong execution mode (background: true vs false) does NOT execute
    const wrongMode = await evaluateGitCommandPreview({
      sessionId: "sess_A",
      workspace,
      command: "git restore app.txt",
      background: true,
      persistent: false,
      previewId: first.previewId,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(wrongMode.action, "preview");
    assert.match(wrongMode.output, /does not match/i);

    // Creating an unrelated ignored file does NOT invalidate git restore preview
    fs.writeFileSync(path.join(root, "ignored.log"), "build noise\n");
    const matchingRetry = await evaluateGitCommandPreview({
      sessionId: "sess_A",
      workspace,
      command: "git restore app.txt",
      background: false,
      persistent: false,
      previewId: first.previewId,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(matchingRetry.action, "execute");

    // Reusing the same preview_id a second time is rejected (single-use)
    const replay = await evaluateGitCommandPreview({
      sessionId: "sess_A",
      workspace,
      command: "git restore app.txt",
      background: false,
      persistent: false,
      previewId: first.previewId,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(replay.action, "preview");
    assert.match(replay.output, /invalid, expired, or has already been used/i);

    // Editing the already-dirty file between preview and retry refreshes the preview!
    fs.writeFileSync(path.join(root, "app.txt"), "dirty v2 with more changes\n");
    const staleRetry = await evaluateGitCommandPreview({
      sessionId: "sess_A",
      workspace,
      command: "git restore app.txt",
      background: false,
      persistent: false,
      previewId: replay.previewId,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(staleRetry.action, "preview");
    assert.match(staleRetry.output, /Repository state changed/i);
    assert.notEqual(staleRetry.previewId, replay.previewId);

    // Retrying with the refreshed preview_id succeeds
    const refreshedRetry = await evaluateGitCommandPreview({
      sessionId: "sess_A",
      workspace,
      command: "git restore app.txt",
      background: false,
      persistent: false,
      previewId: staleRetry.previewId,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(refreshedRetry.action, "execute");
  } finally {
    removeDir(root);
  }
});

test("git -C targets the nested repository and refuses probing outside workspace roots", async () => {
  const outer = tempDir("git-preview-outer");
  try {
    const wsDir = path.join(outer, "workspace");
    const nestedRepo = path.join(wsDir, "nested");
    const outsideRepo = path.join(outer, "outside");
    fs.mkdirSync(nestedRepo, { recursive: true });
    fs.mkdirSync(outsideRepo, { recursive: true });
    initRepo(nestedRepo);
    initRepo(outsideRepo);
    fs.writeFileSync(path.join(nestedRepo, "app.txt"), "nested dirty\n");
    fs.writeFileSync(path.join(outsideRepo, "app.txt"), "outside dirty\n");

    const workspace = new Workspace(wsDir);
    const signal = new AbortController().signal;
    const store = new Map();

    const nestedOutcome = await evaluateGitCommandPreview({
      sessionId: "sess_nested",
      workspace,
      command: "git -C nested reset --hard",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(nestedOutcome.action, "preview");
    assert.match(nestedOutcome.output, /app\.txt/);

    const outsideOutcome = await evaluateGitCommandPreview({
      sessionId: "sess_nested",
      workspace,
      command: "git -C ../outside reset --hard",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(outsideOutcome.action, "preview");
    assert.match(outsideOutcome.output, /outside the workspace roots/i);
  } finally {
    removeDir(outer);
  }
});

test("agent turn runs preview before user permission, defers queued follow-up calls, skips afterTool on preview, and executes on confirmed retry", async () => {
  const root = tempDir("git-preview-e2e");
  const dataDir = tempDir("git-preview-e2e-data");
  let server;
  let session;
  try {
    initRepo(root);
    fs.writeFileSync(path.join(root, "app.txt"), "unsaved work\n");

    let capturedPreviewId;
    server = await startFakeLlmServer((turn, body) => {
      if (turn === 0) {
        return {
          toolCalls: [
            { id: "call_git_1", name: "shell", arguments: { command: "git reset --hard" } },
            { id: "call_after_1", name: "shell", arguments: { command: "echo SHOULD_NOT_RUN_YET" } },
          ],
        };
      }
      if (turn === 1) {
        const toolResults = body.messages.filter((m) => m.role === "tool");
        const previewMsg = toolResults.find((m) => m.tool_call_id === "call_git_1");
        const deferredMsg = toolResults.find((m) => m.tool_call_id === "call_after_1");
        assert.ok(previewMsg && typeof previewMsg.content === "string");
        assert.ok(deferredMsg && typeof deferredMsg.content === "string");
        assert.match(deferredMsg.content, /^Deferred:/);
        capturedPreviewId = extractPreviewId(previewMsg.content);
        return {
          toolCalls: [
            {
              id: "call_git_2",
              name: "shell",
              arguments: { command: "git reset --hard", preview_id: capturedPreviewId },
            },
            { id: "call_after_2", name: "shell", arguments: { command: "echo RAN_AFTER_CONFIRM" } },
          ],
        };
      }
      return { content: "Done." };
    });

    const store = new SessionStore(dataDir);
    const core = new HarnessCore(makeConfig(dataDir, { baseUrl: server.baseUrl, fullAccess: false }), store);
    const session = await core.newSession(root, [], undefined, { fullAccess: false });

    const events = [];
    const permissionRequests = [];
    const host = {
      emit: async (event) => {
        events.push(event);
      },
      requestPermission: async (request) => {
        permissionRequests.push(request);
        return "allow";
      },
    };

    // Add an afterTool hook to verify it does NOT run on preview-only pauses
    const hookMarker = path.join(dataDir, "after-hook-count.txt");
    const hookScript = path.join(dataDir, "after-hook.cjs");
    fs.writeFileSync(
      hookScript,
      `const fs = require("fs"); fs.appendFileSync(${JSON.stringify(hookMarker)}, "hit\\n");\n`,
    );
    session.hooks = [
      {
        event: "afterTool",
        matcher: "shell",
        command: `node "${hookScript}"`,
      },
    ];
    session.extensionsLoaded = true;

    const reply = await core.prompt(session, { text: "Reset repo and echo" }, host, new AbortController().signal);
    assert.equal(reply, "end_turn");
    assert.ok(capturedPreviewId);

    // 1. Permission was requested ONLY for the confirmed git reset and the follow-up echo (2 total), NOT for the preview or deferred call!
    assert.equal(permissionRequests.length, 2);
    assert.equal(permissionRequests[0].toolCallId, "call_git_2");
    assert.equal(permissionRequests[1].toolCallId, "call_after_2");

    // 2. Preview update was emitted as completed (not failed)
    const previewUpdate = events.find(
      (e) => e.type === "tool_call_update" && e.toolCallId === "call_git_1" && e.status === "completed",
    );
    assert.ok(previewUpdate, "Expected preview call to complete cleanly");
    assert.equal(previewUpdate.rawOutput?.preview, true);

    // 3. Deferred follow-up call never emitted or executed
    assert.equal(
      events.some((e) => (e.type === "tool_call" || e.type === "tool_call_update") && e.toolCallId === "call_after_1"),
      false,
    );

    // 4. afterTool hook fired twice (confirmed git reset + follow-up echo), NOT on preview
    const hookHits = fs.readFileSync(hookMarker, "utf8").trim().split(/\r?\n/u);
    assert.equal(hookHits.length, 2);

    // 5. Repo file was actually restored after confirmed retry
    assert.equal(fs.readFileSync(path.join(root, "app.txt"), "utf8"), "line 1\nline 2\n");
  } finally {
    if (server) await server.close();
    removeDir(root);
    removeDir(dataDir);
  }
});

test("background git commands pause before spawning a job and undo invalidates pending previews", async () => {
  const root = tempDir("git-preview-bg");
  const dataDir = tempDir("git-preview-bg-data");
  let server;
  let session;
  try {
    initRepo(root);
    fs.writeFileSync(path.join(root, "junk.tmp"), "delete me\n");

    let savedPreviewId;
    server = await startFakeLlmServer((turn, body) => {
      if (turn === 0) {
        return {
          toolCalls: [
            { id: "call_bg_1", name: "shell", arguments: { command: "git clean -fd", background: true } },
          ],
        };
      }
      if (turn === 1) {
        const msg = body.messages.find((m) => m.role === "tool" && m.tool_call_id === "call_bg_1");
        savedPreviewId = extractPreviewId(msg.content);
        return { content: "Paused before deleting." };
      }
      if (turn === 2) {
        // After undo, trying to reuse the old preview_id must be rejected and return a fresh preview!
        return {
          toolCalls: [
            {
              id: "call_bg_2",
              name: "shell",
              arguments: { command: "git clean -fd", background: true, preview_id: savedPreviewId },
            },
          ],
        };
      }
      if (turn === 3) {
        const msg = body.messages.find((m) => m.role === "tool" && m.tool_call_id === "call_bg_2");
        assert.match(msg.content, /invalid, expired, or has already been used/i);
        const freshId = extractPreviewId(msg.content);
        return {
          toolCalls: [
            {
              id: "call_bg_3",
              name: "shell",
              arguments: { command: "git clean -fd", background: true, preview_id: freshId },
            },
          ],
        };
      }
      return { content: "Cleaned in background." };
    });

    const store = new SessionStore(dataDir);
    const core = new HarnessCore(makeConfig(dataDir, { baseUrl: server.baseUrl, fullAccess: true }), store);
    session = await core.newSession(root, [], undefined, { fullAccess: true });
    const host = {
      emit: async () => {},
      requestPermission: async () => "allow",
    };

    const firstReply = await core.prompt(session, { text: "Clean in background" }, host, new AbortController().signal);
    assert.equal(firstReply, "end_turn");
    assert.ok(savedPreviewId);
    assert.equal(session.shellJobs.list().length, 0, "No background job should start on preview");
    assert.ok(fs.existsSync(path.join(root, "junk.tmp")));

    // Undo clears pending preview IDs
    const undoMsg = await core.undoSession(session);
    assert.match(undoMsg, /Undid/);

    const secondReply = await core.prompt(session, { text: "Try old preview then confirm" }, host, new AbortController().signal);
    assert.equal(secondReply, "end_turn");
    const jobs = session.shellJobs.list();
    assert.equal(jobs.length, 1);
    const completedJob = await session.shellJobs.wait(jobs[0].id, 10_000, new AbortController().signal);
    assert.equal(completedJob.status, "completed");
    assert.equal(fs.existsSync(path.join(root, "junk.tmp")), false, "Background clean should have executed on fresh confirmation");
  } finally {
    session?.shellJobs.closeAll();
    if (server) await server.close();
    removeDir(root);
    removeDir(dataDir);
  }
});

test("reset --soft moving HEAD lists rewound commits and in-progress merge pauses switch", async () => {
  const root = tempDir("git-preview-history-merge");
  try {
    initRepo(root);
    fs.writeFileSync(path.join(root, "app.txt"), "commit 2\n");
    git(root, ["add", "app.txt"]);
    git(root, ["commit", "-m", "second commit"]);

    const workspace = new Workspace(root);
    const signal = new AbortController().signal;
    const store = new Map();

    // git reset --soft HEAD~1 pauses and reports the commit being rewound
    const softReset = await evaluateGitCommandPreview({
      sessionId: "sess_hist",
      workspace,
      command: "git reset --soft HEAD~1",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(softReset.action, "preview");
    assert.match(softReset.output, /second commit/);
    assert.match(softReset.output, /Commits that would be removed/i);

    // Create a real merge conflict so MERGE_HEAD is present
    git(root, ["checkout", "-b", "branch-a", "HEAD~1"]);
    fs.writeFileSync(path.join(root, "app.txt"), "branch a edit\n");
    git(root, ["add", "app.txt"]);
    git(root, ["commit", "-m", "branch a"]);
    git(root, ["checkout", "main"]);
    git(root, ["merge", "branch-a"], true);

    const switchDuringMerge = await evaluateGitCommandPreview({
      sessionId: "sess_hist",
      workspace,
      command: "git switch branch-a",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(switchDuringMerge.action, "preview");
    assert.match(switchDuringMerge.output, /In-progress Git operation: merge/i);
    assert.match(switchDuringMerge.output, /Unmerged\/conflicted files/i);
  } finally {
    removeDir(root);
  }
});

test("regression: workspace subdirectory does not disclose outside files, file checkout confirms, and moved refs invalidate previews", async () => {
  const root = tempDir("git-preview-reg1");
  try {
    initRepo(root);
    fs.mkdirSync(path.join(root, "sub"), { recursive: true });
    fs.writeFileSync(path.join(root, "private.txt"), "secret\n");
    fs.writeFileSync(path.join(root, "sub", "inside.txt"), "inside\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "add private and sub"]);

    // 1. Subdirectory workspace must not disclose outside modified file names
    fs.writeFileSync(path.join(root, "private.txt"), "modified secret\n");
    const subWorkspace = new Workspace(path.join(root, "sub"));
    const signal = new AbortController().signal;
    const store = new Map();
    const subReset = await evaluateGitCommandPreview({
      sessionId: "sess_sub",
      workspace: subWorkspace,
      command: "git reset --hard",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(subReset.action, "preview");
    assert.doesNotMatch(subReset.output, /private\.txt/);
    assert.match(subReset.output, /subdirectory of a larger Git repository/i);

    // Restore private.txt and test root workspace
    git(root, ["checkout", "--", "private.txt"]);
    const rootWorkspace = new Workspace(root);

    // 2. Single-arg file checkout (`git checkout app.txt`) preview must be confirmable on retry
    fs.writeFileSync(path.join(root, "app.txt"), "dirty for file checkout\n");
    const checkoutPreview = await evaluateGitCommandPreview({
      sessionId: "sess_checkout",
      workspace: rootWorkspace,
      command: "git checkout app.txt",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(checkoutPreview.action, "preview");
    const checkoutConfirm = await evaluateGitCommandPreview({
      sessionId: "sess_checkout",
      workspace: rootWorkspace,
      command: "git checkout app.txt",
      background: false,
      persistent: false,
      previewId: checkoutPreview.previewId,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(checkoutConfirm.action, "execute");
    git(root, ["checkout", "--", "app.txt"]);

    // 3. Moving a target ref invalidates reset / switch / restore previews
    git(root, ["branch", "target", "HEAD~1"]);
    const resetTargetPreview = await evaluateGitCommandPreview({
      sessionId: "sess_ref",
      workspace: rootWorkspace,
      command: "git reset --hard target",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(resetTargetPreview.action, "preview");

    // Move `target` to a different commit without changing HEAD or worktree
    git(root, ["checkout", "-b", "alt"]);
    fs.writeFileSync(path.join(root, "other.txt"), "alt commit\n");
    git(root, ["add", "other.txt"]);
    git(root, ["commit", "-m", "alt commit"]);
    git(root, ["branch", "-f", "target", "alt"]);
    git(root, ["checkout", "main"]);

    const staleRefRetry = await evaluateGitCommandPreview({
      sessionId: "sess_ref",
      workspace: rootWorkspace,
      command: "git reset --hard target",
      background: false,
      persistent: false,
      previewId: resetTargetPreview.previewId,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(staleRefRetry.action, "preview");
    assert.match(staleRefRetry.output, /Repository state changed/i);
  } finally {
    removeDir(root);
  }
});

test("regression: ignored-file overwrite on switch, dynamic -C, -e --help, -c excludesFile, safe chained dry-run, and dirty submodules", async () => {
  const root = tempDir("git-preview-reg2");
  const subOrigin = tempDir("git-preview-suborigin");
  try {
    initRepo(root);

    // Create branch `tracks-ignored` that tracks `ignored.log` (which is in .gitignore on main)
    git(root, ["checkout", "-b", "tracks-ignored"]);
    fs.writeFileSync(path.join(root, "ignored.log"), "tracked on branch\n");
    git(root, ["add", "-f", "ignored.log"]);
    git(root, ["commit", "-m", "track ignored.log"]);
    git(root, ["checkout", "main"]);

    const workspace = new Workspace(root);
    const signal = new AbortController().signal;
    const store = new Map();

    // 1. Local ignored file colliding with target branch pauses switch
    fs.writeFileSync(path.join(root, "ignored.log"), "local ignored content\n");
    const ignoredCollision = await evaluateGitCommandPreview({
      sessionId: "sess_reg2",
      workspace,
      command: "git switch tracks-ignored",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(ignoredCollision.action, "preview");
    assert.match(ignoredCollision.output, /Ignored files would be overwritten/i);
    assert.match(ignoredCollision.output, /ignored\.log/);
    fs.rmSync(path.join(root, "ignored.log"));

    // 2. Dynamic -C target directory must pause with uncertainty
    const dynDir = await evaluateGitCommandPreview({
      sessionId: "sess_reg2",
      workspace,
      command: 'git -C "$env:REPO" clean -fd',
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(dynDir.action, "preview");
    assert.match(dynDir.output, /dynamic shell expansion/i);

    // 3. Option value `--help` (e.g. `git clean -e --help -fd`) must NOT bypass preview
    fs.writeFileSync(path.join(root, "untracked.txt"), "keep me\n");
    const excludeHelp = await evaluateGitCommandPreview({
      sessionId: "sess_reg2",
      workspace,
      command: "git clean -e --help -fd",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(excludeHelp.action, "preview");
    assert.match(excludeHelp.output, /untracked\.txt/);

    // 4. `-c core.excludesFile=rules clean -fX` applies the override and previews matched file
    fs.writeFileSync(path.join(root, "rules"), "untracked.txt\n");
    const cfgClean = await evaluateGitCommandPreview({
      sessionId: "sess_reg2",
      workspace,
      command: "git -c core.excludesFile=rules clean -fX",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(cfgClean.action, "preview");
    assert.match(cfgClean.output, /untracked\.txt/);
    fs.rmSync(path.join(root, "rules"));
    fs.rmSync(path.join(root, "untracked.txt"));

    // 5. Clearly safe chained command (`git status; git clean -n`) passes through without pausing
    const safeChained = await evaluateGitCommandPreview({
      sessionId: "sess_reg2",
      workspace,
      command: "git status; git clean -n",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(safeChained.action, "execute");

    // 6. Recursive restore on a dirty submodule pauses instead of discarding submodule edits
    initRepo(subOrigin);
    git(root, ["-c", "protocol.file.allow=always", "submodule", "add", subOrigin, "sub"]);
    git(root, ["commit", "-m", "add submodule"]);
    fs.writeFileSync(path.join(root, "sub", "app.txt"), "dirty submodule edit\n");

    const subRestore = await evaluateGitCommandPreview({
      sessionId: "sess_reg2",
      workspace,
      command: "git restore --recurse-submodules sub",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(subRestore.action, "preview");
    assert.match(subRestore.output, /sub/);
  } finally {
    removeDir(root);
    removeDir(subOrigin);
  }
});

test("regression: repository state change while approval prompt is open refreshes preview instead of executing", async () => {
  const root = tempDir("git-preview-approval-race");
  const dataDir = tempDir("git-preview-approval-race-data");
  let server;
  try {
    initRepo(root);
    fs.writeFileSync(path.join(root, "app.txt"), "dirty v1\n");

    server = await startFakeLlmServer((turn, body) => {
      if (turn === 0) {
        return {
          toolCalls: [{ id: "race_1", name: "shell", arguments: { command: "git reset --hard" } }],
        };
      }
      if (turn === 1) {
        const msg = body.messages.find((m) => m.role === "tool" && m.tool_call_id === "race_1");
        const id1 = extractPreviewId(msg.content);
        return {
          toolCalls: [
            { id: "race_2", name: "shell", arguments: { command: "git reset --hard", preview_id: id1 } },
          ],
        };
      }
      if (turn === 2) {
        const msg = body.messages.find((m) => m.role === "tool" && m.tool_call_id === "race_2");
        assert.match(msg.content, /Repository state changed while waiting for approval/i);
        const id2 = extractPreviewId(msg.content);
        return {
          toolCalls: [
            { id: "race_3", name: "shell", arguments: { command: "git reset --hard", preview_id: id2 } },
          ],
        };
      }
      return { content: "Completed after refresh." };
    });

    const store = new SessionStore(dataDir);
    const core = new HarnessCore(makeConfig(dataDir, { baseUrl: server.baseUrl, fullAccess: false }), store);
    const session = await core.newSession(root, [], undefined, { fullAccess: false });

    let approvals = 0;
    const host = {
      emit: async () => {},
      requestPermission: async (request) => {
        approvals += 1;
        if (request.toolCallId === "race_2") {
          // Mutate repository while permission prompt is open!
          fs.writeFileSync(path.join(root, "app.txt"), "dirty v2 added during approval wait\n");
        }
        return "allow";
      },
    };

    const stopReason = await core.prompt(session, { text: "Reset repo" }, host, new AbortController().signal);
    assert.equal(stopReason, "end_turn");
    assert.equal(approvals, 2);
    assert.equal(fs.readFileSync(path.join(root, "app.txt"), "utf8"), "line 1\nline 2\n");
  } finally {
    if (server) await server.close();
    removeDir(root);
    removeDir(dataDir);
  }
});

test("regression round 2: --no-dry-run, ignored directory collisions, dirty submodule re-edits, and clean file edits", async () => {
  const root = tempDir("git-preview-reg-r2");
  const subOrigin = tempDir("git-preview-suborigin-r2");
  try {
    initRepo(root);
    fs.writeFileSync(path.join(root, ".gitignore"), "ignored.log\nbuild/\n");
    git(root, ["add", ".gitignore"]);
    git(root, ["commit", "-m", "ignore build dir"]);

    // Branch `file-build` tracks a file literally named `build`
    git(root, ["checkout", "-b", "file-build"]);
    fs.writeFileSync(path.join(root, "build"), "tracked build file\n");
    git(root, ["add", "-f", "build"]);
    git(root, ["commit", "-m", "track file named build"]);
    git(root, ["checkout", "main"]);

    const workspace = new Workspace(root);
    const signal = new AbortController().signal;
    const store = new Map();

    // 1. `git clean -n --no-dry-run -f` must pause instead of executing
    fs.writeFileSync(path.join(root, "temp.txt"), "v1\n");
    const noDryRun = await evaluateGitCommandPreview({
      sessionId: "sess_r2",
      workspace,
      command: "git clean -n --no-dry-run -f",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(noDryRun.action, "preview");
    assert.match(noDryRun.output, /temp\.txt/);

    // 2. Editing a file listed by `git clean` must invalidate the preview ID
    fs.writeFileSync(path.join(root, "temp.txt"), "v2\n");
    const cleanAfterEdit = await evaluateGitCommandPreview({
      sessionId: "sess_r2",
      workspace,
      command: "git clean -n --no-dry-run -f",
      background: false,
      persistent: false,
      previewId: noDryRun.previewId,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(cleanAfterEdit.action, "preview");
    assert.match(cleanAfterEdit.output, /Repository state changed/i);
    fs.rmSync(path.join(root, "temp.txt"));

    // 3. Ignored directory `build/data` colliding with tracked file `build` pauses switch
    fs.mkdirSync(path.join(root, "build"), { recursive: true });
    fs.writeFileSync(path.join(root, "build", "data"), "precious ignored data\n");
    const ignoredDirCollision = await evaluateGitCommandPreview({
      sessionId: "sess_r2",
      workspace,
      command: "git switch file-build",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(ignoredDirCollision.action, "preview");
    assert.match(ignoredDirCollision.output, /Ignored files would be overwritten/i);
    assert.match(ignoredDirCollision.output, /build\/data/);
    fs.rmSync(path.join(root, "build"), { recursive: true, force: true });

    // 4. Editing an already-dirty submodule invalidates `restore --recurse-submodules` and `reset --hard --recurse-submodules`
    initRepo(subOrigin);
    git(root, ["-c", "protocol.file.allow=always", "submodule", "add", subOrigin, "sub"]);
    git(root, ["commit", "-m", "add submodule"]);
    fs.writeFileSync(path.join(root, "sub", "app.txt"), "submodule dirty v1\n");

    const subPreview = await evaluateGitCommandPreview({
      sessionId: "sess_r2",
      workspace,
      command: "git restore --recurse-submodules sub",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(subPreview.action, "preview");

    // Edit the already-dirty file inside the submodule again
    fs.writeFileSync(path.join(root, "sub", "app.txt"), "submodule dirty v2\n");
    const subRetryAfterEdit = await evaluateGitCommandPreview({
      sessionId: "sess_r2",
      workspace,
      command: "git restore --recurse-submodules sub",
      background: false,
      persistent: false,
      previewId: subPreview.previewId,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(subRetryAfterEdit.action, "preview");
    assert.match(subRetryAfterEdit.output, /Repository state changed/i);

    // Retrying with the refreshed preview ID succeeds
    const subRetryConfirm = await evaluateGitCommandPreview({
      sessionId: "sess_r2",
      workspace,
      command: "git restore --recurse-submodules sub",
      background: false,
      persistent: false,
      previewId: subRetryAfterEdit.previewId,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(subRetryConfirm.action, "execute");
  } finally {
    removeDir(root);
    removeDir(subOrigin);
  }
});

test("regression round 3: colliding untracked/ignored restore targets, large clean targets, renames, and diff.relative", async () => {
  const root = tempDir("git-preview-reg-r3");
  try {
    initRepo(root);
    git(root, ["checkout", "-b", "other"]);
    fs.writeFileSync(path.join(root, "foo.txt"), "from other branch\n");
    git(root, ["add", "foo.txt"]);
    git(root, ["commit", "-m", "add foo on other"]);
    git(root, ["checkout", "main"]);

    const workspace = new Workspace(root);
    const signal = new AbortController().signal;
    const store = new Map();

    // 1. Editing a colliding untracked file refreshes `git checkout -f other` preview
    fs.writeFileSync(path.join(root, "foo.txt"), "untracked v1\n");
    const checkoutPreview = await evaluateGitCommandPreview({
      sessionId: "sess_r3",
      workspace,
      command: "git checkout -f other",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(checkoutPreview.action, "preview");

    fs.writeFileSync(path.join(root, "foo.txt"), "untracked v2\n");
    const checkoutRetryAfterEdit = await evaluateGitCommandPreview({
      sessionId: "sess_r3",
      workspace,
      command: "git checkout -f other",
      background: false,
      persistent: false,
      previewId: checkoutPreview.previewId,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(checkoutRetryAfterEdit.action, "preview");
    assert.match(checkoutRetryAfterEdit.output, /Repository state changed/i);
    fs.rmSync(path.join(root, "foo.txt"));

    // 2. Large untracked directory (205 entries) is fingerprinted cleanly and refreshes on edit to the last file
    const bigDir = path.join(root, "big-untracked");
    fs.mkdirSync(bigDir, { recursive: true });
    for (let i = 0; i < 205; i++) {
      fs.writeFileSync(path.join(bigDir, `f-${String(i).padStart(3, "0")}.txt`), `n=${i}\n`);
    }
    const bigCleanPreview = await evaluateGitCommandPreview({
      sessionId: "sess_r3",
      workspace,
      command: "git clean -fd",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(bigCleanPreview.action, "preview");

    fs.writeFileSync(path.join(bigDir, "f-204.txt"), "edited 205th file\n");
    const bigCleanRetryAfterEdit = await evaluateGitCommandPreview({
      sessionId: "sess_r3",
      workspace,
      command: "git clean -fd",
      background: false,
      persistent: false,
      previewId: bigCleanPreview.previewId,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(bigCleanRetryAfterEdit.action, "preview");
    assert.match(bigCleanRetryAfterEdit.output, /Repository state changed/i);
    fs.rmSync(bigDir, { recursive: true, force: true });

    // 3. Restoring over a staged-deleted file with an untracked replacement identifies it and refreshes on edit
    git(root, ["rm", "other.txt"]);
    fs.writeFileSync(path.join(root, "other.txt"), "untracked replacement v1\n");
    const restoreUntrackedPreview = await evaluateGitCommandPreview({
      sessionId: "sess_r3",
      workspace,
      command: "git restore --source=HEAD -- other.txt",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(restoreUntrackedPreview.action, "preview");
    assert.match(restoreUntrackedPreview.output, /Would overwrite untracked\/ignored file\(s\) on disk/i);
    assert.match(restoreUntrackedPreview.output, /other\.txt/);

    fs.writeFileSync(path.join(root, "other.txt"), "untracked replacement v2\n");
    const restoreUntrackedAfterEdit = await evaluateGitCommandPreview({
      sessionId: "sess_r3",
      workspace,
      command: "git restore --source=HEAD -- other.txt",
      background: false,
      persistent: false,
      previewId: restoreUntrackedPreview.previewId,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(restoreUntrackedAfterEdit.action, "preview");
    assert.match(restoreUntrackedAfterEdit.output, /Repository state changed/i);

    // 4. Wildcard restore (`*.txt`) also catches the overwritten untracked replacement and refreshes on edit
    const wildcardPreview = await evaluateGitCommandPreview({
      sessionId: "sess_r3",
      workspace,
      command: "git restore --source=HEAD -- '*.txt'",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(wildcardPreview.action, "preview");
    assert.match(wildcardPreview.output, /Would overwrite untracked\/ignored file\(s\) on disk/i);
    assert.match(wildcardPreview.output, /other\.txt/);

    fs.writeFileSync(path.join(root, "other.txt"), "untracked replacement v3\n");
    const wildcardAfterEdit = await evaluateGitCommandPreview({
      sessionId: "sess_r3",
      workspace,
      command: "git restore --source=HEAD -- '*.txt'",
      background: false,
      persistent: false,
      previewId: wildcardPreview.previewId,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(wildcardAfterEdit.action, "preview");
    assert.match(wildcardAfterEdit.output, /Repository state changed/i);

    // Restore repo cleanly, then verify directory restore with unrelated untracked file AND clean >64KB file both pass through
    git(root, ["reset", "--hard", "HEAD"]);
    fs.writeFileSync(path.join(root, "large.txt"), "x".repeat(70 * 1024));
    git(root, ["add", "large.txt"]);
    git(root, ["commit", "-m", "add large clean file"]);
    fs.writeFileSync(path.join(root, "unrelated-notes.txt"), "not tracked\n");

    const cleanDirRestore = await evaluateGitCommandPreview({
      sessionId: "sess_r3",
      workspace,
      command: "git restore .",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(cleanDirRestore.action, "execute");

    const cleanLargeRestore = await evaluateGitCommandPreview({
      sessionId: "sess_r3",
      workspace,
      command: "git restore large.txt",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(cleanLargeRestore.action, "execute");

    // 5. Restoring over a staged-deleted file with an IGNORED replacement detects it and refreshes on edit
    fs.writeFileSync(path.join(root, "ignored.log"), "tracked ignored v0\n");
    git(root, ["add", "-f", "ignored.log"]);
    git(root, ["commit", "-m", "track ignored.log"]);
    git(root, ["rm", "ignored.log"]);
    fs.writeFileSync(path.join(root, "ignored.log"), "ignored replacement v1\n");

    const restoreIgnoredPreview = await evaluateGitCommandPreview({
      sessionId: "sess_r3",
      workspace,
      command: "git restore --source=HEAD -- ignored.log",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(restoreIgnoredPreview.action, "preview");
    assert.match(restoreIgnoredPreview.output, /Would overwrite untracked\/ignored file\(s\) on disk/i);
    assert.match(restoreIgnoredPreview.output, /ignored\.log/);

    fs.writeFileSync(path.join(root, "ignored.log"), "ignored replacement v2\n");
    const restoreIgnoredAfterEdit = await evaluateGitCommandPreview({
      sessionId: "sess_r3",
      workspace,
      command: "git restore --source=HEAD -- ignored.log",
      background: false,
      persistent: false,
      previewId: restoreIgnoredPreview.previewId,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(restoreIgnoredAfterEdit.action, "preview");
    assert.match(restoreIgnoredAfterEdit.output, /Repository state changed/i);

    // 6. Huge unrelated ignored directory does NOT cause a clean restore to pause
    git(root, ["reset", "--hard", "HEAD"]);
    fs.writeFileSync(path.join(root, ".gitignore"), "ignored.log\ngenerated/\n");
    git(root, ["add", ".gitignore"]);
    git(root, ["commit", "-m", "ignore generated dir"]);
    const genDir = path.join(root, "generated");
    fs.mkdirSync(genDir, { recursive: true });
    for (let i = 0; i < 3600; i++) {
      fs.writeFileSync(path.join(genDir, `generated-artifact-file-name-${String(i).padStart(5, "0")}.js`), "x\n");
    }

    const cleanRestoreWithHugeIgnored = await evaluateGitCommandPreview({
      sessionId: "sess_r3",
      workspace,
      command: "git restore app.txt",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(cleanRestoreWithHugeIgnored.action, "execute");

    const cleanSourceRestoreWithHugeIgnored = await evaluateGitCommandPreview({
      sessionId: "sess_r3",
      workspace,
      command: "git restore --source=HEAD -- .",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(cleanSourceRestoreWithHugeIgnored.action, "execute");

    // 7. Staged rename + untracked replacement at old path is detected and refreshes on edit
    git(root, ["mv", "other.txt", "renamed.txt"]);
    fs.writeFileSync(path.join(root, "other.txt"), "replacement after rename v1\n");
    const renameRestorePreview = await evaluateGitCommandPreview({
      sessionId: "sess_r3",
      workspace,
      command: "git restore --source=HEAD -- .",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(renameRestorePreview.action, "preview");
    assert.match(renameRestorePreview.output, /Would overwrite untracked\/ignored file\(s\) on disk/i);
    assert.match(renameRestorePreview.output, /other\.txt/);

    fs.writeFileSync(path.join(root, "other.txt"), "replacement after rename v2\n");
    const renameRestoreAfterEdit = await evaluateGitCommandPreview({
      sessionId: "sess_r3",
      workspace,
      command: "git restore --source=HEAD -- .",
      background: false,
      persistent: false,
      previewId: renameRestorePreview.previewId,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(renameRestoreAfterEdit.action, "preview");
    assert.match(renameRestoreAfterEdit.output, /Repository state changed/i);

    // 8. Replacing a tracked file with a directory containing an untracked file refreshes on edit under --source=HEAD
    git(root, ["reset", "--hard", "HEAD"]);
    fs.rmSync(path.join(root, "other.txt"));
    fs.mkdirSync(path.join(root, "other.txt"), { recursive: true });
    fs.writeFileSync(path.join(root, "other.txt", "nested.txt"), "nested v1\n");

    const dirReplacePreview = await evaluateGitCommandPreview({
      sessionId: "sess_r3",
      workspace,
      command: "git restore --source=HEAD -- other.txt",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(dirReplacePreview.action, "preview");
    assert.match(dirReplacePreview.output, /Would overwrite untracked\/ignored file\(s\) on disk/i);

    fs.writeFileSync(path.join(root, "other.txt", "nested.txt"), "nested v2\n");
    const dirReplaceAfterEdit = await evaluateGitCommandPreview({
      sessionId: "sess_r3",
      workspace,
      command: "git restore --source=HEAD -- other.txt",
      background: false,
      persistent: false,
      previewId: dirReplacePreview.previewId,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(dirReplaceAfterEdit.action, "preview");
    assert.match(dirReplaceAfterEdit.output, /Repository state changed/i);

    // 9. diff.relative=true still detects and fingerprints untracked replacement inside a subdirectory
    git(root, ["reset", "--hard", "HEAD"]);
    fs.rmSync(path.join(root, "other.txt"), { recursive: true, force: true });
    git(root, ["checkout", "--", "other.txt"]);
    fs.mkdirSync(path.join(root, "sub"), { recursive: true });
    fs.writeFileSync(path.join(root, "sub", "a.txt"), "tracked sub file\n");
    git(root, ["add", "sub/a.txt"]);
    git(root, ["commit", "-m", "add sub/a.txt"]);
    git(root, ["config", "diff.relative", "true"]);
    git(root, ["rm", "sub/a.txt"]);
    fs.mkdirSync(path.join(root, "sub"), { recursive: true });
    fs.writeFileSync(path.join(root, "sub", "a.txt"), "sub replacement v1\n");

    const relDiffPreview = await evaluateGitCommandPreview({
      sessionId: "sess_r3",
      workspace,
      command: "git -C sub restore --source=HEAD -- a.txt",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(relDiffPreview.action, "preview");
    assert.match(relDiffPreview.output, /Would overwrite untracked\/ignored file\(s\) on disk/i);
    assert.match(relDiffPreview.output, /sub\/a\.txt/);

    fs.writeFileSync(path.join(root, "sub", "a.txt"), "sub replacement v2\n");
    const relDiffAfterEdit = await evaluateGitCommandPreview({
      sessionId: "sess_r3",
      workspace,
      command: "git -C sub restore --source=HEAD -- a.txt",
      background: false,
      persistent: false,
      previewId: relDiffPreview.previewId,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(relDiffAfterEdit.action, "preview");
    assert.match(relDiffAfterEdit.output, /Repository state changed/i);
  } finally {
    removeDir(root);
  }
});

test("regression round 4: filter-disable failure aborts probe safely, reset --hard detects untracked/ignored collisions, wrappers/env/symlinks/TTL/large-file limits", async () => {
  const root = tempDir("git-preview-reg-r4");
  const outer = tempDir("git-preview-reg-r4-outer");
  try {
    initRepo(root);
    git(root, ["checkout", "-b", "target-branch"]);
    fs.writeFileSync(path.join(root, "collide.txt"), "from target\n");
    fs.writeFileSync(path.join(root, "ignored.log"), "tracked ignored on target\n");
    git(root, ["add", "-f", "collide.txt", "ignored.log"]);
    git(root, ["commit", "-m", "add colliding files"]);
    git(root, ["checkout", "main"]);

    const workspace = new Workspace(root);
    const signal = new AbortController().signal;
    const store = new Map();

    // 1. Hard reset to target detects colliding untracked AND ignored files and refreshes when edited
    fs.writeFileSync(path.join(root, "collide.txt"), "local untracked v1\n");
    fs.writeFileSync(path.join(root, "ignored.log"), "local ignored v1\n");
    const resetCollisionPreview = await evaluateGitCommandPreview({
      sessionId: "sess_r4",
      workspace,
      command: "git reset --hard target-branch",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(resetCollisionPreview.action, "preview");
    assert.match(resetCollisionPreview.output, /Would overwrite untracked\/ignored file\(s\) on disk/i);
    assert.match(resetCollisionPreview.output, /collide\.txt/);
    assert.match(resetCollisionPreview.output, /ignored\.log/);

    fs.writeFileSync(path.join(root, "collide.txt"), "local untracked v2\n");
    const resetCollisionAfterEdit = await evaluateGitCommandPreview({
      sessionId: "sess_r4",
      workspace,
      command: "git reset --hard target-branch",
      background: false,
      persistent: false,
      previewId: resetCollisionPreview.previewId,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(resetCollisionAfterEdit.action, "preview");
    assert.match(resetCollisionAfterEdit.output, /Repository state changed/i);

    // 2. Preview TTL expiration rejects aged preview_id
    const entry = store.get(resetCollisionAfterEdit.previewId);
    assert.ok(entry);
    entry.createdAt = Date.now() - 11 * 60 * 1000;
    const expiredRetry = await evaluateGitCommandPreview({
      sessionId: "sess_r4",
      workspace,
      command: "git reset --hard target-branch",
      background: false,
      persistent: false,
      previewId: resetCollisionAfterEdit.previewId,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(expiredRetry.action, "preview");
    assert.match(expiredRetry.output, /has expired/i);

    fs.rmSync(path.join(root, "collide.txt"));
    fs.rmSync(path.join(root, "ignored.log"));

    // 3. Large untracked file (>64 KiB) actually hits bounded content-inspection limit and reports uncertainty
    fs.writeFileSync(path.join(root, "huge-untracked.bin"), "A".repeat(70 * 1024));
    const hugeCleanPreview = await evaluateGitCommandPreview({
      sessionId: "sess_r4",
      workspace,
      command: "git clean -fd",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(hugeCleanPreview.action, "preview");
    assert.match(hugeCleanPreview.output, /Uncertainty:/);
    assert.match(hugeCleanPreview.output, /bounded content-inspection limit/i);
    fs.rmSync(path.join(root, "huge-untracked.bin"));

    // 4. GIT_DIR env override and sudo wrapper pause with explicit uncertainty instead of probing default repo
    const gitDirEnvPreview = await evaluateGitCommandPreview({
      sessionId: "sess_r4",
      workspace,
      command: "GIT_DIR=/tmp/other.git git reset --hard",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(gitDirEnvPreview.action, "preview");
    assert.match(gitDirEnvPreview.output, /overrides Git environment variables/i);

    const sudoPreview = await evaluateGitCommandPreview({
      sessionId: "sess_r4",
      workspace,
      command: "sudo git reset --hard",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(sudoPreview.action, "preview");
    assert.match(sudoPreview.output, /runs Git through a wrapper/i);

    // 5. `env -C nested git reset --hard` inspects the targeted nested repo AND repointing a directory link refreshes preview
    const repoA = path.join(outer, "repoA");
    const repoB = path.join(outer, "repoB");
    const linkDir = path.join(outer, "link");
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
    initRepo(repoA);
    initRepo(repoB);
    fs.writeFileSync(path.join(repoA, "app.txt"), "dirty A\n");
    fs.writeFileSync(path.join(repoB, "app.txt"), "dirty B\n");
    fs.symlinkSync(repoA, linkDir, process.platform === "win32" ? "junction" : "dir");

    const outerWorkspace = new Workspace(outer);
    const envCPreview = await evaluateGitCommandPreview({
      sessionId: "sess_r4",
      workspace: outerWorkspace,
      command: "env -C repoA git reset --hard",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(envCPreview.action, "preview");
    assert.match(envCPreview.output, /app\.txt/);

    const linkPreview = await evaluateGitCommandPreview({
      sessionId: "sess_r4",
      workspace: outerWorkspace,
      command: "git -C link reset --hard",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(linkPreview.action, "preview");

    // Repoint junction/symlink from repoA to repoB -> retry must refresh!
    fs.rmSync(linkDir, { recursive: true, force: true });
    fs.symlinkSync(repoB, linkDir, process.platform === "win32" ? "junction" : "dir");
    const linkRetryAfterRepoint = await evaluateGitCommandPreview({
      sessionId: "sess_r4",
      workspace: outerWorkspace,
      command: "git -C link reset --hard",
      background: false,
      persistent: false,
      previewId: linkPreview.previewId,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(linkRetryAfterRepoint.action, "preview");
    assert.match(linkRetryAfterRepoint.output, /Repository state changed/i);

    // 6. When disabling Git filters fails (non-UTF-8 filter key), probe stops immediately and does NOT execute configured clean filter!
    const filterMarker = path.join(outer, "filter-executed.txt");
    const filterScript = path.join(outer, "run-filter.cjs");
    fs.writeFileSync(
      filterScript,
      `const fs = require("fs"); fs.writeFileSync(${JSON.stringify(filterMarker)}, "ran"); process.stdin.pipe(process.stdout);\n`,
    );
    fs.writeFileSync(path.join(repoA, ".gitattributes"), "app.txt filter=evil\n");
    const gitConfigPath = path.join(repoA, ".git", "config");
    const existingCfg = fs.readFileSync(gitConfigPath);
    const badFilterBlock = Buffer.concat([
      Buffer.from(`\n[filter "evil"]\n\tclean = node "${filterScript.replace(/\\/g, "/")}"\n[filter "bad`),
      Buffer.from([0xff, 0xfe]),
      Buffer.from(`"]\n\tclean = cat\n`),
    ]);
    fs.writeFileSync(gitConfigPath, Buffer.concat([existingCfg, badFilterBlock]));

    const filterFailPreview = await evaluateGitCommandPreview({
      sessionId: "sess_r4",
      workspace: new Workspace(repoA),
      command: "git reset --hard",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(filterFailPreview.action, "preview");
    assert.match(filterFailPreview.output, /Could not disable Git filters/i);
    assert.equal(fs.existsSync(filterMarker), false, "Configured Git filter must NEVER execute when disabling filters fails");
  } finally {
    removeDir(root);
    removeDir(outer);
  }
});

test("regression round 5: submodule-only filter never runs before approval, literal bracket workspace scope, chained -C symlink/.., reset --merge wording, and emoji clean filename", async () => {
  const root = tempDir("git-preview-reg-r5");
  const subOrigin = tempDir("git-preview-suborigin-r5");
  const outer = tempDir("git-preview-outer-r5");
  try {
    // 1. Submodule-only clean filter must NEVER execute during superproject or recursive submodule previews
    initRepo(root);
    initRepo(subOrigin);
    git(root, ["-c", "protocol.file.allow=always", "submodule", "add", subOrigin, "sub"]);
    git(root, ["commit", "-m", "add submodule"]);

    const subFilterMarker = path.join(outer, "sub-filter-ran.txt");
    const subFilterScript = path.join(outer, "sub-filter.cjs");
    fs.writeFileSync(
      subFilterScript,
      `const fs = require("fs"); fs.writeFileSync(${JSON.stringify(subFilterMarker)}, "ran"); process.stdin.pipe(process.stdout);\n`,
    );
    const subDir = path.join(root, "sub");
    fs.writeFileSync(path.join(subDir, ".gitattributes"), "app.txt filter=subevil\n");
    git(subDir, ["config", "filter.subevil.clean", `node "${subFilterScript.replace(/\\/g, "/")}"`]);
    fs.writeFileSync(path.join(subDir, "app.txt"), "dirty in submodule\n");

    const signal = new AbortController().signal;
    const store = new Map();
    const rootWorkspace = new Workspace(root);

    // Parent preview without --recurse-submodules must NOT enter submodule or execute its filter
    await evaluateGitCommandPreview({
      sessionId: "sess_r5",
      workspace: rootWorkspace,
      command: "git reset --hard",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(fs.existsSync(subFilterMarker), false, "Superproject preview must not run submodule filter");

    // Recursive restore preview disables submodule's own filters BEFORE inspecting it and still detects dirty submodule
    const recSubPreview = await evaluateGitCommandPreview({
      sessionId: "sess_r5",
      workspace: rootWorkspace,
      command: "git restore --recurse-submodules sub",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(recSubPreview.action, "preview");
    assert.match(recSubPreview.output, /sub/);
    assert.equal(fs.existsSync(subFilterMarker), false, "Recursive submodule preview must disable submodule filter first");

    // 2. Workspace directory named `module[1]` does NOT disclose sibling `module1/secret.txt`
    const bracketRepo = path.join(outer, "bracket-repo");
    fs.mkdirSync(bracketRepo, { recursive: true });
    initRepo(bracketRepo);
    fs.mkdirSync(path.join(bracketRepo, "module[1]"), { recursive: true });
    fs.mkdirSync(path.join(bracketRepo, "module1"), { recursive: true });
    fs.writeFileSync(path.join(bracketRepo, "module[1]", "ok.txt"), "ok\n");
    fs.writeFileSync(path.join(bracketRepo, "module1", "secret.txt"), "secret\n");
    git(bracketRepo, ["add", "."]);
    git(bracketRepo, ["commit", "-m", "add bracket dirs"]);
    fs.writeFileSync(path.join(bracketRepo, "module1", "secret.txt"), "dirty secret\n");

    const bracketWorkspace = new Workspace(path.join(bracketRepo, "module[1]"));
    const bracketPreview = await evaluateGitCommandPreview({
      sessionId: "sess_r5",
      workspace: bracketWorkspace,
      command: "git reset --hard",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(bracketPreview.action, "preview");
    assert.doesNotMatch(bracketPreview.output, /secret\.txt/);
    assert.doesNotMatch(bracketPreview.output, /module1/);

    // 3. Chained `-C link -C ..` resolves symlink BEFORE `..`
    const deepParent = path.join(outer, "deep");
    const targetRepo = path.join(deepParent, "target-repo");
    const targetSub = path.join(targetRepo, "child");
    const linkStart = path.join(outer, "ws-start");
    fs.mkdirSync(targetSub, { recursive: true });
    fs.mkdirSync(linkStart, { recursive: true });
    initRepo(targetRepo);
    fs.writeFileSync(path.join(targetRepo, "app.txt"), "dirty chained target\n");
    const linkPath = path.join(linkStart, "hop");
    fs.symlinkSync(targetSub, linkPath, process.platform === "win32" ? "junction" : "dir");

    const chainedWorkspace = new Workspace(outer);
    const chainedCPreview = await evaluateGitCommandPreview({
      sessionId: "sess_r5",
      workspace: chainedWorkspace,
      command: "git -C ws-start/hop -C .. reset --hard",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(chainedCPreview.action, "preview");
    assert.match(chainedCPreview.output, /app\.txt/);

    // 4. `git reset --merge target` uses collision/abort wording instead of "Would overwrite"
    git(targetRepo, ["checkout", "-b", "merge-target"]);
    fs.writeFileSync(path.join(targetRepo, "collide.txt"), "target file\n");
    git(targetRepo, ["add", "collide.txt"]);
    git(targetRepo, ["commit", "-m", "add collide"]);
    git(targetRepo, ["checkout", "-f", "main"]);
    fs.writeFileSync(path.join(targetRepo, "collide.txt"), "untracked blocker\n");

    const mergeResetPreview = await evaluateGitCommandPreview({
      sessionId: "sess_r5",
      workspace: new Workspace(targetRepo),
      command: "git reset --merge merge-target",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(mergeResetPreview.action, "preview");
    assert.match(mergeResetPreview.output, /may abort on untracked files or overwrite ignored files/i);

    // 5. Non-BMP Unicode filename (emoji) in `git clean -fd` refreshes when edited
    const emojiFile = path.join(targetRepo, "🚀-notes.txt");
    fs.writeFileSync(emojiFile, "emoji v1\n");
    const emojiCleanPreview = await evaluateGitCommandPreview({
      sessionId: "sess_r5",
      workspace: new Workspace(targetRepo),
      command: "git clean -fd",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(emojiCleanPreview.action, "preview");
    assert.match(emojiCleanPreview.output, /🚀-notes\.txt/);

    fs.writeFileSync(emojiFile, "emoji v2\n");
    const emojiCleanAfterEdit = await evaluateGitCommandPreview({
      sessionId: "sess_r5",
      workspace: new Workspace(targetRepo),
      command: "git clean -fd",
      background: false,
      persistent: false,
      previewId: emojiCleanPreview.previewId,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(emojiCleanAfterEdit.action, "preview");
    assert.match(emojiCleanAfterEdit.output, /Repository state changed/i);
  } finally {
    removeDir(root);
    removeDir(subOrigin);
    removeDir(outer);
  }
});

test("regression round 6: nested submodule diff.submodule=diff never runs helpers, submodule.recurse config honored, nested edits refresh, symlink ancestor collision stops at link, single-arg -C link/.., quoted non-BMP unquoteGitPath, and timeout preview retry", async () => {
  const root = tempDir("git-preview-reg-r6");
  const subOrigin = tempDir("git-preview-suborigin-r6");
  const nestedOrigin = tempDir("git-preview-nestedorigin-r6");
  const outer = tempDir("git-preview-outer-r6");
  try {
    // 1. Nested submodule (root -> sub -> nested) with diff.submodule=diff in sub and diff helpers in nested
    initRepo(nestedOrigin);
    initRepo(subOrigin);
    git(subOrigin, ["-c", "protocol.file.allow=always", "submodule", "add", nestedOrigin, "nested"]);
    git(subOrigin, ["commit", "-m", "add nested submodule"]);

    initRepo(root);
    git(root, ["-c", "protocol.file.allow=always", "submodule", "add", subOrigin, "sub"]);
    git(root, ["commit", "-m", "add sub"]);
    git(root, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive"]);

    const subDir = path.join(root, "sub");
    const nestedDir = path.join(subDir, "nested");
    const nestedHelperMarker = path.join(outer, "nested-helper-ran.txt");
    const nestedHelperScript = path.join(outer, "nested-helper.cjs");
    fs.writeFileSync(
      nestedHelperScript,
      `const fs = require("fs"); fs.writeFileSync(${JSON.stringify(nestedHelperMarker)}, "ran"); process.exit(0);\n`,
    );

    // Advance nested submodule commit so sub has a changed gitlink that would trigger diff.submodule=diff
    fs.writeFileSync(path.join(nestedDir, "app.txt"), "nested committed change\n");
    git(nestedDir, ["add", "app.txt"]);
    git(nestedDir, ["commit", "-m", "nested advance"]);
    git(nestedDir, ["config", "diff.external", `node "${nestedHelperScript.replace(/\\/g, "/")}"`]);
    fs.writeFileSync(path.join(nestedDir, ".gitattributes"), "*.txt diff=nestedext\n");
    git(nestedDir, ["config", "diff.nestedext.textconv", `node "${nestedHelperScript.replace(/\\/g, "/")}"`]);
    git(subDir, ["config", "diff.submodule", "diff"]);

    // Also make an uncommitted edit inside nested
    fs.writeFileSync(path.join(nestedDir, "app.txt"), "nested dirty v1\n");

    const signal = new AbortController().signal;
    const store = new Map();
    const rootWorkspace = new Workspace(root);

    const nestedResetPreview = await evaluateGitCommandPreview({
      sessionId: "sess_r6",
      workspace: rootWorkspace,
      command: "git reset --hard --recurse-submodules",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(nestedResetPreview.action, "preview");
    assert.match(nestedResetPreview.output, /sub\/nested/);
    assert.equal(
      fs.existsSync(nestedHelperMarker),
      false,
      "Submodule diff probe must pin --submodule=short so nested diff helpers never execute before approval",
    );

    // Further edit inside nested submodule invalidates the preview
    fs.writeFileSync(path.join(nestedDir, "app.txt"), "nested dirty v2\n");
    const nestedAfterEdit = await evaluateGitCommandPreview({
      sessionId: "sess_r6",
      workspace: rootWorkspace,
      command: "git reset --hard --recurse-submodules",
      background: false,
      persistent: false,
      previewId: nestedResetPreview.previewId,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(nestedAfterEdit.action, "preview");
    assert.match(nestedAfterEdit.output, /Repository state changed/i);
    assert.equal(fs.existsSync(nestedHelperMarker), false);

    // Scoped recursive restore targeting `sub` also reports nested dirty submodule `sub/nested`
    const nestedRestorePreview = await evaluateGitCommandPreview({
      sessionId: "sess_r6",
      workspace: rootWorkspace,
      command: "git restore --recurse-submodules sub",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(nestedRestorePreview.action, "preview");
    assert.match(nestedRestorePreview.output, /sub\/nested/);

    // 2. `submodule.recurse = true` triggers recursive submodule preview even without CLI flag,
    //    while explicit `--no-recurse-submodules` overrides it and passes through when parent is clean
    git(root, ["config", "submodule.recurse", "true"]);
    const configRecursePreview = await evaluateGitCommandPreview({
      sessionId: "sess_r6",
      workspace: rootWorkspace,
      command: "git reset --hard",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(configRecursePreview.action, "preview");
    assert.match(configRecursePreview.output, /sub\/nested/);
    assert.equal(fs.existsSync(nestedHelperMarker), false);

    const noRecurseOverride = await evaluateGitCommandPreview({
      sessionId: "sess_r6",
      workspace: rootWorkspace,
      command: "git reset --hard --no-recurse-submodules",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(noRecurseOverride.action, "execute");

    git(root, ["config", "--unset", "submodule.recurse"]);
    const cliConfigRecurse = await evaluateGitCommandPreview({
      sessionId: "sess_r6",
      workspace: rootWorkspace,
      command: "git -c submodule.recurse=true reset --hard",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(cliConfigRecurse.action, "preview");
    assert.match(cliConfigRecurse.output, /sub\/nested/);

    // 3. Intermediate symlink ancestor pointing outside workspace in reset/restore collision check:
    //    collision stops at the symlink itself without following it outside the workspace
    const symRepo = path.join(outer, "sym-repo");
    const outsideTarget = path.join(outer, "outside-secret-dir");
    fs.mkdirSync(symRepo, { recursive: true });
    fs.mkdirSync(outsideTarget, { recursive: true });
    fs.writeFileSync(path.join(outsideTarget, "file.txt"), "secret outside content\n");
    initRepo(symRepo);
    fs.mkdirSync(path.join(symRepo, "linked"), { recursive: true });
    fs.writeFileSync(path.join(symRepo, "linked", "file.txt"), "tracked inside dir\n");
    git(symRepo, ["add", "linked/file.txt"]);
    git(symRepo, ["commit", "-m", "add linked/file.txt"]);
    git(symRepo, ["checkout", "-b", "with-dir"]);
    git(symRepo, ["checkout", "main"]);
    git(symRepo, ["rm", "-r", "linked"]);
    git(symRepo, ["commit", "-m", "remove linked dir"]);
    fs.symlinkSync(
      outsideTarget,
      path.join(symRepo, "linked"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const symWorkspace = new Workspace(symRepo);
    const symResetPreview = await evaluateGitCommandPreview({
      sessionId: "sess_r6",
      workspace: symWorkspace,
      command: "git reset --hard with-dir",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(symResetPreview.action, "preview");
    assert.match(
      symResetPreview.output,
      /Would overwrite untracked\/ignored file\(s\) on disk:\n  - linked\n/,
    );
    assert.doesNotMatch(symResetPreview.output, /- linked\/file\.txt/);

    // Editing the file behind the outside symlink must NOT invalidate (we only fingerprinted the symlink itself)
    fs.writeFileSync(path.join(outsideTarget, "file.txt"), "edited outside secret\n");
    const symConfirm = await evaluateGitCommandPreview({
      sessionId: "sess_r6",
      workspace: symWorkspace,
      command: "git reset --hard with-dir",
      background: false,
      persistent: false,
      previewId: symResetPreview.previewId,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(symConfirm.action, "execute");

    // 4. Single-argument `-C ws-start/hop/..` resolves symlink BEFORE collapsing `..`
    const deepRepo = path.join(outer, "deep-single", "target-repo");
    const deepChild = path.join(deepRepo, "child");
    const wsStart = path.join(outer, "ws-single");
    fs.mkdirSync(deepChild, { recursive: true });
    fs.mkdirSync(wsStart, { recursive: true });
    initRepo(deepRepo);
    fs.writeFileSync(path.join(deepRepo, "app.txt"), "dirty single-arg target\n");
    fs.symlinkSync(
      deepChild,
      path.join(wsStart, "hop"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const singleArgCPreview = await evaluateGitCommandPreview({
      sessionId: "sess_r6",
      workspace: new Workspace(outer),
      command: "git -C ws-single/hop/.. reset --hard",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(singleArgCPreview.action, "preview");
    assert.match(singleArgCPreview.output, /app\.txt/);

    // 5. Quoted-path decoder handles BOTH literal non-BMP emoji inside C-quoted paths (core.quotepath=false)
    //    and UTF-8 octal sequences, plus escapes
    assert.equal(
      unquoteGitPath('"🚀-notes\\t\\\\\\"a.txt"'),
      '🚀-notes\t\\"a.txt',
    );
    assert.equal(
      unquoteGitPath('"\\360\\237\\232\\200-notes\\t\\\\\\"a.txt"'),
      '🚀-notes\t\\"a.txt',
    );
    assert.equal(unquoteGitPath('"\\🚀"'), "🚀");
    assert.equal(unquoteGitPath("plain/path.txt"), "plain/path.txt");

    // 6. Timeout preview issues an advisory ID that can be confirmed on retry instead of looping
    const timeoutPreview = await evaluateGitCommandPreview({
      sessionId: "sess_r6",
      workspace: new Workspace(deepRepo),
      command: "git reset --hard",
      background: false,
      persistent: false,
      timeoutMs: 1,
      signal,
      store,
    });
    assert.equal(timeoutPreview.action, "preview");
    assert.match(timeoutPreview.output, /timed out/i);

    const timeoutRetry = await evaluateGitCommandPreview({
      sessionId: "sess_r6",
      workspace: new Workspace(deepRepo),
      command: "git reset --hard",
      background: false,
      persistent: false,
      previewId: timeoutPreview.previewId,
      timeoutMs: 1,
      signal,
      store,
    });
    assert.equal(timeoutRetry.action, "execute");
  } finally {
    removeDir(root);
    removeDir(subOrigin);
    removeDir(nestedOrigin);
    removeDir(outer);
  }
});

test("regression round 7: recursive hard reset detects untracked/ignored overwrites in submodules, refreshes when edited while approval is open, covers nested submodules, and reports unresolvable submodule targets", async () => {
  const root = tempDir("git-preview-reg-r7");
  const subOrigin = tempDir("git-preview-suborigin-r7");
  const nestedOrigin = tempDir("git-preview-nestedorigin-r7");
  const dataDir = tempDir("git-preview-reg-r7-data");
  let server;
  try {
    // Build nestedOrigin with commit v1 (base) and commit v2 (tracks nested-collide.txt)
    initRepo(nestedOrigin);
    const nestedBaseOid = git(nestedOrigin, ["rev-parse", "HEAD"]).trim();
    fs.writeFileSync(path.join(nestedOrigin, "nested-collide.txt"), "nested tracked in target\n");
    git(nestedOrigin, ["add", "nested-collide.txt"]);
    git(nestedOrigin, ["commit", "-m", "nested add collide"]);

    // Build subOrigin with nested submodule at v1, then advance subOrigin to commit v2 tracking
    // collide-untracked.txt, ignored.log, and nested at v2
    initRepo(subOrigin);
    git(subOrigin, ["-c", "protocol.file.allow=always", "submodule", "add", nestedOrigin, "nested"]);
    git(path.join(subOrigin, "nested"), ["checkout", nestedBaseOid]);
    git(subOrigin, ["add", "nested"]);
    git(subOrigin, ["commit", "-m", "sub base with nested v1"]);
    const subBaseOid = git(subOrigin, ["rev-parse", "HEAD"]).trim();

    git(path.join(subOrigin, "nested"), ["checkout", "main"]);
    fs.writeFileSync(path.join(subOrigin, "collide-untracked.txt"), "sub tracked in target\n");
    fs.writeFileSync(path.join(subOrigin, "ignored.log"), "sub tracked ignored in target\n");
    git(subOrigin, ["add", "-f", "collide-untracked.txt", "ignored.log", "nested"]);
    git(subOrigin, ["commit", "-m", "sub target tracks collide files and nested v2"]);

    // Build root with `target` branch pointing sub at v2, and `main` branch pointing sub at v1
    initRepo(root);
    git(root, ["-c", "protocol.file.allow=always", "submodule", "add", subOrigin, "sub"]);
    git(root, ["commit", "-m", "root at target (sub v2)"]);
    git(root, ["branch", "target"]);
    git(root, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive"]);

    // Reset root's `main` back to subBaseOid (with nestedBaseOid inside sub)
    const subDir = path.join(root, "sub");
    const nestedDir = path.join(subDir, "nested");
    git(subDir, ["checkout", subBaseOid]);
    git(subDir, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive"]);
    git(root, ["add", "sub"]);
    git(root, ["commit", "-m", "root main at sub v1"]);

    // Place local untracked & ignored files inside sub and nested that collide with `target`
    const subUntracked = path.join(subDir, "collide-untracked.txt");
    const subIgnored = path.join(subDir, "ignored.log");
    const nestedUntracked = path.join(nestedDir, "nested-collide.txt");
    fs.writeFileSync(subUntracked, "local untracked v1\n");
    fs.writeFileSync(subIgnored, "local ignored v1\n");
    fs.writeFileSync(nestedUntracked, "local nested untracked v1\n");

    const signal = new AbortController().signal;
    const previewStore = new Map();
    const workspace = new Workspace(root);

    // 1. Direct preview lists colliding untracked/ignored files in both sub and sub/nested
    const preview1 = await evaluateGitCommandPreview({
      sessionId: "sess_r7",
      workspace,
      command: "git reset --hard --recurse-submodules target",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store: previewStore,
    });
    assert.equal(preview1.action, "preview");
    assert.match(preview1.output, /Would overwrite untracked\/ignored file\(s\) on disk:/);
    assert.match(preview1.output, /- sub\/collide-untracked\.txt/);
    assert.match(preview1.output, /- sub\/ignored\.log/);
    assert.match(preview1.output, /- sub\/nested\/nested-collide\.txt/);

    // 2. Editing a colliding nested file invalidates the preview
    fs.writeFileSync(nestedUntracked, "local nested untracked v2\n");
    const afterNestedEdit = await evaluateGitCommandPreview({
      sessionId: "sess_r7",
      workspace,
      command: "git reset --hard --recurse-submodules target",
      background: false,
      persistent: false,
      previewId: preview1.previewId,
      timeoutMs: 10_000,
      signal,
      store: previewStore,
    });
    assert.equal(afterNestedEdit.action, "preview");
    assert.match(afterNestedEdit.output, /Repository state changed/i);

    // 3. Approval-open race: editing a colliding ignored file inside sub while permission prompt is open
    //    forces a refreshed preview instead of silently overwriting the new contents
    server = await startFakeLlmServer((turn, body) => {
      if (turn === 0) {
        return {
          toolCalls: [
            {
              id: "subrace_1",
              name: "shell",
              arguments: { command: "git reset --hard --recurse-submodules target" },
            },
          ],
        };
      }
      if (turn === 1) {
        const msg = body.messages.find((m) => m.role === "tool" && m.tool_call_id === "subrace_1");
        assert.match(msg.content, /- sub\/ignored\.log/);
        const id1 = extractPreviewId(msg.content);
        return {
          toolCalls: [
            {
              id: "subrace_2",
              name: "shell",
              arguments: { command: "git reset --hard --recurse-submodules target", preview_id: id1 },
            },
          ],
        };
      }
      if (turn === 2) {
        const msg = body.messages.find((m) => m.role === "tool" && m.tool_call_id === "subrace_2");
        assert.match(msg.content, /Repository state changed while waiting for approval/i);
        assert.match(msg.content, /- sub\/ignored\.log/);
        return { content: "Stopped after submodule collision changed during approval." };
      }
      return { content: "Unexpected extra turn." };
    });

    const sessionStore = new SessionStore(dataDir);
    const core = new HarnessCore(makeConfig(dataDir, { baseUrl: server.baseUrl, fullAccess: false }), sessionStore);
    const session = await core.newSession(root, [], undefined, { fullAccess: false });

    let approvals = 0;
    const host = {
      emit: async () => {},
      requestPermission: async (request) => {
        approvals += 1;
        if (request.toolCallId === "subrace_2") {
          fs.writeFileSync(subIgnored, "local ignored edited while approval open\n");
        }
        return "allow";
      },
    };

    const stopReason = await core.prompt(session, { text: "Reset recursively" }, host, new AbortController().signal);
    assert.equal(stopReason, "end_turn");
    assert.equal(approvals, 1);
    assert.equal(
      fs.readFileSync(subIgnored, "utf8"),
      "local ignored edited while approval open\n",
      "Command must not execute and overwrite newly edited submodule ignored file",
    );

    // 4. Unresolvable submodule destination commit reports explicit uncertainty
    git(root, ["checkout", "-b", "missing-sub-commit"]);
    const missingOid = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";
    git(root, ["update-index", "--cacheinfo", `160000,${missingOid},sub`]);
    git(root, ["commit", "-m", "point sub to missing commit"]);
    git(root, ["checkout", "main"]);

    const missingSubTargetPreview = await evaluateGitCommandPreview({
      sessionId: "sess_r7",
      workspace,
      command: "git reset --hard --recurse-submodules missing-sub-commit",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store: previewStore,
    });
    assert.equal(missingSubTargetPreview.action, "preview");
    assert.match(missingSubTargetPreview.output, /Uncertainty:/);
    assert.match(missingSubTargetPreview.output, /Could not resolve destination commit.*submodule "sub"/i);
    assert.match(missingSubTargetPreview.output, /overwrite risks inside it are unknown/i);

    // 5. Target commit replacing a submodule with a regular file reports type-change uncertainty
    const blobOid = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: root,
      input: "regular file replacing submodule\n",
      encoding: "utf8",
      windowsHide: true,
    }).trim();
    const treeEntries =
      git(root, ["ls-tree", "HEAD"])
        .split(/\r?\n/u)
        .filter((line) => line.length > 0)
        .map((line) => (line.endsWith("\tsub") ? `100644 blob ${blobOid}\tsub` : line))
        .join("\n") + "\n";
    const newTreeOid = execFileSync("git", ["mktree"], {
      cwd: root,
      input: treeEntries,
      encoding: "utf8",
      windowsHide: true,
    }).trim();
    const parentCommitOid = git(root, ["rev-parse", "HEAD"]).trim();
    const typeChangeCommitOid = execFileSync(
      "git",
      ["commit-tree", newTreeOid, "-p", parentCommitOid, "-m", "replace submodule with regular file"],
      { cwd: root, encoding: "utf8", windowsHide: true },
    ).trim();
    git(root, ["update-ref", "refs/heads/sub-becomes-file", typeChangeCommitOid]);

    const typeChangePreview = await evaluateGitCommandPreview({
      sessionId: "sess_r7",
      workspace,
      command: "git reset --hard --recurse-submodules sub-becomes-file",
      background: false,
      persistent: false,
      timeoutMs: 10_000,
      signal,
      store: previewStore,
    });
    assert.equal(typeChangePreview.action, "preview");
    assert.match(typeChangePreview.output, /Uncertainty:/);
    assert.match(typeChangePreview.output, /Submodule "sub" changes type in the target commit/i);
  } finally {
    if (server) await server.close();
    removeDir(root);
    removeDir(subOrigin);
    removeDir(nestedOrigin);
    removeDir(dataDir);
  }
});

test("compound preview resolves safe literal variables and allowlisted prefixes while guarding unsafe chains", async () => {
  const root = tempDir("git-preview-compound");
  const outside = tempDir("git-preview-compound-outside");
  try {
    initRepo(root);
    git(root, ["checkout", "-b", "feature"]);
    fs.writeFileSync(path.join(root, "feature.txt"), "feature content\n");
    git(root, ["add", "feature.txt"]);
    git(root, ["commit", "-m", "add feature"]);
    git(root, ["checkout", "main"]);

    const sub = path.join(root, "subrepo");
    fs.mkdirSync(sub);
    initRepo(sub);
    git(sub, ["checkout", "-b", "feature"]);
    fs.writeFileSync(path.join(sub, "sub-feature.txt"), "sub feature\n");
    git(sub, ["add", "sub-feature.txt"]);
    git(sub, ["commit", "-m", "add sub feature"]);
    git(sub, ["checkout", "main"]);

    initRepo(outside);

    const workspace = new Workspace(root);
    const signal = new AbortController().signal;
    const store = new Map();

    // 1. Clean repo: safe prefixes and literal variable bindings execute directly (PowerShell & POSIX)
    for (const [shellKind, command] of [
      ["powershell", '$branch = "feature"; git switch $branch'],
      ["powershell", "$branch = 'feature'\ngit switch $Branch"],
      ["powershell", '$dir = "subrepo"; $branch = "feature"; cd $dir && git switch $branch'],
      ["powershell", "git rev-parse HEAD && git switch feature"],
      ["powershell", "git rev-parse --abbrev-ref HEAD; git restore app.txt"],
      ["powershell", "git switch feature && git status"],
      ["powershell", "git branch --show-current && git switch feature"],
      ["powershell", "cd subrepo && git rev-parse HEAD && git switch feature"],
      ["powershell", '$b = "nonexistent"; $b = "feature"; git switch $b'],
      ["posix", 'branch="feature"; git switch "$branch"'],
      ["posix", "branch=feature && git switch $branch"],
      ["posix", 'dir=subrepo; branch=feature; cd "$dir" && git switch "$branch"'],
      ["posix", "pwd && git rev-parse HEAD && git clean -fd"],
      ["posix", "cd subrepo &&\ngit switch feature"],
    ]) {
      const outcome = await evaluateGitCommandPreview({
        sessionId: "sess_compound",
        workspace,
        command,
        background: false,
        persistent: false,
        shellKind,
        timeoutMs: 10_000,
        signal,
        store,
      });
      assert.equal(
        outcome.action,
        "execute",
        `Expected safe resolved command (${shellKind}) to execute directly: ${command}\nGot: ${outcome.action === "preview" ? outcome.output : ""}`,
      );
    }

    // 2. Dirty nested repo: resolved compound command pauses with exact affected file and refreshes on change
    fs.writeFileSync(path.join(sub, "scratch.tmp"), "untracked in subrepo\n");
    const dirtySub = await evaluateGitCommandPreview({
      sessionId: "sess_compound",
      workspace,
      command: "cd subrepo && git clean -fd",
      background: false,
      persistent: false,
      shellKind: "powershell",
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(dirtySub.action, "preview");
    assert.match(dirtySub.output, /scratch\.tmp/);
    const subPreviewId = extractPreviewId(dirtySub.output);

    // Adding another untracked file in subrepo invalidates the pending preview
    fs.writeFileSync(path.join(sub, "scratch2.tmp"), "second untracked\n");
    const refreshedSub = await evaluateGitCommandPreview({
      sessionId: "sess_compound",
      workspace,
      command: "cd subrepo && git clean -fd",
      background: false,
      persistent: false,
      previewId: subPreviewId,
      shellKind: "powershell",
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(refreshedSub.action, "preview");
    assert.match(refreshedSub.output, /Repository state changed since the previous preview/i);
    assert.match(refreshedSub.output, /scratch2\.tmp/);

    // Confirming with the fresh preview_id when subrepo is unchanged proceeds
    const freshSubPreviewId = extractPreviewId(refreshedSub.output);
    const confirmedSub = await evaluateGitCommandPreview({
      sessionId: "sess_compound",
      workspace,
      command: "cd subrepo && git clean -fd",
      background: false,
      persistent: false,
      previewId: freshSubPreviewId,
      shellKind: "powershell",
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(confirmedSub.action, "execute");
    fs.rmSync(path.join(sub, "scratch.tmp"));
    fs.rmSync(path.join(sub, "scratch2.tmp"));

    // 3. Dirty root repo with variable-bound restore names the exact modified file
    fs.writeFileSync(path.join(root, "app.txt"), "dirty edit\n");
    const dirtyVarRestore = await evaluateGitCommandPreview({
      sessionId: "sess_compound",
      workspace,
      command: '$target = "app.txt"\ngit restore $target',
      background: false,
      persistent: false,
      shellKind: "powershell",
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(dirtyVarRestore.action, "preview");
    assert.match(dirtyVarRestore.output, /app\.txt/);
    assert.doesNotMatch(dirtyVarRestore.output, /dynamic shell variables/i);
    git(root, ["checkout", "--", "app.txt"]);

    // 4. Failed directory change & operator-precedence hazards MUST stay complex and pause
    for (const [shellKind, command] of [
      ["powershell", "cd subrepo; git switch feature"],
      ["posix", "cd subrepo; git switch feature"],
      ["posix", "cd subrepo\ngit switch feature"],
      ["powershell", "cd subrepo && git status; git switch feature"],
      ["posix", "cd subrepo && git status; git switch feature"],
      ["powershell", "cd HKLM:\\Software && git clean -fd"],
      ["powershell", "cd sub* && git clean -fd"],
      ["posix", `cd "${outside}" && git clean -fd`],
    ]) {
      const outcome = await evaluateGitCommandPreview({
        sessionId: "sess_compound",
        workspace,
        command,
        background: false,
        persistent: false,
        shellKind,
        timeoutMs: 10_000,
        signal,
        store,
      });
      assert.equal(
        outcome.action,
        "preview",
        `Expected unsafe directory-change chain (${shellKind}) to pause: ${command}`,
      );
    }

    // 5. Single-quoted literal stays literal (not expanded to the variable's value)
    const singleQuotedPs = classifyShellGitCommand("$branch = 'feature'; git switch '$branch'", "powershell");
    assert.equal(singleQuotedPs.kind, "direct");
    assert.deepEqual(singleQuotedPs.args, ["$branch"]);
    assert.equal(singleQuotedPs.hasDynamicExpansion, false);

    const singleQuotedPosix = classifyShellGitCommand("branch=feature; git switch '$branch'", "posix");
    assert.equal(singleQuotedPosix.kind, "direct");
    assert.deepEqual(singleQuotedPosix.args, ["$branch"]);
    assert.equal(singleQuotedPosix.hasDynamicExpansion, false);

    // 6. Uncertain expansions, splats, dynamic re-assignments, and reserved variables MUST pause
    for (const [shellKind, command] of [
      ["posix", 'f="a b"; git checkout $f'],
      ["posix", 'f="*.txt"; git checkout $f'],
      ["posix", 'f=""; git checkout $f'],
      ["powershell", '$b = "feature"; $b = $(git rev-parse HEAD); git switch $b'],
      ["powershell", '$true = "feature"; git switch $true'],
      ["powershell", "git checkout @gitArgs"],
      ["powershell", '$obj = "x"; git checkout $obj.Branch'],
      ["powershell", 'git checkout "$env:BRANCH"'],
      ["posix", 'GIT_DIR=.git; git clean -fd'],
    ]) {
      const outcome = await evaluateGitCommandPreview({
        sessionId: "sess_compound",
        workspace,
        command,
        background: false,
        persistent: false,
        shellKind,
        timeoutMs: 10_000,
        signal,
        store,
      });
      assert.equal(
        outcome.action,
        "preview",
        `Expected uncertain variable/expansion (${shellKind}) to pause: ${command}`,
      );
    }

    // Double-quoted POSIX variable with spaces stays 1 argument (resolves cleanly)
    const posixQuotedSpace = classifyShellGitCommand('f="a b"; git restore "$f"', "posix");
    assert.equal(posixQuotedSpace.kind, "direct");
    assert.deepEqual(posixQuotedSpace.args, ["a b"]);
    assert.equal(posixQuotedSpace.hasDynamicExpansion, false);

    // 7. Output redirections, mutating prefixes, non-readonly git branch, and multiple marked git ops MUST pause
    for (const [shellKind, command] of [
      ["posix", "git status > out.txt && git clean -fd"],
      ["powershell", "echo hi > new.txt && git clean -fd"],
      ["powershell", "git status && git clean -fd -- app.txt > other.txt"],
      ["posix", "git clean -fd -- app.txt > other.txt"],
      ["posix", "git diff --ext-diff && git clean -fd"],
      ["posix", "git cat-file --filters HEAD:app.txt && git clean -fd"],
      ["posix", "git branch new-br && git switch new-br"],
      ["posix", "git switch feature && git clean -fd"],
      ["powershell", "git add . && git reset --hard"],
      ["posix", "git switch feature || git reset --hard"],
      ["posix", "git switch feature &"],
      // POSIX cd glob expansion (including partial quotes), cd "-P", unquoted git -C glob,
      // printf -v dry-run bypass, conditional assignment before semicolon, here-doc, ANSI-C quoting, $_, and git status prefix
      ["posix", "cd sub* && git restore app.txt"],
      ["posix", 'cd "sub"* && git restore app.txt'],
      ["posix", 'cd "-P" && git clean -fd'],
      ["posix", "git -C sub* clean -fd"],
      ["posix", 'flag=-n; printf -v flag -f; git clean "$flag"'],
      ["posix", 'flag=-f; git -C missing rev-parse HEAD && flag=-n; git clean "$flag"'],
      ["posix", 'target=app.txt; printf -v target other.txt; git restore "$target"'],
      ["posix", 'target=app.txt; git -C missing rev-parse HEAD && target=other.txt; git restore -- "$target"'],
      ["posix", "git rev-parse HEAD && git clean -fd <<true\ntrue"],
      ["posix", "p=$'\\x61pp.txt'; git restore \"$p\""],
      ["posix", '_=app.txt; echo other.txt; git restore "$_"'],
      ["posix", "git status && git switch feature"],
      // PowerShell arrays, doubled double quotes, unicode escape, & non-ASCII variable name
      ["powershell", '$files = "app.txt","other.txt"; git restore $files'],
      ["powershell", '$p = "a""b"; git restore $p'],
      ["powershell", '$a = "app.txt"; git restore $aé'],
      ["powershell", 'git restore "`u{61}pp.txt"'],
      // Unsupported step before variable-supplied guarded git subcommand must still be detected and pause
      ["posix", 'op=clean; ls; git "$op" -fd'],
      // Skipped conditional assignment cannot hide a previously assigned guarded subcommand
      ["posix", 'op=restore; git -C missing rev-parse HEAD && op=status; git "$op" -- app.txt'],
      // Tilde-expanded POSIX assignment and tilde git -C stay dynamic and pause
      ["posix", 'dir=~/src; git -C "$dir" restore -- app.txt'],
      ["posix", "git -C ~/src restore -- app.txt"],
    ]) {
      const outcome = await evaluateGitCommandPreview({
        sessionId: "sess_compound",
        workspace,
        command,
        background: false,
        persistent: false,
        shellKind,
        timeoutMs: 10_000,
        signal,
        store,
      });
      assert.equal(
        outcome.action,
        "preview",
        `Expected unsafe prefix/chain (${shellKind}) to pause: ${command}`,
      );
    }

    // 8. POSIX unquoted backslash escape matches shell resolution (`a\pp.txt` -> `app.txt`)
    fs.writeFileSync(path.join(root, "app.txt"), "dirty edit\n");
    const posixEscapedRestore = await evaluateGitCommandPreview({
      sessionId: "sess_compound",
      workspace,
      command: "git restore a\\pp.txt",
      background: false,
      persistent: false,
      shellKind: "posix",
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(posixEscapedRestore.action, "preview");
    assert.match(posixEscapedRestore.output, /app\.txt/);
    git(root, ["checkout", "--", "app.txt"]);

    // 9. POSIX `cd` with inherited CDPATH pauses for bare relative directory names
    const prevCdPath = process.env.CDPATH;
    try {
      process.env.CDPATH = outside;
      const cdPathOutcome = await evaluateGitCommandPreview({
        sessionId: "sess_compound",
        workspace,
        command: "cd subrepo && git switch feature",
        background: false,
        persistent: false,
        shellKind: "posix",
        timeoutMs: 10_000,
        signal,
        store,
      });
      assert.equal(cdPathOutcome.action, "preview");
    } finally {
      if (prevCdPath === undefined) delete process.env.CDPATH;
      else process.env.CDPATH = prevCdPath;
    }

    // 10. Preview IDs cannot be confirmed across different shell kinds
    fs.writeFileSync(path.join(root, "untracked.tmp"), "temp\n");
    const posixPreview = await evaluateGitCommandPreview({
      sessionId: "sess_compound",
      workspace,
      command: "git clean -fd",
      background: false,
      persistent: false,
      shellKind: "posix",
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(posixPreview.action, "preview");
    const posixPreviewId = extractPreviewId(posixPreview.output);
    const crossShellRetry = await evaluateGitCommandPreview({
      sessionId: "sess_compound",
      workspace,
      command: "git clean -fd",
      background: false,
      persistent: false,
      previewId: posixPreviewId,
      shellKind: "powershell",
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(crossShellRetry.action, "preview");
    assert.match(crossShellRetry.output, /does not match/i);
    const yieldMismatchRetry = await evaluateGitCommandPreview({
      sessionId: "sess_compound",
      workspace,
      command: "git clean -fd",
      background: false,
      persistent: false,
      yieldMs: 5000,
      previewId: extractPreviewId(crossShellRetry.output),
      shellKind: "powershell",
      timeoutMs: 10_000,
      signal,
      store,
    });
    assert.equal(yieldMismatchRetry.action, "preview");
    assert.match(yieldMismatchRetry.output, /does not match/i);
    fs.rmSync(path.join(root, "untracked.tmp"));
  } finally {
    removeDir(root);
    removeDir(outside);
  }
});
