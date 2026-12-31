import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import { HarnessCore } from "../dist/agent.js";
import { ModelCatalog } from "../dist/catalog.js";
import { loadConfig } from "../dist/config.js";
import {
  resolveKeepRecentTokens,
  resolveSummaryMaxTokens,
  resolveSummarySkillBudgets,
} from "../dist/context.js";
import { registerRunningAgent } from "../dist/runningAgents.js";
import { SessionStore } from "../dist/sessionStore.js";
import { startConfigUiServer } from "../dist/configUi.js";
import { CONFIG_UI_SCRIPT_ACTIONS } from "../dist/configUiPage/scriptActions.js";
import { CONFIG_UI_SCRIPT_ADVANCED_SETUP } from "../dist/configUiPage/scriptAdvancedSetup.js";
import { CONFIG_UI_SCRIPT_SIMPLE_SETUP } from "../dist/configUiPage/scriptSimpleSetup.js";
import { CONFIG_UI_SCRIPT_SCHEMA } from "../dist/configUiPage/scriptSchema.js";
import { CONFIG_UI_SCRIPT_MODEL_SETTINGS } from "../dist/configUiPage/scriptModelSettings.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "dist", "cli.js");

function makeTempDirs() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ph-config-ui-"));
  const projectDir = path.join(base, "project");
  const userDir = path.join(base, "user");
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(userDir, { recursive: true });
  return {
    base,
    projectDir,
    userDir,
    cleanup() {
      fs.rmSync(base, { recursive: true, force: true });
    },
  };
}

