import { setTimeout as delay } from "node:timers/promises";
import { errorMessage, HANDSHAKE_TIMEOUT_MS, isRecord, type McpConnectionOptions, type McpHttpServerSpec, type McpServerSpec, type McpSseServerSpec, type McpStdioServerSpec, requestMessageId } from "./types.js";
import { readBoundedResponseText, readSseEvents } from "./process.js";
import { McpConnectionBase } from "./connectionBase.js";
import { McpAcpConnection, McpStdioConnection } from "./transportLocal.js";

function headersToRecord(headers: readonly { name: string; value: string }[]): Record<string, string> {
  const record: Record<string, string> = {};
  for (const header of headers) {
    if (header.name.trim().length > 0) record[header.name] = header.value;
  }
  return record;
}

class McpHttpConnection extends McpConnectionBase {
  private readonly url: string;
  private readonly configuredHeaders: Record<string, string>;
  private sessionId: string | undefined;
  private sendQueue: Promise<void> = Promise.resolve();
  private readonly requestControllers = new Map<number, AbortController>();

  constructor(
    spec: McpHttpServerSpec,
    log?: (message: string) => void,
    options: McpConnectionOptions = {},
  ) {
    super(spec.name, log, options);
    this.url = spec.url;
    this.configuredHeaders = headersToRecord(spec.headers);
  }

  private buildHeaders(accept: string, includeJson: boolean): Record<string, string> {
    const headers: Record<string, string> = { ...this.configuredHeaders };
    const hasAccept = Object.keys(headers).some((key) => key.toLowerCase() === "accept");
    if (!hasAccept) headers.Accept = accept;
    if (includeJson) headers["Content-Type"] = "application/json";
    if (this.sessionId !== undefined) headers["Mcp-Session-Id"] = this.sessionId;
    return headers;
  }

  private handlePayloadText(text: string): void {
    const trimmed = text.trim();
    if (trimmed.length === 0 || trimmed === "[DONE]") return;
    let payload: unknown;
    try {
      payload = JSON.parse(trimmed);
    } catch {
      this.log?.(`MCP server "${this.name}" sent invalid JSON.`);
      return;
    }
    if (Array.isArray(payload)) {
      for (const entry of payload) this.handleMessage(entry);
    } else {
      this.handleMessage(payload);
    }
  }

  protected override onPendingAborted(id: number): void {
    const controller = this.requestControllers.get(id);
    if (controller !== undefined) {
      this.requestControllers.delete(id);
      controller.abort();
    }
  }

  protected sendJson(message: unknown): void {
    if (this.exited) throw new Error(`MCP server "${this.name}" is closed.`);
    const requestId = requestMessageId(message);
    const requestController = requestId !== undefined ? new AbortController() : undefined;
    if (requestId !== undefined && requestController !== undefined) {
      this.requestControllers.set(requestId, requestController);
    }
    const send = async (): Promise<void> => {
      if (
        this.exited ||
        (requestId !== undefined &&
          (!this.hasPendingRequest(requestId) || requestController?.signal.aborted === true))
      ) {
        if (requestId !== undefined && this.requestControllers.get(requestId) === requestController) {
          this.requestControllers.delete(requestId);
        }
        return;
      }
      try {
        await this.postMessage(message, requestId, requestController);
      } catch (error: unknown) {
        if (requestId !== undefined && this.requestControllers.get(requestId) === requestController) {
          this.requestControllers.delete(requestId);
        }
        this.handlePostFailure(error, requestId, requestController);
      }
    };
    // Replies and cancellations must not wait behind the request they unblock.
    const urgent = isRecord(message) &&
      (message.method === "notifications/cancelled" ||
        (message.method === undefined && message.id !== undefined));
    if (urgent) {
      void send();
      return;
    }
    const task = this.sendQueue.then(send);
    this.sendQueue = task.catch(() => {
      // Keep outbound request headers ordered even if a queued message fails.
    });
  }

  private handlePostFailure(
    error: unknown,
    requestId: number | undefined,
    requestController?: AbortController,
  ): void {
    if (this.closeController.signal.aborted || requestController?.signal.aborted) return;
    const reason = error instanceof Error ? error : new Error(String(error));
    this.log?.(`MCP server "${this.name}" HTTP write failed: ${errorMessage(reason)}`);
    if (requestId !== undefined) this.rejectPending(requestId, reason);
  }

