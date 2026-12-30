import { abortError, throwIfAborted } from "../abort.js";
import type { HarnessConfig } from "../config.js";
import { discoverExtensionSources, hookMatchesTool, isWorkspaceTrustedForExtensions, loadHookDefinitionsFromFiles, loadPluginsFromFiles, type HookResult, type PluginTool } from "../extensibility.js";
import { formatModelUsageLog, sentRequestModel, streamChatCompletion, toTokenUsage, type LlmResult } from "../llm.js";
import { limitToolName, sanitizeToolName, uniqueModelToolName } from "../mcp.js";
import { writeTokenLog } from "../debugLog.js";
import { MAX_ACP_TEXT_CHARS, MAX_MODEL_OUTPUT_CHARS, TOOL_DEFINITIONS, runHookCommand, truncateMiddle } from "../tools.js";
import type { AgentHost, McpToolBinding, PermissionOutcome, WireMessage } from "../types.js";
import { boundPluginRawOutput, errorMessage, isPlainRecord, newId, samplingContentToWire } from "./helpers.js";
import { toolDefinitionsFingerprint } from "./contextUsage.js";
import { type AgentSession, CancelledWithOutputError, HarnessError, type HookOutcome } from "./types.js";
import type { AgentRuntime } from "./runtime.js";

export class ExtensionsManager {
  constructor(private readonly rt: AgentRuntime) {}

  resolveMcpSamplingSession(
    root: AgentSession,
    callerSessionId: string | undefined,
  ): AgentSession {
    if (callerSessionId === undefined || callerSessionId === root.id) return root;
    const visit = (current: AgentSession): AgentSession | undefined => {
      if (current.activeSubagents === undefined) return undefined;
      for (const child of current.activeSubagents) {
        if (child.id === callerSessionId) return child;
        const nested = visit(child);
        if (nested !== undefined) return nested;
      }
      return undefined;
    };
    return visit(root) ?? root;
  }

  async sampleMcp(
    session: AgentSession,
    request: unknown,
    signal: AbortSignal,
    onUsage?: (result: LlmResult, meta: { background: boolean; sessionId: string; isSubagent: boolean }) => Promise<void>,
    callerSessionId?: string,
  ): Promise<Record<string, unknown>> {
    const record = isPlainRecord(request) ? request : {};
    const messages: WireMessage[] = [];
    if (typeof record.systemPrompt === "string" && record.systemPrompt.trim().length > 0) {
      messages.push({ role: "system", content: record.systemPrompt });
    }
    const rawMessages = Array.isArray(record.messages) ? record.messages : [];
    for (const rawMessage of rawMessages) {
      if (!isPlainRecord(rawMessage)) continue;
      const role = rawMessage.role === "assistant" ? "assistant" : rawMessage.role === "user" ? "user" : undefined;
      if (role === undefined) continue;
      const content = samplingContentToWire(rawMessage.content);
      if (content === null || (typeof content === "string" && content.length === 0)) continue;
      messages.push({ role, content });
    }
    if (!messages.some((message) => message.role !== "system")) {
      throw new HarnessError("Sampling request had no usable messages.");
    }
    const requestedMaxTokens =
      typeof record.maxTokens === "number" && Number.isFinite(record.maxTokens) && record.maxTokens > 0
        ? Math.floor(record.maxTokens)
        : undefined;
    const targetSession = this.resolveMcpSamplingSession(session, callerSessionId);
    const config: HarnessConfig = {
      ...this.rt.context.sessionConfig(session),
      sessionId: targetSession.id,
      logSessionId: targetSession.id,
      sendPromptCacheKey: false,
      ...(requestedMaxTokens === undefined ? {} : { maxTokens: requestedMaxTokens }),
    };
    const background =
      callerSessionId === undefined
        ? true
        : callerSessionId === session.id
          ? false
          : targetSession === session || targetSession.isBackgroundSubagent === true;
    const result = await streamChatCompletion(config, messages, [], signal, () => {});
    const usage = toTokenUsage(result.usage);
    if (config.sessionsLog && result.usage !== undefined) {
      writeTokenLog(
        config.dataDir,
        formatModelUsageLog({
          sessionId: targetSession.id,
          scope: "sampling",
          model: result.model ?? sentRequestModel(config),
          usage: result.usage,
        }),
      );
    }
    this.rt.context.recordTokenUsage(targetSession, usage, { persist: true });
    await onUsage?.(result, {
      background,
      sessionId: targetSession.id,
      isSubagent: targetSession !== session,
    });
    return {
      role: "assistant",
      content: { type: "text", text: result.content },
      model: session.model,
      stopReason: result.finishReason === "length" ? "maxTokens" : "endTurn",
    };
  }

  rebindPluginTools(session: AgentSession): void {
    if (session.loadedPluginTools === undefined) return;
    session.pluginTools = this.bindPluginTools(session.loadedPluginTools, session);
  }

