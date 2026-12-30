import { isValidAttachmentData } from "../sessionStore.js";
import type { McpToolBinding } from "../types.js";

export const MCP_PROTOCOL_VERSION = "2025-06-18";

export const HANDSHAKE_TIMEOUT_MS = 30_000;

export const MAX_MCP_PAGES = 20;

export const MAX_MODEL_TOOL_TEXT = 48_000;

export const MAX_ACP_TEXT = 24_000;

export const MAX_MCP_IMAGE_BYTES = 20 * 1024 * 1024;

export const MAX_MCP_ATTACHMENT_BYTES = 20 * 1024 * 1024;

// Fits comfortably inside MAX_MCP_MESSAGE_CHARS (128 Mi chars) after 4/3 base64 expansion and JSON framing.
export const MAX_MCP_RAW_IMAGE_BYTES = 64 * 1024 * 1024;

// Leave room for several maximum-sized images while bounding a single message.
export const MAX_MCP_MESSAGE_CHARS = 128 * 1024 * 1024;

export const MAX_MCP_RAW_OUTPUT_CHARS = 48_000;

export const MAX_MCP_ACP_TEXT_CHARS = 48_000;

export const MAX_MCP_RESULT_IMAGE_CHARS = Math.ceil((40 * 1024 * 1024) / 3) * 4;

export const MAX_MCP_ACP_BLOCKS = 100;

export function checkMcpImage(data: string, mimeType: string): string | undefined {
  if (!isValidAttachmentData(data)) {
    return `[image omitted: invalid base64 data (${mimeType})]`;
  }
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  const bytes = Math.max(0, Math.floor((data.length * 3) / 4) - padding);
  if (bytes > MAX_MCP_RAW_IMAGE_BYTES) {
    return `[image omitted: ${mimeType} exceeds the ${MAX_MCP_RAW_IMAGE_BYTES} byte raw limit (${bytes} bytes)]`;
  }
  return undefined;
}

export function checkMcpAttachment(
  data: string,
  mimeType: string,
  kind: "audio" | "PDF",
): { ok: true; bytes: number } | { ok: false; text: string } {
  if (!isValidAttachmentData(data)) {
    return { ok: false, text: `[${kind} omitted: invalid base64 data (${mimeType}) — not passed to the model]` };
  }
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  const bytes = Math.max(0, Math.floor((data.length * 3) / 4) - padding);
  if (bytes > MAX_MCP_ATTACHMENT_BYTES) {
    return {
      ok: false,
      text: `[${kind} omitted: ${mimeType} exceeds the 20 MB (${MAX_MCP_ATTACHMENT_BYTES} byte) limit (${bytes} bytes) — not passed to the model]`,
    };
  }
  return { ok: true, bytes };
}

export interface McpRoot {
  uri: string;
  name?: string;
}

export interface McpStdioServerSpec {
  transport?: "stdio";
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

export interface McpHttpServerSpec {
  transport: "http";
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

export interface McpSseServerSpec {
  transport: "sse";
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

export interface McpAcpServerSpec {
  transport: "acp";
  name: string;
  serverId: string;
}

export type McpServerSpec = McpStdioServerSpec | McpHttpServerSpec | McpSseServerSpec | McpAcpServerSpec;

export interface McpAcpTransport {
  request(method: string, params: unknown, signal: AbortSignal): Promise<unknown>;
  notify(method: string, params: unknown): Promise<void>;
  /** T3 Code currently implements an earlier, connection-oriented draft. */
  allowLegacyT3?: boolean;
}

export type McpRequestScope = { sessionId: string; toolCallId: string };

export interface McpConnectionOptions {
  elicitation?: boolean;
  elicitationUrl?: boolean;
  roots?: readonly McpRoot[];
  sampling?: (request: unknown, signal: AbortSignal, callerSessionId?: string) => Promise<unknown>;
  acpTransport?: McpAcpTransport;
}

export interface McpConnectOptions extends McpConnectionOptions {
  onToolsChanged?: (bindings: McpToolBinding[]) => void;
  onConnectionFailure?: (name: string, index: number, reason: string) => void;
  timeoutMs?: number;
}

export interface McpRemoteTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: Record<string, unknown>;
}

export interface McpRemoteResource {
  uri: string;
  name?: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

interface McpRemotePromptArgument {
  name: string;
  description?: string;
  required?: boolean;
}

export interface McpRemotePrompt {
  name: string;
  title?: string;
  description?: string;
  arguments?: McpRemotePromptArgument[];
}

export interface PendingMcpRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function requestMessageId(message: unknown): number | undefined {
  if (!isRecord(message) || typeof message.method !== "string") return undefined;
  return typeof message.id === "number" ? message.id : undefined;
}

export function parseRemoteTool(value: unknown): McpRemoteTool | undefined {
  if (!isRecord(value)) return undefined;
  const name = typeof value.name === "string" ? value.name.trim() : "";
  if (name.length === 0) return undefined;
  return {
    name,
    ...(typeof value.title === "string" && value.title.trim().length > 0
      ? { title: value.title.trim() }
      : {}),
    ...(typeof value.description === "string" ? { description: value.description } : {}),
    ...(value.inputSchema !== undefined ? { inputSchema: value.inputSchema } : {}),
    ...(isRecord(value.annotations) ? { annotations: value.annotations } : {}),
  };
}

export function parseRemoteResource(value: unknown): McpRemoteResource | undefined {
  if (!isRecord(value)) return undefined;
  const uri = typeof value.uri === "string" ? value.uri.trim() : "";
  if (uri.length === 0) return undefined;
  return {
    uri,
    ...(typeof value.name === "string" ? { name: value.name } : {}),
    ...(typeof value.title === "string" ? { title: value.title } : {}),
    ...(typeof value.description === "string" ? { description: value.description } : {}),
    ...(typeof value.mimeType === "string" ? { mimeType: value.mimeType } : {}),
  };
}

export function parseRemotePrompt(value: unknown): McpRemotePrompt | undefined {
  if (!isRecord(value)) return undefined;
  const name = typeof value.name === "string" ? value.name.trim() : "";
  if (name.length === 0) return undefined;
  const promptArguments: McpRemotePromptArgument[] = [];
  if (Array.isArray(value.arguments)) {
    for (const rawArgument of value.arguments) {
      if (!isRecord(rawArgument) || typeof rawArgument.name !== "string") continue;
      promptArguments.push({
        name: rawArgument.name,
        ...(typeof rawArgument.description === "string"
          ? { description: rawArgument.description }
          : {}),
        ...(typeof rawArgument.required === "boolean" ? { required: rawArgument.required } : {}),
      });
    }
  }
  return {
    name,
    ...(typeof value.title === "string" ? { title: value.title } : {}),
    ...(typeof value.description === "string" ? { description: value.description } : {}),
    ...(promptArguments.length > 0 ? { arguments: promptArguments } : {}),
  };
}
