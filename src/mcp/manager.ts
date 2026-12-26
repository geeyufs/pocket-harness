import { TOOL_DEFINITIONS } from "../tools.js";
import type { McpToolBinding, ToolDefinition } from "../types.js";
import { errorMessage, HANDSHAKE_TIMEOUT_MS, isRecord, type McpConnectOptions, type McpRemoteTool, type McpRoot, type McpServerSpec } from "./types.js";
import { McpConnectionBase } from "./connectionBase.js";
import { createConnection } from "./transportHttp.js";
import { boundMcpOutcome, convertPromptResult, convertResourceReadResult, humanizeToolName, inferMcpToolKind, limitToolName, normalizeInputSchema, sanitizeToolName, textOutcome, uniqueModelToolName } from "./convert.js";

interface ConnectionToolSet {
  connection: McpConnectionBase;
  tools: McpRemoteTool[];
}

interface SessionConnectionEntry {
  connection: McpConnectionBase;
  tools: McpRemoteTool[];
}

interface SessionMcpState {
  sessionId: string;
  connections: SessionConnectionEntry[];
  roots: McpRoot[];
  onToolsChanged?: (bindings: McpToolBinding[]) => void;
  rebuildChain: Promise<void>;
}

function buildBindings(
  sets: readonly ConnectionToolSet[],
  initialReserved?: ReadonlySet<string>,
): McpToolBinding[] {
  const reserved = new Set(
    initialReserved ?? TOOL_DEFINITIONS.map((tool) => tool.function.name),
  );
  const bindings: McpToolBinding[] = [];
  for (const { connection, tools } of sets) {
    for (const tool of tools) {
      let baseName = sanitizeToolName(tool.name);
      if (reserved.has(limitToolName(baseName))) {
        baseName = `${sanitizeToolName(connection.name)}__${baseName}`;
      }
      const modelName = uniqueModelToolName(baseName, reserved);
      reserved.add(modelName);
      const description =
        tool.description !== undefined && tool.description.trim().length > 0
          ? tool.description
          : `Tool "${tool.name}" from MCP server "${connection.name}".`;
      const definition: ToolDefinition = {
        type: "function",
        function: {
          name: modelName,
          description,
          parameters: normalizeInputSchema(tool.inputSchema),
        },
      };
      const readOnly = isRecord(tool.annotations) && tool.annotations.readOnlyHint === true;
      bindings.push({
        modelName,
        serverName: connection.name,
        mcpName: tool.name,
        title: tool.title ?? humanizeToolName(tool.name),
        kind: inferMcpToolKind(tool),
        readOnly,
        requiresPermission: !readOnly,
        definition,
        call: (args, signal, elicit, scope, callerSessionId) =>
          connection.callTool(tool.name, args, signal, elicit, scope, callerSessionId),
      });
    }
  }
  return bindings;
}

function requiredStringArg(args: Record<string, unknown>, name: string): string {
  const value = args[name];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Argument "${name}" must be a non-empty string.`);
  }
  return value.trim();
}

function optionalStringArg(args: Record<string, unknown>, name: string): string | undefined {
  const value = args[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Argument "${name}" must be a non-empty string.`);
  }
  return value.trim();
}

export class McpManager {
  private readonly sessions = new Map<string, SessionMcpState>();

  constructor(private readonly log?: (message: string) => void) {}

  private selectConnection(
    state: SessionMcpState,
    serverName: string | undefined,
    predicate: (connection: McpConnectionBase) => boolean,
    label: string,
  ): McpConnectionBase {
    if (serverName !== undefined) {
      const entry = state.connections.find((candidate) => candidate.connection.name === serverName);
      if (entry === undefined) throw new Error(`Unknown MCP server: ${serverName}.`);
      if (!predicate(entry.connection)) {
        throw new Error(`MCP server "${serverName}" does not expose ${label}.`);
      }
      return entry.connection;
    }
    const matching = state.connections.filter((entry) => predicate(entry.connection));
    if (matching.length === 0) throw new Error(`No connected MCP server exposes ${label}.`);
    if (matching.length > 1) {
      throw new Error(
        `Multiple MCP servers expose ${label}: ${matching.map((entry) => entry.connection.name).join(", ")}. Pass "server" to choose one.`,
      );
    }
    return matching[0]!.connection;
  }

