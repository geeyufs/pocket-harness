import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ToolContext, ToolKind } from "../types.js";

export const EXTENSION_ROOTS = [
  ".pocket-harness",
  ".agents",
  ".opencode",
  ".claude",
] as const;

export const KNOWN_HOOK_EVENTS = new Set([
  "beforeTool",
  "afterTool",
  "userPromptSubmit",
  "sessionStart",
]);

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", ".next", "coverage"]);

export interface CustomCommand {
  name: string;
  description?: string;
  template: string;
  path: string;
}

export interface SkillInfo {
  id: string;
  name: string;
  description: string;
  body: string;
  path: string;
  disableModelInvocation: boolean;
}

export interface HookResult {
  decision?: "allow" | "deny";
  reason?: string;
  output?: string;
}

export type HookRun = (
  payload: Record<string, unknown>,
  context: { workspace: ToolContext["workspace"]; signal: AbortSignal },
) => HookResult | string | void | Promise<HookResult | string | void>;

export interface HookDefinition {
  event: string;
  matcher?: string;
  command?: string;
  timeoutMs?: number;
  name?: string;
  run?: HookRun;
}

export interface PluginTool {
  name: string;
  title?: string;
  description: string;
  parameters: Record<string, unknown>;
  kind?: ToolKind;
  requiresPermission?: boolean;
  execute(
    args: Record<string, unknown>,
    context: ToolContext,
  ): { output: string; isError?: boolean; rawOutput?: unknown } | Promise<{ output: string; isError?: boolean; rawOutput?: unknown }>;
}

export interface LoadedPlugins {
  names: string[];
  tools: PluginTool[];
  hooks: HookDefinition[];
}

export interface ExtensionSources {
  hookFiles: string[];
  pluginFiles: string[];
  rootsWithExtensions: string[];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseFrontmatter(text: string): { attributes: Record<string, string>; body: string } {
  const normalized = text.replace(/\r\n/gu, "\n");
  if (!normalized.startsWith("---\n")) return { attributes: {}, body: normalized };
  const end = normalized.indexOf("\n---", 4);
  if (end < 0) return { attributes: {}, body: normalized };
  const header = normalized.slice(4, end);
  const after = normalized.slice(end + 4).replace(/^\n/u, "");
  const attributes: Record<string, string> = {};
  for (const line of header.split("\n")) {
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/u.exec(line.trim());
    if (match === null) continue;
    let value = match[2]!.trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    attributes[match[1]!.toLowerCase()] = value;
  }
  return { attributes, body: after };
}

export function readTextFile(filePath: string): string | undefined {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > 512 * 1024) return undefined;
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function walkFiles(
  root: string,
  options: { maxDepth: number; match: (name: string) => boolean },
): string[] {
  const files: string[] = [];
  const visit = (directory: string, depth: number): void => {
    if (depth > options.maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        visit(fullPath, depth + 1);
      } else if (entry.isFile() && options.match(entry.name)) {
        files.push(fullPath);
      }
    }
  };
  visit(root, 0);
  return files;
}

export function discoverCommands(roots: readonly string[]): CustomCommand[] {
  const commands: CustomCommand[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    for (const extensionRoot of EXTENSION_ROOTS) {
      const commandDir = path.join(root, extensionRoot, "commands");
      const files = walkFiles(commandDir, {
        maxDepth: 3,
        match: (name) => name.toLowerCase().endsWith(".md"),
      });
      for (const file of files) {
        const relative = path.relative(commandDir, file);
        const name = relative
          .slice(0, -3)
          .split(path.sep)
          .join("-")
          .replace(/[^A-Za-z0-9_-]/gu, "-")
          .replace(/-+/gu, "-")
          .toLowerCase();
        if (name.length === 0 || seen.has(name)) continue;
        const text = readTextFile(file);
        if (text === undefined) continue;
        const parsed = parseFrontmatter(text);
        if (parsed.body.trim().length === 0) continue;
        seen.add(name);
        commands.push({
          name,
          ...(parsed.attributes.description === undefined
            ? {}
            : { description: parsed.attributes.description }),
          template: parsed.body,
          path: file,
        });
      }
    }
  }
  return commands;
}

function splitCommandArguments(raw: string): string[] {
  const args: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/gu;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(raw)) !== null) {
    args.push(match[1] ?? match[2] ?? match[3] ?? "");
  }
  return args;
}

export function expandCustomCommand(command: CustomCommand, argumentsText: string): string {
  const args = splitCommandArguments(argumentsText);
  const trimmedArguments = argumentsText.trim();
  const expanded = command.template.replace(
    /\$(ARGUMENTS|ARG|\d+)\b/giu,
    (_match, placeholder: string) => {
      const normalized = placeholder.toUpperCase();
      if (normalized === "ARGUMENTS" || normalized === "ARG") return trimmedArguments;
      return args[Number(placeholder) - 1] ?? "";
    },
  );
  if (trimmedArguments.length > 0 && !/\$(?:ARGUMENTS|ARG|\d+)\b/iu.test(command.template)) {
    return `${expanded.trimEnd()}\n\nArguments: ${trimmedArguments}`.trim();
  }
  return expanded.trim();
}

export interface CachedSkillFile {
  signature: string;
  skill: SkillInfo;
}

