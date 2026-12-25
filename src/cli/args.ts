import * as fs from "node:fs";
import * as path from "node:path";
import type { HarnessConfig } from "../config.js";
import type { WireImage } from "../types.js";
import { APP_TITLE, VERSION } from "../version.js";

export class CliError extends Error {
  override readonly name = "CliError";
}

export interface CliOptions {
  command: "acp" | "config" | "doctor" | "run" | "interactive" | "sessions" | "help" | "version";
  cwd: string;
  cwdExplicit: boolean;
  autoApprove: boolean;
  fullAccess: boolean;
  archived: "exclude" | "include" | "only";
  prompt?: string;
  images: string[];
  resume?: string;
  noConfig?: boolean;
  noOpen?: boolean;
  port?: number;
}

const IMAGE_MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
};

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

export const USAGE = `${APP_TITLE} ${VERSION}

Usage:
  pocket-harness acp [--full-access]
      Run the ACP stdio server. Point T3 Code's Local ACP command at:
      node <this folder>/dist/cli.js acp

  pocket-harness run [--cwd DIR] [--yes] [--full-access] [--resume ID] [--image FILE]... <prompt...>
      Run one prompt and exit. --yes approves edits and shell commands.
      --full-access also allows file tools outside workspace roots.
      --resume continues a saved session. --image attaches local image files.
      Options come before the prompt; use -- if the prompt starts with a dash.

  pocket-harness [--cwd DIR] [--yes] [--full-access] [--resume ID] [--image FILE]...
      Start a small interactive terminal session.

  pocket-harness sessions [--archived[=exclude|include|only]] [--include-archived]
      List saved sessions with id, update time, token total, title, and cwd.
      Excludes archived sessions by default; --archived shows only archived.

  pocket-harness doctor
      Show model configuration, paths, issues, and shell details.

  pocket-harness config [--no-open] [--port PORT]
      Open a local browser settings page to view and edit configuration.

Interactive commands:
  /help, /clear, /config [--no-open|close], /model, /usage, /image FILE, /images, /clear-images, /resume ID, /sessions [all|archived], /undo, /redo, /branch [title], /tree, /exit

Config:
  POCKET_HARNESS_BASE_URL, POCKET_HARNESS_API_KEY, POCKET_HARNESS_MODEL
  Read from the environment, <harness>/config.json, or ~/.pocket-harness/config.json.
  Pass --no-config (or set POCKET_HARNESS_NO_CONFIG=1) to ignore saved config files.
  Run "pocket-harness config" to edit settings in your browser.
`;

