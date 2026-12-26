import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isSubfolderPathIgnored } from "../instructions.js";
import type { ToolContext, ToolKind, WireMessage } from "../types.js";
import type { Workspace } from "../workspace.js";
import { isSkillCatalogUrl, readRemoteSkillCachePolicy, remoteCatalogHash, remoteSkillCacheDir, remoteSkillsCacheRoot, type RemoteSkillCatalogEntry, type RemoteSkillCatalogOutcome } from "./remoteSkills.js";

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

export function skillPathKey(target: string): string {
  if (isSkillCatalogUrl(target)) return target;
  return normalizePathForCompare(target);
}

export function canonicalSkillPathKey(target: string): string {
  if (isSkillCatalogUrl(target)) return target;
  return normalizePathForCompare(canonicalizePath(target));
}

const SKILL_FRONTMATTER_INITIAL_CHUNK_BYTES = 512;
const SKILL_FRONTMATTER_GROWTH_CHUNK_BYTES = 4096;

function readSkillFrontmatterOnly(filePath: string): string | undefined {
  let fd: number | undefined;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > 512 * 1024) return undefined;
    if (stat.size === 0) return "";
    fd = fs.openSync(filePath, "r");
    const probe = Buffer.alloc(Math.min(4, stat.size));
    const probeRead = fs.readSync(fd, probe, 0, probe.length, 0);
    const probeStr = probe.subarray(0, probeRead).toString("utf8");
    if (probeStr !== "---\n" && probeStr !== "---\r") {
      return "";
    }
    const chunks: Buffer[] = [probe.subarray(0, probeRead)];
    let totalRead = probeRead;
    let normalizedSoFar = probeStr.replace(/\r\n/gu, "\n");
    while (totalRead < stat.size) {
      const chunkSize =
        totalRead < 2048
          ? SKILL_FRONTMATTER_INITIAL_CHUNK_BYTES
          : SKILL_FRONTMATTER_GROWTH_CHUNK_BYTES;
      const nextSize = Math.min(chunkSize, stat.size - totalRead);
      const chunk = Buffer.alloc(nextSize);
      const bytesRead = fs.readSync(fd, chunk, 0, nextSize, totalRead);
      if (bytesRead <= 0) break;
      chunks.push(chunk.subarray(0, bytesRead));
      totalRead += bytesRead;
      normalizedSoFar = Buffer.concat(chunks, totalRead).toString("utf8").replace(/\r\n/gu, "\n");
      const end = normalizedSoFar.indexOf("\n---", 4);
      if (end >= 0) {
        return normalizedSoFar.slice(0, end + 4);
      }
    }
    if (!normalizedSoFar.startsWith("---\n")) return "";
    const end = normalizedSoFar.indexOf("\n---", 4);
    if (end < 0) return "";
    return normalizedSoFar.slice(0, end + 4);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

export interface SkillDiscoveryOptions {
  configuredSkills?: readonly string[];
  dataDir?: string;
  remoteSkills?: readonly SkillInfo[];
  remoteSkillCatalogs?: readonly RemoteSkillCatalogEntry[];
  remoteSkillCatalogStatus?: Readonly<Record<string, RemoteSkillCatalogOutcome>>;
  metadataOnly?: boolean;
}

export function isTopLevelSkillPath(
  roots: readonly string[],
  skillPath: string,
  personalHome: string = os.homedir(),
  options?: SkillDiscoveryOptions,
): boolean {
  if (isSkillCatalogUrl(skillPath)) return true;
  if (
    options?.dataDir !== undefined &&
    extractCachedRemoteSkillHash(skillPath, options.dataDir, options.configuredSkills) !== undefined
  ) {
    return true;
  }
  const { containerDirs, directDirs } = resolveTopLevelSkillLocations(roots, personalHome, options);
  const skillDir = path.dirname(skillPath);
  if (directDirs.has(normalizePathForCompare(skillDir))) return true;
  const parentSkillsDir = path.dirname(skillDir);
  return containerDirs.has(normalizePathForCompare(parentSkillsDir));
}

