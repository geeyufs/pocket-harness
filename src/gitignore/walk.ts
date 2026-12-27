import * as fs from "node:fs";
import * as path from "node:path";
import { compareEntryNames, compileGlobPatterns, DIR_PREFETCH_WINDOW, type GitIgnoreWalkOptions, GlobLimitError, type GlobMatcher, type IgnoreRule, toPosix, type WorkspaceFileEntry } from "./glob.js";

function parseIgnoreFile(
  text: string,
  base: string,
  options?: { skipInvalidPatterns?: boolean },
): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const rawLine of text.replace(/\r\n/gu, "\n").split("\n")) {
    if (rawLine.length === 0 || rawLine.startsWith("#")) continue;
    let end = rawLine.length;
    while (end > 0 && (rawLine[end - 1] === " " || rawLine[end - 1] === "\t")) {
      let backslashes = 0;
      for (let index = end - 2; index >= 0 && rawLine[index] === "\\"; index--) backslashes++;
      if (backslashes % 2 === 1) break;
      end--;
    }
    let line = rawLine.slice(0, end);
    if (line.length === 0) continue;
    let negated = false;
    if (line.startsWith("!")) {
      negated = true;
      line = line.slice(1);
    } else if (line.startsWith("\\!") || line.startsWith("\\#")) {
      line = line.slice(1);
    }
    if (line.length === 0) continue;
    let dirOnly = false;
    if (line.endsWith("/")) {
      dirOnly = true;
      line = line.slice(0, -1);
    }
    let anchored = false;
    if (line.startsWith("/")) {
      anchored = true;
      line = line.slice(1);
    }
    if (line.length === 0) continue;
    const hasSlash = line.includes("/");
    let regex: GlobMatcher;
    try {
      regex = compileGlobPatterns([anchored || hasSlash ? line : `**/${line}`]);
    } catch (error) {
      if (error instanceof GlobLimitError && options?.skipInvalidPatterns !== true) throw error;
      continue;
    }
    rules.push({ base, regex, dirOnly, negated });
  }
  return rules;
}

function isMissingIgnoreFileError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function readIgnoreFile(
  filePath: string,
  base: string,
): Promise<{ rules: IgnoreRule[]; unreadable: boolean }> {
  try {
    const text = await fs.promises.readFile(filePath, "utf8");
    return { rules: parseIgnoreFile(text, base), unreadable: false };
  } catch (error) {
    if (error instanceof GlobLimitError) throw error;
    if (isMissingIgnoreFileError(error)) return { rules: [], unreadable: false };
    return { rules: [], unreadable: true };
  }
}

async function readRulesForDirectory(
  directory: string,
  base: string,
): Promise<{ rules: IgnoreRule[]; unreadable: boolean }> {
  // .gitignore in the directory has precedence over .git/info/exclude.
  return await readIgnoreFile(path.join(directory, ".gitignore"), base);
}

export function readIgnoreFileSync(
  filePath: string,
  base: string,
  options?: { skipInvalidPatterns?: boolean },
): IgnoreRule[] {
  try {
    const text = fs.readFileSync(filePath, "utf8");
    return parseIgnoreFile(text, base, options);
  } catch (error) {
    if (error instanceof GlobLimitError && options?.skipInvalidPatterns !== true) throw error;
    return [];
  }
}

export function readRulesForDirectorySync(
  directory: string,
  base: string,
  options?: { skipInvalidPatterns?: boolean },
): IgnoreRule[] {
  // .gitignore in the directory has precedence over .git/info/exclude.
  return readIgnoreFileSync(path.join(directory, ".gitignore"), base, options);
}