async function apiFetch(server, pathname, options = {}) {
  const headers = {
    "Content-Type": "application/json",
    "X-Pocket-Harness-Token": server.token,
    ...(options.headers ?? {}),
  };
  const res = await fetch(`${server.url.replace(/\/$/, "")}${pathname}`, {
    ...options,
    headers,
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

test("config UI serves HTML and enforces session token and Host header", async () => {
  const dirs = makeTempDirs();
  const server = await startConfigUiServer({
    projectDir: dirs.projectDir,
    userDir: dirs.userDir,
    env: {},
  });

  try {
    const htmlRes = await fetch(server.url);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes("Pocket Harness Settings"));
    assert.match(html, /data-tab="harness">Harness Settings<\/button>\s*<button[^>]+data-tab="security">Security &amp; Sandbox<\/button>/u);
    assert.ok(html.includes(server.token));
    const scriptMatch = /<script>([\s\S]*?)<\/script>/u.exec(html);
    assert.ok(scriptMatch, "Expected inline script block in HTML");
    assert.doesNotThrow(() => new Function(scriptMatch[1]));

    // Missing token -> 403
    const noToken = await fetch(`${server.url}api/config`);
    assert.equal(noToken.status, 403);

    // Wrong token -> 403
    const badToken = await fetch(`${server.url}api/config`, {
      headers: { "X-Pocket-Harness-Token": "wrong-token" },
    });
    assert.equal(badToken.status, 403);

    // Spoofed Host header -> 403
    const spoofedStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: server.port,
          path: "/api/config",
          method: "GET",
          headers: {
            Host: "evil.example:80",
            "X-Pocket-Harness-Token": server.token,
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(spoofedStatus, 403);
  } finally {
    await server.close();
    dirs.cleanup();
  }
});

test("config UI saves settings, preserves unknown keys, and validates hostile inputs", async () => {
  const dirs = makeTempDirs();
  const personalPath = path.join(dirs.userDir, "config.json");
  fs.writeFileSync(personalPath, JSON.stringify({ customNote: "keep-me", model: "old-model" }, null, 2));

  const server = await startConfigUiServer({
    projectDir: dirs.projectDir,
    userDir: dirs.userDir,
    env: {},
  });

  try {
    // Reject bad URL protocol
    const badUrl = await apiFetch(server, "/api/config", {
      method: "POST",
      body: JSON.stringify({
        scope: "personal",
        values: { baseUrl: "javascript:alert(1)" },
      }),
    });
    assert.equal(badUrl.status, 400);

    // Reject out-of-range numbers and malformed JSON
    const badNums = await apiFetch(server, "/api/config", {
      method: "POST",
      body: JSON.stringify({
        scope: "personal",
        values: {
          requestRetries: 99,
          temperature: 5,
          compactBuffer: "150%",
          extraHeaders: "{not json",
        },
      }),
    });
    assert.equal(badNums.status, 400);
    for (const values of [{ automaticSessionTitles: "sometimes" }, { titleModel: ["fast", 1] }, { titleEffort: "ultra" }]) {
      const invalid = await apiFetch(server, "/api/config", {
        method: "POST", body: JSON.stringify({ scope: "personal", values }),
      });
      assert.equal(invalid.status, 400);
    }
    for (const values of [
      { gitBackups: "sometimes" },
      { gitBackupTimed: "sometimes" },
      { gitBackupIntervalMinutes: 0 },
      { gitBackupIntervalMinutes: 1.5 },
      { gitBackupMaxMb: 0 },
      { gitBackupMaxMb: 1e20 },
      { gitBackupRetention: 1.5 },
    ]) {
      const invalid = await apiFetch(server, "/api/config", {
        method: "POST", body: JSON.stringify({ scope: "personal", values }),
      });
      assert.equal(invalid.status, 400);
      assert.match(invalid.body.error, new RegExp(Object.keys(values)[0], "u"));
    }

    // Reject non-string value in extraHeaders
    const badHeaders = await apiFetch(server, "/api/config", {
      method: "POST",
      body: JSON.stringify({
        scope: "personal",
        values: { extraHeaders: { "X-Num": 123 } },
      }),
    });
    assert.equal(badHeaders.status, 400);

    // Reject invalid scope
    const badScope = await apiFetch(server, "/api/config", {
      method: "POST",
      body: JSON.stringify({ scope: "global", values: {} }),
    });
    assert.equal(badScope.status, 400);

    // Reject oversized body (>2MB)
    const huge = await apiFetch(server, "/api/config", {
      method: "POST",
      body: JSON.stringify({ scope: "personal", values: { user: "a".repeat(2.5 * 1024 * 1024) } }),
    });
    assert.equal(huge.status, 400);

    // Valid save
    const saved = await apiFetch(server, "/api/config", {
      method: "POST",
      body: JSON.stringify({
        scope: "personal",
        values: {
          baseUrl: "https://api.example.com/v1",
          apiKey: "sk-test-123",
          model: "gpt-test",
          apiStyle: "responses",
          reasoningEffort: "high",
          compactBuffer: "20%",
          keepRecentTokens: "10%",
          summaryMaxTokens: "3%",
          summarySkillsTotalTokens: "12%",
          summarySkillMaxTokens: "5%",
          maxSteps: 45,
          requestRetries: "5",
          compactionModel: "fast-a, fast-b",
          automaticSessionTitles: false,
          titleModel: "@quick, fast-b",
          titleEffort: "low",
          modelRoles: { quick: ["fast-a"] },
          extraHeaders: '{"X-App": "pocket"}',
          debug: true,
          gitBackups: false,
          gitBackupTimed: true,
          gitBackupIntervalMinutes: "30",
          gitBackupMaxMb: "750",
          gitBackupRetention: "3",
        },
      }),
    });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.issues, []);

    const onDisk = JSON.parse(fs.readFileSync(personalPath, "utf8"));
    assert.equal(onDisk.customNote, "keep-me");
    assert.deepEqual(
      [onDisk.gitBackups, onDisk.gitBackupTimed, onDisk.gitBackupIntervalMinutes, onDisk.gitBackupMaxMb, onDisk.gitBackupRetention],
      [false, true, 30, 750, 3],
    );
    assert.equal(onDisk.baseUrl, "https://api.example.com/v1");
    assert.equal(onDisk.apiKey, "sk-test-123");
    assert.equal(onDisk.model, "gpt-test");
    assert.equal(onDisk.apiStyle, "responses");
    assert.equal(onDisk.compactBuffer, "20%");
    assert.equal(onDisk.keepRecentTokens, "10%");
    assert.equal(onDisk.summaryMaxTokens, "3%");
    assert.equal(onDisk.summarySkillsTotalTokens, "12%");
    assert.equal(onDisk.summarySkillMaxTokens, "5%");
    assert.equal(resolveKeepRecentTokens(200000, onDisk.keepRecentTokens), 20000);
    assert.equal(resolveSummaryMaxTokens(200000, onDisk.summaryMaxTokens), 6000);
    assert.equal(resolveSummaryMaxTokens(200000, "10%"), 20000);
    assert.deepEqual(
      resolveSummarySkillBudgets(200000, onDisk.summarySkillsTotalTokens, onDisk.summarySkillMaxTokens),
      { perSkillChars: 40000, totalChars: 96000 },
    );
    assert.equal(onDisk.maxSteps, 45);
    assert.equal(onDisk.requestRetries, 5);
    assert.deepEqual(onDisk.compactionModel, ["fast-a", "fast-b"]);
    assert.equal(onDisk.automaticSessionTitles, false);
    assert.deepEqual(onDisk.titleModel, ["@quick", "fast-b"]);
    assert.equal(onDisk.titleEffort, "low");
    assert.deepEqual(onDisk.modelRoles, { quick: ["fast-a"] });
    assert.deepEqual(onDisk.extraHeaders, { "X-App": "pocket" });
    assert.equal(onDisk.debug, true);
  } finally {
    await server.close();
    dirs.cleanup();
  }
});

test("Model Settings places searchable title controls below the per-model card", () => {
  function element() {
    return {
      children: [], style: {},
      set innerHTML(value) { this.html = value; this.children = []; },
      appendChild(child) { this.children.push(child); },
      append(...children) { this.children.push(...children); },
      setAttribute() {},
      addEventListener() {},
    };
  }
  const document = { getElementById: element, createDocumentFragment: element, createElement: element };
  const result = runInNewContext(`${CONFIG_UI_SCRIPT_SCHEMA}${CONFIG_UI_SCRIPT_MODEL_SETTINGS}
    function renderField(field) { return field; }
    function updateRunningAgentsUi() {}
    function escapeHtml(value) { return value; }
    const cards = renderModelSettings().children;
    const [automatic, row, roles] = cards[2].children[1].children;
    searchQuery = "title effort";
    renderSections();
    const matches = sectionsContainer.children.flatMap((card) => card.children[1].children.map((field) => field.key));
    JSON.stringify({
      precedingCard: cards[1].children[0].html,
      title: cards[2].children[0].children[0].textContent,
      automatic: [automatic.key, automatic.defaultVal],
      row: row.children.map((field) => field.key),
      defaultEffort: row.children[1].defaultVal,
      roles: roles.key,
      matches,
    });`, { document });
  assert.deepEqual(JSON.parse(result), {
    precedingCard: "<div><h2>Model Settings</h2><p>Edit limits, reasoning efforts, and capabilities for individual models without changing the whole harness.</p></div>",
    title: "Session Titles & Model Roles",
    automatic: ["automaticSessionTitles", true],
    row: ["titleModel", "titleEffort"],
    defaultEffort: "low",
    roles: "modelRoles",
    matches: ["titleEffort"],
  });
});

test("config UI reports environment overrides and ignores .env files", async () => {
  const dirs = makeTempDirs();
  fs.writeFileSync(
    path.join(dirs.projectDir, ".env"),
    "POCKET_HARNESS_MODEL=ignored-dotenv-model\n",
    "utf8",
  );

  const server = await startConfigUiServer({
    projectDir: dirs.projectDir,
    userDir: dirs.userDir,
    env: { POCKET_HARNESS_API_KEY: "from-shell-env" },
  });

  try {
    const initial = await apiFetch(server, "/api/config");
    assert.equal(initial.status, 200);
    assert.equal(initial.body.sources.apiKey.source, "env");
    assert.equal(initial.body.sources.model.source, "default");
    assert.equal(initial.body.effective.model, undefined);

    const legacyClear = await apiFetch(server, "/api/clear-dotenv-override", {
      method: "POST",
      body: JSON.stringify({ scope: "project", key: "model" }),
    });
    assert.equal(legacyClear.status, 404);
  } finally {
    await server.close();
    dirs.cleanup();
  }
});

test("config UI tests provider connection and handles shutdown cleanly", async () => {
  const dirs = makeTempDirs();

  // Fake provider /models server
  let providerMode = "ok";
  const providerServer = http.createServer((req, res) => {
    if (providerMode === "error") {
      res.writeHead(401, { "Content-Type": "text/plain" });
      res.end("Unauthorized");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        data: [
          { id: "alpha-1", context_length: 128000 },
          { id: "beta-2", context_length: 64000 },
        ],
      }),
    );
  });
  await new Promise((resolve) => providerServer.listen(0, "127.0.0.1", resolve));
  const providerPort = providerServer.address().port;

  const server = await startConfigUiServer({
    projectDir: dirs.projectDir,
    userDir: dirs.userDir,
    env: {},
  });

  try {
    const legacyShape = await apiFetch(server, "/api/test-connection", {
      method: "POST",
      body: JSON.stringify({
        config: {
          baseUrl: `http://127.0.0.1:${providerPort}/v1`,
          apiKey: "test-key",
        },
      }),
    });
    assert.equal(legacyShape.status, 400);

    const okRes = await apiFetch(server, "/api/test-connection", {
      method: "POST",
      body: JSON.stringify({
        scope: "personal",
        draft: {
          baseUrl: `http://127.0.0.1:${providerPort}/v1`,
          apiKey: "test-key",
          apiStyle: "chat",
        },
      }),
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.body.ok, true);
    assert.deepEqual(
      okRes.body.models.map((m) => m.id),
      ["alpha-1", "beta-2"],
    );

    providerMode = "error";
    const errRes = await apiFetch(server, "/api/test-connection", {
      method: "POST",
      body: JSON.stringify({
        scope: "personal",
        draft: {
          baseUrl: `http://127.0.0.1:${providerPort}/v1`,
          apiKey: "bad-key",
          apiStyle: "chat",
        },
      }),
    });
    assert.equal(errRes.status, 502);
    assert.ok(typeof errRes.body.error === "string" && errRes.body.error.includes("401"));

    // Shutdown endpoint closes server cleanly
    const shut = await apiFetch(server, "/api/shutdown", { method: "POST", body: "{}" });
    assert.equal(shut.status, 200);
    await server.waitUntilClosed();
  } finally {
    await new Promise((resolve) => providerServer.close(resolve));
    await server.close();
    dirs.cleanup();
  }
});

test("CLI config --no-open starts helper and rejects invalid --port", async () => {
  // Invalid port fails fast
  const badPort = await new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, "config", "--no-open", "--port", "99999"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("close", (code) => resolve({ code, stderr }));
  });
  assert.notEqual(badPort.code, 0);
  assert.ok(badPort.stderr.includes("--port"));

  // Valid launch prints local URL and responds to GET /
  const child = spawn(process.execPath, [CLI, "config", "--no-open"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const url = await new Promise((resolve, reject) => {
      let stdout = "";
      const timer = setTimeout(() => reject(new Error("Timed out waiting for config UI URL")), 8000);
      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString();
        const match = /(http:\/\/127\.0\.0\.1:\d+\/)/.exec(stdout);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Exited early with code ${code}: ${stdout}`));
      });
    });

    const res = await fetch(url);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes("Pocket Harness Settings"));
  } finally {
    child.kill();
    await new Promise((resolve) => child.on("close", resolve));
  }
});

test("config UI refuses to overwrite malformed config.json", async () => {
  const dirs = makeTempDirs();
  const personalPath = path.join(dirs.userDir, "config.json");
  const brokenContent = "{ not valid json";
  fs.writeFileSync(personalPath, brokenContent, "utf8");

  const server = await startConfigUiServer({
    projectDir: dirs.projectDir,
    userDir: dirs.userDir,
    env: {},
  });

  try {
    const res = await apiFetch(server, "/api/config", {
      method: "POST",
      body: JSON.stringify({
        scope: "personal",
        values: { model: "new-model" },
      }),
    });
    assert.equal(res.status, 409);
    assert.equal(fs.readFileSync(personalPath, "utf8"), brokenContent);
  } finally {
    await server.close();
    dirs.cleanup();
  }
});

test("config UI preserves meaningful empty lists and objects on save", async () => {
  const dirs = makeTempDirs();
  const projectPath = path.join(dirs.projectDir, "config.json");
  const server = await startConfigUiServer({
    projectDir: dirs.projectDir,
    userDir: dirs.userDir,
    env: {},
  });

  try {
    const saved = await apiFetch(server, "/api/config", {
      method: "POST",
      body: JSON.stringify({
        scope: "project",
        values: {
          sessionIdHeaders: "",
          trustedExtensionDirs: [],
          extraHeaders: {},
          extraBody: "{}",
          compactionModels: {},
          modelRoles: {},
        },
      }),
    });
    assert.equal(saved.status, 200);
    const onDisk = JSON.parse(fs.readFileSync(projectPath, "utf8"));
    assert.deepEqual(onDisk.sessionIdHeaders, []);
    assert.deepEqual(onDisk.trustedExtensionDirs, []);
    assert.deepEqual(onDisk.extraHeaders, {});
    assert.deepEqual(onDisk.extraBody, {});
    assert.deepEqual(onDisk.compactionModels, {});
    assert.deepEqual(onDisk.modelRoles, {});
  } finally {
    await server.close();
    dirs.cleanup();
  }
});

test("config UI normalizes env values, ignores JSON-only env vars, and matches empty env precedence", async () => {
  const dirs = makeTempDirs();
  fs.writeFileSync(
    path.join(dirs.userDir, "config.json"),
    JSON.stringify({ model: "from-json", apiStyle: "responses" }),
    "utf8",
  );

  const server = await startConfigUiServer({
    projectDir: dirs.projectDir,
    userDir: dirs.userDir,
    env: {
      POCKET_HARNESS_MODEL: "",
      POCKET_HARNESS_AUTO_COMPACT: "false",
      POCKET_HARNESS_MODEL_ROLES: '{"env":["nope"]}',
      POCKET_HARNESS_COMPACTION_MODELS: '{"a":["b"]}',
    },
  });

  try {
    const state = await apiFetch(server, "/api/config");
    assert.equal(state.status, 200);
    // Empty process env falls through to JSON
    assert.equal(state.body.effective.model, "from-json");
    assert.equal(state.body.sources.model.source, "personal-json");
    // Boolean from env is normalized to a real boolean
    assert.strictEqual(state.body.effective.autoCompact, false);
    // JSON-only keys ignore env
    assert.equal(state.body.sources.modelRoles.source, "default");
    assert.equal(state.body.effective.modelRoles, undefined);
    assert.equal(state.body.sources.compactionModels.source, "default");
  } finally {
    await server.close();
    dirs.cleanup();
  }
});

test("config UI connection test respects higher-priority overrides over lower-scope draft", async () => {
  const dirs = makeTempDirs();
  const hits = [];
  const effectiveProvider = http.createServer((req, res) => {
    hits.push({ url: req.url, auth: req.headers.authorization });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "effective-model" }] }));
  });
  await new Promise((resolve) => effectiveProvider.listen(0, "127.0.0.1", resolve));
  const effectivePort = effectiveProvider.address().port;

  const wrongHits = [];
  const wrongProvider = http.createServer((req, res) => {
    wrongHits.push({ url: req.url, auth: req.headers.authorization });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "wrong-model" }] }));
  });
  await new Promise((resolve) => wrongProvider.listen(0, "127.0.0.1", resolve));
  const wrongPort = wrongProvider.address().port;

  fs.writeFileSync(
    path.join(dirs.projectDir, "config.json"),
    JSON.stringify({
      baseUrl: `http://127.0.0.1:${effectivePort}/v1`,
      apiKey: "project-key",
    }),
    "utf8",
  );

  const server = await startConfigUiServer({
    projectDir: dirs.projectDir,
    userDir: dirs.userDir,
    env: {},
  });

  try {
    const res = await apiFetch(server, "/api/test-connection", {
      method: "POST",
      body: JSON.stringify({
        scope: "personal",
        draft: {
          baseUrl: `http://127.0.0.1:${wrongPort}/v1`,
          apiKey: "personal-draft-key",
        },
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(wrongHits.length, 0);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].auth, "Bearer project-key");
    assert.deepEqual(
      res.body.models.map((m) => m.id),
      ["effective-model"],
    );
  } finally {
    await new Promise((resolve) => effectiveProvider.close(resolve));
    await new Promise((resolve) => wrongProvider.close(resolve));
    await server.close();
    dirs.cleanup();
  }
});

test("config UI loads and filters models.dev provider catalog and falls back gracefully offline", async () => {
  const dirs = makeTempDirs();
  let catalogMode = "ok";
  const catalogServer = http.createServer((req, res) => {
    if (catalogMode === "error") {
      res.writeHead(503, { "Content-Type": "text/plain" });
      res.end("Service Unavailable");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        openai: {
          id: "openai",
          name: "OpenAI",
          npm: "@ai-sdk/openai",
          env: ["OPENAI_API_KEY"],
          doc: "https://platform.openai.com/docs/models",
          models: {
            "gpt-5": { id: "gpt-5", name: "GPT-5", reasoning: true, limit: { context: 400000 } },
          },
        },
        anthropic: {
          id: "anthropic",
          name: "Anthropic",
          npm: "@ai-sdk/anthropic",
          api: "https://api.anthropic.com/v1",
          models: {
            "claude-4": { id: "claude-4", name: "Claude 4" },
          },
        },
        "custom-cloud": {
          id: "custom-cloud",
          name: "Acme AI",
          npm: "@ai-sdk/openai-compatible",
          api: "https://api.acme.example/v1",
          models: {
            "acme-fast": { id: "acme-fast", name: "Acme Fast", limit: { context: 128000 } },
          },
        },
      }),
    );
  });
  await new Promise((resolve) => catalogServer.listen(0, "127.0.0.1", resolve));
  const catalogPort = catalogServer.address().port;

  const server = await startConfigUiServer({
    projectDir: dirs.projectDir,
    userDir: dirs.userDir,
    env: {},
    providerCatalogUrl: `http://127.0.0.1:${catalogPort}/api.json`,
  });

  try {
    const res = await apiFetch(server, "/api/providers");
    assert.equal(res.status, 200);
    assert.equal(res.body.source, "models.dev");
    const ids = res.body.providers.map((p) => p.id);
    // OpenAI included with built-in baseUrl fallback and responses style
    assert.ok(ids.includes("openai"));
    const openai = res.body.providers.find((p) => p.id === "openai");
    assert.equal(openai.baseUrl, "https://api.openai.com/v1");
    assert.equal(openai.apiStyle, "responses");
    assert.equal(openai.models[0].id, "gpt-5");
    assert.equal(openai.models[0].contextLength, 400000);
    // Compatible provider included
    assert.ok(ids.includes("custom-cloud"));
    // Incompatible native-only provider excluded
    assert.ok(!ids.includes("anthropic"));
    // Built-in local providers always available
    assert.ok(ids.includes("ollama-local"));
    assert.ok(ids.includes("lmstudio-local"));

    // Offline fallback on refresh=1 when catalog fails
    catalogMode = "error";
    const fallbackRes = await apiFetch(server, "/api/providers?refresh=1");
    assert.equal(fallbackRes.status, 200);
    assert.equal(fallbackRes.body.source, "fallback");
    assert.ok(fallbackRes.body.providers.some((p) => p.id === "openai"));
  } finally {
    await new Promise((resolve) => catalogServer.close(resolve));
    await server.close();
    dirs.cleanup();
  }
});