function pathWithin(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

const WORKSPACE_SKILL_ROOTS = [...EXTENSION_ROOTS, ".codex"] as const;
const WORKSPACE_SKILL_ROOT_SET = new Set<string>(WORKSPACE_SKILL_ROOTS);

function personalForbiddenSkillDirs(personalHome: string): string[] {
  const canonicalHome = canonicalizePath(personalHome);
  const dirs: string[] = [];
  for (const extRoot of WORKSPACE_SKILL_ROOTS) {
    if (extRoot === ".pocket-harness") continue;
    const base = path.join(canonicalHome, extRoot, "skills");
    dirs.push(canonicalizePath(base));
    if (extRoot === ".codex") {
      dirs.push(canonicalizePath(path.join(base, ".system")));
    }
  }
  return dirs;
}

function isInsideForbiddenPersonalSkillDir(target: string, personalHome: string): boolean {
  const canonicalTarget = canonicalizePath(target);
  return personalForbiddenSkillDirs(personalHome).some((forbidden) =>
    pathWithin(canonicalTarget, forbidden),
  );
}

function parseSubfolderSkillOwner(skillsDir: string): string | undefined {
  const resolved = path.resolve(skillsDir);
  const base = path.basename(resolved);
  if (base === ".system") {
    const skillsParent = path.dirname(resolved);
    const extParent = path.dirname(skillsParent);
    if (path.basename(skillsParent) !== "skills" || path.basename(extParent) !== ".codex") {
      return undefined;
    }
    return path.dirname(extParent);
  }
  if (base !== "skills") return undefined;
  const extParent = path.dirname(resolved);
  if (!WORKSPACE_SKILL_ROOT_SET.has(path.basename(extParent))) return undefined;
  return path.dirname(extParent);
}

function hasSkippedSegment(rootDir: string, targetDir: string): boolean {
  const rel = path.relative(rootDir, targetDir);
  if (rel.length === 0) return false;
  return rel.split(path.sep).some((segment) => SKIP_DIRS.has(segment));
}

function extractCachedRemoteSkillHash(
  skillPath: string,
  dataDir: string,
  configuredSkills?: readonly string[],
): string | undefined {
  if (path.basename(skillPath) !== "SKILL.md") return undefined;
  const configuredRemoteHashes = new Set(
    (configuredSkills ?? [])
      .map((entry) => entry.trim())
      .filter(isSkillCatalogUrl)
      .map(remoteCatalogHash),
  );
  if (configuredRemoteHashes.size === 0) return undefined;
  const cacheRoot = canonicalizePath(remoteSkillsCacheRoot(dataDir));
  const skillDir = path.dirname(path.resolve(skillPath));
  const catalogHashDir = path.dirname(skillDir);
  const hashName = path.basename(catalogHashDir);
  if (!/^[0-9a-f]{16}$/u.test(hashName) || !configuredRemoteHashes.has(hashName)) return undefined;
  if (normalizePathForCompare(canonicalizePath(path.dirname(catalogHashDir))) !== normalizePathForCompare(cacheRoot)) {
    return undefined;
  }
  return pathWithin(canonicalizePath(skillPath), cacheRoot) ? hashName : undefined;
}

export function isCachedRemoteSkillPath(
  skillPath: string,
  dataDir: string,
  configuredSkills?: readonly string[],
  remoteSkillCatalogs?: readonly RemoteSkillCatalogEntry[],
  remoteSkillCatalogStatus?: Readonly<Record<string, RemoteSkillCatalogOutcome>>,
): boolean {
  const hashName = extractCachedRemoteSkillHash(skillPath, dataDir, configuredSkills);
  if (hashName === undefined) return false;
  return eligibleRemoteSkillCachePolicy(
    skillPath, dataDir, hashName, remoteSkillCatalogs, remoteSkillCatalogStatus,
  ) !== undefined;
}

function eligibleRemoteSkillCachePolicy(
  skillPath: string,
  dataDir: string,
  hashName: string,
  remoteSkillCatalogs?: readonly RemoteSkillCatalogEntry[],
  remoteSkillCatalogStatus?: Readonly<Record<string, RemoteSkillCatalogOutcome>>,
): { disableModelInvocation: boolean } | undefined {
  const policy = readRemoteSkillCachePolicy(dataDir, hashName, path.basename(path.dirname(skillPath)));
  if (!policy.allowed) return undefined;
  if (remoteSkillCatalogStatus === undefined || remoteSkillCatalogStatus[hashName] === "unavailable") {
    return policy;
  }
  if (remoteSkillCatalogStatus[hashName] !== "ok") return undefined;
  const targetKey = skillPathKey(skillPath);
  const catalogEntry = remoteSkillCatalogs?.find((entry) => {
    if (remoteCatalogHash(entry.catalogUrl) !== hashName) return false;
    const expectedPath = path.join(
      remoteSkillCacheDir(dataDir, entry.catalogUrl, entry.skillDirName),
      "SKILL.md",
    );
    return skillPathKey(expectedPath) === targetKey;
  });
  return catalogEntry === undefined
    ? undefined
    : { disableModelInvocation: policy.disableModelInvocation || catalogEntry.disableModelInvocation };
}

function expandConfiguredLocalPath(
  rawEntry: string,
  baseDir: string | undefined,
  personalHome: string,
): string | undefined {
  const trimmed = rawEntry.trim();
  if (trimmed.length === 0 || isSkillCatalogUrl(trimmed)) return undefined;
  if (trimmed === "~") return personalHome;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.resolve(personalHome, trimmed.slice(2));
  }
  if (path.isAbsolute(trimmed)) return path.resolve(trimmed);
  if (baseDir === undefined) return undefined;
  return path.resolve(baseDir, trimmed);
}