const MAX_SKILL_FILE_CACHE_ENTRIES = 64;

function normalizePathForCompare(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function parseSkillFile(skillPath: string, entryName: string, text: string): SkillInfo | undefined {
  const parsed = parseFrontmatter(text);
  const name = parsed.attributes.name?.trim() || entryName;
  const id = name.replace(/[^A-Za-z0-9_-]/gu, "-");
  if (id.length === 0) return undefined;
  const description =
    parsed.attributes.description?.trim() ||
    parsed.body
      .split(/\r?\n/u)
      .map((line) => line.replace(/^#+\s*/u, "").trim())
      .find((line) => line.length > 0) ||
    `Skill ${name}`;
  return {
    id,
    name,
    description,
    body: parsed.body,
    path: skillPath,
    disableModelInvocation: /^(?:true|"true"|'true')(?:\s+#.*)?$/iu.test(
      parsed.attributes["disable-model-invocation"] ?? "",
    ),
  };
}

function skillDirectoriesForRoots(
  roots: readonly string[],
  personalHome: string = os.homedir(),
): string[] {
  const skillRoots = [...EXTENSION_ROOTS, ".codex"];
  const canonicalHome = canonicalizePath(personalHome);
  const directories: string[] = [];
  for (const [root, allowedRoots] of [
    ...roots.map((root) => [root, path.relative(canonicalHome, canonicalizePath(root)) === "" ? [".pocket-harness"] : skillRoots] as const),
    [personalHome, [".pocket-harness"]] as const,
  ]) {
    for (const extensionRoot of allowedRoots) {
      const baseDir = path.join(root, extensionRoot, "skills");
      directories.push(baseDir);
      if (extensionRoot === ".codex") {
        directories.push(path.join(baseDir, ".system"));
      }
    }
  }
  return directories;
}

export function discoverSkills(
  roots: readonly string[],
  personalHome: string = os.homedir(),
): SkillInfo[] {
  const skills: SkillInfo[] = [];
  const seen = new Set<string>();
  for (const skillsDir of skillDirectoriesForRoots(roots, personalHome)) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(skillsDir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue;
      const skillPath = path.join(skillsDir, entry.name, "SKILL.md");
      const text = readTextFile(skillPath);
      if (text === undefined) continue;
      const skill = parseSkillFile(skillPath, entry.name, text);
      if (skill === undefined) continue;
      const normalizedId = skill.id.toLowerCase();
      if (seen.has(normalizedId)) continue;
      seen.add(normalizedId);
      skills.push(skill);
    }
  }
  return skills;
}

/**
 * Resolve specific previously-loaded skill file paths directly without scanning
 * every skill directory. Reuses in-memory parsed content when file metadata is
 * unchanged, while still enforcing workspace/home skill directory scoping and
 * picking up live edits or deletions immediately.
 */
export function loadSkillsByPaths(
  roots: readonly string[],
  skillPaths: readonly string[],
  cache?: Map<string, CachedSkillFile>,
  personalHome: string = os.homedir(),
): Map<string, SkillInfo> {
  const result = new Map<string, SkillInfo>();
  if (skillPaths.length === 0) return result;
  const allowedDirs = new Set(
    skillDirectoriesForRoots(roots, personalHome).map(normalizePathForCompare),
  );
  for (const skillPath of skillPaths) {
    if (result.has(skillPath)) continue;
    if (path.basename(skillPath) !== "SKILL.md") continue;
    const skillDir = path.dirname(skillPath);
    const entryName = path.basename(skillDir);
    if (entryName.length === 0 || SKIP_DIRS.has(entryName)) continue;
    const parentSkillsDir = path.dirname(skillDir);
    if (!allowedDirs.has(normalizePathForCompare(parentSkillsDir))) continue;
    try {
      if (!fs.lstatSync(skillDir).isDirectory()) {
        cache?.delete(skillPath);
        continue;
      }
      const stat = fs.statSync(skillPath, { bigint: true });
      if (!stat.isFile() || stat.size > 512n * 1024n) {
        cache?.delete(skillPath);
        continue;
      }
      const signature = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      const cached = cache?.get(skillPath);
      if (cached !== undefined && cached.signature === signature) {
        result.set(skillPath, cached.skill);
        continue;
      }
      const text = fs.readFileSync(skillPath, "utf8");
      const skill = parseSkillFile(skillPath, entryName, text);
      if (skill === undefined) {
        cache?.delete(skillPath);
        continue;
      }
      if (cache !== undefined) {
        cache.delete(skillPath);
        cache.set(skillPath, { signature, skill });
        while (cache.size > MAX_SKILL_FILE_CACHE_ENTRIES) {
          cache.delete(cache.keys().next().value!);
        }
      }
      result.set(skillPath, skill);
    } catch {
      cache?.delete(skillPath);
    }
  }
  return result;
}

export function loadSkill(
  roots: readonly string[],
  id: string,
  personalHome?: string,
): SkillInfo | undefined {
  const normalized = id.trim();
  return discoverSkills(roots, personalHome).find(
    (skill) =>
      skill.id.toLowerCase() === normalized.toLowerCase() ||
      skill.name.toLowerCase() === normalized.toLowerCase(),
  );
}

export function canonicalizePath(input: string): string {
  const resolved = path.resolve(input);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}
