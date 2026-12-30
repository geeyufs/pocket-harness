import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as nativeFs } from "node:fs";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import { HarnessCore } from "../dist/agent.js";
import { startTimedGitBackup } from "../dist/agent/gitBackupFlow.js";
import { CliHost } from "../dist/cliHost.js";
import { loadConfig } from "../dist/config.js";
import { findGitBackupProject } from "../dist/gitBackups/store.js";
import { waitForGitLocksToClear } from "../dist/gitBackups/snapshot.js";
import { SessionStore } from "../dist/sessionStore.js";

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

async function fixture(t, configuration = {}) {
  const base = await fs.mkdtemp(path.join(tmpdir(), "ph-git-backup-"));
  const repo = path.join(base, "repo");
  const dataDir = path.join(base, "data");
  const gitDir = path.join(repo, ".git");
  await fs.mkdir(repo);
  const modelRequests = [];
  let requestedTool;
  let onModelRequest;
  const server = http.createServer(async (request, response) => {
    let json = "";
    for await (const chunk of request) json += chunk;
    const body = JSON.parse(json);
    modelRequests.push(body);
    const call = requestedTool;
    requestedTool = undefined;
    await onModelRequest?.(body);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const delta = call === undefined ? { content: "Done." } : {
      tool_calls: [{ index: 0, id: "call_git_restore", type: "function", function: {
        name: "restore_git", arguments: JSON.stringify(call),
      } }],
    };
    response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: call === undefined ? "stop" : "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
  });
  t.after(async () => {
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await closed;
    await fs.rm(base, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  git(repo, "init", "-b", "main");
  await fs.writeFile(path.join(repo, "tracked.txt"), "original\n");
  git(repo, "add", "tracked.txt");
  git(repo, "-c", "user.name=Pocket Harness Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "Initial commit");
  const config = {
    ...loadConfig({ noConfig: true }).config,
    dataDir, model: "local-test", apiKey: "", baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    apiStyle: "chat", gitBackups: true, gitBackupMaxMb: 100, gitBackupRetention: 10, autoCompact: false,
    precomputeCompaction: false, fullAccess: true, ...configuration,
  };
  const makeSession = async (cwd = repo, activeSessions) => {
    const core = new HarnessCore({ ...config }, new SessionStore(dataDir), undefined, { forceFullAccess: true, activeSessions });
    return { core, session: await core.newSession(cwd) };
  };
  return {
    base, repo, dataDir, gitDir, modelRequests, makeSession,
    tool(args) { requestedTool = args; },
    atModelRequest(callback) { onModelRequest = callback; },
  };
}

function makeHost(...answers) {
  const events = [];
  const questions = [];
  return {
    events, questions,
    emit(event) { events.push(event); },
    requestPermission() { assert.fail("Git restore must use an explicit interactive question"); },
    async elicit(request, signal, toolCallId) {
      questions.push({ request, toolCallId });
      assert.ok(request.requestedSchema.required.includes("answer"));
      const response = answers.shift();
      assert.notEqual(response, undefined, `Unexpected question ${request.message}`);
      const answer = typeof response === "function" ? await response(request, signal) : response;
      return { action: "accept", content: { answer } };
    },
  };
}

async function prompt({ core, session }, text, host = makeHost()) {
  assert.equal(await core.prompt(session, { text }, host, new AbortController().signal), "end_turn");
  return host.events.filter((event) => event.type === "message_delta").map((event) => event.text).join("");
}

async function backups(run) {
  return [...(await prompt(run, "/restore-git list")).matchAll(/^- (\S+) \(/gmu)].map((match) => match[1]);
}

test("automatic Git backup defaults are enabled with a 100 MB limit and ten retained backups", () => {
  const inherited = Object.entries(process.env).filter(([key]) => key.toUpperCase().startsWith("POCKET_HARNESS_"));
  for (const [key] of inherited) delete process.env[key];
  try {
    const cfg = loadConfig({ noConfig: true }).config;
    assert.deepEqual(
      [cfg.gitBackups, cfg.gitBackupTimed, cfg.gitBackupIntervalMinutes, cfg.gitBackupMaxMb, cfg.gitBackupRetention],
      [true, false, 15, 100, 10],
    );
  } finally {
    Object.assign(process.env, Object.fromEntries(inherited));
  }
});

test("turns save Git metadata before calling the model, reuse unchanged backups, and prune old snapshots", async (t) => {
  const f = await fixture(t, { gitBackupRetention: 2 });
  const run = await f.makeSession();
  const inspector = await f.makeSession();
  const duringFirstModelCall = [];
  f.atModelRequest(async () => {
    if (f.modelRequests.length === 1) duringFirstModelCall.push(...await backups(inspector));
  });
  await prompt(run, "First turn");
  const [first] = await backups(run);
  assert.ok(first);
  assert.deepEqual(duringFirstModelCall, [first]);
  await prompt(run, "Same Git metadata");
  assert.deepEqual(await backups(run), [first]);

  const commit = git(f.repo, "rev-parse", "HEAD");
  git(f.repo, "branch", "branch-a", commit);
  await prompt(run, "New branch in Git metadata");
  const [second] = await backups(run);
  assert.notEqual(second, first);
  git(f.repo, "branch", "branch-b", commit);
  await prompt(run, "Another Git metadata change");
  const afterPrune = await backups(run);
  assert.equal(afterPrune.length, 2);
  assert.equal(afterPrune[1], second);
  assert.ok(!afterPrune.includes(first));
  assert.equal(f.modelRequests.length, 4);
  assert.deepEqual(await fs.readdir(f.repo), [".git", "tracked.txt"]);

  run.session.config.gitBackups = false;
  git(f.repo, "branch", "never-backed-up", commit);
  await prompt(run, "Backup disabled");
  assert.deepEqual(await backups(run), afterPrune);
});

test("reloading harness settings does not change backup settings for an existing session", async (t) => {
  const f = await fixture(t, { gitBackups: false });
  const run = await f.makeSession();
  run.core.reloadConfig({ ...run.core.config, gitBackups: true, gitBackupRetention: 1 });
  await prompt(run, "Keep this session's backup setting");
  assert.deepEqual(await backups(run), []);
  const fresh = { core: run.core, session: await run.core.newSession(f.repo) };
  await prompt(fresh, "Use the updated backup setting");
  assert.equal((await backups(fresh)).length, 1);
});

test("temporary Git object directories do not affect backups or appear after restore", async (t) => {
  const f = await fixture(t);
  const run = await f.makeSession();
  const objects = path.join(f.gitDir, "objects");
  const incoming = path.join(objects, "tmp_objdir-incoming-aB12Cd");
  const temporary = [path.join(objects, "tmp_objdir-t3-status-example"), incoming];
  const retained = [path.join(objects, "tmp_objdir"), path.join(f.gitDir, "hooks", "tmp_objdir-incoming-aB12Cd")];
  for (const directory of [...temporary, ...retained]) {
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, "data"), "keep only ordinary metadata");
  }
  assert.doesNotMatch(await prompt(run, "Back up while temporary object directories exist"), /could not be completed/);
  const [id] = await backups(run);
  assert.ok(id);
  for (const directory of temporary) await fs.rm(directory, { recursive: true });
  assert.doesNotMatch(await prompt(run, "Back up after temporary object directories disappear"), /could not be completed/);
  assert.deepEqual(await backups(run), [id]);

  const incomingDuringConfirmation = makeHost(async () => {
    await fs.mkdir(incoming);
    return "replace";
  });
  assert.match(await prompt(run, "/restore-git latest", incomingDuringConfirmation), /changed after confirmation/);
  await fs.rmdir(incoming);

  await fs.rename(f.gitDir, path.join(f.base, "lost-git"));
  assert.match(await prompt(run, "/restore-git latest", makeHost("replace")), /Restored .git/);
  for (const directory of temporary) await assert.rejects(fs.stat(directory), { code: "ENOENT" });
  for (const directory of retained) {
    assert.equal(await fs.readFile(path.join(directory, "data"), "utf8"), "keep only ordinary metadata");
  }
  git(f.repo, "status", "--porcelain");
});

test("Git lock files neither change a backup nor return during a restore", async (t) => {
  const f = await fixture(t);
  const run = await f.makeSession();
  const indexLock = path.join(f.gitDir, "index.lock");
  const refLock = path.join(f.gitDir, "refs", "heads", "temporary.lock");
  const objectLock = path.join(f.gitDir, "objects", "info", "commit-graph.lock");
  const custom = path.join(f.gitDir, "hooks", "keep.lock");
  await fs.writeFile(indexLock, "transient index lock");
  await fs.writeFile(refLock, "transient ref lock");
  await fs.writeFile(objectLock, "transient commit graph lock");
  await fs.mkdir(path.dirname(custom), { recursive: true });
  await fs.writeFile(custom, "ordinary user data");
  assert.doesNotMatch(await prompt(run, "Capture while locks exist"), /could not be completed/);
  const [id] = await backups(run);
  assert.ok(id);
  await fs.unlink(indexLock);
  await fs.unlink(refLock);
  await fs.unlink(objectLock);
  await prompt(run, "Git released its locks");
  assert.deepEqual(await backups(run), [id]);
  await fs.rename(f.gitDir, path.join(f.base, "lost-git"));
  assert.match(await prompt(run, "/restore-git latest", makeHost("replace")), /Restored .git/);
  await assert.rejects(fs.stat(indexLock), { code: "ENOENT" });
  await assert.rejects(fs.stat(refLock), { code: "ENOENT" });
  await assert.rejects(fs.stat(objectLock), { code: "ENOENT" });
  assert.equal(await fs.readFile(custom, "utf8"), "ordinary user data");
  git(f.repo, "add", "tracked.txt");
});

test("missing Git objects cannot replace a healthy automatic recovery point", async (t) => {
  const f = await fixture(t, { gitBackupRetention: 1 });
  const run = await f.makeSession();
  await prompt(run, "Capture the healthy repository");
  const [id] = await backups(run);
  const head = git(f.repo, "rev-parse", "HEAD");
  await fs.rename(path.join(f.gitDir, "objects"), path.join(f.base, "lost-objects"));
  assert.match(await prompt(run, "The repository is damaged"), /objects directory is missing/);
  assert.deepEqual(await backups(run), [id]);
  await prompt(run, "/restore-git latest", makeHost("replace"));
  assert.equal(git(f.repo, "cat-file", "-t", head), "commit");
});

test("slash restore is local, confirms a missing .git, restores the index, and preserves working files", async (t) => {
  const f = await fixture(t);
  const file = path.join(f.repo, "tracked.txt");
  const nested = path.join(f.repo, "nested");
  await fs.mkdir(nested);
  await fs.writeFile(file, "staged\n");
  git(f.repo, "add", "tracked.txt");
  const run = await f.makeSession(nested);
  await prompt(run, "Checkpoint the index");
  const [id] = await backups(run);
  await fs.rename(f.gitDir, path.join(f.base, "lost-git"));
  await fs.writeFile(file, "working file\n");

  const host = makeHost(id, "replace");
  assert.match(await prompt(run, "/restore-git", host), /Restored .git/);
  assert.equal(host.questions.length, 2);
  assert.deepEqual(host.questions[0].request.requestedSchema.properties.answer.oneOf.map((choice) => choice.const), [id, "cancel"]);
  assert.deepEqual(host.questions[1].request.requestedSchema.properties.answer.oneOf.map((choice) => choice.title), ["Restore", "Cancel"]);
  assert.equal(git(f.repo, "show", ":tracked.txt"), "staged");
  assert.equal(await fs.readFile(file, "utf8"), "working file\n");
  assert.equal(f.modelRequests.length, 1);
});

test("full access restore rejects unsupported or forged answers and can back up the live .git before replacing it", async (t) => {
  const f = await fixture(t, { gitBackupRetention: 1 });
  const run = await f.makeSession();
  await prompt(run, "Create a recovery point");
  const [original] = await backups(run);
  git(f.repo, "branch", "current-only");
  const noQuestions = { ...makeHost(), supportsFormElicitation: false };
  assert.match(await prompt(run, "/restore-git latest", noQuestions), /requires explicit confirmation/);
  assert.match(await prompt(run, "/restore-git latest", makeHost("unrecognized")), /cancelled/);
  assert.match(await prompt(run, "/restore-git latest", makeHost("cancel")), /cancelled/);
  assert.match(await prompt(run, "/restore-git ../../outside", makeHost()), /Usage/);
  assert.match(git(f.repo, "branch", "--list"), /current-only/);

  const host = makeHost("backup");
  const notice = await prompt(run, `/restore-git ${original}`, host);
  assert.match(notice, /Saved the previous Git metadata as/);
  assert.deepEqual(host.questions[0].request.requestedSchema.properties.answer.oneOf.map((choice) => choice.title), [
    "Replace", "Back up current .git, then replace", "Cancel",
  ]);
  assert.equal(git(f.repo, "branch", "--list", "current-only"), "");
  const saved = await backups(run);
  assert.equal(saved.length, 1);
  assert.notEqual(saved[0], original);
  await prompt(run, "/restore-git latest", makeHost("replace"));
  assert.match(git(f.repo, "branch", "--list"), /current-only/);
  assert.equal(f.modelRequests.length, 1);
});

test("a modified backup and Git changes while waiting for confirmation both stop replacement", async (t) => {
  const f = await fixture(t);
  const run = await f.makeSession();
  await prompt(run, "Make backup");
  const changed = makeHost(() => {
    git(f.repo, "branch", "while-confirming");
    return "replace";
  });
  assert.match(await prompt(run, "/restore-git latest", changed), /changed after confirmation/);
  const [id] = await backups(run);
  const storage = path.join(f.dataDir, "git-backups");
  const checkout = (await fs.readdir(storage)).find((entry) => /^[a-f0-9]{64}$/u.test(entry));
  await fs.writeFile(path.join(storage, checkout, id, "entry", "HEAD"), "corrupted backup");
  assert.match(await prompt(run, "/restore-git latest", makeHost("replace")), /backup is missing or damaged/);
  assert.match(git(f.repo, "branch", "--list"), /while-confirming/);
});

test("restore tolerates temporary lock churn but defers if a new Git lock remains", async (t) => {
  const f = await fixture(t);
  const run = await f.makeSession();
  await prompt(run, "Make backup");
  git(f.repo, "branch", "keep-until-restored");
  const indexLock = path.join(f.gitDir, "index.lock");
  const locked = makeHost(async () => {
    await fs.writeFile(indexLock, "pending index update", { flag: "wx" });
    return "replace";
  });
  assert.match(await prompt(run, "/restore-git latest", locked), /Git lock is still present/);
  assert.equal(await fs.readFile(indexLock, "utf8"), "pending index update");
  assert.match(git(f.repo, "branch", "--list"), /keep-until-restored/);

  const cleared = makeHost(async () => {
    await fs.unlink(indexLock);
    const refLock = path.join(f.gitDir, "refs", "heads", "short-lived.lock");
    await fs.writeFile(refLock, "pending ref update", { flag: "wx" });
    await fs.unlink(refLock);
    return "replace";
  });
  assert.match(await prompt(run, "/restore-git latest", cleared), /Restored .git/);
  assert.equal(git(f.repo, "branch", "--list", "keep-until-restored"), "");
});

test("Git worktree recovery offers a local restore and a shared restore", async (t) => {
  const f = await fixture(t);
  const linked = path.join(f.base, "linked");
  const pointer = path.join(linked, ".git");
  git(f.repo, "worktree", "add", "-b", "linked", linked);
  const commit = git(linked, "rev-parse", "HEAD");
  const run = await f.makeSession(linked);
  await prompt(run, "Back up the worktree");
  const [id] = await backups(run);
  assert.ok(id);
  git(f.repo, "branch", "shared-change", commit);
  await fs.rename(pointer, path.join(f.base, "lost-pointer"));

  const local = makeHost("checkout", "replace");
  assert.match(await prompt(run, "/restore-git latest", local), /Restored .git/);
  assert.deepEqual(local.questions[0].request.requestedSchema.properties.answer.oneOf.map((choice) => choice.const), ["checkout", "shared", "cancel"]);
  assert.equal(git(linked, "rev-parse", "HEAD"), commit);
  assert.match(git(f.repo, "branch", "--list"), /shared-change/);

  await fs.rename(pointer, path.join(f.base, "lost-pointer-again"));
  await fs.rename(f.gitDir, path.join(f.base, "lost-common"));
  const shared = makeHost("shared", "replace");
  assert.match(await prompt(run, "/restore-git latest", shared), /Restored shared Git metadata/);
  assert.match(shared.questions[1].request.message, /other worktrees/);
  assert.equal(git(linked, "rev-parse", "HEAD"), commit);
  assert.equal(git(f.repo, "rev-parse", "HEAD"), commit);
  assert.equal(git(f.repo, "branch", "--list", "shared-change"), "");
});

test("the main checkout and its linked worktrees share the project's retention limit", async (t) => {
  const f = await fixture(t, { gitBackupRetention: 1 });
  const main = await f.makeSession();
  await prompt(main, "Back up the main checkout");
  assert.equal((await backups(main)).length, 1);
  const linked = path.join(f.base, "linked");
  git(f.repo, "worktree", "add", "-b", "linked", linked);
  const worktree = await f.makeSession(linked);
  await prompt(worktree, "Back up the linked checkout");
  const retained = await backups(worktree);
  assert.equal(retained.length, 1);
  assert.deepEqual(await backups(main), retained);
  await fs.rename(f.gitDir, path.join(f.base, "lost-main"));
  assert.match(await prompt(main, "/restore-git latest", makeHost("replace")), /Restored .git/);
  assert.equal(git(f.repo, "rev-parse", "--is-inside-work-tree"), "true");

  git(f.repo, "branch", "new-shared-ref");
  await prompt(main, "Capture a newer shared snapshot from the main checkout");
  const newer = await backups(main);
  assert.notDeepEqual(newer, retained);
  assert.equal(newer.length, 1);
  await fs.rename(path.join(linked, ".git"), path.join(f.base, "lost-pointer"));
  assert.deepEqual(await backups(worktree), newer);
  assert.match(await prompt(worktree, "/restore-git latest", makeHost("checkout", "replace")), /Restored .git/);
  assert.equal(git(linked, "branch", "--show-current"), "linked");
});

test("the main checkout can recover from a linked snapshot when it has never been backed up", async (t) => {
  const f = await fixture(t);
  const linked = path.join(f.base, "linked");
  git(f.repo, "worktree", "add", "-b", "linked", linked);
  const worktree = await f.makeSession(linked);
  await prompt(worktree, "Back up only the linked checkout");
  const [id] = await backups(worktree);
  assert.ok(id);

  await fs.rename(f.gitDir, path.join(f.base, "lost-main"));
  const main = await f.makeSession(f.repo);
  assert.deepEqual(await backups(main), [id]);
  const confirm = makeHost("replace");
  assert.match(await prompt(main, "/restore-git latest", confirm), /Restored .git/);
  assert.match(confirm.questions[0].request.message, /other worktrees/);
  assert.equal(git(f.repo, "branch", "--show-current"), "main");
  assert.equal(git(linked, "branch", "--show-current"), "linked");
});

test("a linked checkout can recover its lost pointer from a main-checkout snapshot", async (t) => {
  const f = await fixture(t);
  const linked = path.join(f.base, "linked");
  git(f.repo, "worktree", "add", "-b", "linked", linked);
  const main = await f.makeSession();
  await prompt(main, "Back up only the main checkout");
  const [id] = await backups(main);
  assert.ok(id);

  await fs.rename(path.join(linked, ".git"), path.join(f.base, "lost-pointer"));
  const worktree = await f.makeSession(linked);
  assert.deepEqual(await backups(worktree), [id]);
  git(f.repo, "branch", "keep-shared");
  assert.match(await prompt(worktree, "/restore-git latest", makeHost("checkout", "replace")), /Restored .git/);
  assert.equal(git(linked, "branch", "--show-current"), "linked");
  assert.match(git(f.repo, "branch", "--list"), /keep-shared/);
});

test("backing up a broken worktree .git preserves its actual layout for later recovery", async (t) => {
  const f = await fixture(t);
  const linked = path.join(f.base, "linked");
  git(f.repo, "worktree", "add", "-b", "linked", linked);
  const worktree = await f.makeSession(linked);
  await prompt(worktree, "Capture a healthy linked checkout");
  const entry = path.join(linked, ".git");
  await fs.rename(entry, path.join(f.base, "lost-pointer"));
  await fs.rename(f.gitDir, path.join(f.base, "lost-common"));
  await fs.mkdir(entry);
  await fs.writeFile(path.join(entry, "recover-me"), "previous directory contents");

  const repaired = await prompt(worktree, "/restore-git latest", makeHost("shared", "backup"));
  const savedId = /Saved the previous Git metadata as ([\w-]+)\./u.exec(repaired)?.[1];
  assert.ok(savedId);
  assert.equal(git(linked, "branch", "--show-current"), "linked");
  const restore = makeHost("replace");
  assert.match(await prompt(worktree, `/restore-git ${savedId}`, restore), /Restored .git/);
  assert.equal(restore.questions.length, 1);
  assert.equal(await fs.readFile(path.join(entry, "recover-me"), "utf8"), "previous directory contents");
});

test("oversized automatic backups warn, offer limit scopes, and retry with an approved project limit", async (t) => {
  const f = await fixture(t, { gitBackupMaxMb: 1 });
  const run = await f.makeSession();
  const large = path.join(f.gitDir, "large.bin");
  await fs.writeFile(large, Buffer.alloc(1_000_001));
  const unavailable = { ...makeHost(), supportsFormElicitation: false };
  assert.match(await prompt(run, "Too large without questions", unavailable), /needs 2 MB.*limit is 1 MB/);
  assert.deepEqual(await backups(run), []);

  const host = makeHost("project");
  assert.match(await prompt(run, "Raise the limit", host), /Raised the Git backup limit to 2 MB/);
  assert.deepEqual(host.questions[0].request.requestedSchema.properties.answer.oneOf.map((choice) => choice.const), ["project", "harness", "session", "skip"]);
  assert.equal((await backups(run)).length, 1);
  await fs.appendFile(large, "more data");
  const freshSession = await f.makeSession();
  await prompt(freshSession, "Project limit survived a new harness without prompting");
  assert.equal((await backups(freshSession)).length, 2);
});

test("a session-only size increase allows later backups in that session", async (t) => {
  const f = await fixture(t, { gitBackupMaxMb: 1 });
  const run = await f.makeSession();
  const large = path.join(f.gitDir, "large.bin");
  await fs.writeFile(large, Buffer.alloc(1_000_001));
  await prompt(run, "Increase the limit for this session", makeHost("session"));
  await fs.appendFile(large, "first change");
  await prompt(run, "Reuse this session's limit");
  const before = await backups(run);
  assert.equal(before.length, 2);
  await fs.appendFile(large, "second change");
  const other = await f.makeSession();
  assert.match(await prompt(other, "Start a different session", makeHost("skip")), /limit is 1 MB/);
  assert.deepEqual(await backups(other), before);
});

test("skipping an oversized backup suppresses repeat prompts and resumes when Git metadata fits", async (t) => {
  const f = await fixture(t, { gitBackupMaxMb: 1 });
  const run = await f.makeSession();
  const large = path.join(f.gitDir, "large.bin");
  await fs.writeFile(large, Buffer.alloc(1_000_001));
  assert.match(await prompt(run, "Decline the limit increase", makeHost("skip")), /Git backup skipped/);
  assert.doesNotMatch(await prompt(run, "Continue without another warning"), /Git backup skipped/);
  assert.deepEqual(await backups(run), []);
  await fs.unlink(large);
  await prompt(run, "Metadata is small again");
  assert.equal((await backups(run)).length, 1);
});

test("a malformed project limit falls back to the session's configured limit", async (t) => {
  const f = await fixture(t, { gitBackupMaxMb: 1 });
  const run = await f.makeSession();
  const large = path.join(f.gitDir, "large.bin");
  await fs.writeFile(large, Buffer.alloc(1_000_001));
  await prompt(run, "Remember a project limit", makeHost("project"));
  const limits = path.join(f.dataDir, "git-backups", "limits");
  const [limit] = await fs.readdir(limits);
  await fs.writeFile(path.join(limits, limit), "not valid JSON");
  await fs.unlink(large);
  assert.doesNotMatch(await prompt(run, "Use the configured fallback"), /could not be completed/);
  assert.equal((await backups(run)).length, 2);
});

test("subagents have no automatic Git prompts or restore tool access", async (t) => {
  const f = await fixture(t, { gitBackupMaxMb: 1 });
  const parent = await f.makeSession();
  const child = {
    core: parent.core,
    session: await parent.core.newSession(f.repo, [], undefined, { subagentParentSessionId: parent.session.id }),
  };
  await fs.writeFile(path.join(f.gitDir, "large.bin"), Buffer.alloc(1_000_001));
  f.tool({ action: "restore" });
  const host = makeHost();
  assert.doesNotMatch(await prompt(child, "Try automatic backup and model restore in a child session", host), /Git backup skipped/);
  assert.equal(host.questions.length, 0);
  assert.ok(f.modelRequests.every((body) => !body.tools.some((tool) => tool.function.name === "restore_git")));
  assert.ok(f.modelRequests.at(-1).messages.some((message) => message.role === "tool" && /not available in this subagent/u.test(message.content)));
  assert.match(await prompt(child, "/restore-git latest"), /available in the parent session/);
  assert.deepEqual(await backups(parent), []);
});

test("restore refuses replacement while a background job or subagent is running", async (t) => {
  const f = await fixture(t);
  const run = await f.makeSession();
  await prompt(run, "Create backup");
  git(f.repo, "branch", "keep-current");
  const child = await run.core.newSession(f.repo, [], undefined, { subagentParentSessionId: run.session.id });
  run.session.activeSubagents = new Set([child]);
  assert.match(await prompt(run, "/restore-git latest", makeHost()), /background jobs or subagents are running/);
  assert.equal((await backups(run)).length, 1);
  run.session.activeSubagents.clear();
  const late = makeHost(() => {
    run.session.activeSubagents.add(child);
    return "replace";
  });
  assert.match(await prompt(run, "/restore-git latest", late), /background jobs or subagents are running/);
  assert.match(git(f.repo, "branch", "--list"), /keep-current/);
  run.session.activeSubagents.clear();
  const jobs = run.session.shellJobs;
  const { id } = jobs.start('node -e "setTimeout(() => {}, 1500)"', 5_000, f.repo);
  try {
    assert.match(await prompt(run, "/restore-git latest"), /background jobs or subagents are running/);
  } finally {
    await jobs.wait(id, 6_000, new AbortController().signal);
    jobs.closeAll();
  }
});

test("restore protects shared Git metadata while another session is working in a linked checkout", async (t) => {
  const f = await fixture(t);
  const active = [];
  const run = await f.makeSession(f.repo, () => active);
  const linked = path.join(f.base, "linked");
  git(f.repo, "worktree", "add", "-b", "linked", linked);
  const peer = await run.core.newSession(linked);
  active.push(run.session, peer);
  await prompt(run, "Back up shared metadata");
  git(f.repo, "branch", "keep-current");
  const jobs = peer.shellJobs;
  const { id } = jobs.start('node -e "setTimeout(() => {}, 1500)"', 5_000, linked);
  try {
    assert.match(await prompt(run, "/restore-git latest"), /background jobs or subagents are running/);
    assert.match(git(f.repo, "branch", "--list"), /keep-current/);
  } finally {
    await jobs.wait(id, 6_000, new AbortController().signal);
    jobs.closeAll();
  }

  const unrelatedRoot = path.join(f.base, "unrelated");
  await fs.mkdir(unrelatedRoot);
  const unrelated = await run.core.newSession(unrelatedRoot);
  const child = await run.core.newSession(unrelatedRoot, [], undefined, { subagentParentSessionId: unrelated.id });
  unrelated.activeSubagents = new Set([child]);
  active.push(unrelated);
  assert.match(await prompt(run, "/restore-git latest", makeHost("replace")), /Restored .git/);
  assert.equal(git(f.repo, "branch", "--list", "keep-current"), "");
});

test("restore_git uses the same confirmation in full access and is marked recovery-only for the model", async (t) => {
  const f = await fixture(t);
  const run = await f.makeSession();
  await prompt(run, "Back up metadata");
  const [id] = await backups(run);
  f.tool({ action: "list" });
  await prompt(run, "Show backups through the model tool");
  assert.ok(f.modelRequests.at(-1).messages.some((message) => message.role === "tool" && message.content.includes(id)));
  const tool = f.modelRequests.at(-1).tools.find((entry) => entry.function.name === "restore_git");
  assert.match(tool.function.description, /never for normal Git operations/);
  await fs.rename(f.gitDir, path.join(f.base, "gone"));
  f.tool({ action: "restore", backup_id: id });
  const host = makeHost("replace");
  await prompt(run, "Recover the lost Git metadata", host);
  assert.equal(host.questions[0].toolCallId, "call_git_restore");
  assert.equal(git(f.repo, "rev-parse", "--is-inside-work-tree"), "true");
});

test("the terminal offers the overwrite choices through its numbered prompt", async (t) => {
  const f = await fixture(t);
  const run = await f.makeSession();
  await prompt(run, "Create backup");
  git(f.repo, "branch", "terminal-change");
  const host = new CliHost("local-test", true, { isTTY: true });
  host.setReadline({});
  const prompts = [];
  host.askLine = async (label) => {
    prompts.push(label);
    return "1";
  };
  host.startTurn();
  assert.equal(await run.core.prompt(run.session, { text: "/restore-git latest" }, host, new AbortController().signal), "end_turn");
  host.endTurn();
  assert.deepEqual(prompts, ["Choose 1-3 (blank to cancel): "]);
  assert.equal(git(f.repo, "branch", "--list", "terminal-change"), "");
  assert.equal(f.modelRequests.length, 1);
});

test("subsequent backups reuse unchanged large files via hardlinks, recover from a damaged prior backup, and keep restores independent", async (t) => {
  const f = await fixture(t, { gitBackupRetention: 5 });
  const run = await f.makeSession();
  const largeBlob = path.join(f.gitDir, "info", "large-reusable-blob");
  await fs.writeFile(largeBlob, "A".repeat(8_192));
  await prompt(run, "First backup");
  const [firstId] = await backups(run);
  git(f.repo, "branch", "second-branch");
  await prompt(run, "Second backup after branch change");
  const [secondId] = await backups(run);
  assert.notEqual(secondId, firstId);

  const storage = path.join(f.dataDir, "git-backups");
  const [checkoutDir] = (await fs.readdir(storage)).filter((name) => name !== "checkouts" && name !== "limits");
  const firstLarge = path.join(storage, checkoutDir, firstId, "entry", "info", "large-reusable-blob");
  const secondLarge = path.join(storage, checkoutDir, secondId, "entry", "info", "large-reusable-blob");
  const firstStat = await fs.lstat(firstLarge, { bigint: true });
  const secondStat = await fs.lstat(secondLarge, { bigint: true });
  assert.equal(firstStat.dev, secondStat.dev);
  assert.equal(firstStat.ino, secondStat.ino);

  // Small files (< 4 KB) are not listed in files.json.
  const manifest = JSON.parse(await fs.readFile(path.join(storage, checkoutDir, secondId, "files.json"), "utf8"));
  assert.ok("entry/info/large-reusable-blob" in manifest);
  assert.equal("entry/config" in manifest, false);

  // Corrupting a reused file in the latest backup (same size, 1 byte changed) must not block future backups.
  await fs.unlink(secondLarge);
  await fs.writeFile(secondLarge, "B" + "A".repeat(8_191));
  git(f.repo, "branch", "third-branch");
  await prompt(run, "Third backup recovers from damaged previous backup");
  const [thirdId] = await backups(run);
  assert.notEqual(thirdId, secondId);
  assert.equal(await fs.readFile(path.join(storage, checkoutDir, thirdId, "entry", "info", "large-reusable-blob"), "utf8"), "A".repeat(8_192));

  // Removing the older backups leaves the newest backup intact and restorable.
  await fs.rm(path.join(storage, checkoutDir, firstId), { recursive: true, force: true });
  await fs.rm(path.join(storage, checkoutDir, secondId), { recursive: true, force: true });
  git(f.repo, "branch", "after-third");
  assert.match(await prompt(run, `/restore-git ${thirdId}`, makeHost("replace")), /Restored .git/);
  assert.equal(git(f.repo, "branch", "--list", "after-third"), "");
  assert.match(git(f.repo, "branch", "--list", "third-branch"), /third-branch/);

  // The restored live .git file must NOT share an inode with the backup.
  const thirdStat = await fs.lstat(path.join(storage, checkoutDir, thirdId, "entry", "info", "large-reusable-blob"), { bigint: true });
  const liveLargeStat = await fs.lstat(largeBlob, { bigint: true });
  assert.notEqual(liveLargeStat.ino, thirdStat.ino);
});

test("backups preserve read-only Git directories and files across platforms", async (t) => {
  const f = await fixture(t, { gitBackupRetention: 3 });
  const run = await f.makeSession();
  const infoDir = path.join(f.gitDir, "objects", "info");
  const roFile = path.join(infoDir, "alternates-ro");
  await fs.mkdir(infoDir, { recursive: true });
  await fs.writeFile(roFile, "readonly\n");
  await fs.chmod(roFile, 0o444);
  await fs.chmod(infoDir, 0o555);
  try {
    await prompt(run, "Backup with read-only directory");
    const [id] = await backups(run);
    assert.ok(id);
  } finally {
    await fs.chmod(infoDir, 0o755).catch(() => {});
    await fs.chmod(roFile, 0o644).catch(() => {});
  }
});

test("disposable T3 checkpoint caches and refresh indexes (including index.t3-refresh.lock) are excluded from backups and restore checks", async (t) => {
  const f = await fixture(t, { gitBackupRetention: 5 });
  const run = await f.makeSession();
  const cacheDir = path.join(f.gitDir, "t3-checkpoint-indexes", "abc");
  await fs.mkdir(cacheDir, { recursive: true });
  await fs.writeFile(path.join(cacheDir, "index.123"), "cache-v1");
  await fs.writeFile(path.join(f.gitDir, "index.t3-refresh-999-1"), "refresh-v1");
  await fs.writeFile(path.join(f.gitDir, "index.t3-refresh.lock"), "lock-v1");

  await prompt(run, "Backup with T3 caches present");
  const [firstId] = await backups(run);
  const storage = path.join(f.dataDir, "git-backups");
  const [checkoutDir] = (await fs.readdir(storage)).filter((name) => name !== "checkouts" && name !== "limits");
  await assert.rejects(fs.lstat(path.join(storage, checkoutDir, firstId, "entry", "t3-checkpoint-indexes")), { code: "ENOENT" });
  await assert.rejects(fs.lstat(path.join(storage, checkoutDir, firstId, "entry", "index.t3-refresh-999-1")), { code: "ENOENT" });
  await assert.rejects(fs.lstat(path.join(storage, checkoutDir, firstId, "entry", "index.t3-refresh.lock")), { code: "ENOENT" });

  // Mutating or removing only disposable caches does not trigger a new backup.
  await fs.writeFile(path.join(cacheDir, "index.123"), "cache-v2-changed");
  await fs.rm(path.join(f.gitDir, "index.t3-refresh.lock"), { force: true });
  await fs.writeFile(path.join(f.gitDir, "index.t3-refresh-999-2.lock"), "lock");
  await prompt(run, "Turn after only T3 cache churn");
  assert.deepEqual(await backups(run), [firstId]);

  // Mutating disposable caches while confirming a restore does not abort the restore.
  git(f.repo, "branch", "before-restore");
  const host = makeHost(async () => {
    await fs.writeFile(path.join(cacheDir, "index.123"), "cache-v3-during-confirm");
    await fs.writeFile(path.join(f.gitDir, "index.t3-refresh.lock"), "lock-during-confirm");
    return "replace";
  });
  assert.match(await prompt(run, `/restore-git ${firstId}`, host), /Restored .git/);
  assert.equal(git(f.repo, "branch", "--list", "before-restore"), "");
});

test("automatic backups wait briefly for active Git locks (including T3 checkpoint and submodule locks) to clear", async (t) => {
  const f = await fixture(t, { gitBackupRetention: 5 });
  const run = await f.makeSession();
  const t3Lock = path.join(f.gitDir, "t3-checkpoint-index-abc123.lock");
  const subDir = path.join(f.gitDir, "modules", "sub");
  const subLock = path.join(subDir, "index.lock");
  const subHookKeep = path.join(subDir, "hooks", "config.lock");
  await fs.mkdir(path.join(subDir, "hooks"), { recursive: true });
  await fs.writeFile(path.join(subDir, "HEAD"), "ref: refs/heads/main\n");
  await fs.writeFile(subHookKeep, "ordinary submodule hook file");

  // 1. T3 checkpoint lock blocks waitForGitLocksToClear independently.
  await fs.writeFile(t3Lock, "t3 checkpoint lock");
  let t3Released = false;
  const t3Release = (async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    await fs.unlink(t3Lock);
    t3Released = true;
  })();
  await waitForGitLocksToClear([["entry", f.gitDir]], new AbortController().signal, { timeoutMs: 2_000, pollMs: 20 });
  assert.equal(t3Released, true, "waitForGitLocksToClear should wait for T3 checkpoint lock");
  await t3Release;

  // 2. Submodule lock blocks waitForGitLocksToClear independently.
  await fs.writeFile(subLock, "submodule lock");
  let subReleased = false;
  const subRelease = (async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    await fs.unlink(subLock);
    subReleased = true;
  })();
  await waitForGitLocksToClear([["entry", f.gitDir]], new AbortController().signal, { timeoutMs: 2_000, pollMs: 20 });
  assert.equal(subReleased, true, "waitForGitLocksToClear should wait for submodule lock");
  await subRelease;

  // 3. End-to-end backup waits for a held lock, excludes T3 scratch indexes (including in submodules), and keeps ordinary submodule files.
  const namedLikeScratchSub = path.join(f.gitDir, "modules", "t3-checkpoint-index-tools");
  await fs.mkdir(namedLikeScratchSub, { recursive: true });
  await fs.writeFile(path.join(namedLikeScratchSub, "HEAD"), "ref: refs/heads/main\n");
  await fs.writeFile(path.join(f.gitDir, "t3-checkpoint-index-xyz"), "transient index");
  await fs.writeFile(path.join(subDir, "t3-checkpoint-index-sub"), "transient submodule index");
  await fs.mkdir(path.join(subDir, "objects", "tmp_objdir-t3-checkpoint-1"), { recursive: true });
  await fs.writeFile(path.join(subDir, "objects", "tmp_objdir-t3-checkpoint-1", "tmp"), "temp");
  await fs.writeFile(t3Lock, "active during save");
  let lockCleared = false;
  const endToEndRelease = (async () => {
    await new Promise((resolve) => setTimeout(resolve, 120));
    await fs.writeFile(path.join(f.gitDir, "refs", "heads", "published-before-release"), `${git(f.repo, "rev-parse", "HEAD")}\n`);
    await fs.unlink(t3Lock);
    lockCleared = true;
  })();
  let lockClearedBeforeModel = false;
  f.atModelRequest(() => { lockClearedBeforeModel = lockCleared; });
  assert.doesNotMatch(await prompt(run, "Backup with active T3 lock and submodule metadata"), /could not be completed/);
  assert.equal(lockClearedBeforeModel, true, "Backup should wait for lock before reaching model");
  await endToEndRelease;
  const [id] = await backups(run);
  assert.ok(id);
  const storage = path.join(f.dataDir, "git-backups");
  const [checkoutDir] = (await fs.readdir(storage)).filter((name) => name !== "checkouts" && name !== "limits");
  await assert.rejects(fs.lstat(path.join(storage, checkoutDir, id, "entry", "t3-checkpoint-index-xyz")), { code: "ENOENT" });
  await assert.rejects(fs.lstat(path.join(storage, checkoutDir, id, "entry", "modules", "sub", "t3-checkpoint-index-sub")), { code: "ENOENT" });
  await assert.rejects(fs.lstat(path.join(storage, checkoutDir, id, "entry", "modules", "sub", "objects", "tmp_objdir-t3-checkpoint-1")), { code: "ENOENT" });
  assert.equal(await fs.readFile(path.join(storage, checkoutDir, id, "entry", "modules", "t3-checkpoint-index-tools", "HEAD"), "utf8"), "ref: refs/heads/main\n");
  assert.equal(await fs.readFile(path.join(storage, checkoutDir, id, "entry", "modules", "sub", "hooks", "config.lock"), "utf8"), "ordinary submodule hook file");
  assert.ok(await fs.readFile(path.join(storage, checkoutDir, id, "entry", "refs", "heads", "published-before-release"), "utf8"));
});

test("extra timed backups run periodically during a turn when enabled and stop when the turn ends", async (t) => {
  const f = await fixture(t, { gitBackupTimed: true, gitBackupIntervalMinutes: 15, gitBackupRetention: 5 });
  const run = await f.makeSession();
  await prompt(run, "Initial turn backup");
  const [firstId] = await backups(run);
  assert.ok(firstId);

  const controller = new AbortController();
  const rt = { context: { configForSession: (s) => s.config } };
  const stop = startTimedGitBackup(rt, run.session, makeHost(), controller.signal, 40);
  try {
    git(f.repo, "branch", "mid-turn-change");
    const deadline = Date.now() + 3_000;
    let list = await backups(run);
    while (list.length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      list = await backups(run);
    }
    assert.equal(list.length, 2);
    assert.notEqual(list[0], firstId);
  } finally {
    await stop();
  }

  // After the turn stops, further Git changes do not trigger timed backups.
  const countAfterStop = (await backups(run)).length;
  git(f.repo, "branch", "idle-after-turn");
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal((await backups(run)).length, countAfterStop);
});

test("extra timed backups abort lock waits promptly when a turn ends", async (t) => {
  const f = await fixture(t, { gitBackupTimed: true, gitBackupRetention: 5 });
  const run = await f.makeSession();
  const project = await findGitBackupProject(run.session.workspace, f.dataDir);
  assert.ok(project);
  const linked = await project.liveLayout(true);
  let releaseLock;
  const lockHeld = new Promise((resolve) => { releaseLock = resolve; });
  let lockAcquired;
  const acquired = new Promise((resolve) => { lockAcquired = resolve; });
  const holder = project.withLock([linked], new AbortController().signal, async () => {
    lockAcquired();
    await lockHeld;
  });
  await acquired;
  try {
    const locksRoot = path.join(f.dataDir, "git-backups", "locks");
    const [lockName] = await fs.readdir(locksRoot);
    const lockDir = path.join(locksRoot, lockName);
    const rt = { context: { configForSession: (s) => s.config } };
    const stop = startTimedGitBackup(rt, run.session, makeHost(), new AbortController().signal, 20);
    const deadline = Date.now() + 3_000;
    let tickets = [];
    while (tickets.length < 2 && Date.now() < deadline) {
      tickets = (await fs.readdir(lockDir)).filter((name) => name.startsWith("ticket-"));
      if (tickets.length < 2) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(tickets.length >= 2, "Timed backup should have entered the lock queue before stopping");
    const started = Date.now();
    await stop();
    assert.ok(Date.now() - started < 1_000, "Stopping timed backup should abort lock wait immediately");
  } finally {
    releaseLock();
    await holder;
  }
});

test("extra timed backups do not run when disabled by default", async (t) => {
  const f = await fixture(t, { gitBackupTimed: false, gitBackupRetention: 5 });
  const run = await f.makeSession();
  await prompt(run, "Initial turn backup");
  const [firstId] = await backups(run);
  const rt = { context: { configForSession: (s) => s.config } };
  const stop = startTimedGitBackup(rt, run.session, makeHost(), new AbortController().signal, 25);
  try {
    git(f.repo, "branch", "should-not-timed-backup");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(await backups(run), [firstId]);
  } finally {
    await stop();
  }
});

test("Git backup completion and per-project size limits retry transient Windows locks", { skip: process.platform !== "win32" }, async (t) => {
  const f = await fixture(t);
  const run = await f.makeSession();
  const project = await findGitBackupProject(run.session.workspace, f.dataDir);
  assert.ok(project);
  const rename = nativeFs.rename;
  const injected = new Set();
  t.mock.method(nativeFs, "rename", async (from, to) => {
    const dest = String(to);
    const key = dest.includes(`${path.sep}limits${path.sep}`) ? "limit" :
      path.basename(String(from)).startsWith(".writing-") ? "backup" : undefined;
    if (key && !injected.has(key)) {
      injected.add(key);
      throw Object.assign(new Error("Simulated Windows lock"), { code: "EBUSY" });
    }
    return rename(from, to);
  });

  await project.withLock([undefined], new AbortController().signal, async () => {
    await project.setProjectLimit(undefined, 1024, 4096);
    const limit = await project.projectLimit(undefined);
    assert.deepEqual(limit, { base: 1024, limit: 4096 });
  });

  await prompt(run, "Capture backup through transient lock");
  assert.equal((await backups(run)).length, 1);
  assert.deepEqual(injected, new Set(["limit", "backup"]));
});

test("Git backup pruning cleans abandoned .writing/.pruning folders before save, skips locked backups without failing the new backup, and handles read-only folders", async (t) => {
  const f = await fixture(t, { gitBackupRetention: 1 });
  const run = await f.makeSession();
  await prompt(run, "First backup");
  const [first] = await backups(run);
  assert.ok(first);

  const commit = git(f.repo, "rev-parse", "HEAD");
  git(f.repo, "branch", "second-branch", commit);
  await prompt(run, "Second backup");
  const [second] = await backups(run);
  assert.ok(second && second !== first);

  // Locate the checkout backup storage directory and seed abandoned .writing-* and .pruning-* folders.
  const project = await findGitBackupProject(run.session.workspace, f.dataDir);
  assert.ok(project);
  const storageRoot = path.join(f.dataDir, "git-backups");
  const checkoutDirName = (await fs.readdir(storageRoot)).find((name) => /^[0-9a-f]{64}$/u.test(name));
  assert.ok(checkoutDirName);
  const checkoutDir = path.join(storageRoot, checkoutDirName);
  const abandonedWrite = path.join(checkoutDir, ".writing-crashed");
  await fs.mkdir(path.join(abandonedWrite, "entry", "objects"), { recursive: true });
  await fs.writeFile(path.join(abandonedWrite, "entry", "objects", "blob"), "partial git history");
  const abandonedPrune = path.join(checkoutDir, ".pruning-interrupted");
  await fs.mkdir(abandonedPrune, { recursive: true });
  await fs.writeFile(path.join(abandonedPrune, "leftover"), "partial delete");

  // Save directly (without calling prune) and verify abandoned folders are cleaned before save creates a new backup.
  git(f.repo, "branch", "pre-save-clean-branch", commit);
  await project.withLock([undefined], new AbortController().signal, async () => {
    await project.save(undefined, new AbortController().signal, { limitBytes: 100 * 1_000_000 });
  });
  await assert.rejects(fs.access(abandonedWrite), { code: "ENOENT" });
  await assert.rejects(fs.access(abandonedPrune), { code: "ENOENT" });

  // Raise retention to 2 and create a third backup so we have two old backups to prune later.
  run.session.config.gitBackupRetention = 2;
  git(f.repo, "branch", "third-branch", commit);
  await prompt(run, "Third backup");
  const afterThird = await backups(run);
  assert.equal(afterThird.length, 2);
  const [third, older] = afterThird;

  // Lower retention back to 1, plant another abandoned folder, make `third` read-only on POSIX (or simulate EACCES on Windows),
  // and lock `older` during prune rename.
  run.session.config.gitBackupRetention = 1;
  const abandoned2 = path.join(checkoutDir, ".writing-crashed-2");
  await fs.mkdir(abandoned2, { recursive: true });
  await fs.writeFile(path.join(abandoned2, "partial"), "leftover");
  if (process.platform !== "win32") {
    await fs.chmod(path.join(checkoutDir, third, "entry"), 0o555);
  }

  const origRename = nativeFs.rename;
  const origRm = nativeFs.rm;
  const origChmod = nativeFs.chmod;
  let chmodCalledOnPruned = false;
  let eaccesInjected = false;
  let thirdStagingPath;
  t.mock.method(nativeFs, "rename", async (from, to) => {
    const src = String(from);
    if (src.endsWith(older)) {
      throw Object.assign(new Error("Simulated persistent lock on older backup"), { code: "EBUSY" });
    }
    if (src.endsWith(third)) {
      thirdStagingPath = String(to);
    }
    return origRename.call(nativeFs, from, to);
  });
  if (process.platform === "win32") {
    t.mock.method(nativeFs, "rm", async (target, options) => {
      if (thirdStagingPath && String(target) === thirdStagingPath && !eaccesInjected) {
        eaccesInjected = true;
        throw Object.assign(new Error("Simulated EACCES on read-only folder"), { code: "EACCES" });
      }
      return origRm.call(nativeFs, target, options);
    });
    t.mock.method(nativeFs, "chmod", async (target, mode) => {
      if (thirdStagingPath && String(target).startsWith(thirdStagingPath)) chmodCalledOnPruned = true;
      return origChmod.call(nativeFs, target, mode);
    });
  }

  git(f.repo, "branch", "fourth-branch", commit);
  const host = makeHost();
  const reply = await prompt(run, "Fourth backup", host);
  // Must NOT report that the new backup failed when only pruning an old locked folder failed.
  assert.doesNotMatch(reply, /Git backup could not be completed/u);
  if (process.platform === "win32") {
    assert.equal(eaccesInjected, true);
    assert.equal(chmodCalledOnPruned, true);
  }
  // The abandoned folder and `third` were cleaned up even though `older` stayed locked.
  await assert.rejects(fs.access(abandoned2), { code: "ENOENT" });
  const remaining = await backups(run);
  assert.ok(remaining.length === 2 && remaining.includes(older) && !remaining.includes(third));
});