function skillAncestorsForRoot(root: string, personalHome: string): string[] {
  const resolvedRoot = path.resolve(root);
  const canonicalRoot = canonicalizePath(resolvedRoot);
  const canonicalHome = canonicalizePath(personalHome);
  const homeKey = normalizePathForCompare(canonicalHome);

  if (normalizePathForCompare(canonicalRoot) === homeKey) {
    return [resolvedRoot];
  }

  const chain: string[] = [];
  let current = resolvedRoot;
  while (true) {
    const currentCanonical = canonicalizePath(current);
    const currentKey = normalizePathForCompare(currentCanonical);
    if (chain.length > 0 && currentKey === homeKey) {
      // Never walk into the user's home directory from a subdirectory beneath it.
      return [resolvedRoot];
    }
    chain.push(current);
    if (fs.existsSync(path.join(current, ".git"))) {
      return chain;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      // Outside any Git repository: only inspect the workspace root itself.
      return [resolvedRoot];
    }
    current = parent;
  }
}

function resolveTopLevelSkillLocations(
  roots: readonly string[],
  personalHome: string = os.homedir(),
  options?: SkillDiscoveryOptions,
): {
  orderedContainers: string[];
  orderedDirectDirs: string[];
  containerDirs: Set<string>;
  directDirs: Set<string>;
} {
  const skillRoots = [...EXTENSION_ROOTS, ".codex"];
  const canonicalHome = canonicalizePath(personalHome);
  const homeKey = normalizePathForCompare(canonicalHome);
  const orderedContainers: string[] = [];
  const orderedDirectDirs: string[] = [];
  const containerDirs = new Set<string>();
  const directDirs = new Set<string>();

  const addContainer = (dir: string) => {
    const key = normalizePathForCompare(dir);
    if (containerDirs.has(key)) return;
    containerDirs.add(key);
    orderedContainers.push(dir);
  };
  const addDirect = (dir: string) => {
    const key = normalizePathForCompare(dir);
    if (directDirs.has(key)) return;
    directDirs.add(key);
    orderedDirectDirs.push(dir);
  };

  // 1. Workspace roots and upward ancestors up to the enclosing Git root (closest wins).
  const seenAncestors = new Set<string>();
  for (const root of roots) {
    for (const ancestor of skillAncestorsForRoot(root, personalHome)) {
      const ancestorKey = normalizePathForCompare(canonicalizePath(ancestor));
      if (seenAncestors.has(ancestorKey)) continue;
      seenAncestors.add(ancestorKey);
      const allowedRoots = ancestorKey === homeKey ? [".pocket-harness"] : skillRoots;
      for (const extensionRoot of allowedRoots) {
        const baseDir = path.join(ancestor, extensionRoot, "skills");
        addContainer(baseDir);
        if (extensionRoot === ".codex") {
          addContainer(path.join(baseDir, ".system"));
        }
      }
    }
  }

  // 2. Explicitly configured local skill directories (either container folders or direct skill folders).
  const baseDir = roots[0];
  for (const entry of options?.configuredSkills ?? []) {
    const resolved = expandConfiguredLocalPath(entry, baseDir, personalHome);
    if (resolved === undefined) continue;
    if (isInsideForbiddenPersonalSkillDir(resolved, personalHome)) continue;
    try {
      const directSkillPath = path.join(resolved, "SKILL.md");
      if (fs.existsSync(directSkillPath) && fs.statSync(directSkillPath).isFile()) {
        addDirect(resolved);
        continue;
      }
    } catch {
      // Fall through to container directory registration.
    }
    addContainer(resolved);
  }

  // 3. Personal Pocket Harness skills folder (never ~/.claude/skills, ~/.codex/skills, etc.).
  addContainer(path.join(personalHome, ".pocket-harness", "skills"));

  return { orderedContainers, orderedDirectDirs, containerDirs, directDirs };
}

