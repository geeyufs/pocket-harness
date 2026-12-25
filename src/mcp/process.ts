import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { buildChildEnv } from "../config.js";
import { isWindowsFullyQualifiedPath, windowsSystem32Path } from "../shell.js";
import { MAX_MCP_MESSAGE_CHARS, type McpStdioServerSpec } from "./types.js";

function envLookupCaseInsensitive(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper) return value;
  }
  return undefined;
}

function resolveWindowsExecutable(command: string, env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform !== "win32") return command;
  if (isWindowsFullyQualifiedPath(command) || command.includes("\\") || command.includes("/")) return command;
  const extensions = (envLookupCaseInsensitive(env, "PATHEXT") ?? ".EXE;.CMD;.BAT;.COM")
    .split(";")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const extensionsToTry = path.extname(command).length > 0 ? [""] : extensions;
  for (const directory of (envLookupCaseInsensitive(env, "PATH") ?? "").split(path.delimiter)) {
    const cleanDir = directory.trim().replace(/^"(.*)"$/u, "$1");
    if (cleanDir.length === 0 || !isWindowsFullyQualifiedPath(cleanDir)) continue;
    for (const extension of extensionsToTry) {
      const candidate = path.join(cleanDir, command + extension);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // Try the next candidate.
      }
    }
  }
  throw new Error(`MCP server command "${command}" was not found on PATH.`);
}

const CMD_META_CHARS = /([()[\]%!^"`<>&|;, =*?\t])/gu;

function assertSafeCmdText(value: string, label: string): void {
  if (/[\r\n\0]/u.test(value)) {
    throw new Error(`MCP server ${label} cannot contain line breaks or NUL bytes.`);
  }
}

function escapeCmdCommand(command: string): string {
  assertSafeCmdText(command, "command");
  return command.replace(CMD_META_CHARS, "^$1");
}

function quoteCmdArgument(argument: string): string {
  assertSafeCmdText(argument, "argument");
  let escaped = argument.replace(/(\\*)"/gu, "$1$1\\\"").replace(/(\\+)$/u, "$1$1");
  escaped = `"${escaped}"`;
  // Escape once for the outer cmd.exe /c call and once for the batch file's %* re-parse.
  escaped = escaped.replace(CMD_META_CHARS, "^$1").replace(CMD_META_CHARS, "^$1");
  return escaped;
}

export function terminateProcessTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === "win32") {
    spawnSync(windowsSystem32Path("taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
      env: buildChildEnv(process.env),
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The process already exited.
    }
  }
}

export function spawnMcpProcess(
  spec: McpStdioServerSpec,
  cwd: string,
): ChildProcessWithoutNullStreams {
  const environment: NodeJS.ProcessEnv = buildChildEnv(process.env);
  for (const entry of spec.env) {
    if (process.platform === "win32") {
      const upper = entry.name.toUpperCase();
      for (const existingKey of Object.keys(environment)) {
        if (existingKey.toUpperCase() === upper) {
          delete environment[existingKey];
        }
      }
    }
    environment[entry.name] = entry.value;
  }
  const options = {
    cwd,
    env: environment,
    windowsHide: true,
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"],
  };
  if (process.platform === "win32") {
    const executable = resolveWindowsExecutable(spec.command, environment);
    if (/\.(cmd|bat)$/iu.test(executable)) {
      const commandLine = `"${[escapeCmdCommand(executable), ...spec.args.map(quoteCmdArgument)].join(" ")}"`;
      const comSpec = process.env.ComSpec && isWindowsFullyQualifiedPath(process.env.ComSpec)
        ? process.env.ComSpec
        : windowsSystem32Path("cmd.exe");
      return spawn(comSpec, ["/d", "/s", "/c", commandLine], {
        ...options,
        windowsVerbatimArguments: true,
      });
    }
    return spawn(executable, spec.args, options);
  }
  return spawn(spec.command, spec.args, options);
}

export async function readSseEvents(
  response: Response,
  onEvent: (event: string, data: string) => void | Promise<void>,
): Promise<void> {
  if (response.body === null) throw new Error("MCP SSE response had no body.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName = "";
  let dataLines: string[] = [];
  let dataChars = 0;

  const dispatch = async (): Promise<void> => {
    if (dataLines.length === 0) {
      eventName = "";
      return;
    }
    const data = dataLines.join("\n");
    const name = eventName.length > 0 ? eventName : "message";
    eventName = "";
    dataLines = [];
    dataChars = 0;
    if (data.trim().length === 0) return;
    await onEvent(name, data);
  };

  const handleLine = async (rawLine: string): Promise<void> => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) {
      await dispatch();
      return;
    }
    if (line.startsWith(":")) return;
    if (line.startsWith("event:")) {
      eventName = line.slice(6).trim();
      return;
    }
    if (line.startsWith("data:")) {
      const data = line.slice(5).trimStart();
      dataChars += data.length + 1;
      if (dataChars > MAX_MCP_MESSAGE_CHARS) {
        throw new Error("MCP SSE event exceeded the maximum message size.");
      }
      dataLines.push(data);
      return;
    }
    // Other SSE fields are ignored.
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      buffer += chunk;
      if (buffer.length > MAX_MCP_MESSAGE_CHARS) {
        throw new Error("MCP SSE stream exceeded the maximum buffer size.");
      }
      // Avoid repeatedly flattening and searching a large, unfinished data line.
      if (!chunk.includes("\n")) continue;
      let newlineAt = buffer.indexOf("\n");
      while (newlineAt >= 0) {
        const line = buffer.slice(0, newlineAt);
        buffer = buffer.slice(newlineAt + 1);
        await handleLine(line);
        newlineAt = buffer.indexOf("\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      for (const line of buffer.split(/\r?\n/u)) await handleLine(line);
    }
    await dispatch();
  } finally {
    try {
      await reader.cancel();
    } catch {
      // The stream may already be closed.
    }
  }
}

export async function readBoundedResponseText(response: Response, maxChars = MAX_MCP_MESSAGE_CHARS): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let chars = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      chars += chunk.length;
      if (chars > maxChars) throw new Error("MCP response exceeded the maximum message size.");
      chunks.push(chunk);
    }
    const tail = decoder.decode();
    if (chars + tail.length > maxChars) throw new Error("MCP response exceeded the maximum message size.");
    chunks.push(tail);
    return chunks.join("");
  } finally {
    try { await reader.cancel(); } catch { /* The stream may already be closed. */ }
  }
}