test("config UI imports endpoint-scoped models.dev compatibility when a v2 shard is available", async (t) => {
  const dirs = makeTempDirs();
  const baseUrl = "https://api.deepseek.com";
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input, options) => {
    const url = String(input);
    if (url === "https://models.dev/api.json") {
      return Promise.resolve(Response.json({ deepseek: {
        id: "deepseek", name: "DeepSeek", api: baseUrl, models: {
          demo: { reasoning: true, reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["high"] }] },
          unmatched: { reasoning: true, reasoning_options: [{ type: "toggle" }, { type: "budget_tokens" }] },
        },
      }, openrouter: {
        id: "openrouter", name: "OpenRouter", api: "https://openrouter.ai/api/v1",
        models: { "qwen/qwen3-14b": { reasoning: true, reasoning_options: [{ type: "toggle" }] } },
      } }));
    }
    if (url.endsWith("/providers/deepseek.json")) {
      const endpoint = (base_url) => ({
        "chat-completions": { base_url, compatibility: { reasoning_field: "reasoning_content", max_tokens_field: "max_tokens" } },
      });
      return Promise.resolve(Response.json({ models: {
        demo: { api: endpoint(baseUrl) },
        unmatched: { api: endpoint("https://different.example") },
      } }));
    }
    if (url.startsWith("https://models.dev/experimental/")) return Promise.reject(new Error("shard unavailable"));
    return originalFetch(input, options);
  });
  const server = await startConfigUiServer({ projectDir: dirs.projectDir, userDir: dirs.userDir, env: {} });
  try {
    const result = await apiFetch(server, "/api/providers");
    assert.equal(result.body.source, "models.dev");
    const models = result.body.providers.find((provider) => provider.id === "deepseek").models;
    assert.deepEqual(models[0].supportedEfforts, ["off", "high"]);
    assert.deepEqual(models[0].chatCompatibility, {
      baseUrl, reasoningField: "reasoning_content", maxTokensField: "max_tokens",
    });
    assert.equal(models[1].chatCompatibility, undefined);
    assert.deepEqual(models[1].supportedEfforts, ["off", "low", "high", "max"]);
    const router = result.body.providers.find((provider) => provider.id === "openrouter");
    assert.deepEqual(router.models[0].supportedEfforts, ["off"]);
  } finally {
    await server.close();
    dirs.cleanup();
  }
});