function classifyAllowedSkillDirectory(
  skillsDir: string,
  skillDir: string,
  roots: readonly string[],
  personalHome: string,
  topLevelAllowedDirs: ReadonlySet<string>,
  topLevelDirectDirs: ReadonlySet<string>,
  dataDir?: string,
  configuredSkills?: readonly string[],
  remoteSkillCatalogs?: readonly RemoteSkillCatalogEntry[],
  remoteSkillCatalogStatus?: Readonly<Record<string, RemoteSkillCatalogOutcome>>,
): {
  allowed: true;
  isSubfolder: boolean;
  isDirectConfigured?: boolean;
  enclosingRoot?: string;
  remoteManualOnly?: boolean;
} | { allowed: false } {
  if (dataDir !== undefined) {
    const skillPath = path.join(skillDir, "SKILL.md");
    const hashName = extractCachedRemoteSkillHash(skillPath, dataDir, configuredSkills);
    if (hashName !== undefined) {
      const policy = eligibleRemoteSkillCachePolicy(
        skillPath, dataDir, hashName, remoteSkillCatalogs, remoteSkillCatalogStatus,
      );
      return policy === undefined
        ? { allowed: false }
        : { allowed: true, isSubfolder: false, remoteManualOnly: policy.disableModelInvocation };
    }
  }
  if (topLevelDirectDirs.has(normalizePathForCompare(skillDir))) {
    if (isInsideForbiddenPersonalSkillDir(skillDir, personalHome)) {
      return { allowed: false };
    }
    return { allowed: true, isSubfolder: false, isDirectConfigured: true };
  }
  const normalized = normalizePathForCompare(skillsDir);
  if (topLevelAllowedDirs.has(normalized)) {
    if (isInsideForbiddenPersonalSkillDir(skillsDir, personalHome)) {
      return { allowed: false };
    }
    return { allowed: true, isSubfolder: false };
  }
  const ownerDir = parseSubfolderSkillOwner(skillsDir);
  if (ownerDir === undefined) return { allowed: false };
  if (isInsideForbiddenPersonalSkillDir(skillsDir, personalHome)) return { allowed: false };
  const canonicalOwner = canonicalizePath(ownerDir);
  const canonicalSkillsDir = canonicalizePath(skillsDir);
  const canonicalHome = canonicalizePath(personalHome);
  if (normalizePathForCompare(canonicalOwner) === normalizePathForCompare(canonicalHome)) {
    return { allowed: false };
  }
  let deepestMatch: string | undefined;
  for (const root of roots) {
    const canonicalRoot = canonicalizePath(root);
    if (normalizePathForCompare(canonicalOwner) === normalizePathForCompare(canonicalRoot)) {
      continue;
    }
    if (
      pathWithin(canonicalOwner, canonicalRoot) &&
      pathWithin(canonicalSkillsDir, canonicalRoot) &&
      !hasSkippedSegment(canonicalRoot, canonicalOwner)
    ) {
      if (deepestMatch === undefined || canonicalRoot.length > deepestMatch.length) {
        deepestMatch = canonicalRoot;
      }
    }
  }
  if (deepestMatch !== undefined) {
    return { allowed: true, isSubfolder: true, enclosingRoot: deepestMatch };
  }
  return { allowed: false };
}

export function formatSkillDiscoveryNote(
  entries: readonly SkillInfo[],
  cwd: string,
  catalogSkills: readonly SkillInfo[],
): string {
  const idCounts = new Map<string, number>();
  const existingKeys = new Set<string>();
  for (const existing of catalogSkills) {
    existingKeys.add(canonicalSkillPathKey(existing.path));
    const idKey = existing.id.toLowerCase();
    idCounts.set(idKey, (idCounts.get(idKey) ?? 0) + 1);
  }
  for (const entry of entries) {
    if (existingKeys.has(canonicalSkillPathKey(entry.path))) continue;
    existingKeys.add(canonicalSkillPathKey(entry.path));
    const idKey = entry.id.toLowerCase();
    idCounts.set(idKey, (idCounts.get(idKey) ?? 0) + 1);
  }
  const lines = [
    "Additional skills discovered in accessed subdirectories (load with the skill tool before following one, including when the user requests $skill-id; only load [manual-only] skills when the user explicitly asks):",
    ...entries.map((skill) => {
      const scopeDir = path.dirname(path.dirname(path.dirname(skill.path)));
      const ownerDir =
        path.basename(path.dirname(path.dirname(skill.path))) === ".system"
          ? path.dirname(path.dirname(scopeDir))
          : path.dirname(scopeDir);
      const relOwner = path.relative(cwd, ownerDir).split(path.sep).join("/");
      const scopeLabel = relOwner.length > 0 && !relOwner.startsWith("..") ? ` (in ${relOwner})` : "";
      const needsPath = (idCounts.get(skill.id.toLowerCase()) ?? 0) > 1;
      const pathSuffix = needsPath ? ` [path: ${skill.path}]` : "";
      return skill.disableModelInvocation
        ? `- ${skill.id} [manual-only]${scopeLabel}${pathSuffix}`
        : `- ${skill.id}: ${skill.description}${scopeLabel}${pathSuffix}`;
    }),
  ];
  return lines.join("\n");
}