  private buildSessionBindings(state: SessionMcpState): McpToolBinding[] {
    const resourceServers = state.connections.filter((entry) =>
      entry.connection.supportsResources(),
    );
    const promptServers = state.connections.filter((entry) => entry.connection.supportsPrompts());
    const reserved = new Set(TOOL_DEFINITIONS.map((tool) => tool.function.name));
    if (resourceServers.length > 0) {
      reserved.add("mcp_list_resources");
      reserved.add("mcp_read_resource");
    }
    if (promptServers.length > 0) {
      reserved.add("mcp_list_prompts");
      reserved.add("mcp_get_prompt");
    }
    const serverBindings = buildBindings(state.connections, reserved);
    const synthetic: McpToolBinding[] = [];
    if (resourceServers.length > 0) {
      synthetic.push({
        modelName: "mcp_list_resources",
        serverName: "mcp",
        mcpName: "mcp_list_resources",
        title: "List MCP resources",
        kind: "read",
        readOnly: true,
        definition: {
          type: "function",
          function: {
            name: "mcp_list_resources",
            description:
              "List resources exposed by connected MCP servers. Optionally filter by server name.",
            parameters: {
              type: "object",
              properties: {
                server: {
                  type: "string",
                  description: "Optional MCP server name.",
                },
              },
              additionalProperties: false,
            },
          },
        },
        call: async (args, signal, _elicit, scope) => {
          const serverName = optionalStringArg(args, "server");
          const chosen =
            serverName === undefined
              ? resourceServers.map((entry) => entry.connection)
              : [this.selectConnection(state, serverName, (c) => c.supportsResources(), "resources")];
          const resources: Array<Record<string, unknown>> = [];
          const lines: string[] = [];
          for (const connection of chosen) {
            const listed = await connection.listResources(signal, scope);
            for (const resource of listed) {
              resources.push({ server: connection.name, ...resource });
              const label = resource.title ?? resource.name ?? resource.uri;
              lines.push(
                `[${connection.name}] ${label} (${resource.uri})${resource.mimeType === undefined ? "" : ` ${resource.mimeType}`}${resource.description === undefined ? "" : `\n  ${resource.description}`}`,
              );
            }
          }
          return textOutcome(
            lines.length === 0 ? "No MCP resources available." : lines.join("\n"),
            { resources },
          );
        },
      });
      synthetic.push({
        modelName: "mcp_read_resource",
        serverName: "mcp",
        mcpName: "mcp_read_resource",
        title: "Read MCP resource",
        kind: "read",
        readOnly: true,
        definition: {
          type: "function",
          function: {
            name: "mcp_read_resource",
            description: "Read a resource by URI from a connected MCP server.",
            parameters: {
              type: "object",
              properties: {
                server: { type: "string", description: "Optional MCP server name." },
                uri: { type: "string", description: "Resource URI." },
              },
              required: ["uri"],
              additionalProperties: false,
            },
          },
        },
        call: async (args, signal, elicit, scope) => {
          const uri = requiredStringArg(args, "uri");
          const serverName = optionalStringArg(args, "server");
          const connection = this.selectConnection(
            state,
            serverName,
            (candidate) => candidate.supportsResources(),
            "resources",
          );
          const rawResult = await connection.readResource(uri, signal, scope, elicit);
          return boundMcpOutcome(await convertResourceReadResult(rawResult, uri, signal));
        },
      });
    }
    if (promptServers.length > 0) {
      synthetic.push({
        modelName: "mcp_list_prompts",
        serverName: "mcp",
        mcpName: "mcp_list_prompts",
        title: "List MCP prompts",
        kind: "read",
        readOnly: true,
        definition: {
          type: "function",
          function: {
            name: "mcp_list_prompts",
            description:
              "List prompt templates exposed by connected MCP servers. Optionally filter by server name.",
            parameters: {
              type: "object",
              properties: {
                server: { type: "string", description: "Optional MCP server name." },
              },
              additionalProperties: false,
            },
          },
        },
        call: async (args, signal, _elicit, scope) => {
          const serverName = optionalStringArg(args, "server");
          const chosen =
            serverName === undefined
              ? promptServers.map((entry) => entry.connection)
              : [this.selectConnection(state, serverName, (c) => c.supportsPrompts(), "prompts")];
          const prompts: Array<Record<string, unknown>> = [];
          const lines: string[] = [];
          for (const connection of chosen) {
            const listed = await connection.listPrompts(signal, scope);
            for (const prompt of listed) {
              prompts.push({ server: connection.name, ...prompt });
              const argsLabel =
                prompt.arguments === undefined || prompt.arguments.length === 0
                  ? ""
                  : ` (${prompt.arguments.map((arg) => `${arg.name}${arg.required === true ? "!" : "?"}`).join(", ")})`;
              lines.push(
                `[${connection.name}] ${prompt.title ?? prompt.name}${argsLabel}${prompt.description === undefined ? "" : `\n  ${prompt.description}`}`,
              );
            }
          }
          return textOutcome(
            lines.length === 0 ? "No MCP prompts available." : lines.join("\n"),
            { prompts },
          );
        },
      });
      synthetic.push({
        modelName: "mcp_get_prompt",
        serverName: "mcp",
        mcpName: "mcp_get_prompt",
        title: "Get MCP prompt",
        kind: "read",
        readOnly: true,
        definition: {
          type: "function",
          function: {
            name: "mcp_get_prompt",
            description: "Expand a prompt template from a connected MCP server.",
            parameters: {
              type: "object",
              properties: {
                server: { type: "string", description: "Optional MCP server name." },
                name: { type: "string", description: "Prompt name." },
                arguments: {
                  type: "object",
                  description: "Prompt arguments as string values.",
                  additionalProperties: true,
                },
              },
              required: ["name"],
              additionalProperties: false,
            },
          },
        },
        call: async (args, signal, elicit, scope) => {
          const name = requiredStringArg(args, "name");
          const serverName = optionalStringArg(args, "server");
          const rawArguments = args.arguments;
          const promptArguments: Record<string, unknown> =
            rawArguments === undefined
              ? {}
              : isRecord(rawArguments)
                ? rawArguments
                : (() => {
                    throw new Error('Argument "arguments" must be a JSON object.');
                  })();
          const connection = this.selectConnection(
            state,
            serverName,
            (candidate) => candidate.supportsPrompts(),
            "prompts",
          );
          const rawResult = await connection.getPrompt(name, promptArguments, signal, scope, elicit);
          return boundMcpOutcome(await convertPromptResult(rawResult, name, signal));
        },
      });
    }
    return [...serverBindings, ...synthetic];
  }

