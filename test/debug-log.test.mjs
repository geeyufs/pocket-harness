import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import * as readline from "node:readline";
import { fileURLToPath } from "node:url";

import { CliHost } from "../dist/cliHost.js";
import { makeAcpHost } from "../dist/acp.js";
import { writeSessionsLog } from "../dist/debugLog.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

function runAcp(dataDir, debug) {
  return spawnSync(process.execPath, [cli, "acp"], {
    env: {
      ...process.env,
      POCKET_HARNESS_NO_CONFIG: "1",
      POCKET_HARNESS_DATA_DIR: dataDir,
      POCKET_HARNESS_DEBUG: String(debug),
      POCKET_HARNESS_BASE_URL: "http://127.0.0.1:1/v1",
      POCKET_HARNESS_API_KEY: "test",
      POCKET_HARNESS_MODEL: "test-model",
    },
    input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } })}\n`,
    encoding: "utf8",
    timeout: 10000,
  });
}

test("ACP debug logging appends to the configured directory without corrupting protocol output", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-debug-"));
  try {
    const dataDir = path.join(root, "nested", "data");
    const first = runAcp(dataDir, true);
    assert.equal(first.status, 0, first.stderr);
    assert.ok(first.stdout.trim().split(/\r?\n/u).every((line) => JSON.parse(line)));
    assert.match(first.stderr, /ACP server ready/);
    const logFile = path.join(dataDir, "debug.log");
    const previous = fs.readFileSync(logFile, "utf8");
    assert.match(previous, /^\d{4}-\d\d-\d\dT.*\[pocket-harness\] ACP server ready/mu);
    const second = runAcp(dataDir, true);
    assert.equal(second.status, 0, second.stderr);
    assert.ok(fs.readFileSync(logFile, "utf8").startsWith(previous));

    const disabledDir = path.join(root, "disabled");
    const disabled = runAcp(disabledDir, false);
    assert.equal(disabled.status, 0, disabled.stderr);
    assert.equal(fs.existsSync(path.join(disabledDir, "debug.log")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI debug output is saved and a file error does not interrupt the host", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-debug-"));
  const originalWrite = process.stderr.write;
  let stderr = "";
  process.stderr.write = (chunk) => { stderr += String(chunk); return true; };
  try {
    const host = new CliHost("model", false, { debug: true, dataDir: root });
    host.debug("first note");
    host.debug("second note");
    assert.match(fs.readFileSync(path.join(root, "sessions.log"), "utf8"), /first note[\s\S]*second note/u);
    const disabled = new CliHost("model", false, { debug: false, dataDir: root });
    disabled.debug("should not be saved");
    assert.doesNotMatch(fs.readFileSync(path.join(root, "sessions.log"), "utf8"), /should not be saved/u);
    const invalidDir = path.join(root, "not-a-directory");
    fs.writeFileSync(invalidDir, "file");
    const failing = new CliHost("model", false, { debug: true, dataDir: invalidDir });
    assert.doesNotThrow(() => failing.debug("failure path"));
    assert.match(stderr, /Could not write sessions log/);
  } finally {
    process.stderr.write = originalWrite;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ACP startup and session operation timings cover successful and failed requests", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-perf-"));
  const child = spawn(process.execPath, [cli, "acp"], {
    env: { ...process.env, POCKET_HARNESS_NO_CONFIG: "1", POCKET_HARNESS_DATA_DIR: dir, POCKET_HARNESS_DEBUG: "true", POCKET_HARNESS_SESSIONS_LOG: "true", POCKET_HARNESS_BASE_URL: "http://127.0.0.1:1/v1", POCKET_HARNESS_API_KEY: "test", POCKET_HARNESS_MODEL: "test-model" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stderr.resume();
  const lines = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  lines.on("line", (line) => {
    const message = JSON.parse(line);
    if (pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  });
  let id = 0;
  const request = (method, params) => new Promise((resolve, reject) => {
    const requestId = ++id;
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${method}`)), 10000);
    pending.set(requestId, (message) => { clearTimeout(timer); resolve(message); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params })}\n`);
  });
  try {
    assert.ok((await request("initialize", { protocolVersion: 1, clientCapabilities: {} })).result);
    const created = await request("session/new", { cwd: dir, mcpServers: [] });
    assert.ok(created.result?.sessionId, JSON.stringify(created));
    assert.ok((await request("session/load", { sessionId: created.result.sessionId, cwd: dir, mcpServers: [] })).result);
    assert.ok((await request("session/resume", { sessionId: created.result.sessionId, cwd: dir, mcpServers: [] })).result);
    assert.ok((await request("session/new", { cwd: "relative", mcpServers: [] })).error);
    const log = fs.readFileSync(path.join(dir, "debug.log"), "utf8");
    const sessionsLog = fs.readFileSync(path.join(dir, "sessions.log"), "utf8");
    assert.match(log, /Performance: startup mode=acp registration_ms=\d+ config_ms=\d+ process_uptime_ms=\d+/u);
    assert.match(log, /Performance: ACP server ready process_uptime_ms=\d+/u);
    assert.match(log, /Performance: ACP initialize handler duration_ms=\d+/u);
    assert.match(log, /Performance: ACP session\/new finished status=completed duration_ms=\d+/u);
    assert.match(log, /Performance: ACP session\/new finished status=failed duration_ms=\d+/u);
    assert.match(log, /Performance: ACP MCP connect .*status=completed duration_ms=\d+/u);
    assert.match(log, /Performance: ACP model catalog .*status=completed duration_ms=\d+/u);
    assert.match(sessionsLog, /Performance: instruction discovery finished directories=\d+ files=\d+ subfolders=\d+ duration_ms=\d+/u);
    assert.match(sessionsLog, /Performance: session setup finished .*duration_ms=\d+/u);
    assert.match(log, /Performance: model catalog fetch finished source=fallback .*duration_ms=\d+/u);
    assert.match(log, /Performance: ACP model catalog result .*source=fallback/u);
    assert.match(log, /Performance: ACP session\/load .*status=completed duration_ms=\d+/u);
    assert.match(log, /Performance: ACP session\/resume .*status=completed duration_ms=\d+/u);
  } finally {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.stdin.end();
    await exited;
    lines.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ACP notification timing records local write latency and failures", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-acp-notify-"));
  let fail = false;
  const client = {
    async notify() { await new Promise((resolve) => setTimeout(resolve, 25)); if (fail) throw new Error("write failed"); },
    async request() { await new Promise((resolve) => setTimeout(resolve, 25)); return { outcome: { outcome: "selected", optionId: "allow-once" } }; },
  };
  try {
    const host = makeAcpHost(client, "session", { debug: true, dataDir: dir }, {});
    await host.emit({ type: "message_delta", messageId: "m", text: "private" });
    fail = true;
    await assert.rejects(host.emit({ type: "message_delta", messageId: "m", text: "private" }), /write failed/u);
    assert.equal(await host.requestPermission({ toolCallId: "call", name: "shell", title: "private", kind: "execute", rawInput: {} }, new AbortController().signal), "allow");
    host.reportCommunicationTiming();
    const log = fs.readFileSync(path.join(dir, "debug.log"), "utf8");
    const match = /ACP notification writes session=session count=2 failures=1 total_ms=(\d+) max_ms=(\d+)/u.exec(log);
    assert.ok(match);
    assert.ok(Number(match[1]) >= 40 && Number(match[2]) >= 20);
    const permission = /ACP permission request session=session finished status=completed duration_ms=(\d+)/u.exec(log);
    assert.ok(permission && Number(permission[1]) >= 20);
    assert.doesNotMatch(log, /private/u);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("log files rotate into a single .1 backup at maxBytes and recover if the directory is recreated", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-log-rotate-"));
  const logPath = path.join(dir, "sessions.log");
  const backupPath = `${logPath}.1`;
  try {
    // Write several lines with a small 220-byte rotation cap so rotation triggers twice.
    writeSessionsLog(dir, "first-" + "a".repeat(80), "session", 220);
    writeSessionsLog(dir, "second-" + "b".repeat(80), "session", 220);
    writeSessionsLog(dir, "third-" + "c".repeat(80), "session", 220);
    assert.ok(fs.existsSync(logPath), "active log file should exist");
    assert.ok(fs.existsSync(backupPath), "rotated .1 backup should exist");
    const active = fs.readFileSync(logPath, "utf8");
    const backup = fs.readFileSync(backupPath, "utf8");
    assert.match(active, /third-/u);
    assert.doesNotMatch(active, /first-/u);
    assert.match(backup, /first-|second-/u);
    assert.ok(Buffer.byteLength(active, "utf8") <= 220);

    // External writes from another process are observed immediately on the next write.
    fs.appendFileSync(logPath, "external-" + "x".repeat(180) + "\n", "utf8");
    writeSessionsLog(dir, "after-external", "session", 220);
    assert.match(fs.readFileSync(logPath, "utf8"), /after-external/u);
    assert.match(fs.readFileSync(backupPath, "utf8"), /external-/u);

    // An active rotate lock prevents a second process from double-rotating and clobbering .1.
    const lockPath = `${logPath}.rotate.lock`;
    const backupBefore = fs.readFileSync(backupPath, "utf8");
    fs.writeFileSync(lockPath, "", "utf8");
    fs.appendFileSync(logPath, "locked-" + "y".repeat(200) + "\n", "utf8");
    writeSessionsLog(dir, "while-locked", "session", 220);
    assert.equal(fs.readFileSync(backupPath, "utf8"), backupBefore);
    assert.match(fs.readFileSync(logPath, "utf8"), /while-locked/u);
    fs.rmSync(lockPath, { force: true });

    // Deleting the dataDir mid-run recovers transparently on the next write.
    fs.rmSync(dir, { recursive: true, force: true });
    writeSessionsLog(dir, "after-delete", "session", 220);
    assert.match(fs.readFileSync(logPath, "utf8"), /after-delete/u);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("log rotation retries brief locks and backs off on persistent locks instead of hammering every write", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-log-retry-"));
  const logPath = path.join(dir, "sessions.log");
  const backupPath = `${logPath}.1`;
  const origRenameSync = fs.renameSync;
  try {
    // 1. Brief transient EBUSY during rotation succeeds on retry.
    writeSessionsLog(dir, "seed-" + "a".repeat(160), "session", 200);
    let transientFailures = 0;
    t.mock.method(fs, "renameSync", (from, to) => {
      if (String(from) === logPath && transientFailures < 2) {
        transientFailures += 1;
        throw Object.assign(new Error("EBUSY: brief viewer lock"), { code: "EBUSY" });
      }
      return origRenameSync.call(fs, from, to);
    });
    writeSessionsLog(dir, "trigger-rotate-" + "b".repeat(80), "session", 200);
    assert.equal(transientFailures, 2);
    assert.ok(fs.existsSync(backupPath), "rotation should succeed after transient lock clears");
    assert.match(fs.readFileSync(backupPath, "utf8"), /seed-/u);
    assert.match(fs.readFileSync(logPath, "utf8"), /trigger-rotate-/u);

    // 2. Persistent EBUSY triggers backoff so subsequent log lines do not retry rotation on every write.
    t.mock.restoreAll();
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "pocket-log-backoff-"));
    const logPath2 = path.join(dir2, "sessions.log");
    try {
      writeSessionsLog(dir2, "seed-" + "c".repeat(160), "session", 200);
      let renameAttempts = 0;
      t.mock.method(fs, "renameSync", (from, to) => {
        if (String(from) === logPath2) {
          renameAttempts += 1;
          throw Object.assign(new Error("EBUSY: persistent viewer lock"), { code: "EBUSY" });
        }
        return origRenameSync.call(fs, from, to);
      });
      writeSessionsLog(dir2, "line-1-" + "d".repeat(80), "session", 200);
      const attemptsAfterFirst = renameAttempts;
      assert.equal(attemptsAfterFirst, 4, "expected 1 initial attempt + 3 brief retries");
      for (let i = 2; i <= 5; i++) {
        writeSessionsLog(dir2, `line-${i}-` + "e".repeat(80), "session", 200);
      }
      assert.equal(renameAttempts, attemptsAfterFirst, "subsequent writes during backoff must not keep hammering renameSync");
      const contents = fs.readFileSync(logPath2, "utf8");
      for (let i = 1; i <= 5; i++) {
        assert.match(contents, new RegExp(`line-${i}-`, "u"));
      }
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