export function skillMetadataSignature(skill: Pick<SkillInfo, "id" | "description" | "disableModelInvocation">): string {
  return `${skill.id.toLowerCase()}\0${skill.disableModelInvocation ? "1" : "0"}\0${skill.disableModelInvocation ? "" : skill.description}`;
}

export function filterSkillDiscoveryMessages(
  messages: readonly WireMessage[],
  validByPath: ReadonlyMap<string, SkillInfo>,
  cwd: string,
  catalogSkills: readonly SkillInfo[],
): { messages: WireMessage[]; changed: boolean } {
  let changed = false;
  const result: WireMessage[] = [];
  for (const message of messages) {
    if (
      message?.role === "user" &&
      message?.origin === "tool" &&
      Array.isArray(message.discoveredSkillPaths)
    ) {
      const survivingPaths = message.discoveredSkillPaths.filter((p) => validByPath.has(p));
      if (survivingPaths.length === 0) {
        changed = true;
        continue;
      }
      const survivingSkills = survivingPaths
        .map((p) => validByPath.get(p))
        .filter((skill): skill is SkillInfo => skill !== undefined);
      const rebuiltContent = formatSkillDiscoveryNote(survivingSkills, cwd, catalogSkills);
      if (
        survivingPaths.length < message.discoveredSkillPaths.length ||
        rebuiltContent !== message.content
      ) {
        changed = true;
        result.push({
          ...message,
          content: rebuiltContent,
          discoveredSkillPaths: survivingPaths,
        });
        continue;
      }
    }
    result.push(message);
  }
  return { messages: result, changed };
}

export function mergeDiscoveredSkills(
  existing: readonly SkillInfo[],
  incoming: readonly SkillInfo[],
): SkillInfo[] {
  const merged = [...existing];
  const indexByKey = new Map<string, number>();
  for (let i = 0; i < merged.length; i++) {
    indexByKey.set(canonicalSkillPathKey(merged[i]!.path), i);
  }
  for (const skill of incoming) {
    const key = canonicalSkillPathKey(skill.path);
    const existingIndex = indexByKey.get(key);
    if (existingIndex === undefined) {
      indexByKey.set(key, merged.length);
      merged.push(skill);
    } else {
      merged[existingIndex] = skill;
    }
  }
  return merged;
}