  private async refreshTools(
    state: SessionMcpState,
    entry: SessionConnectionEntry,
  ): Promise<void> {
    if (this.sessions.get(state.sessionId) !== state || !state.connections.includes(entry) || !entry.connection.supportsTools()) return;
    try {
      const tools = await entry.connection.listTools();
      if (this.sessions.get(state.sessionId) !== state || !state.connections.includes(entry)) return;
      entry.tools = tools;
      const bindings = this.buildSessionBindings(state);
      this.log?.(
        `MCP server "${entry.connection.name}" refreshed tools (${tools.length} tool(s)).`,
      );
      state.onToolsChanged?.(bindings);
    } catch (error) {
      this.log?.(
        `Could not refresh MCP tools for "${entry.connection.name}": ${errorMessage(error)}`,
      );
    }
  }

  async connectSession(
    sessionId: string,
    servers: readonly McpServerSpec[],
    cwd: string,
    options: McpConnectOptions = {},
  ): Promise<McpToolBinding[]> {
    this.closeSession(sessionId);
    const entries: Array<{ entry: SessionConnectionEntry; index: number }> = [];
    for (let index = 0; index < servers.length; index++) {
      const spec = servers[index]!;
      try {
        entries.push({ entry: { connection: createConnection(spec, cwd, this.log, options), tools: [] }, index });
      } catch (error) {
        options.onConnectionFailure?.(spec.name, index, errorMessage(error));
        this.log?.(
          `Could not connect MCP server "${spec.name}": ${errorMessage(error)}`,
        );
      }
    }
    const state: SessionMcpState = {
      sessionId,
      connections: entries.map((item) => item.entry),
      roots: [...(options.roots ?? [])],
      ...(options.onToolsChanged === undefined ? {} : { onToolsChanged: options.onToolsChanged }),
      rebuildChain: Promise.resolve(),
    };
    for (const { entry } of entries) {
      entry.connection.setToolsChangedListener(() => {
        state.rebuildChain = state.rebuildChain
          .then(() => this.refreshTools(state, entry))
          .catch(() => {
            // refreshTools logs its own errors.
          });
      });
    }
    const connectTimeoutMs = options.timeoutMs ?? HANDSHAKE_TIMEOUT_MS;
    const results = await Promise.all(
      entries.map(async ({ entry, index }) => {
        const started = performance.now();
        try {
          await entry.connection.initialize(connectTimeoutMs);
          entry.tools = entry.connection.supportsTools() ? await entry.connection.listTools() : [];
          this.log?.(
            `Connected MCP server "${entry.connection.name}" with ${entry.tools.length} tool(s).`,
          );
          this.log?.(`Performance: MCP connection server=${entry.connection.name} session=${sessionId} status=completed duration_ms=${Math.round(performance.now() - started)}`);
          return true;
        } catch (error) {
          entry.connection.close();
          options.onConnectionFailure?.(entry.connection.name, index, errorMessage(error));
          this.log?.(
            `Could not connect MCP server "${entry.connection.name}": ${errorMessage(error)}`,
          );
          this.log?.(`Performance: MCP connection server=${entry.connection.name} session=${sessionId} status=failed duration_ms=${Math.round(performance.now() - started)}`);
          return false;
        }
      }),
    );
    state.connections = entries.filter((_item, i) => results[i] === true).map((item) => item.entry);
    this.sessions.set(sessionId, state);
    return this.buildSessionBindings(state);
  }

