import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { abortError } from "../abort.js";
import { truncateMiddle } from "../tools.js";
import { APP_NAME, VERSION } from "../version.js";
import { errorMessage, HANDSHAKE_TIMEOUT_MS, isRecord, MAX_MCP_MESSAGE_CHARS, type McpAcpServerSpec, type McpAcpTransport, type McpConnectionOptions, type McpRequestScope, type McpStdioServerSpec } from "./types.js";
import { spawnMcpProcess, terminateProcessTree } from "./process.js";
import { McpConnectionBase } from "./connectionBase.js";

/** ACP's current MCP binding uses independent, stateless MCP requests. */
export class McpAcpConnection extends McpConnectionBase {
  private readonly transport: McpAcpTransport;
  private readonly serverId: string;
  private legacyConnectionId: string | undefined;

  constructor(spec: McpAcpServerSpec, log: ((message: string) => void) | undefined, options: McpConnectionOptions) {
    super(spec.name, log, options);
    if (options.acpTransport === undefined) throw new Error("MCP over ACP requires an ACP client connection.");
    this.transport = options.acpTransport;
    this.serverId = spec.serverId;
  }

  protected sendJson(message: unknown): void {
    if (this.legacyConnectionId === undefined || !isRecord(message) || typeof message.method !== "string") return;
    // The older T3 bridge only accepts client notifications; it cannot route MCP responses.
    if (message.id !== undefined) return;
    void this.transport.notify("mcp/message", {
      connectionId: this.legacyConnectionId,
      method: message.method,
      params: message.params,
    }).catch(() => {});
  }

  protected closeTransport(): void {
    this.closeController.abort();
    if (this.legacyConnectionId === undefined) return;
    const connectionId = this.legacyConnectionId;
    this.legacyConnectionId = undefined;
    void this.transport.request("mcp/disconnect", { connectionId }, AbortSignal.timeout(5_000)).catch(() => {});
  }