export function parseSkillFile(skillPath: string, entryName: string, text: string): SkillInfo | undefined {
  const parsed = parseFrontmatter(text);
  const name = parsed.attributes.name?.trim() || entryName;
  const id = name.replace(/[^A-Za-z0-9_-]/gu, "-");
  if (id.length === 0) return undefined;
  // Never fall back to arbitrary skill body lines so un-invoked skill bodies
  // cannot leak into discovery notes or system prompts.
  const description = parsed.attributes.description?.trim() || `Skill ${name}`;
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

export function discoverSkills(
  roots: readonly string[],
  personalHome: string = os.homedir(),
  options?: SkillDiscoveryOptions,
): SkillInfo[] {
  const skills: SkillInfo[] = [];
  const seen = new Set<string>();
  const { orderedContainers, orderedDirectDirs } = resolveTopLevelSkillLocations(
    roots,
    personalHome,
    options,
  );
  const personalSkillsKey = normalizePathForCompare(path.join(personalHome, ".pocket-harness", "skills"));
  const workspaceAndConfiguredContainers = orderedContainers.filter(
    (dir) => normalizePathForCompare(dir) !== personalSkillsKey,
  );
  const personalContainers = orderedContainers.filter(
    (dir) => normalizePathForCompare(dir) === personalSkillsKey,
  );

  const metadataOnly = options?.metadataOnly === true;
  const readSkillSource = (skillPath: string): string | undefined =>
    metadataOnly ? readSkillFrontmatterOnly(skillPath) : readTextFile(skillPath);

  const scanContainer = (skillsDir: string) => {
    if (isInsideForbiddenPersonalSkillDir(canonicalizePath(skillsDir), personalHome)) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(skillsDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue;
      const skillPath = path.join(skillsDir, entry.name, "SKILL.md");
      if (isInsideForbiddenPersonalSkillDir(canonicalizePath(skillPath), personalHome)) continue;
      const text = readSkillSource(skillPath);
      if (text === undefined) continue;
      const skill = parseSkillFile(skillPath, entry.name, text);
      if (skill === undefined) continue;
      const normalizedId = skill.id.toLowerCase();
      if (seen.has(normalizedId)) continue;
      seen.add(normalizedId);
      skills.push(skill);
    }
  };

  for (const skillsDir of workspaceAndConfiguredContainers) {
    scanContainer(skillsDir);
  }
  for (const directDir of orderedDirectDirs) {
    const skillPath = path.join(directDir, "SKILL.md");
    const entryName = path.basename(directDir);
    if (entryName.length === 0 || SKIP_DIRS.has(entryName)) continue;
    if (isInsideForbiddenPersonalSkillDir(canonicalizePath(skillPath), personalHome)) continue;
    const text = readSkillSource(skillPath);
    if (text === undefined) continue;
    const skill = parseSkillFile(skillPath, entryName, text);
    if (skill === undefined) continue;
    const normalizedId = skill.id.toLowerCase();
    if (seen.has(normalizedId)) continue;
    seen.add(normalizedId);
    skills.push(skill);
  }
  for (const skillsDir of personalContainers) {
    scanContainer(skillsDir);
  }
  for (const remoteSkill of options?.remoteSkills ?? []) {
    const normalizedId = remoteSkill.id.toLowerCase();
    if (seen.has(normalizedId)) continue;
    seen.add(normalizedId);
    skills.push(remoteSkill);
  }
  return skills;
}

/**
 * Discover skills in subdirectories along the path from an accessed workspace
 * target up to (but not including) its enclosing workspace root. Top-level
 * workspace and personal skills are discovered at startup by discoverSkills().
 */
export function discoverNestedSkills(
  workspace: Workspace,
  target: string,
  skipPaths?: ReadonlySet<string>,
  personalHome: string = os.homedir(),
  scannedDirs?: Set<string>,
  knownSkillSignaturesByPath?: ReadonlyMap<string, string>,
): SkillInfo[] {
  const candidateLogical = path.isAbsolute(target)
    ? path.resolve(target)
    : path.resolve(workspace.cwd, target);
  const logicalRootMatch = workspace.roots.some((root) => pathWithin(candidateLogical, path.resolve(root)));
  let effectiveTarget: string;
  if (logicalRootMatch) {
    effectiveTarget = candidateLogical;
  } else {
    effectiveTarget = workspace.resolve(target, "read");
  }

  let directory = effectiveTarget;
  try {
    if (!fs.statSync(effectiveTarget).isDirectory()) {
      directory = path.dirname(effectiveTarget);
    }
  } catch {
    directory = path.dirname(effectiveTarget);
    while (!fs.existsSync(directory)) {
      const parent = path.dirname(directory);
      if (parent === directory) return [];
      directory = parent;
    }
  }

  const startDirKey = normalizePathForCompare(directory);
  if (scannedDirs?.has(startDirKey)) return [];

  // Validate workspace read access only when we actually have a new directory to inspect.
  if (logicalRootMatch) {
    workspace.resolve(target, "read");
  }

  const matchingRoot = workspace.roots
    .filter(
      (root) =>
        pathWithin(directory, path.resolve(root)) ||
        pathWithin(canonicalizePath(directory), canonicalizePath(root)),
    )
    .sort((a, b) => b.length - a.length)[0];
  if (matchingRoot === undefined) {
    scannedDirs?.add(startDirKey);
    return [];
  }

  const rootResolved = path.resolve(matchingRoot);
  const rootResolvedKey = normalizePathForCompare(rootResolved);
  const rootCanonical = canonicalizePath(matchingRoot);
  const rootKey = normalizePathForCompare(rootCanonical);
  const canonicalHome = canonicalizePath(personalHome);
  const homeKey = normalizePathForCompare(canonicalHome);

  const directories: string[] = [];
  for (
    let current = directory;
    pathWithin(current, rootResolved) || pathWithin(canonicalizePath(current), rootCanonical);
    current = path.dirname(current)
  ) {
    const currentKey = normalizePathForCompare(current);
    if (currentKey === rootResolvedKey || scannedDirs?.has(currentKey)) break;
    scannedDirs?.add(currentKey);
    const currentCanonical = canonicalizePath(current);
    if (normalizePathForCompare(currentCanonical) === rootKey) break;
    if (normalizePathForCompare(currentCanonical) !== homeKey) {
      directories.push(current);
    }
    const parent = path.dirname(current);
    if (parent === current) break;
  }

  if (directories.length === 0) return [];

  const seenPaths = new Set<string>(skipPaths ?? []);
  const seenCanonicalPaths = new Set<string>();
  const skills: SkillInfo[] = [];
  let topLevelAllowedDirs: Set<string> | undefined;

  for (const dir of directories) {
    // Fast-path: check existence and containment via lstat BEFORE enumerating any directory.
    const existingSkillDirs: Array<{ skillsDir: string; entries: fs.Dirent[] }> = [];
    for (const extensionRoot of WORKSPACE_SKILL_ROOTS) {
      const baseDir = path.join(dir, extensionRoot, "skills");
      const candidateDirs =
        extensionRoot === ".codex" ? [baseDir, path.join(baseDir, ".system")] : [baseDir];
      for (const skillsDir of candidateDirs) {
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(skillsDir);
        } catch {
          continue;
        }
        if (!stat.isSymbolicLink() && !stat.isDirectory()) {
          continue;
        }
        // Always validate canonical containment before enumerating (catches junctions at parent dirs like .agents too).
        const canonicalSkillsDirCandidate = canonicalizePath(skillsDir);
        if (
          !pathWithin(canonicalSkillsDirCandidate, rootCanonical) ||
          isInsideForbiddenPersonalSkillDir(canonicalSkillsDirCandidate, personalHome)
        ) {
          continue;
        }
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(skillsDir, { withFileTypes: true });
        } catch {
          continue;
        }
        if (entries.length > 0) {
          existingSkillDirs.push({ skillsDir, entries });
        }
      }
    }
    if (existingSkillDirs.length === 0) continue;

    const dirCanonical = canonicalizePath(dir);
    if (!pathWithin(dirCanonical, rootCanonical)) continue;
    if (hasSkippedSegment(rootCanonical, dirCanonical)) continue;
    if (isSubfolderPathIgnored(rootCanonical, dirCanonical, true, personalHome)) continue;

    if (topLevelAllowedDirs === undefined) {
      topLevelAllowedDirs = resolveTopLevelSkillLocations(workspace.roots, personalHome).containerDirs;
    }

    for (const { skillsDir, entries } of existingSkillDirs) {
      const check = classifyAllowedSkillDirectory(
        skillsDir,
        path.join(skillsDir, "_"),
        workspace.roots,
        personalHome,
        topLevelAllowedDirs,
        new Set<string>(),
      );
      if (!check.allowed || !check.isSubfolder) continue;
      const resolvedSkillsDir = path.resolve(skillsDir);
      const canonicalSkillsDir = canonicalizePath(skillsDir);
      if (
        (pathWithin(resolvedSkillsDir, rootCanonical) &&
          isSubfolderPathIgnored(rootCanonical, resolvedSkillsDir, true, personalHome)) ||
        isSubfolderPathIgnored(rootCanonical, canonicalSkillsDir, true, personalHome)
      ) {
        continue;
      }
      entries.sort((left, right) => left.name.localeCompare(right.name));
      for (const entry of entries) {
        if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue;
        const skillDir = path.join(skillsDir, entry.name);
        try {
          if (!fs.lstatSync(skillDir).isDirectory()) continue;
        } catch {
          continue;
        }
        const skillPath = path.join(skillDir, "SKILL.md");
        const pathKey = skillPathKey(skillPath);
        const canonicalSkillPath = canonicalizePath(skillPath);
        const canonicalKey = skillPathKey(canonicalSkillPath);
        if (seenCanonicalPaths.has(canonicalKey)) continue;
        const alreadySeen = seenPaths.has(pathKey) || seenPaths.has(canonicalKey);
        const priorKnownSig =
          knownSkillSignaturesByPath?.get(pathKey) ?? knownSkillSignaturesByPath?.get(canonicalKey);
        // Skip already-announced paths unless we have a cached metadata signature to detect live renames or manual-only changes.
        if (alreadySeen && priorKnownSig === undefined) continue;
        const resolvedSkillPath = path.resolve(skillPath);
        if (
          !pathWithin(canonicalSkillPath, rootCanonical) ||
          isInsideForbiddenPersonalSkillDir(canonicalSkillPath, personalHome) ||
          (pathWithin(resolvedSkillPath, rootCanonical) &&
            isSubfolderPathIgnored(rootCanonical, resolvedSkillPath, false, personalHome)) ||
          isSubfolderPathIgnored(rootCanonical, canonicalSkillPath, false, personalHome)
        ) {
          continue;
        }
        const frontmatterText = readSkillFrontmatterOnly(skillPath);
        if (frontmatterText === undefined) continue;
        const skill = parseSkillFile(skillPath, entry.name, frontmatterText);
        if (skill === undefined) continue;
        if (alreadySeen && skillMetadataSignature(skill) === priorKnownSig) continue;
        seenPaths.add(pathKey);
        seenCanonicalPaths.add(canonicalKey);
        skills.push(skill);
      }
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
  options?: SkillDiscoveryOptions & { metadataOnly?: boolean },
): Map<string, SkillInfo> {
  const result = new Map<string, SkillInfo>();
  if (skillPaths.length === 0) return result;
  const metadataOnly = options?.metadataOnly === true;
  const { containerDirs: topLevelAllowedDirs, directDirs: topLevelDirectDirs } =
    resolveTopLevelSkillLocations(roots, personalHome, options);
  for (const skillPath of skillPaths) {
    if (result.has(skillPath)) continue;
    if (isSkillCatalogUrl(skillPath)) continue;
    if (path.basename(skillPath) !== "SKILL.md") continue;
    const skillDir = path.dirname(skillPath);
    const entryName = path.basename(skillDir);
    if (entryName.length === 0 || SKIP_DIRS.has(entryName)) continue;
    const parentSkillsDir = path.dirname(skillDir);
    const dirCheck = classifyAllowedSkillDirectory(
      parentSkillsDir,
      skillDir,
      roots,
      personalHome,
      topLevelAllowedDirs,
      topLevelDirectDirs,
      options?.dataDir,
      options?.configuredSkills,
      options?.remoteSkillCatalogs,
      options?.remoteSkillCatalogStatus,
    );
    if (!dirCheck.allowed) continue;
    const applyCatalogRestrictions = (skill: SkillInfo): SkillInfo =>
      dirCheck.remoteManualOnly === true && !skill.disableModelInvocation
        ? { ...skill, disableModelInvocation: true }
        : skill;
    try {
      const validDir = dirCheck.isDirectConfigured
        ? fs.statSync(skillDir).isDirectory()
        : fs.lstatSync(skillDir).isDirectory();
      if (!validDir) {
        cache?.delete(skillPath);
        continue;
      }
      const canonicalSkillPath = canonicalizePath(skillPath);
      if (isInsideForbiddenPersonalSkillDir(canonicalSkillPath, personalHome)) {
        cache?.delete(skillPath);
        continue;
      }
      const resolvedSkillPath = path.resolve(skillPath);
      if (
        dirCheck.isSubfolder &&
        dirCheck.enclosingRoot !== undefined &&
        (!pathWithin(canonicalSkillPath, dirCheck.enclosingRoot) ||
          (pathWithin(resolvedSkillPath, dirCheck.enclosingRoot) &&
            isSubfolderPathIgnored(dirCheck.enclosingRoot, resolvedSkillPath, false, personalHome)) ||
          isSubfolderPathIgnored(dirCheck.enclosingRoot, canonicalSkillPath, false, personalHome))
      ) {
        cache?.delete(skillPath);
        continue;
      }
      const stat = fs.statSync(skillPath, { bigint: true });
      if (!stat.isFile() || stat.size > 512n * 1024n) {
        cache?.delete(skillPath);
        continue;
      }
      if (metadataOnly) {
        const frontmatterText = readSkillFrontmatterOnly(skillPath);
        if (frontmatterText === undefined) continue;
        const skill = parseSkillFile(skillPath, entryName, frontmatterText);
        if (skill !== undefined) {
          result.set(skillPath, applyCatalogRestrictions(skill));
        }
        continue;
      }
      const signature = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      const cached = cache?.get(skillPath);
      if (cached !== undefined && cached.signature === signature) {
        result.set(skillPath, applyCatalogRestrictions(cached.skill));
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
      result.set(skillPath, applyCatalogRestrictions(skill));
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
  options?: SkillDiscoveryOptions,
): SkillInfo | undefined {
  const normalized = id.trim().toLowerCase();
  const match = discoverSkills(roots, personalHome, { ...options, metadataOnly: true }).find(
    (skill) =>
      skill.id.toLowerCase() === normalized ||
      skill.name.toLowerCase() === normalized,
  );
  if (match === undefined) return undefined;
  if (isSkillCatalogUrl(match.path)) return match;
  const effectiveHome = personalHome ?? os.homedir();
  if (isInsideForbiddenPersonalSkillDir(canonicalizePath(match.path), effectiveHome)) {
    return undefined;
  }
  const text = readTextFile(match.path);
  if (text === undefined) return undefined;
  return parseSkillFile(match.path, path.basename(path.dirname(match.path)), text);
}

export function canonicalizePath(input: string): string {
  const resolved = path.resolve(input);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}