export function parseArgs(argv: string[]): CliOptions {
  let cwd = process.cwd();
  let cwdExplicit = false;
  let autoApprove = false;
  let fullAccess = false;
  let archived: CliOptions["archived"] = "exclude";
  let command: CliOptions["command"] | undefined;
  let resume: string | undefined;
  let noConfig = false;
  let noOpen = false;
  let port: number | undefined;
  const promptParts: string[] = [];
  const images: string[] = [];
  let literalPrompt = false;

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    const promptStarted = command === "run" && promptParts.length > 0;
    const bareMetaCommand = command === undefined && promptParts.length === 0;
    if (promptStarted || literalPrompt) {
      promptParts.push(arg);
      continue;
    }
    if (arg === "--" && (command === "run" || command === undefined)) {
      command = "run";
      literalPrompt = true;
      continue;
    }
    if (
      !promptStarted &&
      (arg === "--help" ||
        arg === "-h" ||
        (bareMetaCommand && arg === "help"))
    ) {
      return { command: "help", cwd, cwdExplicit, autoApprove, fullAccess, archived, images, ...(resume ? { resume } : {}) };
    }
    if (
      !promptStarted &&
      (arg === "--version" ||
        arg === "-v" ||
        (bareMetaCommand && arg === "version"))
    ) {
      return { command: "version", cwd, cwdExplicit, autoApprove, fullAccess, archived, images, ...(resume ? { resume } : {}) };
    }
    if (arg === "--yes" || arg === "-y" || arg === "--auto-approve") {
      autoApprove = true;
      continue;
    }
    if (arg === "--full-access") {
      fullAccess = true;
      continue;
    }
    if (arg === "--include-archived") {
      archived = "include";
      continue;
    }
    if (arg === "--archived") {
      const next = argv[index + 1];
      if (next === "exclude" || next === "include" || next === "only") {
        archived = next;
        index += 1;
      } else {
        archived = "only";
      }
      continue;
    }
    if (arg.startsWith("--archived=")) {
      const value = arg.slice("--archived=".length).trim().toLowerCase();
      if (value !== "exclude" && value !== "include" && value !== "only") {
        throw new CliError("--archived must be one of: exclude, include, only.");
      }
      archived = value;
      continue;
    }
    if (arg === "--resume" || arg === "-r") {
      const value = argv[++index];
      if (value === undefined || value.trim().length === 0) {
        throw new CliError("--resume needs a session id.");
      }
      resume = value.trim();
      continue;
    }
    if (arg.startsWith("--resume=")) {
      const value = arg.slice("--resume=".length).trim();
      if (value.length === 0) {
        throw new CliError("--resume needs a session id.");
      }
      resume = value;
      continue;
    }
    if (arg === "--image" || arg === "-i") {
      const value = argv[++index];
      if (value === undefined || value.trim().length === 0) {
        throw new CliError("--image needs a file path.");
      }
      images.push(value.trim());
      continue;
    }
    if (arg.startsWith("--image=")) {
      const value = arg.slice("--image=".length).trim();
      if (value.length === 0) {
        throw new CliError("--image needs a file path.");
      }
      images.push(value);
      continue;
    }
    if (arg === "--cwd" || arg === "-C") {
      const value = argv[++index];
      if (value === undefined) {
        throw new CliError("--cwd needs a directory.");
      }
      cwd = path.resolve(process.cwd(), value);
      cwdExplicit = true;
      continue;
    }
    if (arg.startsWith("--cwd=")) {
      cwd = path.resolve(process.cwd(), arg.slice("--cwd=".length));
      cwdExplicit = true;
      continue;
    }
    if (arg === "--no-config") {
      noConfig = true;
      continue;
    }
    if (arg === "--no-open") {
      noOpen = true;
      continue;
    }
    if (arg === "--port") {
      const value = argv[++index];
      const parsedPort = value === undefined ? Number.NaN : Number(value);
      if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
        throw new CliError("--port needs a port number between 0 and 65535.");
      }
      port = parsedPort;
      continue;
    }
    if (arg.startsWith("--port=")) {
      const parsedPort = Number(arg.slice("--port=".length));
      if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
        throw new CliError("--port needs a port number between 0 and 65535.");
      }
      port = parsedPort;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new CliError(`Unknown option: ${arg}`);
    }
    if (command === undefined) {
      if (arg === "acp" || arg === "doctor" || arg === "run" || arg === "sessions") {
        command = arg;
        continue;
      }
      if (arg === "config" || arg === "settings") {
        command = "config";
        continue;
      }
      command = "run";
      promptParts.push(arg);
      continue;
    }
    if (command === "run") {
      promptParts.push(arg);
    } else {
      throw new CliError(`Unexpected argument: ${arg}`);
    }
  }

  const base = {
    cwd,
    cwdExplicit,
    autoApprove,
    fullAccess,
    archived,
    images,
    ...(resume === undefined ? {} : { resume }),
    ...(noConfig ? { noConfig: true } : {}),
    ...(noOpen ? { noOpen: true } : {}),
    ...(port === undefined ? {} : { port }),
  };
  if (command === undefined) {
    return { command: "interactive", ...base };
  }
  if (command === "run") {
    return { ...base, command, prompt: promptParts.join(" ") };
  }
  return { ...base, command };
}

export function readImageAttachment(
  imagePath: string,
  baseDir = process.cwd(),
): { name: string; image: WireImage } {
  const resolved = path.resolve(baseDir, imagePath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch (error) {
    throw new CliError(
      `Could not read image ${imagePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!stat.isFile()) {
    throw new CliError(`Image path is not a regular file: ${imagePath}`);
  }
  if (stat.size === 0) {
    throw new CliError(`Image file is empty: ${imagePath}`);
  }
  if (stat.size > MAX_IMAGE_BYTES) {
    throw new CliError(
      `Image file ${imagePath} is too large (${stat.size} bytes, limit ${MAX_IMAGE_BYTES}).`,
    );
  }
  let buffer: Buffer;
  try {
    buffer = fs.readFileSync(resolved);
  } catch (error) {
    throw new CliError(
      `Could not read image ${imagePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (buffer.length === 0) {
    throw new CliError(`Image file is empty: ${imagePath}`);
  }
  if (buffer.length > MAX_IMAGE_BYTES) {
    throw new CliError(
      `Image file ${imagePath} is too large (${buffer.length} bytes, limit ${MAX_IMAGE_BYTES}).`,
    );
  }
  const mimeType = IMAGE_MIME_TYPES[path.extname(resolved).toLowerCase()];
  if (mimeType === undefined) {
    throw new CliError(
      `Unsupported image type for ${imagePath}. Supported extensions: .png, .jpg, .jpeg, .gif, .webp, .bmp`,
    );
  }
  return {
    name: imagePath,
    image: { mimeType, data: buffer.toString("base64") },
  };
}

export async function assertConfigured(config: HarnessConfig, issues: string[]): Promise<void> {
  const { configIssues } = await import("../config.js");
  const all = configIssues(config, issues);
  if (all.length === 0) return;
  throw new CliError(
    `Pocket Harness is not configured:\n${all.map((issue) => `  - ${issue}`).join("\n")}\nRun "pocket-harness config" or edit ~/.pocket-harness/config.json, then run "pocket-harness doctor".`,
  );
}
