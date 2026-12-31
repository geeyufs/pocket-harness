import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { ModelCatalog, type CatalogModel } from "../catalog.js";
import { renderHtml } from "../configUiPage.js";
import { writeTokenLog } from "../debugLog.js";
import { formatModelUsageLog, sentRequestModel, streamChatCompletion } from "../llm.js";
import { windowsSystem32Path } from "../shell.js";
import { buildChildEnv, isNoConfigEnv, projectRoot, userConfigDir, type HarnessConfig, type WebSearchProviderConfig } from "../config.js";
import { executeWebSearchQuery } from "../tools.js";
import { acquireBakeryLock } from "../fileLock.js";
import { listRunningAgents, runIfNoRunningAgents } from "../runningAgents.js";
import { APP_TITLE } from "../version.js";
import { enrichModelsWithCatalog, fetchProviderCatalog, MAX_BODY_BYTES, MODELS_DEV_URL, type ProviderCatalogResponse } from "./catalog.js";
import { ALL_CONFIG_KEYS, ensureDirDurableSync, isPlainObject, KNOWN_KEY_SET, normalizeEffectiveValue, readJsonFile, resolveRawKeyValue, validateAndSanitizePatch, writeFileAtomic } from "./validation.js";
import { buildState, buildTestConfig, type ConfigUiOptions, type ConfigUiServer } from "./state.js";
import { renderRecycleBin } from "../recycleBin/page.js";

async function readJsonBody(request: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error("Request body is too large.");
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (text.length === 0) return {};
  return JSON.parse(text);
}

