import * as fs from "node:fs";
import * as path from "node:path";

export class WorkspaceError extends Error {
  override readonly name = "WorkspaceError";
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

export function canonicalizeForContainment(input: string): string {
  const resolved = path.resolve(input);
  try {
    return fs.realpathSync.native(resolved);
  } catch (error) {
    if (isMissing(error)) {
      let leafExists = false;
      try {
        const stat = fs.lstatSync(resolved);
        if (stat.isSymbolicLink()) {
          throw new WorkspaceError(`Path traverses a dangling symbolic link: ${resolved}`);
        }
        leafExists = true;
      } catch (lstatError) {
        if (lstatError instanceof WorkspaceError) throw lstatError;
        if (!isMissing(lstatError)) leafExists = true;
      }
      if (!leafExists) {
        const parent = path.dirname(resolved);
        if (parent !== resolved) {
          try {
            return path.join(fs.realpathSync.native(parent), path.basename(resolved));
          } catch {
            // Parent also missing or inaccessible; fall back to component walk.
          }
        }
      }
    }
  }
  const parsed = path.parse(resolved);
  let current = parsed.root;
  const missing: string[] = [];

  for (const component of resolved.slice(parsed.root.length).split(/[\\/]/u)) {
    if (component.length === 0 || component === ".") continue;
    if (component === "..") {
      if (missing.length > 0) missing.pop();
      else current = path.dirname(current);
      continue;
    }
    if (missing.length > 0) {
      missing.push(component);
      continue;
    }
    const candidate = path.join(current, component);
    try {
      const stat = fs.lstatSync(candidate);
      if (stat.isSymbolicLink()) {
        try {
          current = fs.realpathSync.native(candidate);
        } catch (error) {
          if (!isMissing(error)) throw error;
          throw new WorkspaceError(`Path traverses a dangling symbolic link: ${candidate}`);
        }
      } else {
        current = candidate;
      }
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      if (!isMissing(error)) throw error;
      missing.push(component);
    }
  }
  return path.resolve(current, ...missing);
}

export function hasWindowsAlternateDataStream(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== "win32") return false;
  const normalized = path.win32.resolve(filePath);
  return normalized.slice(path.win32.parse(normalized).root.length).includes(":");
}

export function pathIsWithinRoot(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function isConfigSaveTempPath(candidate: string, configDir: string): boolean {
  const relative = path.relative(configDir, candidate);
  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return false;
  }
  const firstSegment = relative.split(/[\\/]/u, 1)[0] ?? "";
  return /^config\.json\.\d+\.[0-9a-f]+\.tmp$/iu.test(firstSegment);
}

export class Workspace {
  readonly cwd: string;
  readonly roots: readonly string[];
  allowOutsideRoots: boolean;
  private readonly privateDirectories: readonly string[];
  private readonly privateConfigDirs: readonly string[];
  private readonly privateSkillCacheRoots: readonly string[];
  private readonly privateSessionsRoots: readonly string[];
  private readonly canReadSkillCompanions?: (dir: string) => boolean;

