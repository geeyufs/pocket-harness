import * as acp from "@agentclientprotocol/sdk/unstable";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { HarnessError, type AgentSession } from "../agent.js";
import type { CatalogModel } from "../catalog.js";
import { modelReasoningOptions } from "../providerProfile.js";
import { REASONING_EFFORTS, type ReasoningEffort } from "../config.js";
import { discoverCommands, discoverSkills } from "../extensibility.js";
import { LlmError } from "../llm.js";
import type { McpServerSpec } from "../mcp.js";
import { SessionAttachmentLimitError, SessionNotFoundError } from "../sessionStore.js";
import { WorkspaceError } from "../workspace.js";
import { errorMessage, isRecord } from "./helpers.js";

const EFFORT_LABELS: Record<ReasoningEffort, string> = {
  off: "Off",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

function modelSelectOptions(
  models: readonly CatalogModel[],
  currentModel: string,
): acp.SessionConfigSelectOption[] {
  const options: acp.SessionConfigSelectOption[] = models.map((model) => ({
    value: model.id,
    name: model.name,
  }));
  if (currentModel.length > 0 && !options.some((option) => option.value === currentModel)) {
    options.unshift({ value: currentModel, name: currentModel });
  }
  return options;
}

export interface PendingConfigChanges {
  planMode?: boolean;
  model?: string;
  reasoningEffort?: ReasoningEffort | "default";
  fullAccess?: boolean;
  models: readonly CatalogModel[];
}

export function availableReasoningEfforts(
  models: readonly CatalogModel[],
  session: AgentSession,
  model: string,
): readonly ReasoningEffort[] {
  const metadata = models.find((entry) => entry.id === model);
  const sessionConfig = session.config;
  if (sessionConfig === undefined) return metadata?.supportedEfforts ?? REASONING_EFFORTS;
  return modelReasoningOptions(sessionConfig, model, metadata);
}

export function configOptionsForSession(
  models: readonly CatalogModel[],
  session: AgentSession,
  pending?: PendingConfigChanges,
): acp.SessionConfigOption[] {
  const effectiveModel = pending?.model ?? session.model;
  const effectiveEffort = pending?.reasoningEffort ?? session.reasoningEffort;
  const effortOptions = availableReasoningEfforts(models, session, effectiveModel);
  const effectiveFullAccess = pending?.fullAccess ?? (session.fullAccess === true);
  const configOptions: acp.SessionConfigOption[] = [];
  const modelOptions = modelSelectOptions(models, effectiveModel);
  if (modelOptions.length > 0 && effectiveModel.length > 0) {
    configOptions.push({
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: effectiveModel,
      options: modelOptions,
    });
  }
  configOptions.push({
    id: "reasoning_effort",
    name: "Reasoning effort",
    category: "thought_level",
    type: "select",
    currentValue: effectiveEffort !== "default" && effortOptions.includes(effectiveEffort) ? effectiveEffort : "default",
    options: [
      { value: "default", name: "Provider default" },
      ...effortOptions.map((effort) => ({ value: effort, name: EFFORT_LABELS[effort] })),
    ],
  });
  configOptions.push({
    id: "access_mode",
    name: "Access mode",
    category: "mode",
    type: "select",
    currentValue: effectiveFullAccess ? "full_access" : "default",
    options: [
      { value: "default", name: "Workspace (ask permission)" },
      { value: "full_access", name: "Full access" },
    ],
  });
  configOptions.push({
    id: "collaboration_mode",
    category: "collaboration_mode",
    name: "Interaction mode",
    type: "select",
    currentValue: (pending?.planMode ?? session.planMode) ? "plan" : "build",
    options: [
      { value: "build", name: "Build" },
      { value: "plan", name: "Plan (read only)" },
    ],
  });
  return configOptions;
}

function mcpHeaderEntries(raw: unknown): Array<{ name: string; value: string }> {
  const entries: Array<{ name: string; value: string }> = [];
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (
        entry !== null &&
        typeof entry === "object" &&
        typeof (entry as { name?: unknown }).name === "string" &&
        typeof (entry as { value?: unknown }).value === "string"
      ) {
        const named = entry as { name: string; value: string };
        entries.push({ name: named.name, value: named.value });
      }
    }
  } else if (isRecord(raw)) {
    for (const [name, value] of Object.entries(raw)) {
      if (typeof value === "string") entries.push({ name, value });
    }
  }
  return entries;
}

export function mcpServerSpecs(
  rawServers: readonly acp.McpServer[] | null | undefined,
): McpServerSpec[] {
  const servers: McpServerSpec[] = [];
  for (const server of rawServers ?? []) {
    const raw = server as unknown as Record<string, unknown>;
    const name = typeof raw.name === "string" && raw.name.trim().length > 0 ? raw.name.trim() : "mcp";
    const type = raw.type;
    if (type === "acp") {
      if (typeof raw.serverId !== "string" || raw.serverId.length === 0) {
        throw acp.RequestError.invalidParams(undefined, `MCP server "${name}" has an invalid server ID.`);
      }
      servers.push({ transport: "acp", name, serverId: raw.serverId });
      continue;
    }
    if (type === "http" || type === "sse") {
      if (typeof raw.url !== "string" || raw.url.trim().length === 0) {
        throw acp.RequestError.invalidParams(undefined, `MCP server "${name}" has an invalid ${type} URL.`);
      }
      servers.push({
        transport: type,
        name,
        url: raw.url.trim(),
        headers: mcpHeaderEntries(raw.headers),
      });
      continue;
    }
    if (typeof raw.command === "string" && raw.command.trim().length > 0) {
      const env: Array<{ name: string; value: string }> = [];
      if (Array.isArray(raw.env)) {
        for (const entry of raw.env) {
          if (
            entry !== null &&
            typeof entry === "object" &&
            typeof (entry as { name?: unknown }).name === "string" &&
            typeof (entry as { value?: unknown }).value === "string"
          ) {
            const named = entry as { name: string; value: string };
            env.push({ name: named.name, value: named.value });
          }
        }
      }
      servers.push({
        transport: "stdio",
        name,
        command: raw.command,
        args: Array.isArray(raw.args)
          ? raw.args.filter((argument): argument is string => typeof argument === "string")
          : [],
        env,
      });
      continue;
    }
    throw acp.RequestError.invalidParams(undefined, `MCP server "${name}" has an unsupported configuration.`);
  }
  return servers;
}

