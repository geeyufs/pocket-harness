import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { MAX_TIMER_DELAY_MS } from "../config.js";
import { EXTENSION_ROOTS, type ExtensionSources, type HookDefinition, type HookRun, isRecord, KNOWN_HOOK_EVENTS, type LoadedPlugins, type PluginTool, readTextFile, canonicalizePath } from "./commandsSkills.js";

function parseHookEntry(
  event: string,
  raw: unknown,
  onWarning?: (message: string) => void,
  source?: string,
): HookDefinition | undefined {
  if (!isRecord(raw)) return undefined;
  const entryEvent = typeof raw.event === "string" && raw.event.trim().length > 0 ? raw.event.trim() : event.trim();
  if (entryEvent.length === 0) return undefined;
  if (!KNOWN_HOOK_EVENTS.has(entryEvent)) {
    onWarning?.(`Skipped hook with unknown event "${entryEvent}" in ${source ?? "hooks file"}.`);
    return undefined;
  }
  const command = typeof raw.command === "string" ? raw.command : undefined;
  if (command === undefined || command.trim().length === 0) return undefined;
  const matcher =
    typeof raw.matcher === "string"
      ? raw.matcher
      : typeof raw.tool === "string"
        ? raw.tool
        : undefined;
  const timeoutRaw = raw.timeoutMs ?? raw.timeout_ms ?? raw.timeout;
  const timeoutMs =
    typeof timeoutRaw === "number" && Number.isFinite(timeoutRaw) && timeoutRaw >= 100
      ? Math.min(MAX_TIMER_DELAY_MS, Math.floor(timeoutRaw))
      : undefined;
  const name = typeof raw.name === "string" ? raw.name : undefined;
  return {
    event: entryEvent,
    ...(matcher === undefined ? {} : { matcher }),
    command,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(name === undefined ? {} : { name }),
  };
}

function parseHooksDocument(
  raw: unknown,
  onWarning?: (message: string) => void,
  source?: string,
): HookDefinition[] {
  const label = source ?? "hooks file";
  const entries: HookDefinition[] = [];
  if (Array.isArray(raw)) {
    for (const [index, entry] of raw.entries()) {
      const parsed = parseHookEntry("", entry, onWarning, label);
      if (parsed === undefined) {
        if (!isRecord(entry) || typeof entry.event !== "string" || entry.event.trim().length === 0 || KNOWN_HOOK_EVENTS.has(entry.event.trim())) {
          onWarning?.(`Skipped invalid hook #${index + 1} in ${label}: requires event and command.`);
        }
        continue;
      }
      entries.push(parsed);
    }
    return entries;
  }
  if (!isRecord(raw)) {
    onWarning?.(`Skipped invalid hook document in ${label}: expected an array or object.`);
    return entries;
  }
  if (Array.isArray(raw.hooks)) {
    for (const [index, entry] of raw.hooks.entries()) {
      const parsed = parseHookEntry("", entry, onWarning, label);
      if (parsed === undefined) {
        if (!isRecord(entry) || typeof entry.event !== "string" || entry.event.trim().length === 0 || KNOWN_HOOK_EVENTS.has(entry.event.trim())) {
          onWarning?.(`Skipped invalid hook #${index + 1} in ${label}: requires event and command.`);
        }
        continue;
      }
      entries.push(parsed);
    }
    return entries;
  }
  for (const [event, value] of Object.entries(raw)) {
    const trimmedEvent = event.trim();
    const outerKnown = KNOWN_HOOK_EVENTS.has(trimmedEvent);
    if (Array.isArray(value)) {
      if (value.length === 0 && !outerKnown) {
        onWarning?.(`Skipped hook with unknown event "${event}" in ${label}.`);
        continue;
      }
      for (const [index, entry] of value.entries()) {
        const parsed = parseHookEntry(trimmedEvent, entry, onWarning, label);
        if (parsed === undefined) {
          const explicitEvent = isRecord(entry) && typeof entry.event === "string" ? entry.event.trim() : "";
          const hasExplicitEvent = explicitEvent.length > 0;
          if (hasExplicitEvent ? KNOWN_HOOK_EVENTS.has(explicitEvent) : outerKnown) {
            onWarning?.(`Skipped invalid "${hasExplicitEvent ? explicitEvent : trimmedEvent}" hook #${index + 1} in ${label}: requires command.`);
          } else if (!hasExplicitEvent && !outerKnown) {
            onWarning?.(`Skipped invalid hook #${index + 1} under "${event}" in ${label}: requires a valid event and command.`);
          }
          continue;
        }
        entries.push(parsed);
      }
    } else {
      const parsed = parseHookEntry(trimmedEvent, value, onWarning, label);
      if (parsed === undefined) {
        const explicitEvent = isRecord(value) && typeof value.event === "string" ? value.event.trim() : "";
        const hasExplicitEvent = explicitEvent.length > 0;
        if (hasExplicitEvent ? KNOWN_HOOK_EVENTS.has(explicitEvent) : outerKnown) {
          onWarning?.(`Skipped invalid "${hasExplicitEvent ? explicitEvent : trimmedEvent}" hook in ${label}: requires command.`);
        } else if (!hasExplicitEvent && !outerKnown) {
          onWarning?.(`Skipped hook with unknown event "${event}" in ${label}.`);
        }
        continue;
      }
      entries.push(parsed);
    }
  }
  return entries;
}