test("config UI enriches live provider models with models.dev details without overwriting provider values", async () => {
  const dirs = makeTempDirs();
  let providerBaseUrl;
  const catalogServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        openai: {
          id: "openai",
          name: "OpenAI",
          npm: "@ai-sdk/openai",
          models: {
            "gpt-5": {
              id: "gpt-5",
              name: "GPT-5 Flagship",
              reasoning: true,
              reasoning_options: [{ type: "effort", values: ["none", "low", "medium", "high", "xhigh"] }],
              attachment: true,
              tool_call: true,
              structured_output: true,
              temperature: false,
              modalities: { input: ["text", "image", "pdf"], output: ["text"] },
              limit: { context: 400000, input: 350000, output: 128000 },
              cost: { input: 5, output: 30, cache_read: 0.5 },
            },
            "other/flash": { name: "Other Flash", limit: { output: 65536 } },
          },
        },
        deepseek: {
          id: "deepseek",
          name: "DeepSeek",
          npm: "@ai-sdk/openai-compatible",
          api: "https://api.deepseek.com/v1",
          models: {
            "deepseek-r1": {
              id: "deepseek-r1",
              name: "DeepSeek R1",
              reasoning: true,
              limit: { context: 128000, output: 32768 },
            },
          },
        },
        selected: {
          name: "Selected provider",
          api: providerBaseUrl,
          models: {
            "vendor/flash": { name: "Selected Flash", limit: { output: 384000 } },
          },
        },
      }),
    );
  });
  await new Promise((resolve) => catalogServer.listen(0, "127.0.0.1", resolve));
  const catalogPort = catalogServer.address().port;

  const providerServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        data: [
          { id: "gpt-5" },
          { id: "vendor/deepseek-r1", context_length: 65536 },
          { id: "flash" },
        ],
      }),
    );
  });
  await new Promise((resolve) => providerServer.listen(0, "127.0.0.1", resolve));
  providerBaseUrl = `http://127.0.0.1:${providerServer.address().port}/v1`;

  const server = await startConfigUiServer({
    projectDir: dirs.projectDir,
    userDir: dirs.userDir,
    env: {},
    providerCatalogUrl: `http://127.0.0.1:${catalogPort}/api.json`,
  });

  try {
    const res = await apiFetch(server, "/api/test-connection", {
      method: "POST",
      body: JSON.stringify({
        scope: "personal",
        draft: {
          baseUrl: providerBaseUrl,
          apiKey: "test-key",
        },
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.enrichedCount, 3);

    const gpt5 = res.body.models.find((m) => m.id === "gpt-5");
    assert.equal(gpt5.name, "GPT-5 Flagship");
    assert.equal(gpt5.contextLength, 400000);
    assert.equal(gpt5.inputLimit, 350000);
    assert.equal(gpt5.maxOutputTokens, 128000);
    assert.equal(gpt5.reasoning, true);
    assert.deepEqual(gpt5.supportedEfforts, ["off", "low", "medium", "high", "xhigh"]);
    assert.equal(gpt5.attachment, true);
    assert.equal(gpt5.toolCall, true);
    assert.equal(gpt5.structuredOutput, true);
    assert.equal(gpt5.temperature, false);
    assert.deepEqual(gpt5.inputModalities, ["text", "image", "pdf"]);
    assert.equal(gpt5.supportsImages, true);
    assert.deepEqual(gpt5.cost, { input: 5, output: 30, cacheRead: 0.5 });
    assert.equal(gpt5.enrichedFromModelsDev, true);

    const r1 = res.body.models.find((m) => m.id === "vendor/deepseek-r1");
    assert.equal(r1.name, "DeepSeek R1");
    // Preserves provider-reported context length instead of overwriting it
    assert.equal(r1.contextLength, 65536);
    assert.equal(r1.maxOutputTokens, 32768);
    assert.equal(r1.reasoning, true);

    const flash = res.body.models.find((m) => m.id === "flash");
    assert.equal(flash.name, "Selected Flash");
    assert.equal(flash.maxOutputTokens, 384000);
  } finally {
    await new Promise((resolve) => catalogServer.close(resolve));
    await new Promise((resolve) => providerServer.close(resolve));
    await server.close();
    dirs.cleanup();
  }
});

test("provider setup saves models.dev limits for the current provider without reusing another provider's live models", async () => {
  const modelId = "deepseek/deepseek-v4.1-flash";
  const bareModelId = "deepseek-v4.1-flash";
  const otherBaseUrl = "https://other.example/v1";
  const commandCodeUrl = "https://api.commandcode.ai/provider/v1";
  const other = { id: modelId, maxOutputTokens: 65536 };
  const commandCode = { id: modelId, contextLength: 1_000_000, maxOutputTokens: 384000 };
  const element = { addEventListener() {} };
  const context = {
    URL,
    draft: { baseUrl: otherBaseUrl, apiStyle: "responses", model: modelId },
    activeScope: "personal",
    activeTab: "advanced",
    selectedProviderId: "other",
    serverState: null,
    runningAgents: [],
    providerCatalog: { providers: [
      { id: "other", baseUrl: otherBaseUrl, models: [other] },
      { id: "commandcode", baseUrl: commandCodeUrl, models: [commandCode] },
    ] },
    fetchedModels: [{ ...other, maxOutputTokens: 16384 }],
    advUseModelsDev: true,
    advModelsDevOverrideId: "",
    ADVANCED_AUTH_FIELDS: [],
    getInheritedFallback: () => undefined,
    document: { getElementById: () => null, querySelectorAll: () => [] },
    window: { confirm: () => true },
    scopePersonalBtn: element,
    scopeProjectBtn: element,
    searchInput: element,
    saveBtn: element,
    closeBtn: element,
    modelId,
    bareModelId,
    commandCodeUrl,
  };
  const source = [
    CONFIG_UI_SCRIPT_SIMPLE_SETUP,
    CONFIG_UI_SCRIPT_ADVANCED_SETUP,
    CONFIG_UI_SCRIPT_ACTIONS.replace(/\binit\(\);$/u, ""),
    `let fetchedModelsKey = getModelDiscoveryKey();
     const oldLimit = resolveAdvancedModelDetails(modelId).maxOutputTokens;
     draft.baseUrl = commandCodeUrl + "/";
     draft.model = bareModelId;
     const saves = [];
     api = async (endpoint, options) => {
       if (endpoint !== "/api/config") throw new Error("Unexpected endpoint: " + endpoint);
       saves.push(JSON.parse(options.body).values);
       return {};
     };
     clearBanner = loadDraftFromScope = updateScopeChrome = updateRunningAgentsUi = () => {};
     showBanner = (kind, message) => { if (kind === "err") throw new Error(message); };
     const renderSections = () => {};
     (async () => {
       await saveConfigWithMode("selected");
       await saveConfigWithMode("all");
       return JSON.stringify({ oldLimit, saves });
     })();`,
  ].join("\n");
  const { oldLimit, saves } = JSON.parse(await runInNewContext(source, context));
  assert.equal(oldLimit, 16384);
  assert.equal(saves.length, 2);
  assert.deepEqual(saves[0].availableModels, [bareModelId]);
  const savedLimits = { contextLength: 1_000_000, maxOutputTokens: 384000 };
  assert.deepEqual(saves[0].modelCatalog, { [bareModelId]: savedLimits });
  assert.deepEqual(saves[1].modelCatalog, { [modelId]: savedLimits, [bareModelId]: savedLimits });
  for (const save of saves) {
    assert.equal(save.maxTokens, undefined);
  }
});

test("config UI tests selected model live and restricts advertised models when availableModels is saved", async () => {
  const dirs = makeTempDirs();
  let modelMode = "ok";
  let lastTestedModel = "";
  let lastTestBody = null;
  let lastTestHeaders = null;
  const providerServer = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url?.endsWith("/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            { id: "alpha-1", context_length: 128000 },
            { id: "beta-2", context_length: 64000 },
          ],
        }),
      );
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk.toString();
    const body = raw ? JSON.parse(raw) : {};
    lastTestedModel = body.model ?? "";
    lastTestBody = body;
    lastTestHeaders = req.headers;
    if (modelMode === "error") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Model not found" } }));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(
      `data: ${JSON.stringify({
        choices: [{ delta: { content: "OK." }, finish_reason: "stop" }],
      })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise((resolve) => providerServer.listen(0, "127.0.0.1", resolve));
  const providerPort = providerServer.address().port;
  const baseUrl = `http://127.0.0.1:${providerPort}/v1`;

  const server = await startConfigUiServer({
    projectDir: dirs.projectDir,
    userDir: dirs.userDir,
    env: {},
  });

  try {
    // Missing model -> 400
    const missing = await apiFetch(server, "/api/test-model", {
      method: "POST",
      body: JSON.stringify({ scope: "personal", draft: { baseUrl, apiKey: "k" } }),
    });
    assert.equal(missing.status, 400);

    // Working model -> 200 with replyPreview, forwarding modelCatalog maxTokensField, serviceTier, providerRouting
    const okRes = await apiFetch(server, "/api/test-model", {
      method: "POST",
      body: JSON.stringify({
        scope: "personal",
        draft: {
          baseUrl,
          apiKey: "k",
          model: "alpha-1",
          apiStyle: "chat",
          sessionIdHeaders: ["CommandCode-Session-Id"],
          maxTokens: 256,
          serviceTier: "priority",
          providerRouting: { order: ["acme"], allow_fallbacks: false },
          modelCatalog: {
            "alpha-1": { maxTokensField: "max_completion_tokens" },
          },
        },
      }),
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.body.ok, true);
    assert.equal(okRes.body.model, "alpha-1");
    assert.equal(lastTestedModel, "alpha-1");
    assert.equal(lastTestBody.max_completion_tokens, 256);
    assert.equal(lastTestBody.max_tokens, undefined);
    assert.equal(lastTestBody.service_tier, "priority");
    assert.deepEqual(lastTestBody.provider, { order: ["acme"], allow_fallbacks: false });
    assert.match(lastTestHeaders["commandcode-session-id"] ?? "", /^test_/);
    assert.equal(lastTestBody.prompt_cache_key, undefined);
    assert.equal(okRes.body.replyPreview, "OK.");

    // Without explicit maxTokens, /api/test-model omits max_tokens so thinking models are not truncated
    const defaultCapRes = await apiFetch(server, "/api/test-model", {
      method: "POST",
      body: JSON.stringify({
        scope: "personal",
        draft: { baseUrl, apiKey: "k", model: "alpha-1", apiStyle: "chat" },
      }),
    });
    assert.equal(defaultCapRes.status, 200);
    assert.equal(lastTestBody.max_tokens, undefined);
    assert.equal(lastTestBody.max_completion_tokens, undefined);

    // Get models ignores saved availableModels restriction so all live models stay discoverable
    const getAllRes = await apiFetch(server, "/api/test-connection", {
      method: "POST",
      body: JSON.stringify({
        scope: "personal",
        draft: { baseUrl, apiKey: "k", model: "alpha-1", availableModels: ["alpha-1"] },
      }),
    });
    assert.equal(getAllRes.status, 200);
    assert.deepEqual(
      getAllRes.body.models.map((m) => m.id),
      ["alpha-1", "beta-2"],
    );

    // Failing model -> 502
    modelMode = "error";
    const errRes = await apiFetch(server, "/api/test-model", {
      method: "POST",
      body: JSON.stringify({
        scope: "personal",
        draft: { baseUrl, apiKey: "k", model: "missing-model", apiStyle: "chat" },
      }),
    });
    assert.equal(errRes.status, 502);
    assert.ok(errRes.body.error.includes("Model not found"));

    // ModelCatalog skips /models when a single model is selected via availableModels (Save only selected model)
    // and applies saved modelCatalog metadata directly.
    const restrictedCatalog = new ModelCatalog({
      baseUrl: "http://127.0.0.1:1/v1",
      apiKey: "k",
      model: "alpha-1",
      availableModels: ["alpha-1"],
      modelCatalog: {
        "alpha-1": {
          name: "Alpha Saved",
          contextLength: 128000,
          maxOutputTokens: 16384,
        },
      },
      apiStyle: "chat",
      apiKeyHeader: "Authorization",
      apiKeyPrefix: "Bearer ",
      maxTokensField: "max_tokens",
      includeStreamUsage: true,
      responsesPreviousResponseId: false,
      replayReasoningItems: true,
      sessionIdHeaders: [],
      extraHeaders: {},
      extraBody: {},
      chatExtraBody: {},
      responsesExtraBody: {},
      requestRetries: 0,
      requestRetryDelayMs: 0,
      reasoningEffort: undefined,
      compactionModel: [],
      compactionModels: {},
      modelRoles: {},
      compactionEffort: "inherit",
      modelEfforts: {},
      contextWindow: undefined,
      autoCompact: true,
      precomputeCompaction: true,
      compactBuffer: undefined,
      archivedMessageLimit: 200,
      keepRecentTokens: undefined,
      summaryMaxTokens: undefined,
      maxSteps: 32,
      maxTokens: undefined,
      temperature: undefined,
      requestTimeoutMs: 30000,
      shellTimeoutMs: 30000,
      webSearchUrl: "https://html.duckduckgo.com/html/?q={query}",
      dataDir: dirs.userDir,
      debug: false,
    });
    const restricted = await restrictedCatalog.ensureLoaded();
    assert.deepEqual(
      restricted.map((m) => m.id),
      ["alpha-1"],
    );
    assert.equal(restricted[0].name, "Alpha Saved");
    assert.equal(restricted[0].contextLength, 128000);
    assert.equal(restricted[0].maxOutputTokens, 16384);
    assert.equal(restrictedCatalog.hasLiveModels(), false);

    // Without availableModels (Save all models), all provider models are advertised
    const openCatalog = new ModelCatalog({
      baseUrl,
      apiKey: "k",
      model: "alpha-1",
      apiStyle: "chat",
      apiKeyHeader: "Authorization",
      apiKeyPrefix: "Bearer ",
      maxTokensField: "max_tokens",
      includeStreamUsage: true,
      responsesPreviousResponseId: false,
      replayReasoningItems: true,
      sessionIdHeaders: [],
      extraHeaders: {},
      extraBody: {},
      chatExtraBody: {},
      responsesExtraBody: {},
      requestRetries: 0,
      requestRetryDelayMs: 0,
      reasoningEffort: undefined,
      compactionModel: [],
      compactionModels: {},
      modelRoles: {},
      compactionEffort: "inherit",
      modelEfforts: {},
      contextWindow: undefined,
      autoCompact: true,
      precomputeCompaction: true,
      compactBuffer: undefined,
      archivedMessageLimit: 200,
      keepRecentTokens: undefined,
      summaryMaxTokens: undefined,
      maxSteps: 32,
      maxTokens: undefined,
      temperature: undefined,
      requestTimeoutMs: 30000,
      shellTimeoutMs: 30000,
      webSearchUrl: "https://html.duckduckgo.com/html/?q={query}",
      dataDir: dirs.userDir,
      debug: false,
    });
    const allModels = await openCatalog.ensureLoaded();
    assert.deepEqual(
      allModels.map((m) => m.id),
      ["alpha-1", "beta-2"],
    );

    // Saved modelCatalog fills missing metadata on bare live models and when /models fails
    const savedCatRes = await apiFetch(server, "/api/config", {
      method: "POST",
      body: JSON.stringify({
        scope: "personal",
        values: {
          baseUrl,
          apiKey: "k",
          model: "alpha-1",
          modelCatalog: {
            "alpha-1": {
              name: "Alpha Flagship",
              contextLength: 256000,
              inputLimit: 200000,
              maxOutputTokens: 32768,
              reasoning: true,
              supportedEfforts: ["off", "low", "high"],
              attachment: true,
              toolCall: true,
              structuredOutput: true,
              temperature: true,
              inputModalities: ["text", "image"],
              outputModalities: ["text"],
              supportsImages: true,
              cost: { input: 2, output: 8, cacheRead: 0.2 },
            },
            "beta-2": {
              name: "Beta Fast",
              contextLength: 64000,
              maxOutputTokens: 8192,
              reasoning: false,
            },
          },
        },
      }),
    });
    assert.equal(savedCatRes.status, 200);
    const savedJson = JSON.parse(fs.readFileSync(path.join(dirs.userDir, "config.json"), "utf8"));
    assert.equal(savedJson.modelCatalog["alpha-1"].maxOutputTokens, 32768);
    assert.equal(savedJson.modelCatalog["beta-2"].reasoning, false);

    const enrichedRuntimeCatalog = new ModelCatalog({
      baseUrl,
      apiKey: "k",
      model: "alpha-1",
      modelCatalog: savedJson.modelCatalog,
      apiStyle: "chat",
      apiKeyHeader: "Authorization",
      apiKeyPrefix: "Bearer ",
      maxTokensField: "max_tokens",
      includeStreamUsage: true,
      responsesPreviousResponseId: false,
      replayReasoningItems: true,
      sessionIdHeaders: [],
      extraHeaders: {},
      extraBody: {},
      chatExtraBody: {},
      responsesExtraBody: {},
      requestRetries: 0,
      requestRetryDelayMs: 0,
      reasoningEffort: undefined,
      compactionModel: [],
      compactionModels: {},
      modelRoles: {},
      compactionEffort: "inherit",
      modelEfforts: {},
      contextWindow: undefined,
      autoCompact: true,
      precomputeCompaction: true,
      compactBuffer: undefined,
      archivedMessageLimit: 200,
      keepRecentTokens: undefined,
      summaryMaxTokens: undefined,
      maxSteps: 32,
      maxTokens: undefined,
      temperature: undefined,
      requestTimeoutMs: 30000,
      shellTimeoutMs: 30000,
      webSearchUrl: "https://html.duckduckgo.com/html/?q={query}",
      dataDir: dirs.userDir,
      debug: false,
    });
    const runtimeModels = await enrichedRuntimeCatalog.ensureLoaded();
    const alpha = runtimeModels.find((m) => m.id === "alpha-1");
    const beta = runtimeModels.find((m) => m.id === "beta-2");
    assert.equal(alpha.name, "Alpha Flagship");
    // Saved modelCatalog overrides live provider values when explicitly set
    assert.equal(alpha.contextLength, 256000);
    assert.equal(alpha.inputLimit, 200000);
    assert.equal(alpha.maxOutputTokens, 32768);
    assert.deepEqual(alpha.supportedEfforts, ["off", "low", "high"]);
    assert.equal(alpha.supportsImages, true);
    assert.equal(alpha.toolCall, true);
    assert.deepEqual(alpha.cost, { input: 2, output: 8, cacheRead: 0.2 });
    assert.equal(beta.name, "Beta Fast");
    assert.equal(beta.maxOutputTokens, 8192);
    assert.deepEqual(beta.supportedEfforts, ["off"]);
  } finally {
    await new Promise((resolve) => providerServer.close(resolve));
    await server.close();
    dirs.cleanup();
  }
});