  override async initialize(timeoutMs = HANDSHAKE_TIMEOUT_MS, signal?: AbortSignal): Promise<void> {
    const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs), this.closeController.signal];
    if (signal !== undefined) signals.push(signal);
    const combinedSignal = AbortSignal.any(signals);
    if (this.transport.allowLegacyT3) {
      // T3's deployed connection-oriented bridge reports an internal error for
      // the newer envelope, so detect that bridge by trying its connect method.
      let connected: unknown;
      let hasLegacyBridge = true;
      try {
        connected = await this.transport.request("mcp/connect", { serverId: this.serverId }, combinedSignal);
      } catch (error) {
        const code = isRecord(error) ? error.code : undefined;
        if (code !== -32601 && code !== -32602) throw error;
        hasLegacyBridge = false;
      }
      if (hasLegacyBridge) {
        if (!isRecord(connected) || typeof connected.connectionId !== "string") {
          throw new Error(`MCP server "${this.name}" returned an invalid connection ID.`);
        }
        if (this.closeController.signal.aborted || combinedSignal.aborted) {
          void this.transport
            .request("mcp/disconnect", { connectionId: connected.connectionId }, AbortSignal.timeout(5_000))
            .catch(() => {});
          throw abortError();
        }
        this.legacyConnectionId = connected.connectionId;
        // The old bridge cannot forward server-initiated requests back to us.
        delete this.clientCapabilities.roots;
        delete this.clientCapabilities.elicitation;
        delete this.clientCapabilities.sampling;
        await super.initialize(timeoutMs, combinedSignal);
        return;
      }
    }
    const result = await this.request("server/discover", {}, { timeoutMs, signal: combinedSignal });
    if (!isRecord(result) || !Array.isArray(result.supportedVersions) || !result.supportedVersions.includes("2026-07-28")) {
      throw new Error(`MCP server "${this.name}" does not support the required stateless protocol version.`);
    }
    this.serverCapabilities = isRecord(result.capabilities) ? result.capabilities : {};
  }

  protected override async request(
    method: string,
    params: unknown,
    options: { timeoutMs?: number; signal?: AbortSignal; scope?: McpRequestScope } = {},
  ): Promise<unknown> {
    if (this.exited) throw new Error(`MCP server "${this.name}" is closed.`);
    const signals = [this.closeController.signal];
    if (options.signal !== undefined) signals.push(options.signal);
    const baseSignal = AbortSignal.any(signals);
    const roundSignal = (): AbortSignal =>
      options.timeoutMs === undefined
        ? baseSignal
        : AbortSignal.any([baseSignal, AbortSignal.timeout(options.timeoutMs)]);
    if (baseSignal.aborted) throw abortError();
    if (this.legacyConnectionId !== undefined) {
      return await this.transport.request("mcp/message", { connectionId: this.legacyConnectionId, method, params }, roundSignal());
    }
    const originalParams = isRecord(params) ? params : {};
    let continuation: Record<string, unknown> = {};
    for (let round = 0; round < 10; round++) {
      const response = await this.transport.request("mcp/message", {
        serverId: this.serverId,
        requestId: randomUUID(),
        ...(options.scope ?? {}),
        method,
        params: {
          ...originalParams,
          ...continuation,
          _meta: {
            ...(isRecord(originalParams._meta) ? originalParams._meta : {}),
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": this.clientCapabilities,
            "io.modelcontextprotocol/clientInfo": { name: APP_NAME, version: VERSION },
          },
        },
      }, roundSignal());
      if (!isRecord(response) || (!Object.hasOwn(response, "result") && !Object.hasOwn(response, "error"))) {
        throw new Error(`MCP server "${this.name}" returned an invalid ACP outcome.`);
      }
      if (!Object.hasOwn(response, "result")) {
        const error = isRecord(response.error) ? response.error : {};
        throw new Error(`MCP server "${this.name}" error: ${typeof error.message === "string" ? error.message : "Unknown error"}`);
      }
      const result = response.result;
      if (!isRecord(result) || result.resultType !== "input_required") return result;
      if ((result.inputRequests !== undefined && !isRecord(result.inputRequests)) ||
          (result.requestState !== undefined && typeof result.requestState !== "string") ||
          (result.inputRequests === undefined && result.requestState === undefined)) {
        throw new Error(`MCP server "${this.name}" returned invalid input requests.`);
      }
      const inputResponses: Record<string, unknown> = {};
      for (const [id, input] of Object.entries(isRecord(result.inputRequests) ? result.inputRequests : {})) {
        if (!isRecord(input) || typeof input.method !== "string") throw new Error("Invalid MCP input request.");
        const inputParams = isRecord(input.params) ? input.params : {};
        if (input.method === "roots/list") {
          inputResponses[id] = { roots: this.roots };
        } else if (input.method === "sampling/createMessage" && this.samplingHandler !== undefined) {
          inputResponses[id] = await this.samplingHandler(
            inputParams,
            baseSignal,
            this.activeCallSessionIds.at(-1) ?? options.scope?.sessionId,
          );
        } else if (input.method === "elicitation/create") {
          const active = this.activeElicitors.find((entry) => !entry.signal.aborted);
          inputResponses[id] = active === undefined ? { action: "decline" } : await active.handler({
            message: typeof inputParams.message === "string" ? inputParams.message : "The tool needs your input.",
            ...(typeof inputParams.mode === "string" ? { mode: inputParams.mode } : {}),
            ...(inputParams.requestedSchema === undefined ? {} : { requestedSchema: inputParams.requestedSchema }),
            ...(typeof inputParams.url === "string" ? { url: inputParams.url } : {}),
            ...(typeof inputParams.elicitationId === "string" ? { elicitationId: inputParams.elicitationId } : {}),
          }, baseSignal);
        } else {
          throw new Error(`Unsupported MCP input request: ${input.method}`);
        }
      }
      continuation = { inputResponses, ...(result.requestState === undefined ? {} : { requestState: result.requestState }) };
    }
    throw new Error(`MCP server "${this.name}" exceeded the interactive request limit.`);
  }
}

