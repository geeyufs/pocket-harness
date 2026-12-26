import { abortError } from "../abort.js";
import type { ElicitationRequest, ElicitationResponse, McpCallOutcome } from "../types.js";
import { APP_NAME, VERSION } from "../version.js";
import { errorMessage, HANDSHAKE_TIMEOUT_MS, isRecord, MAX_MCP_PAGES, MCP_PROTOCOL_VERSION, type McpConnectionOptions, type McpRemotePrompt, type McpRemoteResource, type McpRemoteTool, type McpRequestScope, type McpRoot, parseRemotePrompt, parseRemoteResource, parseRemoteTool, type PendingMcpRequest } from "./types.js";
import { boundMcpOutcome, convertMcpCallResult } from "./convert.js";

export abstract class McpConnectionBase {
  readonly name: string;
  protected readonly log?: (message: string) => void;
  private readonly pending = new Map<number, PendingMcpRequest>();
  private nextId = 1;
  protected exited = false;
  protected readonly closeController = new AbortController();
  protected readonly clientCapabilities: Record<string, unknown>;
  protected serverCapabilities: Record<string, unknown> = {};
  protected roots: McpRoot[];
  protected readonly samplingHandler:
    | ((request: unknown, signal: AbortSignal, callerSessionId?: string) => Promise<unknown>)
    | undefined;
  private toolsChangedListener: (() => void) | undefined;
  protected readonly activeElicitors: Array<{
    handler: (request: ElicitationRequest, signal: AbortSignal) => Promise<ElicitationResponse>;
    signal: AbortSignal;
  }> = [];
  private readonly activeCallSignals: AbortSignal[] = [];
  protected readonly activeCallSessionIds: Array<string | undefined> = [];
  private toolCallQueue: Promise<void> = Promise.resolve();

  constructor(
    name: string,
    log?: (message: string) => void,
    options: McpConnectionOptions = {},
  ) {
    this.name = name;
    this.log = log;
    this.roots = [...(options.roots ?? [])];
    this.samplingHandler = options.sampling;
    const capabilities: Record<string, unknown> = {
      roots: { listChanged: true },
    };
    if (options.elicitation === true || options.elicitationUrl === true) {
      capabilities.elicitation = {
        ...(options.elicitation === true ? { form: {} } : {}),
        ...(options.elicitationUrl === true ? { url: {} } : {}),
      };
    }
    if (options.sampling !== undefined) {
      capabilities.sampling = {};
    }
    this.clientCapabilities = capabilities;
  }

  protected abstract sendJson(message: unknown): void;
  protected abstract closeTransport(): void;

  protected afterInitialized(): void {
    // Subclasses can open persistent transport streams here.
  }

  protected markClosed(reason: Error): void {
    if (this.exited) return;
    this.exited = true;
    this.closeController.abort();
    for (const pending of this.pending.values()) pending.reject(reason);
    this.pending.clear();
  }

  protected onPendingAborted(_id: number): void {
    // Subclasses can abort transport work tied to a removed request.
  }

  protected rejectPending(id: number, reason: Error): void {
    const pending = this.pending.get(id);
    if (pending === undefined) return;
    this.pending.delete(id);
    pending.reject(reason);
  }

  protected hasPendingRequest(id: number): boolean {
    return this.pending.has(id);
  }

  protected handleMessage(message: unknown): void {
    if (!isRecord(message)) return;
    if (typeof message.method === "string") {
      const hasId = message.id !== undefined && message.id !== null;
      if (hasId) {
        if (message.method === "ping") {
          this.respond(message.id, {});
        } else if (message.method === "roots/list") {
          this.respond(message.id, { roots: this.roots });
        } else if (message.method === "elicitation/create") {
          void this.handleElicitationRequest(message.id, message.params);
        } else if (message.method === "sampling/createMessage") {
          void this.handleSamplingRequest(message.id, message.params);
        } else {
          this.respondError(message.id, -32601, `Method not found: ${message.method}`);
        }
      } else if (message.method === "notifications/tools/list_changed") {
        this.notifyToolsChanged();
      }
      return;
    }
    this.handleClientResponse(message);
  }