test("config UI with explicit locking blocks saving while agents are running, and cleans stale markers", async () => {
  const dirs = makeTempDirs();
  const runningDir = path.join(dirs.userDir, "running");
  fs.mkdirSync(runningDir, { recursive: true });

  // Write a stale marker for a dead PID and a stale marker with a reused live PID (closed port)
  const stalePath = path.join(runningDir, "pid-99999999-dead.json");
  fs.writeFileSync(
    stalePath,
    JSON.stringify({
      pid: 99999999,
      mode: "acp",
      startedAt: new Date().toISOString(),
      cwd: dirs.projectDir,
      port: 1,
      nonce: "dead",
    }),
    "utf8",
  );
  const reusedPidPath = path.join(runningDir, `pid-${process.pid}-reused.json`);
  fs.writeFileSync(
    reusedPidPath,
    JSON.stringify({
      pid: process.pid,
      mode: "acp",
      startedAt: new Date().toISOString(),
      cwd: dirs.projectDir,
      port: 1,
      nonce: "stale-nonce",
    }),
    "utf8",
  );

  const server = await startConfigUiServer({
    projectDir: dirs.projectDir,
    userDir: dirs.userDir,
    runningAgentsDir: runningDir,
    allowSaveWhileRunning: false,
    env: {},
  });

  try {
    // Both stale markers are cleaned up and do not block
    const cleanState = await apiFetch(server, "/api/running-agents");
    assert.equal(cleanState.status, 200);
    assert.equal(cleanState.body.runningAgents.length, 0);
    assert.equal(fs.existsSync(stalePath), false);
    assert.equal(fs.existsSync(reusedPidPath), false);

    // Agent registering while a save request body is in flight blocks the save with 409
    let releaseMidFlight;
    const midFlightStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: server.port,
          path: "/api/config",
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Pocket-Harness-Token": server.token,
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on("error", reject);
      req.write('{"scope":"personal","values":');
      setTimeout(async () => {
        try {
          releaseMidFlight = await registerRunningAgent("run", dirs.projectDir, runningDir);
          req.end('{"model":"mid-flight"}}');
        } catch (err) {
          reject(err);
        }
      }, 30);
    });
    if (releaseMidFlight) releaseMidFlight();
    assert.equal(midFlightStatus, 409);
    assert.equal(fs.existsSync(path.join(dirs.userDir, "config.json")), false);

    // Register a live running agent (current process PID)
    const release = await registerRunningAgent("acp", dirs.projectDir, runningDir);
    try {
      const lockedState = await apiFetch(server, "/api/config");
      assert.equal(lockedState.status, 200);
      assert.equal(lockedState.body.runningAgents.length, 1);
      assert.equal(lockedState.body.runningAgents[0].mode, "acp");

      // Saving config is blocked with 409
      const blockedSave = await apiFetch(server, "/api/config", {
        method: "POST",
        body: JSON.stringify({ scope: "personal", values: { model: "blocked-model" } }),
      });
      assert.equal(blockedSave.status, 409);
      assert.equal(fs.existsSync(path.join(dirs.userDir, "config.json")), false);
    } finally {
      release();
    }

    // Once released, saving works again
    const unlockedSave = await apiFetch(server, "/api/config", {
      method: "POST",
      body: JSON.stringify({ scope: "personal", values: { model: "allowed-model" } }),
    });
    assert.equal(unlockedSave.status, 200);
    assert.equal(unlockedSave.body.runningAgents.length, 0);
  } finally {
    await server.close();
    dirs.cleanup();
  }
});