  async connectAdditionalServers(
    sessionId: string,
    servers: readonly McpServerSpec[],
    cwd: string,
    options: McpConnectOptions = {},
    signal?: AbortSignal,
  ): Promise<McpToolBinding[] | undefined> {
    const state = this.sessions.get(sessionId);
    if (state === undefined || servers.length === 0) return undefined;
    if (signal?.aborted) return undefined;

    const entries: Array<{ entry: SessionConnectionEntry; index: number; toolsDirty: boolean }> = [];
    for (let index = 0; index < servers.length; index++) {
      const spec = servers[index]!;
      try {
        const entry: SessionConnectionEntry = {
          connection: createConnection(spec, cwd, this.log, options),
          tools: [],
        };
        const record = { entry, index, toolsDirty: false };
        entry.connection.setToolsChangedListener(() => {
          if (!state.connections.includes(entry)) {
            record.toolsDirty = true;
            return;
          }
          state.rebuildChain = state.rebuildChain
            .then(() => this.refreshTools(state, entry))
            .catch(() => {
              // refreshTools logs its own errors.
            });
        });
        entries.push(record);
      } catch (error) {
        options.onConnectionFailure?.(spec.name, index, errorMessage(error));
        this.log?.(
          `Could not connect MCP server "${spec.name}": ${errorMessage(error)}`,
        );
      }
    }
    const addedEntries = new Set(entries.map((item) => item.entry));
    const cleanupAdded = (): void => {
      state.connections = state.connections.filter((existing) => !addedEntries.has(existing));
      for (const { entry } of entries) entry.connection.close();
    };
    if (signal !== undefined) {
      if (signal.aborted) {
        cleanupAdded();
        return undefined;
      }
      signal.addEventListener("abort", cleanupAdded, { once: true });
    }
    const retryTimeoutMs = options.timeoutMs ?? 3_000;
    try {
      await Promise.all(
        entries.map(async (record) => {
          const { entry, index } = record;
          const started = performance.now();
          const attemptSignal = signal === undefined
            ? AbortSignal.timeout(retryTimeoutMs)
            : AbortSignal.any([signal, AbortSignal.timeout(retryTimeoutMs)]);
          try {
            await entry.connection.initialize(retryTimeoutMs, attemptSignal);
            entry.tools = entry.connection.supportsTools() ? await entry.connection.listTools(attemptSignal) : [];
            while (record.toolsDirty && entry.connection.supportsTools()) {
              record.toolsDirty = false;
              entry.tools = await entry.connection.listTools(attemptSignal);
            }
            if (signal?.aborted || this.sessions.get(sessionId) !== state) {
              entry.connection.close();
              return false;
            }
            state.connections.push(entry);
            this.log?.(
              `Connected MCP server "${entry.connection.name}" with ${entry.tools.length} tool(s).`,
            );
            this.log?.(`Performance: MCP reconnect server=${entry.connection.name} session=${sessionId} status=completed duration_ms=${Math.round(performance.now() - started)}`);
            return true;
          } catch (error) {
            entry.connection.close();
            options.onConnectionFailure?.(entry.connection.name, index,
              attemptSignal.aborted ? `Connection timed out after ${retryTimeoutMs} ms.` : errorMessage(error));
            this.log?.(
              `Could not connect MCP server "${entry.connection.name}": ${errorMessage(error)}`,
            );
            this.log?.(`Performance: MCP reconnect server=${entry.connection.name} session=${sessionId} status=failed duration_ms=${Math.round(performance.now() - started)}`);
            return false;
          }
        }),
      );
      if (signal?.aborted || this.sessions.get(sessionId) !== state) {
        cleanupAdded();
        return undefined;
      }
      return this.buildSessionBindings(state);
    } finally {
      signal?.removeEventListener("abort", cleanupAdded);
    }
  }

  replaceSession(stagedId: string, sessionId: string): void {
    const staged = this.sessions.get(stagedId);
    if (staged === undefined) throw new Error("Staged MCP session is missing.");
    this.closeSession(sessionId);
    this.sessions.delete(stagedId);
    staged.sessionId = sessionId;
    this.sessions.set(sessionId, staged);
  }

  updateRoots(sessionId: string, roots: readonly McpRoot[]): void {
    const state = this.sessions.get(sessionId);
    if (state === undefined) return;
    state.roots = [...roots];
    for (const entry of state.connections) {
      entry.connection.updateRoots(roots);
    }
  }

  closeSession(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (state === undefined) return;
    this.sessions.delete(sessionId);
    for (const entry of state.connections) entry.connection.close();
  }

  closeAll(): void {
    for (const sessionId of [...this.sessions.keys()]) {
      this.closeSession(sessionId);
    }
  }
}