  bindPluginTools(
    tools: readonly PluginTool[],
    session: AgentSession,
  ): McpToolBinding[] {
    const reserved = new Set<string>([
      ...TOOL_DEFINITIONS.map((tool) => tool.function.name),
      ...session.mcpTools.map((binding) => binding.modelName),
    ]);
    return tools.map((tool) => {
      let baseName = sanitizeToolName(tool.name);
      if (reserved.has(limitToolName(baseName))) {
        baseName = `plugin__${baseName}`;
      }
      const modelName = uniqueModelToolName(baseName, reserved);
      reserved.add(modelName);
      const kind = tool.kind ?? "other";
      const requiresPermission =
        tool.requiresPermission ?? (kind !== "read" && kind !== "search");
      return {
        modelName,
        serverName: "plugin",
        mcpName: tool.name,
        title: tool.title ?? tool.name,
        kind,
        readOnly: (kind === "read" || kind === "search") && !requiresPermission,
        requiresPermission,
        definition: {
          type: "function",
          function: {
            name: modelName,
            description: tool.description,
            parameters: tool.parameters,
          },
        },
        call: async (args, callSignal) => {
          const outcome = await tool.execute(args, {
            workspace: session.workspace,
            config: this.rt.context.configForSession(session),
            signal: callSignal,
            jobs: session.shellJobs,
          });
          const text = typeof outcome.output === "string" ? outcome.output : String(outcome.output ?? "");
          const modelText = truncateMiddle(text, MAX_MODEL_OUTPUT_CHARS);
          const acpText = truncateMiddle(text, MAX_ACP_TEXT_CHARS);
          return {
            text: modelText,
            isError: outcome.isError === true,
            rawOutput: boundPluginRawOutput(outcome.rawOutput, modelText),
            acpContent: [
              {
                type: "content",
                content: { type: "text", text: acpText },
              },
            ],
          };
        },
      };
    });
  }

  async ensureExtensionsLoaded(
    session: AgentSession,
    host: AgentHost,
    signal: AbortSignal,
  ): Promise<void> {
    if (session.extensionsLoaded !== true) {
      const sessionCfg = this.rt.context.configForSession(session);
      const warnings = new Set<string>();
      const warnExtension = (message: string): void => {
        warnings.add(message);
        host.debug?.(message);
        process.stderr.write(`[pocket-harness] Warning: ${message}\n`);
      };
      const sources = discoverExtensionSources(session.workspace.roots, warnExtension);
      if (sources.hookFiles.length === 0 && sources.pluginFiles.length === 0) {
        session.extensionsLoaded = true;
        session.hooks = [];
        session.loadedPluginTools = [];
        session.pluginTools = [];
        session.sessionStartRan = true;
        return;
      }

      const trusted = isWorkspaceTrustedForExtensions(
        sources.rootsWithExtensions,
        sessionCfg.trustedExtensionDirs,
      );
      if (!trusted) {
        const summaryParts: string[] = [];
        if (sources.pluginFiles.length > 0) {
          summaryParts.push(
            `${sources.pluginFiles.length} plugin${sources.pluginFiles.length === 1 ? "" : "s"}`,
          );
        }
        if (sources.hookFiles.length > 0) {
          summaryParts.push(
            `${sources.hookFiles.length} hook file${sources.hookFiles.length === 1 ? "" : "s"}`,
          );
        }
        const rootsLabel = sources.rootsWithExtensions.join(", ");
        let outcome: PermissionOutcome;
        try {
          outcome = await host.requestPermission(
            {
              toolCallId: newId("ext"),
              name: "workspace_extensions",
              title: `Load workspace ${summaryParts.join(" and ")} in ${rootsLabel}`,
              kind: "execute",
              rawInput: {
                roots: sources.rootsWithExtensions,
                hookFiles: sources.hookFiles,
                pluginFiles: sources.pluginFiles,
              },
              locations: [...sources.pluginFiles, ...sources.hookFiles].map((filePath) => ({
                path: filePath,
              })),
              explicitApproval: true,
            },
            signal,
          );
        } catch (error) {
          if (signal.aborted) throw abortError();
          host.debug?.(
            `Skipped workspace plugins and hooks because permission failed: ${errorMessage(error)}`,
          );
          session.extensionsLoaded = true;
          session.hooks = [];
          session.loadedPluginTools = [];
          session.pluginTools = [];
          session.sessionStartRan = true;
          return;
        }
        if (outcome === "cancelled" || signal.aborted) {
          throw new CancelledWithOutputError("Cancelled by the user.");
        }
        if (outcome !== "allow") {
          host.debug?.("Skipped workspace plugins and hooks because permission was denied.");
          session.extensionsLoaded = true;
          session.hooks = [];
          session.loadedPluginTools = [];
          session.pluginTools = [];
          session.sessionStartRan = true;
          return;
        }
      }

      session.extensionsLoaded = true;
      const hooks = loadHookDefinitionsFromFiles(sources.hookFiles, warnExtension);
      const loaded = await loadPluginsFromFiles(sources.pluginFiles, warnExtension);
      if (warnings.size > 0) {
        await host.emit({
          type: "message_delta", messageId: newId("msg"),
          text: `Workspace extension warning: ${[...warnings].join("\n")}\n\n`,
        });
      }
      hooks.push(...loaded.hooks);
      session.hooks = hooks;
      const beforeTools = toolDefinitionsFingerprint(this.rt.context.sessionTools(session));
      session.loadedPluginTools = loaded.tools;
      session.pluginTools = this.bindPluginTools(loaded.tools, session);
      const afterTools = toolDefinitionsFingerprint(this.rt.context.sessionTools(session));
      if (afterTools !== beforeTools && session.providerPromptToolsFingerprint === undefined) {
        this.rt.context.clearProviderMeasurement(session, { preserveResponseChain: true });
      }
      if (loaded.names.length > 0) {
        host.debug?.(`Loaded plugins: ${loaded.names.join(", ")}.`);
      }
    }

    if (session.sessionStartRan !== true) {
      session.sessionStartRan = true;
      if ((session.hooks ?? []).some((hook) => hook.event === "sessionStart")) {
        const started = await this.runHooks(session, "sessionStart", {}, signal);
        if (started.denied) {
          host.debug?.(`sessionStart hook denied: ${started.reason ?? "no reason"}`);
        }
      }
    }
  }