test("/config slash command starts, reuses, and closes the config UI server even when unconfigured", async () => {
  const dirs = makeTempDirs();
  const dataDir = path.join(dirs.base, "data");
  const store = new SessionStore(dataDir);
  const baseConfig = loadConfig({ noConfig: true }).config;
  const core = new HarnessCore({ ...baseConfig, dataDir, baseUrl: "", apiKey: "", model: "" }, store);
  const session = await core.newSession(dirs.projectDir, [], undefined, { persist: false });
  const texts = [];
  const host = {
    emit(event) {
      if (event.type === "message_delta") texts.push(event.text);
    },
    requestPermission: async () => "deny",
  };
  const controller = new AbortController();

  try {
    await assert.rejects(core.prompt(session, { text: "Hello" }, host, controller.signal), /Enter \/config.*new thread/);
    const wrapped = "<t3_code_instructions>context</t3_code_instructions>\n<user_request>\n/config --no-open\n</user_request>";
    assert.equal(await core.prompt(session, { text: wrapped }, host, controller.signal), "end_turn");
    const first = texts.at(-1) ?? "";
    const match = /http:\/\/127\.0\.0\.1:\d+\//u.exec(first);
    assert.ok(match, `expected config UI URL in response, got: ${first}`);
    const url = match[0];

    const res = await fetch(url);
    assert.equal(res.status, 200);

    // Second invocation reuses the same server URL
    assert.equal(await core.prompt(session, { text: "/config --no-open" }, host, controller.signal), "end_turn");
    assert.ok((texts.at(-1) ?? "").includes(url));

    // Invalid arg returns usage
    assert.equal(await core.prompt(session, { text: "/config bogus" }, host, controller.signal), "end_turn");
    assert.equal(texts.at(-1), "Usage: /config [--no-open|close]");

    // /config close shuts down the server
    assert.equal(await core.prompt(session, { text: "/config close" }, host, controller.signal), "end_turn");
    assert.match(texts.at(-1) ?? "", /Closed the Pocket Harness settings helper/u);
    await assert.rejects(() => fetch(url));

    // Closing again reports not running
    assert.equal(await core.prompt(session, { text: "/config close" }, host, controller.signal), "end_turn");
    assert.match(texts.at(-1) ?? "", /not running/u);

    // Concurrent close during startup does not leak a running server
    const startPromise = core.handleConfigCommand("--no-open");
    await core.closeConfigUi();
    const racedNotice = await startPromise;
    assert.match(racedNotice, /Closed the Pocket Harness settings helper/u);

    // Aborting during /config startup returns cancelled and does not leave a server running
    const cancelController = new AbortController();
    const cancelledPromise = core.prompt(session, { text: "/config --no-open" }, host, cancelController.signal);
    cancelController.abort();
    assert.equal(await cancelledPromise, "cancelled");
    assert.equal(await core.prompt(session, { text: "/config close" }, host, controller.signal), "end_turn");
    assert.match(texts.at(-1) ?? "", /not running/u);

    // Cancelling one concurrent starter does not close the shared startup for another caller
    const firstCancel = new AbortController();
    const secondOk = new AbortController();
    const firstCall = core.handleConfigCommand("--no-open", firstCancel.signal);
    const secondCall = core.handleConfigCommand("--no-open", secondOk.signal);
    firstCancel.abort();
    assert.equal(await firstCall, "");
    const secondNotice = await secondCall;
    assert.match(secondNotice, /http:\/\/127\.0\.0\.1:\d+\//u);
    await core.closeConfigUi();
  } finally {
    await core.closeConfigUi();
    dirs.cleanup();
  }
});

test("config UI with live reload allows saving while an ACP agent is running", async () => {
  const dirs = makeTempDirs();
  const runningDir = path.join(dirs.base, "running");
  const release = await registerRunningAgent("acp", dirs.projectDir, runningDir);
  const dataDir = path.join(dirs.base, "data");
  const store = new SessionStore(dataDir);
  const initialConfig = loadConfig({ noConfig: true }).config;
  let catalogInvalidated = 0;
  const fakeCatalog = {
    async ensureLoaded() { return []; },
    hasLiveModels() { return false; },
    invalidate() { catalogInvalidated += 1; },
  };
  const core = new HarnessCore(
    { ...initialConfig, dataDir, model: "initial-model", fullAccess: true },
    store,
    fakeCatalog,
    { forceFullAccess: true },
  );
  const runningSession = await core.newSession(dirs.projectDir, [], undefined, { persist: false });
  let savedCallbackCount = 0;
  const server = await startConfigUiServer({
    projectDir: dirs.projectDir,
    userDir: dirs.userDir,
    runningAgentsDir: runningDir,
    env: {},
    onSaved: () => {
      savedCallbackCount += 1;
      const savedFile = JSON.parse(fs.readFileSync(path.join(dirs.userDir, "config.json"), "utf8"));
      core.reloadConfig({ ...initialConfig, ...savedFile });
    },
  });

  try {
    const state = await apiFetch(server, "/api/config");
    assert.equal(state.status, 200);
    assert.deepEqual(state.body.runningAgents, []);
    assert.match(state.body.saveNotice, /new thread/);

    const agents = await apiFetch(server, "/api/running-agents");
    assert.equal(agents.status, 200);
    assert.deepEqual(agents.body.runningAgents, []);

    const saved = await apiFetch(server, "/api/config", {
      method: "POST",
      body: JSON.stringify({
        scope: "personal",
        values: { model: "live-acp-model", efficientMode: true },
        expectedRevision: state.body.scopes.personal.revision,
      }),
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.scopes.personal.values.model, "live-acp-model");
    assert.equal(savedCallbackCount, 1);

    // Running session and its forks keep the original snapshot; new sessions pick up reloaded config
    assert.equal(runningSession.model, "initial-model");
    assert.equal(runningSession.config?.model, "initial-model");
    assert.equal(runningSession.config?.efficientMode, false);
    assert.equal(core.config.dataDir, dataDir);
    assert.equal(core.config.fullAccess, true);
    assert.equal(catalogInvalidated, 1);
    const forkedSession = await core.forkSession(runningSession, undefined, undefined, undefined, { persist: false, linkParent: false });
    assert.equal(forkedSession.model, "initial-model");
    assert.equal(forkedSession.config?.model, "initial-model");
    const freshSession = await core.newSession(dirs.projectDir, [], undefined, { persist: false });
    assert.equal(freshSession.model, "live-acp-model");
    assert.equal(freshSession.config?.model, "live-acp-model");
    assert.equal(freshSession.config?.efficientMode, true);
    assert.equal(freshSession.fullAccess, true);

    // A stale expectedRevision is rejected with 409 instead of overwriting newer changes
    const stale = await apiFetch(server, "/api/config", {
      method: "POST",
      body: JSON.stringify({
        scope: "personal",
        values: { model: "stale-model" },
        expectedRevision: state.body.scopes.personal.revision,
      }),
    });
    assert.equal(stale.status, 409);
    assert.match(stale.body.error, /changed on disk/i);
  } finally {
    release();
    await server.close();
    dirs.cleanup();
  }
});

test("config UI ties Responses API storage and chaining to one boolean toggle defaulting to off", async () => {
  const dirs = makeTempDirs();
  fs.writeFileSync(
    path.join(dirs.userDir, "config.json"),
    JSON.stringify({ apiStyle: "responses" }, null, 2),
  );
  const server = await startConfigUiServer({
    projectDir: dirs.projectDir,
    userDir: dirs.userDir,
    env: {},
    runningAgentsDir: dirs.runningDir,
  });
  try {
    const htmlRes = await fetch(server.url);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /Store & Chain Responses API Turns/);
    assert.doesNotMatch(html, /Responses API Server Storage/);
    assert.doesNotMatch(html, /Chain Previous Response IDs/);

    const saveRes = await apiFetch(server, "/api/config", {
      method: "POST",
      body: JSON.stringify({
        scope: "personal",
        values: { apiStyle: "responses", responsesPreviousResponseId: true },
      }),
    });
    assert.equal(saveRes.status, 200);
    const onDisk = JSON.parse(fs.readFileSync(path.join(dirs.userDir, "config.json"), "utf8"));
    assert.equal(onDisk.responsesPreviousResponseId, true);
  } finally {
    await server.close();
    dirs.cleanup();
  }
});

test("config UI connection test does not merge saved credentials when POCKET_HARNESS_NO_CONFIG=1", async () => {
  const dirs = makeTempDirs();
  fs.writeFileSync(
    path.join(dirs.userDir, "config.json"),
    JSON.stringify({ apiKey: "secret-personal-key" }, null, 2),
  );
  const seenAuth = [];
  const fakeEndpoint = http.createServer((req, res) => {
    seenAuth.push(req.headers.authorization ?? null);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "m1" }] }));
  });
  await new Promise((resolve) => fakeEndpoint.listen(0, "127.0.0.1", resolve));
  const port = fakeEndpoint.address().port;
  const server = await startConfigUiServer({
    projectDir: dirs.projectDir,
    userDir: dirs.userDir,
    env: {
      POCKET_HARNESS_NO_CONFIG: "1",
      POCKET_HARNESS_BASE_URL: `http://127.0.0.1:${port}/v1`,
    },
    runningAgentsDir: dirs.runningDir,
  });
  try {
    const stateRes = await apiFetch(server, "/api/config");
    assert.equal(stateRes.status, 200);
    assert.equal(stateRes.body.noConfig, true);
    assert.equal(stateRes.body.effective.apiKey, undefined);
    assert.ok(
      stateRes.body.warnings.some((warning) => /clean-slate/i.test(warning)),
      `expected clean-slate warning, got: ${JSON.stringify(stateRes.body.warnings)}`,
    );

    const projectRes = await apiFetch(server, "/api/test-connection", {
      method: "POST",
      body: JSON.stringify({ scope: "project", draft: {} }),
    });
    assert.equal(projectRes.status, 200);

    // Even if a preloaded saved personal key is sent in the draft, clean-slate mode strips it.
    const preloadedPersonalRes = await apiFetch(server, "/api/test-connection", {
      method: "POST",
      body: JSON.stringify({ scope: "personal", draft: { apiKey: "secret-personal-key" } }),
    });
    assert.equal(preloadedPersonalRes.status, 200);

    // A freshly entered key not matching the saved file is still allowed for explicit testing.
    const freshKeyRes = await apiFetch(server, "/api/test-connection", {
      method: "POST",
      body: JSON.stringify({ scope: "personal", draft: { apiKey: "fresh-explicit-key" } }),
    });
    assert.equal(freshKeyRes.status, 200);
    assert.deepEqual(seenAuth, [null, null, "Bearer fresh-explicit-key"]);
  } finally {
    await server.close();
    await new Promise((resolve) => fakeEndpoint.close(resolve));
    dirs.cleanup();
  }
});