function sendJson(response: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

function isAllowedHost(hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader) return false;
  const normalized = hostHeader.trim().toLowerCase();
  return normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}`;
}

async function openFolder(folder: string): Promise<void> {
  const command = process.platform === "win32" ? path.join(path.dirname(windowsSystem32Path("cmd.exe")), "..", "explorer.exe")
    : process.platform === "darwin" ? "open" : "xdg-open";
  const child = spawn(command, [folder], { detached: true, stdio: "ignore", windowsHide: true, env: buildChildEnv(process.env) });
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("spawn", resolve);
  });
  child.unref();
}

export function openBrowser(url: string): boolean {
  try {
    let child;
    if (process.platform === "win32") {
      child = spawn(windowsSystem32Path("cmd.exe"), ["/c", "start", "", url], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: buildChildEnv(process.env),
      });
    } else if (process.platform === "darwin") {
      child = spawn("open", [url], {
        detached: true,
        stdio: "ignore",
        env: buildChildEnv(process.env),
      });
    } else {
      child = spawn("xdg-open", [url], {
        detached: true,
        stdio: "ignore",
        env: buildChildEnv(process.env),
      });
    }
    child.on("error", () => {
      // Ignore launcher errors; URL is printed to the terminal.
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export async function startConfigUiServer(options: ConfigUiOptions = {}): Promise<ConfigUiServer> {
  const projectDir = options.projectDir ?? projectRoot();
  const userDir = options.userDir ?? userConfigDir();
  const runningAgentsDir = options.runningAgentsDir ?? path.join(userDir, "running");
  const env = options.env ?? process.env;
  const providerCatalogUrl = options.providerCatalogUrl ?? MODELS_DEV_URL;
  const allowSaveWhileRunning = options.allowSaveWhileRunning !== false;
  const requestedPort = options.port ?? 0;
  const token = crypto.randomBytes(24).toString("hex");
  const html = renderHtml(token);
  let cachedCatalog: ProviderCatalogResponse | undefined;

  let closed = false;
  let resolveClosed: () => void = () => {};
  const closedPromise = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const sockets = new Set<import("node:net").Socket>();

  const server = http.createServer(async (request, response) => {
    const address = server.address();
    const listeningPort = typeof address === "object" && address !== null ? address.port : requestedPort;

    if (!isAllowedHost(request.headers.host, listeningPort)) {
      sendJson(response, 403, { error: "Forbidden host." });
      return;
    }

    const [pathname = "/", query] = (request.url ?? "/").split("?", 2);
    const searchParams = new URLSearchParams(query);
    const binKey = searchParams.get("session") ?? "";
    const recycleBin = options.recycleBinPage?.(binKey);

    if (request.method === "GET" && (pathname === "/" || pathname === "/index.html" ||
        (pathname === "/recycle-bin" && recycleBin !== undefined))) {
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      response.end(pathname === "/recycle-bin" ? renderRecycleBin(token, binKey) : html);
      return;
    }

    if (pathname.startsWith("/api/")) {
      const providedToken = request.headers["x-pocket-harness-token"];
      if (typeof providedToken !== "string" || providedToken !== token) {
        sendJson(response, 403, { error: "Invalid session token." });
        return;
      }
      if (pathname === "/api/recycle-bin") {
        if (recycleBin === undefined) {
          sendJson(response, 404, { error: "This Recycle Bin page is no longer available." });
          return;
        }
        try {
          if (request.method === "GET") {
            sendJson(response, 200, await recycleBin.list());
            return;
          }
          if (request.method === "POST") {
            sendJson(response, 200, await recycleBin.perform(await readJsonBody(request), openFolder));
            return;
          }
        } catch (error) {
          sendJson(response, 409, { error: error instanceof Error ? error.message : "Recycle Bin operation failed." });
          return;
        }
      }

      if (request.method === "GET" && pathname === "/api/config") {
        sendJson(response, 200, await buildState(projectDir, userDir, env, runningAgentsDir, allowSaveWhileRunning, options.onSaved !== undefined));
        return;
      }

      if (request.method === "GET" && pathname === "/api/running-agents") {
        if (allowSaveWhileRunning) {
          sendJson(response, 200, { runningAgents: [] });
          return;
        }
        try {
          sendJson(response, 200, { runningAgents: await listRunningAgents(runningAgentsDir) });
        } catch (error) {
          sendJson(response, 503, {
            error: `Could not inspect running agents: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
        return;
      }

      if (request.method === "GET" && pathname === "/api/providers") {
        const refresh = (request.url ?? "").includes("refresh=1");
        if (!cachedCatalog || refresh) {
          cachedCatalog = await fetchProviderCatalog(providerCatalogUrl);
        }
        sendJson(response, 200, cachedCatalog);
        return;
      }

      if (request.method === "POST" && pathname === "/api/config") {
        let body: unknown;
        try {
          body = await readJsonBody(request);
        } catch (error) {
          sendJson(response, 400, { error: error instanceof Error ? error.message : "Invalid JSON." });
          return;
        }
        if (!isPlainObject(body)) {
          sendJson(response, 400, { error: "Request body must be a JSON object." });
          return;
        }
        const scope = body.scope;
        if (scope !== "personal" && scope !== "project") {
          sendJson(response, 400, { error: "Scope must be personal or project." });
          return;
        }
        if (!isPlainObject(body.values)) {
          sendJson(response, 400, { error: "Values must be a JSON object." });
          return;
        }
        const { sanitized, errors } = validateAndSanitizePatch(body.values);
        if (errors.length > 0) {
          sendJson(response, 400, { error: errors.join(" ") });
          return;
        }

        const expectedRevision = typeof body.expectedRevision === "string" ? body.expectedRevision : undefined;
        const targetPath = path.join(scope === "personal" ? userDir : projectDir, "config.json");
        const saveConfig = () => {
          const existing = readJsonFile(targetPath);
          if (existing.issue) {
            return { status: 409 as const, error: `Refusing to overwrite malformed settings file: ${existing.issue}` };
          }
          if (expectedRevision !== undefined && existing.revision !== expectedRevision) {
            return {
              status: 409 as const,
              error: "Settings changed on disk since this page was loaded. Reload the page before saving.",
            };
          }
          const merged: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(existing.data)) {
            if (!KNOWN_KEY_SET.has(k)) merged[k] = v;
          }
          for (const [k, v] of Object.entries(sanitized)) {
            merged[k] = v;
          }
          writeFileAtomic(targetPath, `${JSON.stringify(merged, null, 2)}\n`);
          return { status: 200 as const };
        };
        try {
          ensureDirDurableSync(path.dirname(targetPath));
          const result = allowSaveWhileRunning
            ? await (async () => {
                const releaseLock = await acquireBakeryLock(`${targetPath}.lock`, {
                  lockTimeoutMs: 2_000,
                  lockStaleMs: 10_000,
                  timeoutMessage: "Timed out waiting for the settings file lock.",
                });
                try {
                  return { ok: true as const, value: saveConfig() };
                } finally {
                  releaseLock();
                }
              })()
            : await runIfNoRunningAgents(runningAgentsDir, saveConfig);
          if (!result.ok) {
            sendJson(response, 409, {
              error: `Settings cannot be changed while ${result.runningAgents.length} agent${result.runningAgents.length === 1 ? " is" : "s are"} running. Stop running agents first.`,
              runningAgents: result.runningAgents,
            });
            return;
          }
          if (result.value.status !== 200) {
            sendJson(response, result.value.status, { error: result.value.error });
            return;
          }
        } catch (error) {
          if (error instanceof Error && (error as Error & { fileReplaced?: boolean }).fileReplaced === true) {
            try {
              options.onSaved?.();
            } catch {
              // Keep reporting the underlying durability error.
            }
          }
          sendJson(response, 500, {
            error: `Could not save settings: ${error instanceof Error ? error.message : String(error)}`,
          });
          return;
        }

        try {
          options.onSaved?.();
        } catch {
          // Settings were already persisted to disk; do not fail or hang the HTTP response.
        }
        sendJson(response, 200, await buildState(projectDir, userDir, env, runningAgentsDir, allowSaveWhileRunning, options.onSaved !== undefined));
        return;
      }

      if (request.method === "POST" && pathname === "/api/test-web-search") {
        let body: unknown;
        try {
          body = await readJsonBody(request);
        } catch (error) {
          sendJson(response, 400, { error: error instanceof Error ? error.message : "Invalid JSON." });
          return;
        }
        if (!isPlainObject(body) || (body.scope !== "personal" && body.scope !== "project") || !isPlainObject(body.draft)) {
          sendJson(response, 400, { error: "Missing config scope and draft to test." });
          return;
        }
        const WEB_SEARCH_TEST_KEYS = ["webSearchProviders", "webSearchUrl", "allowLocalWebRequests"] as const;
        const skipSavedFiles = isNoConfigEnv(env);
        const personalJsonFile = readJsonFile(path.join(userDir, "config.json"));
        const projectJsonFile = readJsonFile(path.join(projectDir, "config.json"));
        const savedScopeData =
          body.scope === "personal" ? personalJsonFile.data : projectJsonFile.data;
        const scopedRawDraft: Record<string, unknown> = {};
        for (const key of WEB_SEARCH_TEST_KEYS) {
          if (!Object.hasOwn(body.draft, key)) continue;
          if (
            skipSavedFiles &&
            Object.hasOwn(savedScopeData, key) &&
            JSON.stringify(body.draft[key]) === JSON.stringify(savedScopeData[key])
          ) {
            continue;
          }
          scopedRawDraft[key] = body.draft[key];
        }
        const { sanitized, errors } = validateAndSanitizePatch(scopedRawDraft);
        if (errors.length > 0) {
          sendJson(response, 400, { error: errors.join(" ") });
          return;
        }
        let effectiveDraft = sanitized;
        if (skipSavedFiles) {
          const savedWebSubset: Record<string, unknown> = {};
          for (const key of WEB_SEARCH_TEST_KEYS) {
            if (Object.hasOwn(savedScopeData, key)) savedWebSubset[key] = savedScopeData[key];
          }
          const normalizedSaved = validateAndSanitizePatch(savedWebSubset).sanitized;
          effectiveDraft = {};
          for (const [key, value] of Object.entries(sanitized)) {
            if (
              Object.hasOwn(normalizedSaved, key) &&
              JSON.stringify(value) === JSON.stringify(normalizedSaved[key])
            ) {
              continue;
            }
            effectiveDraft[key] = value;
          }
        }
        const effectivePersonal =
          body.scope === "personal" ? effectiveDraft : skipSavedFiles ? {} : personalJsonFile.data;
        const effectiveProject =
          body.scope === "project" ? effectiveDraft : skipSavedFiles ? {} : projectJsonFile.data;
        const resolveKey = (key: string): unknown => {
          const resolved = resolveRawKeyValue(key, env, effectiveProject, effectivePersonal);
          return resolved.value === undefined
            ? undefined
            : normalizeEffectiveValue(key, resolved.value, resolved.fromEnvString);
        };
        const rawProviders = resolveKey("webSearchProviders");
        const rawUrl = resolveKey("webSearchUrl");
        const rawAllowLocal = resolveKey("allowLocalWebRequests");
        const validatedCandidate = validateAndSanitizePatch({
          ...(rawProviders === undefined ? {} : { webSearchProviders: rawProviders }),
          ...(rawUrl === undefined ? {} : { webSearchUrl: rawUrl }),
          ...(rawAllowLocal === undefined ? {} : { allowLocalWebRequests: rawAllowLocal }),
        });
        if (validatedCandidate.errors.length > 0) {
          sendJson(response, 400, { error: validatedCandidate.errors.join(" ") });
          return;
        }
        const testQuery =
          typeof body.query === "string" && body.query.trim().length > 0
            ? body.query.trim()
            : "nodejs documentation";
        const started = Date.now();
        const searchConfig = {
          webSearchUrl:
            typeof validatedCandidate.sanitized.webSearchUrl === "string"
              ? validatedCandidate.sanitized.webSearchUrl
              : "https://html.duckduckgo.com/html/?q={query}",
          ...(Array.isArray(validatedCandidate.sanitized.webSearchProviders)
            ? {
                webSearchProviders: validatedCandidate.sanitized
                  .webSearchProviders as WebSearchProviderConfig[],
              }
            : {}),
          allowLocalWebRequests: validatedCandidate.sanitized.allowLocalWebRequests === true,
        };
        const providerCount =
          searchConfig.webSearchProviders !== undefined && searchConfig.webSearchProviders.length > 0
            ? searchConfig.webSearchProviders.length
            : 2;
        const perProviderTimeoutMs = options.searchTestProviderTimeoutMs ?? 8_000;
        const overallTimeoutMs = Math.max(25_000, providerCount * perProviderTimeoutMs + 5_000);
        try {
          const outcome = await executeWebSearchQuery(
            { query: testQuery, limit: 3 },
            searchConfig,
            AbortSignal.timeout(overallTimeoutMs),
            { providerTimeoutMs: perProviderTimeoutMs, bypassCache: true },
          );
          sendJson(response, 200, {
            ok: true,
            provider: outcome.provider,
            label: outcome.label,
            latencyMs: Date.now() - started,
            resultCount: outcome.results.length,
            topTitle: outcome.results[0]?.title,
            topUrl: outcome.results[0]?.url,
            fallbackFrom: outcome.failures.map((f) => f.label),
          });
        } catch (error) {
          sendJson(response, 502, {
            error: error instanceof Error ? error.message : String(error),
          });
        }
        return;
      }

      if (request.method === "POST" && (pathname === "/api/test-connection" || pathname === "/api/test-model")) {
        let body: unknown;
        try {
          body = await readJsonBody(request);
        } catch (error) {
          sendJson(response, 400, { error: error instanceof Error ? error.message : "Invalid JSON." });
          return;
        }
        if (!isPlainObject(body) || (body.scope !== "personal" && body.scope !== "project") || !isPlainObject(body.draft)) {
          sendJson(response, 400, { error: "Missing config scope and draft to test." });
          return;
        }
        const { sanitized, errors } = validateAndSanitizePatch(body.draft);
        if (errors.length > 0) {
          sendJson(response, 400, { error: errors.join(" ") });
          return;
        }
        const skipSavedFiles = isNoConfigEnv(env);
        const personalJsonFile = readJsonFile(path.join(userDir, "config.json"));
        const projectJsonFile = readJsonFile(path.join(projectDir, "config.json"));
        let effectiveDraft = sanitized;
        if (skipSavedFiles) {
          const savedScopeData =
            body.scope === "personal" ? personalJsonFile.data : projectJsonFile.data;
          const normalizedSaved = validateAndSanitizePatch(savedScopeData).sanitized;
          effectiveDraft = {};
          for (const [key, value] of Object.entries(sanitized)) {
            if (
              Object.hasOwn(normalizedSaved, key) &&
              JSON.stringify(value) === JSON.stringify(normalizedSaved[key])
            ) {
              continue;
            }
            effectiveDraft[key] = value;
          }
        }
        const effectivePersonal =
          body.scope === "personal"
            ? effectiveDraft
            : skipSavedFiles
              ? {}
              : personalJsonFile.data;
        const effectiveProject =
          body.scope === "project"
            ? effectiveDraft
            : skipSavedFiles
              ? {}
              : projectJsonFile.data;
        const candidateConfig: Record<string, unknown> = {};
        for (const key of ALL_CONFIG_KEYS) {
          const resolved = resolveRawKeyValue(
            key,
            env,
            effectiveProject,
            effectivePersonal,
          );
          if (resolved.value !== undefined) {
            candidateConfig[key] = normalizeEffectiveValue(key, resolved.value, resolved.fromEnvString);
          }
        }
        const built = buildTestConfig(candidateConfig);
        if (built.error || !built.config) {
          sendJson(response, 400, { error: built.error ?? "Invalid configuration." });
          return;
        }

        if (pathname === "/api/test-model") {
          if (built.config.model.length === 0) {
            sendJson(response, 400, { error: "Select or enter a model before running a test." });
            return;
          }
          const started = Date.now();
          const testConfig: HarnessConfig = {
            ...built.config,
            sessionId: `test_${crypto.randomUUID()}`,
            sendPromptCacheKey: false,
            requestRetries: 0,
            maxTokens: built.config.maxTokens,
            requestTimeoutMs: Math.min(built.config.requestTimeoutMs, 30_000),
          };
          try {
            const result = await streamChatCompletion(
              testConfig,
              [{ role: "user", content: "Reply with OK." }],
              [],
              AbortSignal.timeout(30_000),
              () => {},
            );
            if (testConfig.sessionsLog && result.usage !== undefined) {
              writeTokenLog(
                testConfig.dataDir,
                formatModelUsageLog({
                  sessionId: testConfig.logSessionId ?? testConfig.sessionId ?? "none",
                  scope: "test",
                  model: result.model ?? sentRequestModel(testConfig),
                  usage: result.usage,
                }),
              );
            }
            const replyPreview = result.content.trim().replace(/\s+/gu, " ").slice(0, 120);
            sendJson(response, 200, {
              ok: true,
              model: testConfig.model,
              latencyMs: Date.now() - started,
              replyPreview,
            });
          } catch (error) {
            sendJson(response, 502, {
              error: error instanceof Error ? error.message : String(error),
            });
          }
          return;
        }

        const started = Date.now();
        let lastError: string | undefined;
        // Always fetch the full live model list for "Get models", ignoring any saved availableModels or old modelCatalog.
        const {
          availableModels: _ignoredAvailableModels,
          modelCatalog: _ignoredModelCatalog,
          ...unrestrictedConfig
        } = built.config;
        const catalog = new ModelCatalog(
          unrestrictedConfig,
          (msg) => {
            if (!msg.startsWith("Performance:")) lastError = msg;
          },
          2000,
        );
        const models: CatalogModel[] = await catalog.ensureLoaded();
        if (!catalog.hasLiveModels()) {
          sendJson(response, 502, {
            error: lastError ?? "Could not reach the provider's model catalog.",
          });
          return;
        }
        if (!cachedCatalog) {
          cachedCatalog = await fetchProviderCatalog(providerCatalogUrl);
        }
        const enriched = enrichModelsWithCatalog(models, cachedCatalog, built.config.baseUrl);
        sendJson(response, 200, {
          ok: true,
          latencyMs: Date.now() - started,
          models: enriched.models,
          enrichedCount: enriched.enrichedCount,
        });
        return;
      }

      if (request.method === "POST" && pathname === "/api/shutdown") {
        sendJson(response, 200, { ok: true });
        setImmediate(() => {
          void close();
        });
        return;
      }
    }

    sendJson(response, 404, { error: "Not found." });
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      for (const socket of sockets) socket.destroy();
    });
    resolveClosed();
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : requestedPort;
  const url = `http://127.0.0.1:${port}/`;

  options.onReady?.({ url, port, token });

  return {
    url,
    port,
    token,
    close,
    waitUntilClosed: () => closedPromise,
  };
}

export async function runConfigUi(options: ConfigUiOptions = {}): Promise<void> {
  const handle = await startConfigUiServer(options);
  process.stdout.write(`${APP_TITLE} settings helper running at ${handle.url}\n`);
  process.stdout.write("Press Ctrl+C here or click 'Close helper' in the page when finished.\n");

  if (options.open !== false) {
    openBrowser(handle.url);
  }

  const onSignal = (): void => {
    void handle.close();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    await handle.waitUntilClosed();
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}