  private createCallbackSignal(signals: readonly AbortSignal[]): {
    signal: AbortSignal;
    cleanup: () => void;
  } {
    const unique = [...new Set(signals)];
    if (unique.length === 0) {
      return { signal: this.closeController.signal, cleanup: () => {} };
    }
    if (unique.length === 1) {
      return { signal: unique[0]!, cleanup: () => {} };
    }
    const controller = new AbortController();
    const check = () => {
      if (this.closeController.signal.aborted || unique.every((entry) => entry.aborted)) {
        controller.abort();
      }
    };
    check();
    if (controller.signal.aborted) {
      return { signal: controller.signal, cleanup: () => {} };
    }
    this.closeController.signal.addEventListener("abort", check, { once: true });
    for (const entry of unique) {
      entry.addEventListener("abort", check, { once: true });
    }
    return {
      signal: controller.signal,
      cleanup: () => {
        this.closeController.signal.removeEventListener("abort", check);
        for (const entry of unique) {
          entry.removeEventListener("abort", check);
        }
      },
    };
  }

  private async handleElicitationRequest(id: unknown, rawParams: unknown): Promise<void> {
    const params = isRecord(rawParams) ? rawParams : {};
    const request: ElicitationRequest = {
      message: typeof params.message === "string" ? params.message : "The tool needs your input.",
      ...(typeof params.mode === "string" ? { mode: params.mode } : {}),
      ...(params.requestedSchema !== undefined ? { requestedSchema: params.requestedSchema } : {}),
      ...(typeof params.url === "string" ? { url: params.url } : {}),
      ...(typeof params.elicitationId === "string" ? { elicitationId: params.elicitationId } : {}),
    };
    const active = this.activeElicitors.find((entry) => !entry.signal.aborted);
    if (active === undefined) {
      this.respond(id, { action: "decline" });
      return;
    }
    const { signal, cleanup } = this.createCallbackSignal(
      this.activeElicitors.map((entry) => entry.signal),
    );
    try {
      const response = await active.handler(request, signal);
      this.respond(id, {
        action: response.action,
        ...(response.content === undefined ? {} : { content: response.content }),
      });
    } catch (error) {
      if (signal.aborted) {
        this.respond(id, { action: "cancel" });
        return;
      }
      this.respondError(id, -32603, `Elicitation failed: ${errorMessage(error)}`);
    } finally {
      cleanup();
    }
  }

  private async handleSamplingRequest(id: unknown, rawParams: unknown): Promise<void> {
    const handler = this.samplingHandler;
    if (handler === undefined) {
      this.respondError(id, -32601, "Sampling is not supported by this client.");
      return;
    }
    const { signal, cleanup } = this.createCallbackSignal(this.activeCallSignals);
    const callerSessionId = this.activeCallSessionIds.at(-1);
    try {
      const result = await handler(rawParams, signal, callerSessionId);
      if (!isRecord(result)) {
        this.respondError(id, -32603, "Sampling returned an invalid result.");
        return;
      }
      this.respond(id, result);
    } catch (error) {
      if (signal.aborted) {
        this.respondError(id, -32800, "Sampling cancelled.");
        return;
      }
      this.respondError(id, -32603, `Sampling failed: ${errorMessage(error)}`);
    } finally {
      cleanup();
    }
  }

  private handleClientResponse(message: Record<string, unknown>): void {
    if (typeof message.id !== "number") return;
    const pending = this.pending.get(message.id);
    if (pending === undefined) return;
    this.pending.delete(message.id);
    if (message.error !== undefined) {
      const errorRecord = isRecord(message.error) ? message.error : {};
      const detail =
        typeof errorRecord.message === "string"
          ? errorRecord.message
          : JSON.stringify(message.error);
      pending.reject(new Error(`MCP server "${this.name}" error: ${detail}`));
      return;
    }
    pending.resolve(message.result);
  }

  private notify(method: string, params: unknown): void {
    if (this.exited) return;
    try {
      this.sendJson({ jsonrpc: "2.0", method, params });
    } catch {
      // The connection is closing.
    }
  }

  protected respond(id: unknown, result: Record<string, unknown>): void {
    if (this.exited) return;
    try {
      this.sendJson({ jsonrpc: "2.0", id, result });
    } catch {
      // The connection is closing.
    }
  }

  protected respondError(id: unknown, code: number, message: string): void {
    if (this.exited) return;
    try {
      this.sendJson({ jsonrpc: "2.0", id, error: { code, message } });
    } catch {
      // The connection is closing.
    }
  }