test("standalone settings save during an ACP session and explain that restart is required", async () => {
  const dirs = makeTempDirs();
  const runningAgentsDir = path.join(dirs.base, "running");
  const release = await registerRunningAgent("acp", dirs.projectDir, runningAgentsDir);
  const server = await startConfigUiServer({ ...dirs, runningAgentsDir, env: {} });
  try {
    const saved = await apiFetch(server, "/api/config", {
      method: "POST",
      body: JSON.stringify({ scope: "personal", values: { model: "new-model" } }),
    });
    assert.equal(saved.status, 200);
    assert.match(saved.body.saveNotice, /Restart/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dirs.userDir, "config.json"), "utf8")).model, "new-model");
  } finally {
    await server.close();
    release();
    dirs.cleanup();
  }
});

test("config UI validates, saves, and tests webSearchProviders with fallback and allowLocalWebRequests", async () => {
  const dirs = makeTempDirs();
  let okHits = 0;
  const mockSearch = http.createServer((req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    if (parsed.pathname === "/blocked") {
      res.writeHead(202, { "Content-Type": "text/html" });
      res.end("<html><body>Unfortunately, bots use DuckDuckGo too.</body></html>");
      return;
    }
    if (parsed.pathname === "/ok") {
      okHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          results: [{ title: `Fallback Hit ${okHits}`, url: "https://example.com/ok", content: "Works" }],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockSearch.listen(0, "127.0.0.1", resolve));
  const searchBase = `http://127.0.0.1:${mockSearch.address().port}`;
  const server = await startConfigUiServer({
    projectDir: dirs.projectDir,
    userDir: dirs.userDir,
    env: {},
  });
  try {
    // Reject invalid provider type and missing custom URL and invalid webSearchUrl
    const badProvider = await apiFetch(server, "/api/config", {
      method: "POST",
      body: JSON.stringify({
        scope: "personal",
        values: {
          webSearchProviders: [{ type: "nonexistent" }],
        },
      }),
    });
    assert.equal(badProvider.status, 400);

    const badCustom = await apiFetch(server, "/api/config", {
      method: "POST",
      body: JSON.stringify({
        scope: "personal",
        values: {
          webSearchProviders: [{ type: "custom" }],
        },
      }),
    });
    assert.equal(badCustom.status, 400);

    const badUrl = await apiFetch(server, "/api/config", {
      method: "POST",
      body: JSON.stringify({
        scope: "personal",
        values: { webSearchUrl: "file:///etc/passwd" },
      }),
    });
    assert.equal(badUrl.status, 400);

    // Save valid multi-provider chain + allowLocalWebRequests
    const providers = [
      { type: "duckduckgo", url: `${searchBase}/blocked?q={query}` },
      { type: "tavily", url: `${searchBase}/ok`, apiKey: "tvly-test-key" },
    ];
    const saved = await apiFetch(server, "/api/config", {
      method: "POST",
      body: JSON.stringify({
        scope: "personal",
        values: {
          webSearchProviders: providers,
          allowLocalWebRequests: true,
        },
      }),
    });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.effective.webSearchProviders, providers);
    assert.equal(saved.body.effective.allowLocalWebRequests, true);

    // Test search endpoint verifies fallback works live
    const tested = await apiFetch(server, "/api/test-web-search", {
      method: "POST",
      body: JSON.stringify({
        scope: "personal",
        draft: {
          webSearchProviders: providers,
          allowLocalWebRequests: true,
        },
        query: "hello",
      }),
    });
    assert.equal(tested.status, 200);
    assert.equal(tested.body.ok, true);
    assert.equal(tested.body.provider, "tavily");
    assert.deepEqual(tested.body.fallbackFrom, ["DuckDuckGo"]);
    assert.equal(tested.body.topTitle, "Fallback Hit 1");

    // Prime the search cache directly, then verify /api/test-web-search bypasses it.
    const directProviders = [{ type: "tavily", url: `${searchBase}/ok`, apiKey: "tvly-test-key" }];
    const { executeWebSearchQuery, clearWebSearchCache } = await import("../dist/tools.js");
    clearWebSearchCache();
    const primed = await executeWebSearchQuery(
      { query: "cache-probe", limit: 3 },
      { webSearchProviders: directProviders, webSearchUrl: "", allowLocalWebRequests: true },
      new AbortController().signal,
    );
    assert.equal(primed.results[0].title, "Fallback Hit 2");
    const liveTest = await apiFetch(server, "/api/test-web-search", {
      method: "POST",
      body: JSON.stringify({
        scope: "personal",
        draft: {
          webSearchProviders: directProviders,
          allowLocalWebRequests: true,
        },
        query: "cache-probe",
      }),
    });
    assert.equal(liveTest.status, 200);
    assert.equal(liveTest.body.topTitle, "Fallback Hit 3");
    clearWebSearchCache();
  } finally {
    await server.close();
    await new Promise((resolve) => mockSearch.close(resolve));
    dirs.cleanup();
  }
});

test("config UI search test times out a hanging primary provider and exercises fallback", async () => {
  const dirs = makeTempDirs();
  const sockets = new Set();
  const mockSearch = http.createServer((req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    if (parsed.pathname === "/hang") {
      // Intentionally never respond.
      return;
    }
    if (parsed.pathname === "/fallback") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          results: [{ title: "Recovered After Hang", url: "https://example.com/recovered", content: "ok" }],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  mockSearch.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => mockSearch.listen(0, "127.0.0.1", resolve));
  const searchBase = `http://127.0.0.1:${mockSearch.address().port}`;
  const server = await startConfigUiServer({
    projectDir: dirs.projectDir,
    userDir: dirs.userDir,
    env: {},
    searchTestProviderTimeoutMs: 400,
  });
  try {
    const tested = await apiFetch(server, "/api/test-web-search", {
      method: "POST",
      body: JSON.stringify({
        scope: "personal",
        draft: {
          webSearchProviders: [
            { type: "duckduckgo", url: `${searchBase}/hang?q={query}` },
            { type: "tavily", url: `${searchBase}/fallback`, apiKey: "tvly-key" },
          ],
          allowLocalWebRequests: true,
        },
        query: "hello",
      }),
    });
    assert.equal(tested.status, 200);
    assert.equal(tested.body.ok, true);
    assert.equal(tested.body.provider, "tavily");
    assert.deepEqual(tested.body.fallbackFrom, ["DuckDuckGo"]);
    assert.equal(tested.body.topTitle, "Recovered After Hang");
  } finally {
    for (const s of sockets) s.destroy();
    await server.close();
    await new Promise((resolve) => mockSearch.close(resolve));
    dirs.cleanup();
  }
});

test("config UI normalizes env webSearchProviders and isolates /api/test-web-search in clean-slate mode", async () => {
  const dirs = makeTempDirs();
  let savedLocalHits = 0;
  let envFallbackHits = 0;
  const mockSearch = http.createServer((_req, res) => {
    savedLocalHits += 1;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ results: [{ title: "Saved Hit", url: "https://example.com/s", content: "ok" }] }));
  });
  const envFallbackSearch = http.createServer((_req, res) => {
    envFallbackHits += 1;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ results: [{ title: "Env Fallback Hit", url: "https://example.com/e", content: "ok" }] }));
  });
  await new Promise((resolve) => mockSearch.listen(0, "127.0.0.1", resolve));
  await new Promise((resolve) => envFallbackSearch.listen(0, "127.0.0.1", resolve));
  const searchBase = `http://127.0.0.1:${mockSearch.address().port}`;
  const envFallbackBase = `http://127.0.0.1:${envFallbackSearch.address().port}`;
  // Deliberately save provider with `url` before `type` to test key-order-independent clean-slate stripping.
  const savedProviders = [{ url: `${searchBase}/search?q={query}`, type: "custom" }];
  fs.writeFileSync(
    path.join(dirs.userDir, "config.json"),
    JSON.stringify({ webSearchProviders: savedProviders, allowLocalWebRequests: true }, null, 2),
  );

  const server = await startConfigUiServer({
    projectDir: dirs.projectDir,
    userDir: dirs.userDir,
    env: {
      POCKET_HARNESS_NO_CONFIG: "1",
      POCKET_HARNESS_WEB_SEARCH_PROVIDERS: JSON.stringify([{ type: "duckduckgo_lite" }]),
    },
  });
  const serverAllowLocalEnv = await startConfigUiServer({
    projectDir: dirs.projectDir,
    userDir: dirs.userDir,
    env: {
      POCKET_HARNESS_NO_CONFIG: "1",
      POCKET_HARNESS_ALLOW_LOCAL_WEB_REQUESTS: "1",
      POCKET_HARNESS_WEB_SEARCH_URL: `${envFallbackBase}/search?q={query}`,
    },
  });
  const serverNoEnv = await startConfigUiServer({
    projectDir: dirs.projectDir,
    userDir: dirs.userDir,
    env: {
      POCKET_HARNESS_NO_CONFIG: "1",
      POCKET_HARNESS_WEB_SEARCH_URL: `${envFallbackBase}/blocked?q={query}`,
    },
  });
  try {
    const state = await apiFetch(server, "/api/config");
    assert.equal(state.status, 200);
    assert.deepEqual(state.body.effective.webSearchProviders, [{ type: "duckduckgo_lite" }]);

    // Even when env allows local requests, submitting an unchanged saved provider (with reordered keys)
    // and an unrelated invalid saved setting (maxSteps: -5) must strip them and use the env fallback cleanly.
    const unchangedProviderRes = await apiFetch(serverAllowLocalEnv, "/api/test-web-search", {
      method: "POST",
      body: JSON.stringify({
        scope: "personal",
        draft: {
          maxSteps: -5,
          webSearchProviders: [{ type: "custom", url: `${searchBase}/search?q={query}` }],
          allowLocalWebRequests: true,
        },
        query: "hello",
      }),
    });
    assert.equal(unchangedProviderRes.status, 200);
    assert.equal(savedLocalHits, 0, "unchanged saved provider with reordered keys must be stripped in clean-slate mode");
    assert.equal(envFallbackHits, 1, "stripped saved provider must fall back to clean-slate env provider");

    // Submitting unchanged saved allowLocalWebRequests: true with a freshly entered local provider under POCKET_HARNESS_NO_CONFIG=1 must be blocked.
    const testRes = await apiFetch(serverNoEnv, "/api/test-web-search", {
      method: "POST",
      body: JSON.stringify({
        scope: "personal",
        draft: {
          webSearchProviders: [{ type: "custom", url: `${searchBase}/fresh?q={query}` }],
          allowLocalWebRequests: true,
        },
        query: "hello",
      }),
    });
    assert.equal(testRes.status, 502);
    assert.match(testRes.body.error, /Blocked web request/i);
    assert.equal(savedLocalHits, 0, "clean-slate test must not contact saved local provider");
  } finally {
    await server.close();
    await serverAllowLocalEnv.close();
    await serverNoEnv.close();
    await new Promise((resolve) => mockSearch.close(resolve));
    await new Promise((resolve) => envFallbackSearch.close(resolve));
    dirs.cleanup();
  }
});