  async runHooks(
    session: AgentSession,
    event: string,
    payload: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<HookOutcome> {
    if (session.planMode) return { denied: false, output: "" };
    const hooks = (session.hooks ?? []).filter(
      (hook) =>
        hook.event === event &&
        (event !== "beforeTool" && event !== "afterTool" ||
          hookMatchesTool(hook, String(payload.tool_name ?? ""))),
    );
    let denied = false;
    let reason: string | undefined;
    const outputs: string[] = [];
    const fullPayload: Record<string, unknown> = {
      event,
      session_id: session.id,
      ...payload,
    };
    const interpret = (result: HookResult | string | void): void => {
      if (typeof result === "string") {
        if (result.trim().length > 0) outputs.push(result.trim());
        return;
      }
      if (!isPlainRecord(result)) return;
      if (result.decision === "deny" || result.decision === "block") {
        denied = true;
        reason = typeof result.reason === "string" ? result.reason : "Denied by hook.";
        return;
      }
      if (typeof result.output === "string" && result.output.trim().length > 0) {
        outputs.push(result.output.trim());
      } else if (typeof result.reason === "string" && result.reason.trim().length > 0) {
        outputs.push(result.reason.trim());
      }
    };
    for (const hook of hooks) {
      if (signal.aborted) throw abortError();
      try {
        if (hook.run !== undefined) {
          const result = await hook.run(fullPayload, { workspace: session.workspace, signal });
          throwIfAborted(signal);
          interpret(result);
          if (denied) break;
          continue;
        }
        if (hook.command === undefined || hook.command.trim().length === 0) continue;
        const commandResult = await runHookCommand(
          hook.command,
          session.workspace.cwd,
          JSON.stringify(fullPayload),
          hook.timeoutMs ?? 10_000,
          signal,
        );
        throwIfAborted(signal);
        if (commandResult.exitCode !== 0 || commandResult.timedOut) {
          const detail =
            (commandResult.stderr || commandResult.stdout).trim().slice(0, 2_000) ||
            (commandResult.timedOut ? "timed out" : `exited with code ${commandResult.exitCode}`);
          if (event === "beforeTool" || event === "userPromptSubmit") {
            denied = true;
            reason = `Hook failed: ${detail}`;
            break;
          }
          if (detail.length > 0) outputs.push(detail);
          continue;
        }
        const trimmedOutput = commandResult.stdout.trim();
        if (trimmedOutput.length === 0) continue;
        try {
          const parsed: unknown = JSON.parse(trimmedOutput);
          if (isPlainRecord(parsed)) {
            interpret(parsed as HookResult);
            if (denied) break;
            continue;
          }
        } catch {
          // Plain text hook output.
        }
        outputs.push(trimmedOutput);
      } catch (error) {
        if (signal.aborted) throw abortError();
        if (event === "beforeTool" || event === "userPromptSubmit") {
          denied = true;
          reason = `Hook failed: ${errorMessage(error)}`;
          break;
        }
        outputs.push(`Hook failed: ${errorMessage(error)}`);
      }
    }
    return {
      denied,
      ...(reason === undefined ? {} : { reason }),
      output: outputs.join("\n\n"),
    };
  }
}