function findHookFilesForRoot(root: string): string[] {
  const files: string[] = [];
  for (const extensionRoot of EXTENSION_ROOTS) {
    const base = path.join(root, extensionRoot);
    const direct = path.join(base, "hooks.json");
    if (fs.existsSync(direct)) files.push(direct);
    const hooksDir = path.join(base, "hooks");
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(hooksDir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.isFile() && entry.name.toLowerCase().endsWith(".json")) {
        files.push(path.join(hooksDir, entry.name));
      }
    }
  }
  return files;
}

function findPluginFilesForRoot(root: string): string[] {
  const files: string[] = [];
  for (const extensionRoot of EXTENSION_ROOTS) {
    const pluginsDir = path.join(root, extensionRoot, "plugins");
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.isFile() && /\.(?:mjs|js|cjs)$/iu.test(entry.name)) {
        files.push(path.join(pluginsDir, entry.name));
      }
    }
  }
  return files;
}

function isPathWithinTrustedDir(candidate: string, trustedDir: string): boolean {
  const normalizedCandidate =
    process.platform === "win32" ? candidate.toLowerCase() : candidate;
  const normalizedTrusted =
    process.platform === "win32" ? trustedDir.toLowerCase() : trustedDir;
  const relative = path.relative(normalizedTrusted, normalizedCandidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

export function discoverExtensionSources(
  roots: readonly string[],
  onWarning?: (message: string) => void,
): ExtensionSources {
  const hookFiles: string[] = [];
  const pluginFiles: string[] = [];
  const rootsWithExtensions: string[] = [];
  for (const root of roots) {
    const rootHookFiles = findHookFilesForRoot(root).filter((file) => {
      const text = readTextFile(file);
      if (text === undefined) {
        onWarning?.(`Skipped unreadable or oversized hook file: ${file}`);
        return false;
      }
      try {
        const parsed = parseHooksDocument(JSON.parse(text), onWarning, file);
        if (parsed.length === 0) {
          onWarning?.(`Skipped hook file with no valid hook entries: ${file}`);
          return false;
        }
        return true;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        onWarning?.(`Skipped invalid hook file ${file}: ${detail}`);
        return false;
      }
    });
    const rootPluginFiles = findPluginFilesForRoot(root);
    if (rootHookFiles.length > 0 || rootPluginFiles.length > 0) {
      rootsWithExtensions.push(root);
    }
    hookFiles.push(...rootHookFiles);
    pluginFiles.push(...rootPluginFiles);
  }
  return { hookFiles, pluginFiles, rootsWithExtensions };
}

export function isWorkspaceTrustedForExtensions(
  roots: readonly string[],
  trustedDirs: readonly string[] | undefined,
): boolean {
  if (roots.length === 0) return true;
  if (trustedDirs === undefined || trustedDirs.length === 0) return false;
  const canonicalTrusted = trustedDirs
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => canonicalizePath(entry));
  if (canonicalTrusted.length === 0) return false;
  return roots.every((root) => {
    const canonicalRoot = canonicalizePath(root);
    return canonicalTrusted.some((trusted) => isPathWithinTrustedDir(canonicalRoot, trusted));
  });
}

export function loadHookDefinitionsFromFiles(
  files: readonly string[],
  onWarning?: (message: string) => void,
): HookDefinition[] {
  const hooks: HookDefinition[] = [];
  for (const file of files) {
    const text = readTextFile(file);
    if (text === undefined) {
      onWarning?.(`Skipped unreadable or oversized hook file: ${file}`);
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(text);
      hooks.push(...parseHooksDocument(parsed, undefined, file));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      onWarning?.(`Skipped invalid hook file ${file}: ${detail}`);
    }
  }
  return hooks;
}

export function loadHookDefinitions(roots: readonly string[]): HookDefinition[] {
  const files: string[] = [];
  for (const root of roots) {
    files.push(...findHookFilesForRoot(root));
  }
  return loadHookDefinitionsFromFiles(files);
}

function normalizePluginTool(name: string, raw: unknown): PluginTool | undefined {
  if (!isRecord(raw)) return undefined;
  const description = typeof raw.description === "string" ? raw.description : "";
  const parameters = isRecord(raw.parameters)
    ? raw.parameters
    : isRecord(raw.inputSchema)
      ? raw.inputSchema
      : { type: "object", properties: {} };
  if (typeof raw.execute !== "function") return undefined;
  const kind =
    raw.kind === "read" ||
    raw.kind === "edit" ||
    raw.kind === "execute" ||
    raw.kind === "search" ||
    raw.kind === "other"
      ? raw.kind
      : undefined;
  return {
    name: typeof raw.name === "string" && raw.name.trim().length > 0 ? raw.name.trim() : name,
    ...(typeof raw.title === "string" ? { title: raw.title } : {}),
    description,
    parameters,
    ...(kind === undefined ? {} : { kind }),
    ...(typeof raw.requiresPermission === "boolean"
      ? { requiresPermission: raw.requiresPermission }
      : {}),
    execute: raw.execute.bind(raw),
  };
}

function normalizePluginHooks(
  pluginName: string,
  raw: unknown,
  filePath?: string,
  onWarning?: (message: string) => void,
): HookDefinition[] {
  const hooks: HookDefinition[] = [];
  const list = Array.isArray(raw) ? raw : undefined;
  if (list !== undefined) {
    for (const [index, entry] of list.entries()) {
      if (!isRecord(entry)) {
        onWarning?.(`Skipped invalid hook #${index + 1} in plugin ${filePath ?? pluginName}: expected an object.`);
        continue;
      }
      const event = typeof entry.event === "string" ? entry.event.trim() : "";
      const run = entry.run ?? entry.handler;
      if (event.length === 0 || typeof run !== "function") {
        onWarning?.(`Skipped invalid hook #${index + 1} in plugin ${filePath ?? pluginName}: requires event and run handler.`);
        continue;
      }
      if (!KNOWN_HOOK_EVENTS.has(event)) {
        onWarning?.(`Skipped hook #${index + 1} with unknown event "${event}" in plugin ${filePath ?? pluginName}.`);
        continue;
      }
      hooks.push({
        event,
        ...(typeof entry.matcher === "string" ? { matcher: entry.matcher } : {}),
        name: `${pluginName}${typeof entry.name === "string" ? `:${entry.name}` : ""}`,
        run: run as HookRun,
      });
    }
    return hooks;
  }
  if (isRecord(raw)) {
    for (const [event, value] of Object.entries(raw)) {
      const trimmedEvent = event.trim();
      if (!KNOWN_HOOK_EVENTS.has(trimmedEvent)) {
        onWarning?.(`Skipped hook with unknown event "${event}" in plugin ${filePath ?? pluginName}.`);
        continue;
      }
      const entries = Array.isArray(value) ? value : [value];
      for (const entry of entries) {
        if (!isRecord(entry)) {
          onWarning?.(`Skipped invalid "${trimmedEvent}" hook in plugin ${filePath ?? pluginName}: expected an object.`);
          continue;
        }
        const run = entry.run ?? entry.handler;
        if (typeof run !== "function") {
          onWarning?.(`Skipped invalid "${trimmedEvent}" hook in plugin ${filePath ?? pluginName}: missing run handler.`);
          continue;
        }
        hooks.push({
          event: trimmedEvent,
          ...(typeof entry.matcher === "string" ? { matcher: entry.matcher } : {}),
          ...(typeof entry.name === "string" ? { name: entry.name } : {}),
          run: run as HookRun,
        });
      }
    }
  } else if (raw !== undefined) {
    onWarning?.(`Skipped invalid hooks export in plugin ${filePath ?? pluginName}: expected an array or object.`);
  }
  return hooks;
}

export async function loadPluginsFromFiles(
  files: readonly string[],
  onWarning?: (message: string) => void,
): Promise<LoadedPlugins> {
  const names: string[] = [];
  const tools: PluginTool[] = [];
  const hooks: HookDefinition[] = [];
  const seenTools = new Set<string>();
  for (const filePath of files) {
    try {
      const moduleUrl = `${pathToFileURL(filePath).href}?mtime=${fs.statSync(filePath).mtimeMs}`;
      const imported: unknown = await import(moduleUrl);
      const rawModule = isRecord(imported) && "default" in imported ? imported.default : imported;
      if (!isRecord(rawModule)) {
        onWarning?.(`Skipped plugin ${filePath}: default export must be an object.`);
        continue;
      }
      const pluginName =
        typeof rawModule.name === "string" && rawModule.name.trim().length > 0
          ? rawModule.name.trim()
          : path.basename(filePath, path.extname(filePath));
      names.push(pluginName);
      const rawTools = Array.isArray(rawModule.tools) ? rawModule.tools : [];
      if (rawModule.tools !== undefined && !Array.isArray(rawModule.tools)) {
        onWarning?.(`Skipped invalid tools export in plugin ${filePath}: expected an array.`);
      }
      for (const [index, rawTool] of rawTools.entries()) {
        if (!isRecord(rawTool)) {
          onWarning?.(`Skipped invalid tool #${index + 1} in plugin ${filePath}: expected an object.`);
          continue;
        }
        const toolName = typeof rawTool.name === "string" ? rawTool.name.trim() : "";
        if (toolName.length === 0) {
          onWarning?.(`Skipped invalid tool #${index + 1} in plugin ${filePath}: missing name.`);
          continue;
        }
        if (seenTools.has(toolName)) {
          onWarning?.(`Skipped duplicate tool "${toolName}" in plugin ${filePath}.`);
          continue;
        }
        const normalized = normalizePluginTool(toolName, rawTool);
        if (normalized === undefined) {
          onWarning?.(`Skipped invalid tool "${toolName}" in plugin ${filePath}: missing execute function.`);
          continue;
        }
        seenTools.add(normalized.name);
        tools.push(normalized);
      }
      hooks.push(...normalizePluginHooks(pluginName, rawModule.hooks, filePath, onWarning));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      onWarning?.(`Skipped plugin ${filePath}: ${detail}`);
    }
  }
  return { names, tools, hooks };
}

export async function loadPlugins(roots: readonly string[]): Promise<LoadedPlugins> {
  const files: string[] = [];
  for (const root of roots) {
    files.push(...findPluginFilesForRoot(root));
  }
  return await loadPluginsFromFiles(files);
}

export function hookMatchesTool(hook: HookDefinition, toolName: string): boolean {
  if (hook.matcher === undefined || hook.matcher.trim().length === 0) return true;
  const matcher = hook.matcher.trim();
  if (matcher === "*") return true;
  if (matcher === toolName) return true;
  try {
    const pattern = new RegExp(`^${matcher.replace(/[.+^${}()|[\]\\]/gu, "\\$&").replace(/\*/gu, ".*")}$`, "u");
    return pattern.test(toolName);
  } catch {
    return false;
  }
}