export function isIgnored(rules: readonly IgnoreRule[], relativePath: string, isDirectory: boolean): boolean {
  let ignored = false;
  for (const rule of rules) {
    let scopedPath = relativePath;
    if (rule.base.length > 0) {
      if (!relativePath.startsWith(`${rule.base}/`)) continue;
      scopedPath = relativePath.slice(rule.base.length + 1);
    }
    if (scopedPath.length === 0) continue;
    if (rule.dirOnly && !isDirectory) continue;
    if (rule.regex.test(scopedPath)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

export async function findIgnoredAncestorPath(
  targetPath: string,
  rootPath: string,
): Promise<string | undefined> {
  const root = path.resolve(rootPath);
  const target = path.resolve(targetPath);
  const relativeTarget = path.relative(root, target);
  if (
    relativeTarget === "" ||
    relativeTarget === ".." ||
    relativeTarget.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativeTarget)
  ) {
    return undefined;
  }
  let targetIsDirectory = true;
  try {
    const stats = await fs.promises.stat(target);
    targetIsDirectory = stats.isDirectory();
  } catch {
    // Target itself may not exist (e.g. a missing prefix under an ignored directory);
    // still walk its ancestor segments to see whether an ancestor is ignored.
    targetIsDirectory = true;
  }
  const targetDirectory = targetIsDirectory ? target : path.dirname(target);
  const relativeTargetDirectory = path.relative(root, targetDirectory);
  const segments =
    relativeTargetDirectory.length === 0 ? [] : relativeTargetDirectory.split(path.sep).filter(Boolean);

  const [gitExclude, rootIgnore] = await Promise.all([
    readIgnoreFile(path.join(root, ".git", "info", "exclude"), ""),
    readRulesForDirectory(root, ""),
  ]);
  if (gitExclude.unreadable || rootIgnore.unreadable) return undefined;

  let rules: IgnoreRule[] = [...gitExclude.rules, ...rootIgnore.rules];
  let currentDirectory = root;
  for (const segment of segments) {
    const nextDirectory = path.join(currentDirectory, segment);
    const relativeDirectory =
      currentDirectory === root
        ? segment
        : toPosix(path.relative(root, nextDirectory));
    if (isIgnored(rules, relativeDirectory, true)) return nextDirectory;
    currentDirectory = nextDirectory;
    const segmentIgnore = await readRulesForDirectory(currentDirectory, relativeDirectory);
    if (segmentIgnore.unreadable) return undefined;
    rules = [...rules, ...segmentIgnore.rules];
  }
  if (targetIsDirectory) return undefined;
  return isIgnored(rules, toPosix(relativeTarget), false) ? target : undefined;
}

export async function* walkGitIgnoredFiles(
  startPath: string,
  options: GitIgnoreWalkOptions,
): AsyncGenerator<WorkspaceFileEntry> {
  const root = path.resolve(options.root);
  const start = path.resolve(startPath);
  const relativeStart = path.relative(root, start);
  if (relativeStart === ".." || relativeStart.startsWith(`..${path.sep}`) || path.isAbsolute(relativeStart)) return;
  const startPathSegments = relativeStart.length === 0 ? [] : relativeStart.split(path.sep).filter(Boolean);
  if (startPathSegments.includes(".git")) return;
  const stats = await fs.promises.stat(start);
  const startIsDirectory = stats.isDirectory();
  const startDirectory = startIsDirectory ? start : path.dirname(start);
  const relativeStartDirectory = path.relative(root, startDirectory);
  const segments =
    relativeStartDirectory.length === 0 ? [] : relativeStartDirectory.split(path.sep).filter(Boolean);

  if (options.state !== undefined) {
    options.state.visitedFiles = 0;
    options.state.unreadableDirs = 0;
    options.state.startIgnored = false;
    options.state.ignoredRootPath = undefined;
  }

  const recordUnreadable = (): void => {
    if (options.state !== undefined) {
      options.state.unreadableDirs = (options.state.unreadableDirs ?? 0) + 1;
    }
  };

  const includeIgnored = options.includeIgnored === true;
  let rules: IgnoreRule[] = [];
  if (!includeIgnored) {
    const [gitExclude, rootIgnore] = await Promise.all([
      readIgnoreFile(path.join(root, ".git", "info", "exclude"), ""),
      readRulesForDirectory(root, ""),
    ]);
    if (gitExclude.unreadable || rootIgnore.unreadable) {
      recordUnreadable();
      return;
    }

    rules = [...gitExclude.rules, ...rootIgnore.rules];
    let currentDirectory = root;
    for (const segment of segments) {
      const nextDirectory = path.join(currentDirectory, segment);
      const relativeDirectory =
        currentDirectory === root
          ? segment
          : toPosix(path.relative(root, nextDirectory));
      if (isIgnored(rules, relativeDirectory, true)) {
        if (options.state !== undefined) {
          options.state.startIgnored = true;
          options.state.ignoredRootPath = nextDirectory;
        }
        return;
      }
      currentDirectory = nextDirectory;
      const segmentIgnore = await readRulesForDirectory(currentDirectory, relativeDirectory);
      if (segmentIgnore.unreadable) {
        recordUnreadable();
        return;
      }
      rules = [...rules, ...segmentIgnore.rules];
    }
  }

  const maxFiles = options.maxFiles ?? Number.POSITIVE_INFINITY;
  const deadlineMs = options.deadlineMs;
  const fileFilter = options.fileFilter;
  const entryTypes = options.entryTypes ?? "files";
  const includeFiles = entryTypes === "files" || entryTypes === "all";
  const includeDirs = entryTypes === "dirs" || entryTypes === "all";
  const startAfterSegments =
    options.startAfter !== undefined && options.startAfter.length > 0
      ? options.startAfter.split("/").filter((segment) => segment.length > 0)
      : undefined;
  const startInclusive = options.startInclusive === true;
  let yielded = 0;
  let scanned = 0;
  let stopped = false;
  const signal = options.signal;
  const isCaseInsensitiveFs = process.platform === "win32" || process.platform === "darwin";

  const checkDeadline = (): boolean => {
    if (deadlineMs !== undefined && performance.now() >= deadlineMs) {
      if (options.state !== undefined) {
        options.state.timedOut = true;
        options.state.truncated = true;
      }
      stopped = true;
      return true;
    }
    return false;
  };

  type DirSnapshot =
    | { kind: "aborted" }
    | { kind: "unreadable" }
    | { kind: "error"; error: unknown }
    | { kind: "ok"; entries: fs.Dirent[]; addedRules: IgnoreRule[] };

  const readDirectorySnapshot = async (
    directory: string,
    relativeDirectory: string,
    loadDirIgnore: boolean,
  ): Promise<DirSnapshot> => {
    if (signal?.aborted || stopped) return { kind: "aborted" };
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(directory, { withFileTypes: true });
    } catch {
      return { kind: "unreadable" };
    }
    if (signal?.aborted || stopped) return { kind: "aborted" };
    let addedRules: IgnoreRule[] = [];
    const hasDirIgnore = !includeIgnored && loadDirIgnore && entries.some((entry) =>
      isCaseInsensitiveFs ? entry.name.toLowerCase() === ".gitignore" : entry.name === ".gitignore",
    );
    if (hasDirIgnore) {
      try {
        const dirIgnore = await readRulesForDirectory(directory, relativeDirectory);
        if (dirIgnore.unreadable) return { kind: "unreadable" };
        addedRules = dirIgnore.rules;
      } catch (error) {
        return { kind: "error", error };
      }
    }
    entries.sort((left, right) => compareEntryNames(left.name, right.name));
    return { kind: "ok", entries, addedRules };
  };

  async function* visit(
    directory: string,
    relativeDirectory: string,
    activeRules: readonly IgnoreRule[],
    loadDirIgnore: boolean,
    prefetched?: Promise<DirSnapshot>,
    onResumePath = false,
  ): AsyncGenerator<WorkspaceFileEntry> {
    if (signal?.aborted || stopped || checkDeadline()) return;
    const snapshot = prefetched !== undefined
      ? await prefetched
      : await readDirectorySnapshot(directory, relativeDirectory, loadDirIgnore);
    if (snapshot.kind === "aborted" || signal?.aborted || stopped || checkDeadline()) return;
    if (snapshot.kind === "error") throw snapshot.error;
    if (snapshot.kind === "unreadable") {
      recordUnreadable();
      return;
    }
    const dirRules = snapshot.addedRules.length > 0
      ? [...activeRules, ...snapshot.addedRules]
      : activeRules;

    const resumeDepth =
      onResumePath && startAfterSegments !== undefined
        ? (relativeDirectory.length === 0 ? 0 : relativeDirectory.split("/").length)
        : -1;
    const resumeTarget =
      resumeDepth >= 0 && startAfterSegments !== undefined
        ? startAfterSegments[resumeDepth]
        : undefined;

    // Pre-identify non-ignored child directories so we can prefetch a bounded window
    // of sibling readdir + .gitignore reads while still yielding in exact sorted order.
    const pendingChildDirs: Array<{
      entryIndex: number;
      fullPath: string;
      relativePath: string;
      childOnResumePath: boolean;
      descend: boolean;
    }> = [];
    const childDirPosByEntryIndex = new Map<number, number>();
    for (let i = 0; i < snapshot.entries.length; i++) {
      const entry = snapshot.entries[i]!;
      if (!entry.isDirectory() || entry.name === ".git") continue;
      let childOnResumePath = false;
      if (resumeTarget !== undefined) {
        const cmp = compareEntryNames(entry.name, resumeTarget);
        if (cmp < 0) continue;
        if (cmp === 0 && resumeDepth < startAfterSegments!.length - 1) {
          childOnResumePath = true;
        }
      }
      const relativePath = relativeDirectory.length === 0 ? entry.name : `${relativeDirectory}/${entry.name}`;
      if (!includeIgnored && isIgnored(dirRules, relativePath, true)) continue;
      childDirPosByEntryIndex.set(i, pendingChildDirs.length);
      pendingChildDirs.push({
        entryIndex: i,
        fullPath: path.join(directory, entry.name),
        relativePath,
        childOnResumePath,
        descend: options.shouldDescend?.(relativePath) ?? true,
      });
    }

    const prefetchedDirs = new Map<number, Promise<DirSnapshot>>();
    let nextPrefetchPos = 0;
    const refillDirPrefetch = (): void => {
      if (signal?.aborted || stopped) return;
      while (
        nextPrefetchPos < pendingChildDirs.length &&
        prefetchedDirs.size < DIR_PREFETCH_WINDOW
      ) {
        const pos = nextPrefetchPos++;
        const child = pendingChildDirs[pos]!;
        if (!child.descend) continue;
        prefetchedDirs.set(
          pos,
          readDirectorySnapshot(child.fullPath, child.relativePath, true),
        );
      }
    };
    refillDirPrefetch();

    for (let i = 0; i < snapshot.entries.length; i++) {
      if (signal?.aborted || stopped) return;
      const entry = snapshot.entries[i]!;
      let resumeCmp = 1;
      if (resumeTarget !== undefined) {
        resumeCmp = compareEntryNames(entry.name, resumeTarget);
        if (resumeCmp < 0) continue;
        if (
          resumeCmp === 0 &&
          entry.isFile() &&
          resumeDepth === startAfterSegments!.length - 1 &&
          !startInclusive
        ) {
          continue;
        }
      }
      if (entry.isDirectory()) {
        const childPos = childDirPosByEntryIndex.get(i);
        if (childPos === undefined) continue;
        const child = pendingChildDirs[childPos]!;
        const childPrefetch = prefetchedDirs.get(childPos);
        prefetchedDirs.delete(childPos);
        refillDirPrefetch();
        if (includeDirs) {
          const skipDirYield =
            resumeTarget !== undefined &&
            resumeCmp === 0 &&
            (resumeDepth < startAfterSegments!.length - 1 || !startInclusive);
          if (!skipDirYield) {
            scanned += 1;
            if ((scanned & 63) === 0 && checkDeadline()) return;
            const dirEntry: WorkspaceFileEntry = {
              absolutePath: child.fullPath,
              relativePath: child.relativePath,
              kind: "dir",
            };
            if (fileFilter !== undefined && !fileFilter(dirEntry)) {
              if (options.state !== undefined) options.state.lastRelativePath = child.relativePath;
            } else {
              if (checkDeadline()) return;
              if (yielded >= maxFiles) {
                if (options.state !== undefined) options.state.truncated = true;
                stopped = true;
                return;
              }
              yielded += 1;
              if (options.state !== undefined) {
                options.state.visitedFiles = yielded;
                options.state.lastRelativePath = child.relativePath;
              }
              yield dirEntry;
              if (signal?.aborted || stopped) return;
            }
          }
        }
        if (child.descend) {
          yield* visit(
            child.fullPath,
            child.relativePath,
            dirRules,
            true,
            childPrefetch,
            child.childOnResumePath,
          );
        }
      } else if (entry.isFile()) {
        if (entry.name === ".git") continue;
        scanned += 1;
        if ((scanned & 63) === 0 && checkDeadline()) return;
        const relativePath = relativeDirectory.length === 0 ? entry.name : `${relativeDirectory}/${entry.name}`;
        if (!includeFiles) {
          if (options.state !== undefined) options.state.lastRelativePath = relativePath;
          continue;
        }
        if (!includeIgnored && isIgnored(dirRules, relativePath, false)) continue;
        const absolutePath = path.join(directory, entry.name);
        const fileEntry: WorkspaceFileEntry = { absolutePath, relativePath, kind: "file" };
        if (fileFilter !== undefined && !fileFilter(fileEntry)) {
          if (options.state !== undefined) options.state.lastRelativePath = relativePath;
          continue;
        }
        if (checkDeadline()) return;
        if (yielded >= maxFiles) {
          if (options.state !== undefined) options.state.truncated = true;
          stopped = true;
          return;
        }
        yielded += 1;
        if (options.state !== undefined) {
          options.state.visitedFiles = yielded;
          options.state.lastRelativePath = relativePath;
        }
        yield fileEntry;
      }
    }
  }

  if (startIsDirectory) {
    const startRelative = toPosix(path.relative(root, start));
    let onResumePath = false;
    if (startAfterSegments !== undefined) {
      const startSegments = startRelative.length === 0 ? [] : startRelative.split("/");
      let cmpResult = 0;
      const shared = Math.min(startSegments.length, startAfterSegments.length);
      for (let i = 0; i < shared; i++) {
        cmpResult = compareEntryNames(startSegments[i]!, startAfterSegments[i]!);
        if (cmpResult !== 0) break;
      }
      if (cmpResult < 0) return;
      if (cmpResult === 0 && startSegments.length < startAfterSegments.length) {
        onResumePath = true;
      }
    }
    yield* visit(start, startRelative, rules, false, undefined, onResumePath);
    return;
  }
  if (!includeFiles) return;
  const relativeFile = toPosix(path.relative(root, start));
  if (startAfterSegments !== undefined) {
    const fileSegments = relativeFile.split("/");
    const shared = Math.min(fileSegments.length, startAfterSegments.length);
    let cmp = 0;
    for (let i = 0; i < shared; i++) {
      cmp = compareEntryNames(fileSegments[i]!, startAfterSegments[i]!);
      if (cmp !== 0) break;
    }
    if (cmp === 0) cmp = fileSegments.length - startAfterSegments.length;
    if (startInclusive ? cmp < 0 : cmp <= 0) return;
  }
  if (!includeIgnored && isIgnored(rules, relativeFile, false)) {
    if (options.state !== undefined) {
      options.state.startIgnored = true;
      options.state.ignoredRootPath = start;
    }
    return;
  }
  {
    scanned += 1;
    if (fileFilter !== undefined && !fileFilter({ absolutePath: start, relativePath: relativeFile })) {
      if (options.state !== undefined) options.state.lastRelativePath = relativeFile;
      return;
    }
    if (checkDeadline()) return;
    if (yielded >= maxFiles) {
      if (options.state !== undefined) options.state.truncated = true;
      return;
    }
    yielded += 1;
    if (options.state !== undefined) {
      options.state.visitedFiles = yielded;
      options.state.lastRelativePath = relativeFile;
    }
    yield { absolutePath: start, relativePath: relativeFile, kind: "file" };
  }
}