  protected request(
    method: string,
    params: unknown,
    options: { timeoutMs?: number; signal?: AbortSignal; scope?: McpRequestScope } = {},
  ): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      if (this.exited) {
        reject(new Error(`MCP server "${this.name}" is closed.`));
        return;
      }
      if (options.signal?.aborted) {
        reject(abortError());
        return;
      }
      let timer: NodeJS.Timeout | undefined;
      let abortListener: (() => void) | undefined;
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        if (options.signal !== undefined && abortListener !== undefined) {
          options.signal.removeEventListener("abort", abortListener);
        }
      };
      const pending: PendingMcpRequest = {
        resolve: (value) => {
          cleanup();
          resolve(value);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      };
      this.pending.set(id, pending);
      if (options.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          this.onPendingAborted(id);
          pending.reject(
            new Error(`MCP server "${this.name}" ${method} timed out after ${options.timeoutMs} ms.`),
          );
        }, options.timeoutMs);
        timer.unref?.();
      }
      if (options.signal !== undefined) {
        abortListener = () => {
          if (!this.pending.delete(id)) return;
          this.onPendingAborted(id);
          this.notify("notifications/cancelled", {
            requestId: id,
            reason: "Cancelled by user",
          });
          pending.reject(abortError());
        };
        options.signal.addEventListener("abort", abortListener, { once: true });
      }
      try {
        this.sendJson({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        if (this.pending.delete(id)) {
          this.onPendingAborted(id);
          pending.reject(error instanceof Error ? error : new Error(String(error)));
        }
      }
    });
  }

  setToolsChangedListener(listener: () => void): void {
    this.toolsChangedListener = listener;
  }

  protected notifyToolsChanged(): void {
    this.toolsChangedListener?.();
  }

  updateRoots(roots: readonly McpRoot[]): void {
    this.roots = [...roots];
    this.notify("notifications/roots/list_changed", {});
  }

  supportsResources(): boolean {
    return Object.hasOwn(this.serverCapabilities, "resources");
  }

  supportsTools(): boolean {
    return Object.hasOwn(this.serverCapabilities, "tools");
  }

  supportsPrompts(): boolean {
    return Object.hasOwn(this.serverCapabilities, "prompts");
  }

  async initialize(timeoutMs = HANDSHAKE_TIMEOUT_MS, signal?: AbortSignal): Promise<void> {
    const result = await this.request(
      "initialize",
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: this.clientCapabilities,
        clientInfo: { name: APP_NAME, version: VERSION },
      },
      { timeoutMs, ...(signal === undefined ? {} : { signal }) },
    );
    this.serverCapabilities =
      isRecord(result) && isRecord(result.capabilities) ? result.capabilities : {};
    this.notify("notifications/initialized", {});
    this.afterInitialized();
  }

  async listTools(signal?: AbortSignal): Promise<McpRemoteTool[]> {
    const tools: McpRemoteTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_MCP_PAGES; page++) {
      const result = await this.request(
        "tools/list",
        cursor === undefined ? {} : { cursor },
        { timeoutMs: HANDSHAKE_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) },
      );
      if (!isRecord(result) || !Array.isArray(result.tools)) {
        throw new Error(`MCP server "${this.name}" returned an invalid tools/list response.`);
      }
      for (const rawTool of result.tools) {
        const parsed = parseRemoteTool(rawTool);
        if (parsed !== undefined) tools.push(parsed);
      }
      if (typeof result.nextCursor !== "string" || result.nextCursor.length === 0) {
        return tools;
      }
      cursor = result.nextCursor;
    }
    return tools;
  }

  async listResources(signal?: AbortSignal, scope?: McpRequestScope): Promise<McpRemoteResource[]> {
    const resources: McpRemoteResource[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_MCP_PAGES; page++) {
      const result = await this.request(
        "resources/list",
        cursor === undefined ? {} : { cursor },
        { timeoutMs: HANDSHAKE_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }), ...(scope === undefined ? {} : { scope }) },
      );
      if (!isRecord(result) || !Array.isArray(result.resources)) {
        throw new Error(`MCP server "${this.name}" returned an invalid resources/list response.`);
      }
      for (const rawResource of result.resources) {
        const parsed = parseRemoteResource(rawResource);
        if (parsed !== undefined) resources.push(parsed);
      }
      if (typeof result.nextCursor !== "string" || result.nextCursor.length === 0) {
        return resources;
      }
      cursor = result.nextCursor;
    }
    return resources;
  }

  async readResource(uri: string, signal?: AbortSignal, scope?: McpRequestScope,
    elicit?: (request: ElicitationRequest, signal: AbortSignal) => Promise<ElicitationResponse>): Promise<unknown> {
    const run = () => this.request(
      "resources/read",
      { uri },
      { timeoutMs: HANDSHAKE_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }), ...(scope === undefined ? {} : { scope }) },
    );
    return signal === undefined ? await run() : await this.runInteractive(signal, elicit, run);
  }

  async listPrompts(signal?: AbortSignal, scope?: McpRequestScope): Promise<McpRemotePrompt[]> {
    const prompts: McpRemotePrompt[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_MCP_PAGES; page++) {
      const result = await this.request(
        "prompts/list",
        cursor === undefined ? {} : { cursor },
        { timeoutMs: HANDSHAKE_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }), ...(scope === undefined ? {} : { scope }) },
      );
      if (!isRecord(result) || !Array.isArray(result.prompts)) {
        throw new Error(`MCP server "${this.name}" returned an invalid prompts/list response.`);
      }
      for (const rawPrompt of result.prompts) {
        const parsed = parseRemotePrompt(rawPrompt);
        if (parsed !== undefined) prompts.push(parsed);
      }
      if (typeof result.nextCursor !== "string" || result.nextCursor.length === 0) {
        return prompts;
      }
      cursor = result.nextCursor;
    }
    return prompts;
  }

  async getPrompt(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    scope?: McpRequestScope,
    elicit?: (request: ElicitationRequest, signal: AbortSignal) => Promise<ElicitationResponse>,
  ): Promise<unknown> {
    const run = () => this.request(
      "prompts/get",
      { name, arguments: args },
      { ...(signal === undefined ? {} : { signal }), ...(scope === undefined ? {} : { scope }) },
    );
    return signal === undefined ? await run() : await this.runInteractive(signal, elicit, run);
  }

  private serializeToolCall<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    if (signal.aborted) return Promise.reject(abortError());
    const previous = this.toolCallQueue;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.toolCallQueue = previous.then(
      () => gate,
      () => gate,
    );
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const onAbortWhileQueued = () => {
        if (settled) return;
        settled = true;
        release();
        reject(abortError());
      };
      signal.addEventListener("abort", onAbortWhileQueued, { once: true });
      void previous.then(
        () => {
          signal.removeEventListener("abort", onAbortWhileQueued);
          if (settled) return;
          if (signal.aborted) {
            settled = true;
            release();
            reject(abortError());
            return;
          }
          run().then(
            (value) => {
              if (!settled) {
                settled = true;
                resolve(value);
              }
              release();
            },
            (error) => {
              if (!settled) {
                settled = true;
                reject(error);
              }
              release();
            },
          );
        },
        () => {
          signal.removeEventListener("abort", onAbortWhileQueued);
          if (!settled) {
            settled = true;
            reject(abortError());
          }
          release();
        },
      );
    });
  }

  private async runInteractive<T>(
    signal: AbortSignal,
    elicit: ((request: ElicitationRequest, signal: AbortSignal) => Promise<ElicitationResponse>) | undefined,
    run: () => Promise<T>,
    callerSessionId?: string,
  ): Promise<T> {
    const canElicit = this.clientCapabilities.elicitation !== undefined && elicit !== undefined;
    const needsSerialization =
      this.clientCapabilities.elicitation !== undefined ||
      this.samplingHandler !== undefined ||
      elicit !== undefined;
    const execute = async (): Promise<T> => {
      const entry = canElicit ? { handler: elicit, signal } : undefined;
      this.activeCallSignals.push(signal);
      this.activeCallSessionIds.push(callerSessionId);
      if (entry !== undefined) this.activeElicitors.push(entry);
      try {
        return await run();
      } finally {
        const signalIndex = this.activeCallSignals.indexOf(signal);
        if (signalIndex >= 0) this.activeCallSignals.splice(signalIndex, 1);
        this.activeCallSessionIds.pop();
        if (entry !== undefined) {
          const index = this.activeElicitors.indexOf(entry);
          if (index >= 0) this.activeElicitors.splice(index, 1);
        }
      }
    };
    return needsSerialization ? await this.serializeToolCall(signal, execute) : await execute();
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    elicit?: (request: ElicitationRequest, signal: AbortSignal) => Promise<ElicitationResponse>,
    scope?: McpRequestScope,
    callerSessionId?: string,
  ): Promise<McpCallOutcome> {
    return await this.runInteractive(signal, elicit, async () => {
      const result = await this.request("tools/call", { name: toolName, arguments: args },
        { signal, ...(scope === undefined ? {} : { scope }) });
      return boundMcpOutcome(await convertMcpCallResult(result, toolName, signal));
    }, callerSessionId ?? scope?.sessionId);
  }

  close(): void {
    if (this.exited) return;
    this.markClosed(new Error(`MCP server "${this.name}" closed.`));
    this.closeTransport();
  }
}