  constructor(
    cwd: string,
    additionalDirectories: readonly string[] = [],
    options?: {
      allowOutsideRoots?: boolean;
      canReadSkillCompanions?: (dir: string) => boolean;
      privateDirectory?: string;
      privateDirectories?: readonly string[];
      privateSkillCacheRoot?: string;
      privateSessionsRoot?: string;
    },
  ) {
    if (!path.isAbsolute(cwd)) {
      throw new WorkspaceError(`Working directory must be absolute: ${cwd}`);
    }
    const rawPrivate = [
      ...(options?.privateDirectory === undefined ? [] : [options.privateDirectory]),
      ...(options?.privateDirectories ?? []),
    ];
    const privateSet = new Set<string>();
    for (const raw of rawPrivate) {
      if (typeof raw !== "string" || raw.trim().length === 0) continue;
      const resolved = path.resolve(raw);
      privateSet.add(resolved);
      try {
        privateSet.add(path.join(canonicalizeForContainment(path.dirname(resolved)), path.basename(resolved)));
      } catch {
        // Ignore inaccessible or dangling parent paths.
      }
      try {
        privateSet.add(canonicalizeForContainment(resolved));
      } catch {
        // Ignore dangling symlink leaf.
      }
    }
    this.privateDirectories = [...privateSet];
    const configDirSet = new Set<string>();
    for (const entry of this.privateDirectories) {
      if (path.basename(entry).toLowerCase() === "config.json") {
        configDirSet.add(path.dirname(entry));
      }
    }
    this.privateConfigDirs = [...configDirSet];
    const skillCacheRootSet = new Set<string>();
    if (typeof options?.privateSkillCacheRoot === "string" && options.privateSkillCacheRoot.trim().length > 0) {
      const resolved = path.resolve(options.privateSkillCacheRoot);
      skillCacheRootSet.add(resolved);
      try {
        skillCacheRootSet.add(path.join(canonicalizeForContainment(path.dirname(resolved)), path.basename(resolved)));
      } catch {
        // Ignore inaccessible parent.
      }
      try {
        skillCacheRootSet.add(canonicalizeForContainment(resolved));
      } catch {
        // Ignore dangling symlink leaf.
      }
    }
    this.privateSkillCacheRoots = [...skillCacheRootSet];
    const sessionsRootSet = new Set<string>();
    if (typeof options?.privateSessionsRoot === "string" && options.privateSessionsRoot.trim().length > 0) {
      const resolved = path.resolve(options.privateSessionsRoot);
      sessionsRootSet.add(resolved);
      try {
        sessionsRootSet.add(path.join(canonicalizeForContainment(path.dirname(resolved)), path.basename(resolved)));
      } catch {
        // Ignore inaccessible parent.
      }
      try {
        sessionsRootSet.add(canonicalizeForContainment(resolved));
      } catch {
        // Ignore dangling symlink leaf.
      }
    }
    this.privateSessionsRoots = [...sessionsRootSet];
    const resolvedCwd = canonicalizeForContainment(cwd);
    this.checkPrivatePath(resolvedCwd);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolvedCwd);
    } catch (error) {
      throw new WorkspaceError(`Working directory is not accessible: ${cwd} (${errorText(error)})`);
    }
    if (!stat.isDirectory()) {
      throw new WorkspaceError(`Working directory is not a directory: ${cwd}`);
    }

    const roots: string[] = [resolvedCwd];
    for (const extra of additionalDirectories) {
      if (typeof extra !== "string" || extra.trim().length === 0) continue;
      if (!path.isAbsolute(extra)) {
        throw new WorkspaceError(`Additional directory must be absolute: ${extra}`);
      }
      const resolved = canonicalizeForContainment(extra);
      this.checkPrivatePath(resolved);
      try {
        if (!fs.statSync(resolved).isDirectory()) {
          throw new WorkspaceError(`Additional directory is not a directory: ${extra}`);
        }
      } catch (error) {
        if (error instanceof WorkspaceError) throw error;
        throw new WorkspaceError(`Additional directory is not accessible: ${extra}`);
      }
      if (!roots.includes(resolved)) roots.push(resolved);
    }

    this.cwd = resolvedCwd;
    this.roots = roots;
    this.allowOutsideRoots = options?.allowOutsideRoots === true;
    if (options?.canReadSkillCompanions !== undefined) {
      this.canReadSkillCompanions = options.canReadSkillCompanions;
    }
  }

  t3AttachmentsDir?: string;
  isPrivatePath(candidate: string): boolean {
    if (this.privateDirectories.some((directory) => pathIsWithinRoot(candidate, directory))) {
      return true;
    }
    return this.privateConfigDirs.some((directory) => isConfigSaveTempPath(candidate, directory));
  }

  private checkPrivatePath(candidate: string): void {
    if (this.isPrivatePath(candidate)) throw new WorkspaceError("Path is not available to file tools.");
  }

  containsPrivatePath(candidate: string): boolean {
    return this.privateDirectories.some((directory) => pathIsWithinRoot(directory, candidate));
  }
  private readonly readableSkillDirs = new Set<string>();
  private readonly readableExtraDirs = new Set<string>();
  private readonly readableExtraFiles = new Set<string>();

  private isPrivateTempImagesDir(dir: string): boolean {
    if (this.privateSessionsRoots.length === 0) return false;
    const base = path.basename(dir);
    if (!base.endsWith(".temp-images") || base === ".temp-images") return false;
    const parent = path.dirname(dir);
    return this.privateSessionsRoots.some((sessionsRoot) => path.relative(sessionsRoot, parent) === "");
  }

  allowReadableDir(dir: string): void {
    try {
      const canonical = canonicalizeForContainment(dir);
      const isPrivate = this.isPrivatePath(canonical);
      if (isPrivate && !this.isPrivateTempImagesDir(canonical)) return;
      if ((!this.contains(canonical) || isPrivate) && fs.statSync(canonical).isDirectory()) {
        this.readableExtraDirs.add(canonical);
      }
    } catch {
      // Ignore missing or inaccessible directories.
    }
  }

  allowReadableFile(filePath: string): void {
    try {
      const canonical = canonicalizeForContainment(filePath);
      if (!this.isPrivatePath(canonical) && !this.contains(canonical) && fs.statSync(canonical).isFile()) {
        this.readableExtraFiles.add(canonical);
      }
    } catch {
      // Ignore missing or inaccessible files.
    }
  }

  private isAllowedWithinRegisteredDir(canonical: string, registeredDir: string): boolean {
    if (!this.isPrivatePath(canonical)) return true;
    if (!this.isPrivatePath(registeredDir)) return false;
    if (this.privateConfigDirs.some((cfgDir) => isConfigSaveTempPath(canonical, cfgDir))) return false;
    return this.privateDirectories.every(
      (priv) => !pathIsWithinRoot(canonical, priv) || pathIsWithinRoot(registeredDir, priv),
    );
  }

  private isReadableExtraPath(canonical: string): boolean {
    if (this.readableExtraFiles.has(canonical)) return true;
    const isPrivate = this.isPrivatePath(canonical);
    for (const dir of this.readableExtraDirs) {
      if (!pathIsWithinRoot(canonical, dir) || path.relative(dir, canonical) === "") continue;
      if (isPrivate) {
        if (this.isPrivateTempImagesDir(dir) && this.isAllowedWithinRegisteredDir(canonical, dir)) {
          return true;
        }
        continue;
      }
      return true;
    }
    return false;
  }

  private isPrivateSkillCacheDir(dir: string): boolean {
    if (this.privateSkillCacheRoots.length === 0) return false;
    const parent = path.dirname(dir);
    if (!/^[0-9a-f]{16}$/u.test(path.basename(parent))) return false;
    const grandParent = path.dirname(parent);
    return this.privateSkillCacheRoots.some((cacheRoot) => path.relative(cacheRoot, grandParent) === "");
  }

  allowReadableSkillDir(dir: string): void {
    try {
      const canonical = canonicalizeForContainment(dir);
      const isPrivate = this.isPrivatePath(canonical);
      if (isPrivate && !this.isPrivateSkillCacheDir(canonical)) return;
      if ((!this.contains(canonical) || isPrivate) && fs.statSync(canonical).isDirectory()) {
        this.readableSkillDirs.add(canonical);
      }
    } catch {
      // Ignore missing or inaccessible skill directories.
    }
  }

  setReadableSkillDirs(dirs: Iterable<string>): void {
    this.readableSkillDirs.clear();
    for (const dir of dirs) {
      this.allowReadableSkillDir(dir);
    }
  }

  private isReadableSkillPath(canonical: string): boolean {
    const isPrivate = this.isPrivatePath(canonical);
    for (const dir of this.readableSkillDirs) {
      if (!pathIsWithinRoot(canonical, dir)) continue;
      if (isPrivate) {
        if (
          this.isPrivateSkillCacheDir(dir) &&
          this.canReadSkillCompanions?.(dir) === true &&
          this.isAllowedWithinRegisteredDir(canonical, dir)
        ) {
          return true;
        }
        continue;
      }
      if (this.canReadSkillCompanions?.(dir) !== false) {
        return true;
      }
    }
    return false;
  }

  isT3Attachment(canonical: string): boolean {
    return this.t3AttachmentsDir !== undefined && pathIsWithinRoot(canonical, this.t3AttachmentsDir) &&
      path.relative(this.t3AttachmentsDir, canonical) !== "";
  }

  // Only read_file gets this exception. Never advertise it as a workspace root.
  resolveReadableFile(inputPath: string): string {
    if (typeof inputPath === "string" && inputPath.trim().length > 0 && !inputPath.includes("\0")) {
      const literal = path.isAbsolute(inputPath)
        ? inputPath
        : path.resolve(this.cwd, inputPath);
      if (hasWindowsAlternateDataStream(literal)) {
        throw new WorkspaceError("Alternate data streams are unsupported by file operations.");
      }
    }
    const root = this.t3AttachmentsDir;
    if (root !== undefined && path.isAbsolute(inputPath) && !this.isForeignNetworkPath(inputPath) &&
        pathIsWithinRoot(path.resolve(inputPath), root)) {
      const canonical = canonicalizeForContainment(inputPath);
      if (hasWindowsAlternateDataStream(canonical)) {
        throw new WorkspaceError("Alternate data streams are unsupported by file operations.");
      }
      this.checkPrivatePath(canonical);
      if (this.isT3Attachment(canonical)) return canonical;
    }
    if (
      (this.readableSkillDirs.size > 0 || this.readableExtraDirs.size > 0 || this.readableExtraFiles.size > 0) &&
      typeof inputPath === "string" &&
      inputPath.trim().length > 0 &&
      !inputPath.includes("\0")
    ) {
      const candidate = path.isAbsolute(inputPath)
        ? inputPath
        : path.resolve(this.cwd, inputPath);
      if (!this.isForeignNetworkPath(candidate)) {
        let canonical: string;
        try {
          canonical = canonicalizeForContainment(candidate);
        } catch (error) {
          throw new WorkspaceError(`Could not resolve ${inputPath}: ${errorText(error)}`);
        }
        if (hasWindowsAlternateDataStream(canonical)) {
          throw new WorkspaceError("Alternate data streams are unsupported by file operations.");
        }
        if (this.isReadableExtraPath(canonical) || this.isReadableSkillPath(canonical)) return canonical;
      }
    }
    return this.resolve(inputPath, "read");
  }

  private isForeignNetworkPath(candidate: string): boolean {
    if (process.platform !== "win32") return false;
    const normalized = candidate.replace(/\//gu, "\\");
    // Allow extended-length local drive paths (\\?\C:\... and \\.\C:\...) through to normal containment.
    if (/^\\\\[?.]\\[a-zA-Z]:(?:\\|$)/u.test(normalized)) return false;

    const toCanonicalUnc = (value: string): string | undefined => {
      const norm = value.replace(/\//gu, "\\");
      const uncExtended = /^\\\\[?.]\\UNC\\([^\\]+)\\([^\\]+)(.*)$/iu.exec(norm);
      if (uncExtended !== null) {
        const rest = uncExtended[3] ?? "";
        // Raw \\?\UNC\ paths do not collapse ".." segments in Windows; refuse traversal lexically.
        if (rest.split("\\").includes("..")) return "__TRAVERSAL__";
        return path.win32.normalize(`\\\\${uncExtended[1]!}\\${uncExtended[2]!}${rest}`).toLowerCase();
      }
      const unc = /^\\\\([^\\?.][^\\]*)\\([^\\]+)(.*)$/u.exec(norm);
      if (unc !== null) {
        return path.win32.normalize(`\\\\${unc[1]!}\\${unc[2]!}${unc[3] ?? ""}`).toLowerCase();
      }
      return undefined;
    };

    const uncCandidate = toCanonicalUnc(normalized);
    if (uncCandidate === "__TRAVERSAL__") return true;
    if (uncCandidate === undefined) {
      // Reject bare \\server, //server, or non-drive device prefixes like \\?\Volume...
      return normalized.startsWith("\\\\");
    }
    return !this.roots.some((root) => {
      const uncRoot = toCanonicalUnc(root);
      if (uncRoot === undefined || uncRoot === "__TRAVERSAL__") return false;
      return pathIsWithinRoot(uncCandidate, uncRoot);
    });
  }

  resolveLexical(inputPath: string, mode: "read" | "write" = "read"): string {
    if (typeof inputPath !== "string" || inputPath.trim().length === 0) {
      throw new WorkspaceError("Path is required.");
    }
    if (inputPath.includes("\0")) {
      throw new WorkspaceError("Path contains a NUL byte.");
    }
    const candidate = path.isAbsolute(inputPath)
      ? path.resolve(inputPath)
      : path.resolve(this.cwd, inputPath);
    if (hasWindowsAlternateDataStream(candidate)) {
      throw new WorkspaceError("Alternate data streams are unsupported by file operations.");
    }
    if (!this.allowOutsideRoots && this.isForeignNetworkPath(candidate)) {
      throw new WorkspaceError(
        `Path is outside the workspace roots (${mode}): ${inputPath}`,
      );
    }
    if (!this.allowOutsideRoots && !this.contains(candidate)) {
      throw new WorkspaceError(
        `Path is outside the workspace roots (${mode}): ${inputPath}`,
      );
    }
    this.checkPrivatePath(candidate);
    return candidate;
  }

  resolve(inputPath: string, mode: "read" | "write" = "read"): string {
    if (typeof inputPath !== "string" || inputPath.trim().length === 0) {
      throw new WorkspaceError("Path is required.");
    }
    if (inputPath.includes("\0")) {
      throw new WorkspaceError("Path contains a NUL byte.");
    }
    const candidate = path.isAbsolute(inputPath)
      ? inputPath
      : path.resolve(this.cwd, inputPath);
    if (hasWindowsAlternateDataStream(candidate)) {
      throw new WorkspaceError("Alternate data streams are unsupported by file operations.");
    }
    if (!this.allowOutsideRoots && this.isForeignNetworkPath(candidate)) {
      throw new WorkspaceError(
        `Path is outside the workspace roots (${mode}): ${inputPath}`,
      );
    }
    let canonical: string;
    try {
      canonical = canonicalizeForContainment(candidate);
    } catch (error) {
      throw new WorkspaceError(`Could not resolve ${inputPath}: ${errorText(error)}`);
    }
    if (hasWindowsAlternateDataStream(canonical)) {
      throw new WorkspaceError("Alternate data streams are unsupported by file operations.");
    }
    if (!this.allowOutsideRoots && !this.contains(canonical)) {
      throw new WorkspaceError(
        `Path is outside the workspace roots (${mode}): ${inputPath}`,
      );
    }
    this.checkPrivatePath(candidate);
    this.checkPrivatePath(canonical);
    return canonical;
  }

  contains(candidate: string): boolean {
    return this.roots.some((root) => pathIsWithinRoot(candidate, root));
  }

  display(candidate: string): string {
    const relative = path.relative(this.cwd, candidate);
    if (relative === "") return ".";
    if (
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    ) {
      return relative;
    }
    return candidate;
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