  private async postMessage(
    message: unknown,
    requestId: number | undefined,
    requestController?: AbortController,
  ): Promise<void> {
    const signal =
      requestController !== undefined
        ? AbortSignal.any([this.closeController.signal, requestController.signal])
        : AbortSignal.any([this.closeController.signal, AbortSignal.timeout(HANDSHAKE_TIMEOUT_MS)]);
    const response = await fetch(this.url, {
      method: "POST",
      redirect: "manual",
      headers: this.buildHeaders("application/json, text/event-stream", true),
      body: JSON.stringify(message),
      signal,
    });
    if (!response.ok) {
      const detail = (await readBoundedResponseText(response, 4096).catch(() => "")).slice(0, 500);
      throw new Error(
        `MCP server "${this.name}" returned HTTP ${response.status}${detail.trim().length > 0 ? `: ${detail.trim()}` : ""}`,
      );
    }
    const sessionHeader = response.headers.get("mcp-session-id");
    if (sessionHeader !== null && sessionHeader.length > 0) {
      this.sessionId = sessionHeader;
    }
    // A server can keep an SSE response open while awaiting a client callback.
    // Consume it independently so later POSTs can be sent as soon as headers arrive.
    void this.consumePostResponse(response)
      .catch((error: unknown) => {
        this.handlePostFailure(error, requestId, requestController);
      })
      .finally(() => {
        if (requestId !== undefined && this.requestControllers.get(requestId) === requestController) {
          this.requestControllers.delete(requestId);
        }
      });
  }

  private async consumePostResponse(response: Response): Promise<void> {
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.includes("text/event-stream")) {
      await readSseEvents(response, (_event, data) => {
        this.handlePayloadText(data);
      });
      return;
    }
    if (response.status === 202 || response.status === 204) {
      await readBoundedResponseText(response);
      return;
    }
    const text = await readBoundedResponseText(response);
    if (contentType.includes("json") || text.trim().startsWith("{") || text.trim().startsWith("[")) {
      this.handlePayloadText(text);
    }
  }

  protected override afterInitialized(): void {
    void this.sendQueue
      .then(async () => {
        let reconnecting = false;
        let failures = 0;
        while (!this.exited) {
          const attemptStarted = Date.now();
          try {
            if (await this.openGetStream(reconnecting) === "unsupported") return;
          } catch (error) {
            if (this.closeController.signal.aborted) return;
            this.log?.(`MCP server "${this.name}" GET stream failed: ${errorMessage(error)}`);
          }
          if (this.closeController.signal.aborted) return;
          reconnecting = true;
          if (Date.now() - attemptStarted >= 10_000) failures = 0;
          const waitMs = Math.min(10_000, 250 * 2 ** Math.min(failures++, 6));
          await delay(waitMs, undefined, { signal: this.closeController.signal, ref: false });
        }
      })
      .catch((error: unknown) => {
        if (this.closeController.signal.aborted) return;
        this.log?.(`MCP server "${this.name}" GET stream failed: ${errorMessage(error)}`);
      });
  }

  private async openGetStream(reconnecting: boolean): Promise<"unsupported" | "ended"> {
    const response = await fetch(this.url, {
      method: "GET",
      redirect: "manual",
      headers: this.buildHeaders("text/event-stream", false),
      signal: this.closeController.signal,
    });
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (response.status === 405 || response.status === 501) {
      await readBoundedResponseText(response, 4096).catch(() => "");
      return "unsupported";
    }
    if (!response.ok || !contentType.includes("text/event-stream")) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`MCP server "${this.name}" GET stream returned HTTP ${response.status} without an event stream.`);
    }
    // Notifications may have been missed while disconnected.
    if (reconnecting) this.notifyToolsChanged();
    await readSseEvents(response, (_event, data) => {
      this.handlePayloadText(data);
    });
    return "ended";
  }

  protected closeTransport(): void {
    this.requestControllers.clear();
    // Aborting closeController stops active fetches.
  }
}

class McpSseConnection extends McpConnectionBase {
  private readonly streamUrl: string;
  private readonly configuredHeaders: Record<string, string>;
  private endpointUrl: string | undefined;
  private readonly endpointReady: Promise<void>;
  private resolveEndpoint: () => void = () => {};
  private rejectEndpoint: (error: Error) => void = () => {};
  private readonly requestControllers = new Map<number, AbortController>();

  constructor(
    spec: McpSseServerSpec,
    log?: (message: string) => void,
    options: McpConnectionOptions = {},
  ) {
    super(spec.name, log, options);
    this.streamUrl = spec.url;
    this.configuredHeaders = headersToRecord(spec.headers);
    this.endpointReady = new Promise<void>((resolve, reject) => {
      this.resolveEndpoint = resolve;
      this.rejectEndpoint = reject;
    });
    this.endpointReady.catch(() => {
      // Errors are reported through pending requests and the connection state.
    });
    void this.openSseStream();
  }

  private buildHeaders(includeJson: boolean): Record<string, string> {
    const headers: Record<string, string> = { ...this.configuredHeaders };
    const hasAccept = Object.keys(headers).some((key) => key.toLowerCase() === "accept");
    if (!hasAccept) headers.Accept = "text/event-stream";
    if (includeJson) headers["Content-Type"] = "application/json";
    return headers;
  }