export class McpStdioConnection extends McpConnectionBase {
  private readonly child: ChildProcessWithoutNullStreams;
  private buffer = "";
  private stderrTail = "";

  constructor(
    spec: McpStdioServerSpec,
    cwd: string,
    log?: (message: string) => void,
    options: McpConnectionOptions = {},
  ) {
    super(spec.name, log, options);
    this.child = spawnMcpProcess(spec, cwd);
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    const consumeStdout = (text: string): void => {
      this.buffer += text;
      if (this.buffer.length > MAX_MCP_MESSAGE_CHARS) {
        this.log?.(
          `MCP server "${this.name}" stdout buffer exceeded the maximum message size.`,
        );
        this.buffer = "";
        this.close();
        return;
      }
      // Large JSON lines can arrive in many chunks; join and parse them only once.
      if (!text.includes("\n")) return;
      let newlineAt = this.buffer.indexOf("\n");
      while (newlineAt >= 0) {
        const line = this.buffer.slice(0, newlineAt);
        this.buffer = this.buffer.slice(newlineAt + 1);
        const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
        if (trimmed.trim().length === 0) {
          newlineAt = this.buffer.indexOf("\n");
          continue;
        }
        let message: unknown;
        try {
          message = JSON.parse(trimmed);
        } catch {
          this.log?.(`MCP server "${this.name}" sent invalid JSON.`);
          newlineAt = this.buffer.indexOf("\n");
          continue;
        }
        this.handleMessage(message);
        newlineAt = this.buffer.indexOf("\n");
      }
    };
    this.child.stdout.on("data", (chunk: Buffer | string) => {
      consumeStdout(typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk));
    });
    this.child.stderr.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : stderrDecoder.write(chunk);
      this.stderrTail = `${this.stderrTail}${text}`.slice(-4000);
    });
    this.child.stdin.on("error", () => {
      // The close or error handler reports the failure through pending requests.
    });
    this.child.stdout.on("error", () => {
      // The close or error handler reports the failure through pending requests.
    });
    this.child.stderr.on("error", () => {
      // The close or error handler reports the failure through pending requests.
    });
    this.child.on("error", (error) => {
      this.markClosed(new Error(`MCP server "${this.name}" failed to start: ${errorMessage(error)}`));
    });
    this.child.on("close", (code, signal) => {
      const stdoutTail = stdoutDecoder.end();
      if (stdoutTail.length > 0) consumeStdout(stdoutTail);
      const stderrTail = stderrDecoder.end();
      if (stderrTail.length > 0) {
        this.stderrTail = `${this.stderrTail}${stderrTail}`.slice(-4000);
      }
      if (this.stderrTail.trim().length > 0) {
        this.log?.(`MCP server "${this.name}" stderr: ${truncateMiddle(this.stderrTail.trim(), 1200)}`);
      }
      this.markClosed(
        new Error(
          `MCP server "${this.name}" exited${code === null ? "" : ` with code ${code}`}${signal === null ? "" : ` (${signal})`}.`,
        ),
      );
    });
  }

  protected sendJson(message: unknown): void {
    if (this.exited) throw new Error(`MCP server "${this.name}" is closed.`);
    this.child.stdin.write(`${JSON.stringify(message)}\n`, "utf8", (error) => {
      if (error !== null && error !== undefined) {
        this.log?.(`MCP server "${this.name}" write failed: ${errorMessage(error)}`);
      }
    });
  }

  protected closeTransport(): void {
    try {
      this.child.stdin.end();
    } catch {
      // The pipe may already be closed.
    }
    terminateProcessTree(this.child.pid);
  }
}