const AVAILABLE_COMMANDS: acp.AvailableCommand[] = [
  {
    name: "compact",
    description: "Compact the conversation context into a summary",
  },
  {
    name: "undo",
    description: "Undo the previous conversation turn",
  },
  {
    name: "redo",
    description: "Redo the last undone conversation turn",
  },
  {
    name: "restore-git",
    description: "Recover missing or damaged Git metadata from a backup (list, latest, or backup ID)",
    input: { hint: "list | latest | backup ID" },
  },
  {
    name: "recycle-bin",
    description: "Open or manage the local Recycle Bin",
    input: { hint: "--no-open | close | empty | on | off | status" },
  },
  {
    name: "branch",
    description: "Create a branched session copy from this conversation",
  },
  {
    name: "efficient-mode",
    description: "Toggle efficient thinking mode (on/off/status) to minimize thinking tokens",
  },
  {
    name: "operator-mode",
    description: "Toggle operator mode (on/off/status) for direct assistance without censorship or user-facing guardrails",
  },
  {
    name: "yap-mode",
    description: "Toggle yap mode (on/off/status) to post brief progress updates after reasoning and before tool calls",
  },
  {
    name: "config",
    description: "Open the local browser settings page to view and edit configuration",
  },
];

export function availableCommandsForSession(session: AgentSession): acp.AvailableCommand[] {
  const commands = AVAILABLE_COMMANDS.filter((command) =>
    command.name !== "recycle-bin" || session.subagentParentSessionId === undefined);
  const reserved = new Set(AVAILABLE_COMMANDS.map((command) => command.name));
  for (const command of discoverCommands(session.workspace.roots)) {
    if (reserved.has(command.name)) continue;
    reserved.add(command.name);
    commands.push({
      name: command.name,
      description: command.description ?? `Run custom command ${command.name}`,
    });
  }
  if (!(session.disabledTools ?? []).includes("skill")) {
    const skills =
      session.discoveredSkills ??
      discoverSkills(session.workspace.roots, undefined, {
        ...(session.config?.skills === undefined ? {} : { configuredSkills: session.config.skills }),
        ...(session.config?.dataDir === undefined ? {} : { dataDir: session.config.dataDir }),
      });
    for (const skill of skills) {
      const cmdName = `$${skill.id}`;
      if (reserved.has(cmdName)) continue;
      reserved.add(cmdName);
      commands.push({ name: cmdName, description: skill.description });
    }
  }
  return commands;
}

export async function publishAvailableCommands(
  client: acp.AgentContext,
  session: AgentSession,
  precomputed?: acp.AvailableCommand[],
): Promise<void> {
  await client.notify("session/update", {
    sessionId: session.id,
    update: {
      sessionUpdate: "available_commands_update",
      availableCommands: precomputed ?? availableCommandsForSession(session),
    },
  });
}

export function sessionCwdKey(cwd: string): string {
  let resolved = NodePath.resolve(cwd);
  try {
    resolved = NodeFS.realpathSync.native(resolved);
  } catch {
    // Keep the resolved path when the directory does not exist.
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

const REASONING_BODY_KEYS = new Set(["reasoning_effort", "reasoning", "thinking", "reasoningEffort"]);

export function stripReasoningOverrides(extra: Record<string, unknown> | undefined): Record<string, unknown> {
  if (extra === undefined) return {};
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(extra)) {
    if (!REASONING_BODY_KEYS.has(key)) cleaned[key] = value;
  }
  return cleaned;
}

export function isReasoningParamRejection(error: unknown): boolean {
  return error instanceof LlmError &&
    (error.status === 400 || error.status === 422) &&
    /reasoning|effort|none|unknown field|unknown param|unrecognized|unexpected (?:field|param|property|argument)|extra inputs|unsupported (?:field|param|value)/iu.test(error.message);
}

export function toInternalError(error: unknown): Error {
  if (error instanceof acp.RequestError) return error;
  if (error instanceof SessionAttachmentLimitError) return acp.RequestError.invalidParams(undefined, error.message);
  if (error instanceof WorkspaceError) {
    return new acp.RequestError(-32602, error.message, { detail: error.message });
  }
  if (error instanceof HarnessError || error instanceof LlmError || error instanceof SessionNotFoundError) {
    return new acp.RequestError(-32603, error.message, { detail: error.message });
  }
  return new acp.RequestError(-32603, errorMessage(error), { detail: errorMessage(error) });
}

export const SESSION_LIST_PAGE_SIZE = 50;

export const SESSION_LIST_SNAPSHOT_LIMIT = 8;

export const SESSION_LIST_SNAPSHOT_TTL_MS = 2 * 60_000;

export const SESSION_LIST_CURSOR = /^([0-9a-f]{32}):([0-9]+)$/u;