  private handlePayloadText(text: string): void {
    const trimmed = text.trim();
    if (trimmed.length === 0 || trimmed === "[DONE]") return;
    let payload: unknown;
    try {
      payload = JSON.parse(trimmed);
    } catch {
      this.log?.(`MCP server "${this.name}" sent invalid JSON.`);
      return;
    }
    if (Array.isArray(payload)) {
      for (const entry of payload) this.handleMessage(entry);
    } else {
      this.handleMessage(payload);
    }
  }

  private async openSseStream(): Promise<void> {
    try {
      const response = await fetch(this.streamUrl, {
        method: "GET",
        redirect: "manual",
        headers: this.buildHeaders(false),
        signal: this.closeController.signal,
      });
      if (!response.ok) {
        const detail = (await readBoundedResponseText(response, 4096).catch(() => "")).slice(0, 500);
        throw new Error(
          `MCP server "${this.name}" SSE endpoint returned HTTP ${response.status}${detail.trim().length > 0 ? `: ${detail.trim()}` : ""}`,
        );
      }
      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      if (!contentType.includes("text/event-stream")) {
        throw new Error(`MCP server "${this.name}" SSE endpoint did not return text/event-stream.`);
      }
      await readSseEvents(response, (event, data) => {
        if (event === "endpoint") {
          const trimmed = data.trim();
          if (trimmed.length > 0) {
            const endpoint = new URL(trimmed, this.streamUrl);
            if (endpoint.origin !== new URL(this.streamUrl).origin) {
              throw new Error(`MCP server "${this.name}" sent a cross-origin SSE endpoint.`);
            }
            this.endpointUrl = endpoint.toString();
            this.resolveEndpoint();
          }
          return;
        }
        this.handlePayloadText(data);
      });
      if (!this.exited && !this.closeController.signal.aborted) {
        const error = new Error(`MCP server "${this.name}" SSE stream closed.`);
        this.rejectEndpoint(error);
        this.markClosed(error);
      }
    } catch (error) {
      if (this.closeController.signal.aborted) return;
      const reason = error instanceof Error ? error : new Error(String(error));
      this.rejectEndpoint(reason);
      this.markClosed(reason);
    }
  }

  protected override onPendingAborted(id: number): void {
    const controller = this.requestControllers.get(id);
    if (controller !== undefined) {
      this.requestControllers.delete(id);
      controller.abort();
    }
  }

  protected sendJson(message: unknown): void {
    if (this.exited) throw new Error(`MCP server "${this.name}" is closed.`);
    const requestId = requestMessageId(message);
    const controller = requestId === undefined ? undefined : new AbortController();
    if (requestId !== undefined && controller !== undefined) this.requestControllers.set(requestId, controller);
    void (async () => {
      try {
        await this.endpointReady;
        if (controller?.signal.aborted || (requestId !== undefined && !this.hasPendingRequest(requestId))) return;
        if (this.exited || this.endpointUrl === undefined) {
          throw new Error(`MCP server "${this.name}" is closed.`);
        }
        const response = await fetch(this.endpointUrl, {
          method: "POST",
          redirect: "manual",
          headers: this.buildHeaders(true),
          body: JSON.stringify(message),
          signal: controller === undefined
            ? AbortSignal.any([this.closeController.signal, AbortSignal.timeout(HANDSHAKE_TIMEOUT_MS)])
            : AbortSignal.any([this.closeController.signal, controller.signal]),
        });
        if (!response.ok) {
          const detail = (await readBoundedResponseText(response, 4096).catch(() => "")).slice(0, 500);
          throw new Error(
            `MCP server "${this.name}" message endpoint returned HTTP ${response.status}${detail.trim().length > 0 ? `: ${detail.trim()}` : ""}`,
          );
        }
        const text = await readBoundedResponseText(response);
        const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
        if (contentType.includes("json") || text.trim().startsWith("{") || text.trim().startsWith("[")) {
          this.handlePayloadText(text);
        }
      } catch (error) {
        if (this.closeController.signal.aborted || controller?.signal.aborted) return;
        const reason = error instanceof Error ? error : new Error(String(error));
        this.log?.(`MCP server "${this.name}" SSE write failed: ${errorMessage(reason)}`);
        if (requestId !== undefined) this.rejectPending(requestId, reason);
      } finally {
        if (requestId !== undefined && this.requestControllers.get(requestId) === controller) this.requestControllers.delete(requestId);
      }
    })();
  }

  protected closeTransport(): void {
    // Aborting closeController stops the SSE fetch.
    this.requestControllers.clear();
  }
}

export function createConnection(
  spec: McpServerSpec,
  cwd: string,
  log: ((message: string) => void) | undefined,
  options: McpConnectionOptions,
): McpConnectionBase {
  if (spec.transport === "acp") return new McpAcpConnection(spec, log, options);
  if (spec.transport === "http") return new McpHttpConnection(spec, log, options);
  if (spec.transport === "sse") return new McpSseConnection(spec, log, options);
  return new McpStdioConnection(spec as McpStdioServerSpec, cwd, log, options);
}