test("config UI validation accepts independent 5%/10% summary presets and rejects impossible compaction budgets", async () => {
  const dirs = makeTempDirs();
  const server = await startConfigUiServer({
    projectDir: dirs.projectDir,
    userDir: dirs.userDir,
    env: {},
  });
  try {
    // 10% summary with 0% keepRecentTokens is accepted cleanly.
    const validRes = await apiFetch(server, "/api/config", {
      method: "POST",
      body: JSON.stringify({
        scope: "personal",
        values: {
          keepRecentTokens: 0,
          summaryMaxTokens: "10%",
        },
      }),
    });
    assert.equal(validRes.status, 200);

    // Impossible percentage combination (60% keep + 40% summary) is rejected transparently.
    const badPctRes = await apiFetch(server, "/api/config", {
      method: "POST",
      body: JSON.stringify({
        scope: "personal",
        values: {
          keepRecentTokens: "60%",
          summaryMaxTokens: "40%",
        },
      }),
    });
    assert.equal(badPctRes.status, 400);
    assert.match(String(badPctRes.body.error ?? badPctRes.body.errors?.join(" ")), /less than 100%/i);

    // Impossible absolute combination against an explicit contextWindow is rejected transparently.
    const badWindowRes = await apiFetch(server, "/api/config", {
      method: "POST",
      body: JSON.stringify({
        scope: "personal",
        values: {
          contextWindow: 100_000,
          keepRecentTokens: 60_000,
          summaryMaxTokens: 30_000,
        },
      }),
    });
    assert.equal(badWindowRes.status, 400);
    assert.match(
      String(badWindowRes.body.error ?? badWindowRes.body.errors?.join(" ")),
      /available context window after the compaction buffer/i,
    );

    // loadConfig also surfaces warnings transparently when impossible combinations arrive via env/file.
    const prevKeep = process.env.POCKET_HARNESS_KEEP_RECENT_TOKENS;
    const prevSummary = process.env.POCKET_HARNESS_SUMMARY_MAX_TOKENS;
    const prevContext = process.env.POCKET_HARNESS_CONTEXT_WINDOW;
    const prevBuffer = process.env.POCKET_HARNESS_COMPACT_BUFFER;
    try {
      process.env.POCKET_HARNESS_KEEP_RECENT_TOKENS = "60%";
      process.env.POCKET_HARNESS_SUMMARY_MAX_TOKENS = "45%";
      delete process.env.POCKET_HARNESS_CONTEXT_WINDOW;
      delete process.env.POCKET_HARNESS_COMPACT_BUFFER;
      const loaded = loadConfig({ noConfig: true });
      assert.ok(
        loaded.warnings.some((w) => /keep recent history.*maximum summary size.*less than 100%/i.test(w)),
        `expected compaction budget warning in loadConfig, got: ${JSON.stringify(loaded.warnings)}`,
      );
    } finally {
      if (prevKeep === undefined) delete process.env.POCKET_HARNESS_KEEP_RECENT_TOKENS;
      else process.env.POCKET_HARNESS_KEEP_RECENT_TOKENS = prevKeep;
      if (prevSummary === undefined) delete process.env.POCKET_HARNESS_SUMMARY_MAX_TOKENS;
      else process.env.POCKET_HARNESS_SUMMARY_MAX_TOKENS = prevSummary;
      if (prevContext === undefined) delete process.env.POCKET_HARNESS_CONTEXT_WINDOW;
      else process.env.POCKET_HARNESS_CONTEXT_WINDOW = prevContext;
      if (prevBuffer === undefined) delete process.env.POCKET_HARNESS_COMPACT_BUFFER;
      else process.env.POCKET_HARNESS_COMPACT_BUFFER = prevBuffer;
    }
  } finally {
    await server.close();
    dirs.cleanup();
  }
});

test("settings saves flush temp files before replacing config.json and preserve the existing file on flush failure", async () => {
  const dirs = makeTempDirs();
  const server = await startConfigUiServer({
    projectDir: dirs.projectDir,
    userDir: dirs.userDir,
    env: {},
  });
  const configPath = path.join(dirs.userDir, "config.json");
  try {
    const events = [];
    let failNextFsync = false;
    const origOpenSync = fs.openSync;
    const origFsyncSync = fs.fsyncSync;
    const origCloseSync = fs.closeSync;
    const origRenameSync = fs.renameSync;
    const trackedFds = new Map();
    fs.openSync = (...args) => {
      const fd = origOpenSync.apply(fs, args);
      const target = String(args[0]);
      if (target.startsWith(configPath) && target.endsWith(".tmp")) {
        trackedFds.set(fd, target);
      }
      return fd;
    };
    fs.closeSync = (fd) => {
      trackedFds.delete(fd);
      return origCloseSync.call(fs, fd);
    };
    fs.fsyncSync = (fd) => {
      if (trackedFds.has(fd)) {
        if (failNextFsync) {
          failNextFsync = false;
          throw Object.assign(new Error("EIO: simulated settings flush failure"), { code: "EIO" });
        }
        events.push("fsync");
      }
      return origFsyncSync.call(fs, fd);
    };
    fs.renameSync = (from, to) => {
      if (String(to) === configPath) events.push("rename");
      return origRenameSync.call(fs, from, to);
    };
    try {
      const first = await apiFetch(server, "/api/config", {
        method: "POST",
        body: JSON.stringify({
          scope: "personal",
          values: { model: "initial-model" },
        }),
      });
      assert.equal(first.status, 200);
      assert.deepEqual(events, ["fsync", "rename"]);
      assert.equal(JSON.parse(fs.readFileSync(configPath, "utf8")).model, "initial-model");

      // A disk flush failure during a subsequent save must fail cleanly, leave the previous
      // valid config.json intact, remove temp files, and still allow a later save to succeed.
      events.length = 0;
      failNextFsync = true;
      const failed = await apiFetch(server, "/api/config", {
        method: "POST",
        body: JSON.stringify({
          scope: "personal",
          values: { model: "should-not-write" },
        }),
      });
      assert.equal(failed.status, 500);
      assert.deepEqual(events, []);
      assert.equal(JSON.parse(fs.readFileSync(configPath, "utf8")).model, "initial-model");
      assert.deepEqual(fs.readdirSync(dirs.userDir).filter((name) => name.endsWith(".tmp")), []);

      const recovered = await apiFetch(server, "/api/config", {
        method: "POST",
        body: JSON.stringify({
          scope: "personal",
          values: { model: "recovered-model" },
        }),
      });
      assert.equal(recovered.status, 200);
      assert.deepEqual(events, ["fsync", "rename"]);
      assert.equal(JSON.parse(fs.readFileSync(configPath, "utf8")).model, "recovered-model");
    } finally {
      fs.openSync = origOpenSync;
      fs.fsyncSync = origFsyncSync;
      fs.closeSync = origCloseSync;
      fs.renameSync = origRenameSync;
    }
  } finally {
    await server.close();
    dirs.cleanup();
  }
});
