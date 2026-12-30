import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { throwIfAborted } from "../abort.js";
import { MAX_GIT_BACKUP_MB } from "../config/types.js";
import { acquireBakeryLock } from "../fileLock.js";
import { isTransientWindowsLockError, removeTree } from "../fsCleanup.js";
import { renameWithWindowsRetry } from "../tools/edit/atomic.js";
import { canonicalizeForContainment, pathIsWithinRoot, type Workspace } from "../workspace.js";
import { GIT_BACKUP_ID } from "./id.js";
import { copyGitMetadata, inventory, readSmallGitFile, statIfPresent, waitForGitLocksToClear } from "./snapshot.js";

const linkedLayoutSchema = z.object({ common: z.string(), admin: z.string() });
type LinkedLayout = z.infer<typeof linkedLayoutSchema>;
const PATH_ID = /^[0-9a-f]{64}$/u;
const backupSchema = z.object({
  id: z.string().regex(GIT_BACKUP_ID),
  root: z.string(),
  bytes: z.number().nonnegative(),
  digest: z.string().regex(/^[0-9a-f]{64}$/u),
  sourceState: z.string().optional(),
  linked: linkedLayoutSchema.optional(),
  hasEntry: z.boolean(),
  hasShared: z.boolean(),
  hasAdmin: z.boolean(),
  beforeReplacement: z.boolean().optional(),
});
const projectLimitSchema = z.object({
  base: z.number().int().positive().max(MAX_GIT_BACKUP_MB),
  limit: z.number().int().positive().max(MAX_GIT_BACKUP_MB),
});
export type GitBackup = z.infer<typeof backupSchema>;
export type RestoreScope = "checkout" | "shared";
export type RecoveryBackup = {
  backup: GitBackup;
  linked?: LinkedLayout;
  sharedSource?: string;
  adminSource?: string;
};
type NamedPath = readonly [string, string];
type RestoreTarget = { target: string; affectsOtherWorktrees?: boolean } &
  ({ source: string; contents?: never } | { source?: never; contents: string });
type RestoreState = { state: string; existing: string[]; lockFiles: ReadonlyMap<string, string> };

function ensureNoNewLocks(confirmed: RestoreState, current: RestoreState): void {
  for (const [file, identity] of current.lockFiles) {
    if (confirmed.lockFiles.get(file) !== identity) {
      throw new Error(`A new or changed Git lock is still present at ${file}. Wait for Git to finish and run the restore again.`);
    }
  }
}

function pathKey(file: string): string {
  return process.platform === "win32" ? file.toLowerCase() : file;
}

function pathId(file: string): string {
  return createHash("sha256").update(pathKey(file)).digest("hex");
}

function samePath(first: string, second: string): boolean {
  return path.relative(first, second) === "";
}

function newestFirst(a: GitBackup, b: GitBackup): number {
  return b.id.localeCompare(a.id);
}

function isLinkedLayout({ common, admin }: LinkedLayout): boolean {
  return path.isAbsolute(common) && path.isAbsolute(admin) && samePath(path.dirname(admin), path.join(common, "worktrees"));
}

async function hasGitHead(directory: string): Promise<boolean> {
  const head = await readSmallGitFile(path.join(directory, "HEAD"));
  return head !== undefined && /^(?:ref: refs\/[^\r\n\0]+|[a-f0-9]{40}|[a-f0-9]{64})$/iu.test(head);
}

async function assertGitHead(directory: string): Promise<void> {
  if (!(await hasGitHead(directory))) {
    throw new Error("Git HEAD is missing or damaged. Use /restore-git to recover from an earlier backup.");
  }
}

async function assertGitDirectory(directory: string): Promise<void> {
  await assertGitHead(directory);
  if (!(await statIfPresent(path.join(directory, "objects")))?.isDirectory()) {
    throw new Error("Git's objects directory is missing or damaged. Use /restore-git to recover from an earlier backup.");
  }
}

async function hasWorktrees(directory: string): Promise<boolean> {
  return (await statIfPresent(directory))?.isDirectory() === true &&
    (await statIfPresent(path.join(directory, "worktrees")))?.isDirectory() === true;
}

async function linkedLayout(git: string): Promise<LinkedLayout> {
  const pointer = await readSmallGitFile(git);
  const location = pointer === undefined ? undefined : /^gitdir: ([^\r\n\0]+)$/u.exec(pointer)?.[1];
  if (location === undefined) throw new Error("The .git pointer is unreadable.");
  const admin = await fs.realpath(path.resolve(path.dirname(git), location));
  const commonPath = await readSmallGitFile(path.join(admin, "commondir"));
  const backPointer = await readSmallGitFile(path.join(admin, "gitdir"));
  if (!commonPath || !backPointer || !samePath(path.resolve(admin, backPointer), git)) {
    throw new Error("The .git pointer does not identify a registered linked worktree.");
  }
  const common = await fs.realpath(path.resolve(admin, commonPath));
  const linked = { common, admin };
  if (!isLinkedLayout(linked) || !(await statIfPresent(path.join(common, "objects")))?.isDirectory()) {
    throw new Error("The .git pointer does not identify a registered linked worktree.");
  }
  return linked;
}

export class GitBackupTooLarge extends Error {
  constructor(readonly bytes: number) {
    super("Git metadata exceeds the automatic backup size limit.");
  }
}

export async function findGitBackupProject(workspace: Workspace, dataDir: string): Promise<GitBackupProject | undefined> {
  const storage = canonicalizeForContainment(path.join(dataDir, "git-backups"));
  let root = workspace.cwd;
  while (true) {
    const directory = path.join(storage, pathId(root));
    const entry = path.join(root, ".git");
    const repository = path.join(storage, "projects", pathId(entry));
    if (await statIfPresent(entry) || (await statIfPresent(directory))?.isDirectory() ||
        (await statIfPresent(repository))?.isDirectory()) {
      if ([root, ...workspace.roots].some((workspaceRoot) => pathIsWithinRoot(storage, workspaceRoot))) {
        throw new Error("The Git backup data folder must be outside the workspace. Set a different Session Data Folder in Harness Settings.");
      }
      return new GitBackupProject(root, storage, directory);
    }
    const parent = path.dirname(root);
    if (parent === root) return undefined;
    root = parent;
  }
}

export class GitBackupProject {
  readonly entry: string;

  constructor(readonly root: string, private readonly storage: string, private readonly directory: string) {
    this.entry = path.join(root, ".git");
  }

  private assertLayout(linked: LinkedLayout): void {
    if (!isLinkedLayout(linked) || pathIsWithinRoot(this.storage, linked.common) ||
        pathIsWithinRoot(linked.common, this.storage) || pathIsWithinRoot(this.root, linked.common) ||
        pathIsWithinRoot(linked.common, this.entry) ||
        (path.basename(linked.common).toLowerCase() === ".git" && pathIsWithinRoot(this.storage, path.dirname(linked.common)))) {
      throw new Error("The linked worktree's Git metadata or backup location is unsafe.");
    }
  }

  async liveLayout(checkHead = false): Promise<LinkedLayout | undefined> {
    const stat = await statIfPresent(this.entry);
    if (stat === undefined) return undefined;
    if (stat.isDirectory()) {
      if (checkHead) await assertGitDirectory(this.entry);
      return undefined;
    }
    if (!stat.isFile()) throw new Error("The .git entry is neither a directory nor a Git worktree pointer.");
    const linked = await linkedLayout(this.entry);
    this.assertLayout(linked);
    if (checkHead) {
      await assertGitHead(linked.admin);
      await assertGitDirectory(linked.common);
    }
    return linked;
  }

  async commonDirectory(): Promise<string> {
    const linked = await this.liveLayout().catch(() => undefined) ?? await this.rememberedWorktree();
    return linked?.common ?? this.entry;
  }

  private repositoryKey(linked?: LinkedLayout): string {
    return pathId(linked?.common ?? this.entry);
  }

  async withLock<T>(layouts: readonly (LinkedLayout | undefined)[], signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    const keys = [...new Set(layouts.map((layout) => this.repositoryKey(layout)))].sort();
    const locks = path.join(this.storage, "locks");
    await fs.mkdir(locks, { recursive: true, mode: 0o700 });
    const releases: Array<() => void> = [];
    try {
      for (const key of keys) {
        throwIfAborted(signal);
        releases.push(await acquireBakeryLock(path.join(locks, key), {
          lockTimeoutMs: 10_000,
          lockStaleMs: 30_000,
          signal,
          timeoutMessage: "Another Pocket Harness session is using this project's Git backups. Try again shortly.",
        }));
      }
      throwIfAborted(signal);
      return await run();
    } finally {
      for (const release of releases.reverse()) release();
    }
  }

  async projectLimit(linked: LinkedLayout | undefined): Promise<{ base: number; limit: number } | undefined> {
    const settings = path.join(this.storage, "limits", this.repositoryKey(linked));
    try {
      const text = await readSmallGitFile(settings);
      const parsed = text === undefined ? undefined : projectLimitSchema.safeParse(JSON.parse(text));
      return parsed?.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  async setProjectLimit(linked: LinkedLayout | undefined, base: number, limit: number, signal?: AbortSignal): Promise<void> {
    const old = await this.projectLimit(linked);
    const directory = path.join(this.storage, "limits");
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = path.join(directory, randomUUID());
    let renamed = false;
    try {
      await fs.writeFile(temporary, JSON.stringify({ base, limit: Math.max(limit, old?.base === base ? old.limit : 0) }), { mode: 0o600, flag: "wx" });
      await renameWithWindowsRetry(temporary, path.join(directory, this.repositoryKey(linked)), { signal });
      renamed = true;
    } finally {
      if (!renamed) {
        await fs.rm(temporary, { force: true }).catch(() => {});
      }
    }
  }

  private backupDirectory(backup: GitBackup): string {
    return path.join(this.storage, pathId(backup.root), backup.id);
  }

  private async listCheckout(directory: string): Promise<GitBackup[]> {
    const stat = await statIfPresent(directory);
    if (stat === undefined) return [];
    if (!stat.isDirectory()) throw new Error("The Git backup directory is invalid.");
    const entries = await fs.readdir(directory, { withFileTypes: true });
    const backups: GitBackup[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !GIT_BACKUP_ID.test(entry.name)) continue;
      const folder = path.join(directory, entry.name);
      try {
        const text = await readSmallGitFile(path.join(folder, "backup.json"));
        if (text === undefined) continue;
        const parsed = backupSchema.safeParse(JSON.parse(text));
        if (!parsed.success || parsed.data.id !== entry.name || !path.isAbsolute(parsed.data.root) ||
            pathId(parsed.data.root) !== path.basename(directory)) continue;
        const backup = parsed.data;
        if (backup.linked !== undefined && !isLinkedLayout(backup.linked)) continue;
        if (backup.hasEntry !== ((await statIfPresent(path.join(folder, "entry"))) !== undefined) ||
            backup.hasShared !== ((await statIfPresent(path.join(folder, "shared")))?.isDirectory() === true)) continue;
        backups.push(backup);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (error instanceof SyntaxError || code === "ENOENT" || isTransientWindowsLockError(error)) continue;
        throw error;
      }
    }
    return backups.sort(newestFirst);
  }

  private checkouts(linked: LinkedLayout | undefined): string {
    return path.join(this.storage, "projects", this.repositoryKey(linked));
  }

  private async listRepository(linked: LinkedLayout | undefined): Promise<GitBackup[]> {
    const repository = this.repositoryKey(linked);
    const members = this.checkouts(linked);
    if (!(await statIfPresent(members))?.isDirectory()) return [];
    const result: GitBackup[] = [];
    for (const checkout of await fs.readdir(members)) {
      if (!PATH_ID.test(checkout)) continue;
      const backups = await this.listCheckout(path.join(this.storage, checkout));
      result.push(...backups.filter((backup) => pathId(backup.linked?.common ?? path.join(backup.root, ".git")) === repository));
    }
    return result;
  }

  private async cleanAbandonedCheckout(directory: string, minAgeMs: number): Promise<void> {
    if (!samePath(directory, canonicalizeForContainment(directory))) return;
    if (!(await statIfPresent(directory))?.isDirectory()) return;
    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    const now = Date.now();
    for (const entry of entries) {
      const isAbandonedDir = entry.isDirectory() && (entry.name.startsWith(".writing-") || entry.name.startsWith(".pruning-"));
      const isAbandonedWorktree = entry.isFile() && entry.name.startsWith(".worktree-");
      if (!isAbandonedDir && !isAbandonedWorktree) continue;
      const fullPath = path.join(directory, entry.name);
      try {
        if (minAgeMs > 0) {
          const stat = await statIfPresent(fullPath);
          if (stat === undefined) continue;
          const mtimeMs = Number(stat.mtimeNs / 1_000_000n);
          if (now - mtimeMs < minAgeMs) continue;
        }
        await removeTree(fullPath);
      } catch {
        // Skip locked abandoned entries and retry on the next cleanup pass.
      }
    }
  }

  private async cleanAbandonedRepository(linked: LinkedLayout | undefined): Promise<void> {
    await this.cleanAbandonedCheckout(this.directory, 0);
    const members = this.checkouts(linked);
    if ((await statIfPresent(members))?.isDirectory()) {
      for (const checkout of await fs.readdir(members).catch(() => [])) {
        if (!PATH_ID.test(checkout)) continue;
        const checkoutDir = path.join(this.storage, checkout);
        if (samePath(checkoutDir, this.directory)) continue;
        await this.cleanAbandonedCheckout(checkoutDir, 60_000);
      }
    }
  }

  async prune(retention: number, current: GitBackup): Promise<void> {
    await this.cleanAbandonedRepository(current.linked);
    const others = (await this.listRepository(current.linked)).filter((backup) => backup.id !== current.id);
    for (const backup of others.sort(newestFirst).slice(retention - 1)) {
      const target = this.backupDirectory(backup);
      if (!samePath(target, canonicalizeForContainment(target))) continue;
      const staging = path.join(path.dirname(target), `.pruning-${randomUUID()}`);
      try {
        await fs.rename(target, staging);
        await removeTree(staging);
      } catch {
        // Skip locked backups so remaining expired backups can still be pruned.
      }
    }
  }

  private async rememberedWorktree(): Promise<LinkedLayout | undefined> {
    try {
      const text = await readSmallGitFile(path.join(this.directory, "worktree.json"));
      if (text === undefined) return undefined;
      const record = linkedLayoutSchema.safeParse(JSON.parse(text));
      if (!record.success) return undefined;
      this.assertLayout(record.data);
      return record.data;
    } catch {
      return undefined;
    }
  }

  private async rememberWorktree(linked: LinkedLayout, signal: AbortSignal): Promise<void> {
    const previous = await this.rememberedWorktree();
    if (previous !== undefined && samePath(previous.common, linked.common) && samePath(previous.admin, linked.admin)) return;
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const temporary = path.join(this.directory, `.worktree-${randomUUID()}`);
    try {
      await fs.writeFile(temporary, JSON.stringify(linked), { mode: 0o600, flag: "wx" });
      await renameWithWindowsRetry(temporary, path.join(this.directory, "worktree.json"), { signal });
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }

  private async rememberRegisteredWorktrees(common: string, snapshot: string, signal: AbortSignal): Promise<void> {
    const registrations = path.join(snapshot, "worktrees");
    if (!(await statIfPresent(registrations))?.isDirectory()) return;
    for (const registration of await fs.readdir(registrations, { withFileTypes: true })) {
      throwIfAborted(signal);
      if (!registration.isDirectory()) continue;
      const gitdir = await readSmallGitFile(path.join(registrations, registration.name, "gitdir"));
      if (!gitdir) continue;
      const admin = path.join(common, "worktrees", registration.name);
      const entry = path.resolve(admin, gitdir);
      const root = path.dirname(entry);
      if (!samePath(entry, path.join(root, ".git"))) continue;
      const checkout = new GitBackupProject(root, this.storage, path.join(this.storage, pathId(root)));
      const linked = await checkout.liveLayout().catch(() => undefined);
      if (linked !== undefined && samePath(linked.common, common) && samePath(linked.admin, admin)) {
        await checkout.rememberWorktree(linked, signal);
      }
    }
  }

  private async recoveryInfo(backup: GitBackup, currentLayout: LinkedLayout | undefined): Promise<RecoveryBackup | undefined> {
    const own = samePath(backup.root, this.root);
    const linked = own ? (backup.hasShared ? backup.linked : undefined) : currentLayout;
    if (linked !== undefined) this.assertLayout(linked);
    const directory = this.backupDirectory(backup);
    let sharedSource = backup.hasShared ? path.join(directory, "shared") : undefined;
    if (sharedSource === undefined && !own && backup.linked === undefined && backup.hasEntry) {
      const entry = path.join(directory, "entry");
      if ((await statIfPresent(entry))?.isDirectory()) sharedSource = entry;
    }
    if (!own && sharedSource === undefined) return undefined;

    let adminSource: string | undefined;
    if (linked !== undefined && sharedSource !== undefined && await hasWorktrees(sharedSource)) {
      const candidate = path.join(sharedSource, "worktrees", path.basename(linked.admin));
      if ((await statIfPresent(candidate))?.isDirectory()) {
        const pointer = await readSmallGitFile(path.join(candidate, "gitdir"));
        if ((own && backup.hasAdmin) || (pointer && samePath(path.resolve(linked.admin, pointer), this.entry) && await hasGitHead(candidate))) {
          adminSource = candidate;
        }
      }
    }
    // A sibling's shared snapshot must include this linked checkout's registration.
    if (!own && linked !== undefined && adminSource === undefined) return undefined;
    return { backup, linked, sharedSource, adminSource };
  }

  async listRecovery(): Promise<RecoveryBackup[]> {
    const own = await this.listCheckout(this.directory);
    const linked = await this.liveLayout().catch(() => undefined) ?? await this.rememberedWorktree() ?? own.find((backup) => backup.linked)?.linked;
    const others = (await this.listRepository(linked)).filter((backup) => !samePath(backup.root, this.root));
    const result: RecoveryBackup[] = [];
    for (const backup of [...own, ...others].sort(newestFirst)) {
      const recovery = await this.recoveryInfo(backup, linked);
      if (recovery !== undefined) result.push(recovery);
    }
    return result;
  }

  private async readFileManifest(folder: string): Promise<ReadonlyMap<string, string> | undefined> {
  try {
    const raw = await fs.readFile(path.join(folder, "files.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const files = new Map<string, string>();
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value !== "string") return undefined;
      files.set(key, value);
    }
    return files;
  } catch {
    return undefined;
  }
}

  async save(
    linked: LinkedLayout | undefined,
    signal: AbortSignal,
    options: { limitBytes?: number; includeEntry?: boolean } = {},
  ): Promise<GitBackup | undefined> {
    const { limitBytes, includeEntry = true } = options;
    if (linked !== undefined) this.assertLayout(linked);
    const entryStat = includeEntry ? await statIfPresent(this.entry) : undefined;
    if (entryStat !== undefined && !entryStat.isDirectory() && !entryStat.isFile()) {
      throw new Error("The current .git entry cannot be backed up safely.");
    }
    if (linked !== undefined) this.assertTarget(linked.common, true);
    const sharedStat = linked === undefined ? undefined : await statIfPresent(linked.common);
    if (sharedStat !== undefined && !sharedStat.isDirectory()) throw new Error("The shared Git metadata is not a directory.");
    const hasAdmin = linked !== undefined && sharedStat !== undefined && (await statIfPresent(linked.admin))?.isDirectory() === true;
    const sources: NamedPath[] = [];
    if (entryStat !== undefined) sources.push(["entry", this.entry]);
    if (linked !== undefined && sharedStat !== undefined) sources.push(["shared", linked.common]);
    if (sources.length === 0) return undefined;

    await this.cleanAbandonedRepository(linked);
    const existingBackups = await this.listCheckout(this.directory);
    const matchesLayout = (item: GitBackup | undefined): item is GitBackup =>
      item !== undefined && item.linked?.common === linked?.common && item.linked?.admin === linked?.admin;

    if (limitBytes !== undefined) {
      await waitForGitLocksToClear(sources, signal);
    }

    const measured = await inventory(sources, signal, { locks: "ignore" });
    if (limitBytes !== undefined && measured.bytes > limitBytes) throw new GitBackupTooLarge(measured.bytes);
    const previous = limitBytes === undefined ? undefined : existingBackups[0];
    const previousMatchesLayout = matchesLayout(previous);
    if (previousMatchesLayout && previous.sourceState === measured.state) {
      if (linked !== undefined) await this.rememberWorktree(linked, signal);
      return previous;
    }
    const captured = await inventory(sources, signal, { content: true, locks: "ignore" });
    if (captured.state !== measured.state) throw new Error("Git metadata changed during backup. Try again after Git finishes.");
    if (previousMatchesLayout && previous.digest === captured.digest) {
      if (linked !== undefined) await this.rememberWorktree(linked, signal);
      return previous;
    }

    const reuseBase = previousMatchesLayout ? previous : existingBackups.find(matchesLayout);
    const previousDir = reuseBase === undefined ? undefined : this.backupDirectory(reuseBase);
    const previousFiles = previousDir === undefined ? undefined : await this.readFileManifest(previousDir);

    await fs.mkdir(path.join(this.checkouts(linked), pathId(this.root)), { recursive: true, mode: 0o700 });
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const id = `${Date.now()}-${randomUUID()}`;
    const temporary = await fs.mkdtemp(path.join(this.directory, ".writing-"));
    const backup: GitBackup = {
      id, root: this.root, bytes: captured.bytes, digest: captured.digest, sourceState: captured.state, linked,
      hasEntry: entryStat !== undefined, hasShared: sharedStat !== undefined, hasAdmin,
      ...(limitBytes === undefined ? { beforeReplacement: true } : {}),
    };
    try {
      const usedReuse = previousDir !== undefined && previousFiles !== undefined && previousFiles.size > 0;
      const stageCopies = async (allowReuse: boolean): Promise<NamedPath[]> => {
        const staged: NamedPath[] = [];
        for (const [name, source] of sources) {
          throwIfAborted(signal);
          const target = path.join(temporary, name);
          const reuse = allowReuse && previousDir !== undefined && previousFiles !== undefined
            ? { prefix: name, previousDir: path.join(previousDir, name), currentFiles: captured.files, previousFiles }
            : undefined;
          await copyGitMetadata(source, target, { reuse, signal });
          staged.push([name, target]);
        }
        return staged;
      };
      let copies = await stageCopies(usedReuse);
      let copyDigest: string | undefined;
      try {
        copyDigest = (await inventory(copies, signal, { content: true })).digest;
      } catch (error) {
        if (!usedReuse || signal.aborted) throw error;
      }
      if (copyDigest !== captured.digest && usedReuse &&
          (await inventory(sources, signal, { locks: "ignore" })).state === captured.state) {
        for (const [, target] of copies) await removeTree(target);
        copies = await stageCopies(false);
        copyDigest = (await inventory(copies, signal, { content: true })).digest;
      }
      if (copyDigest !== captured.digest ||
          (await inventory(sources, signal, { locks: "ignore" })).state !== captured.state) {
        throw new Error("Git metadata changed during backup. Try again after Git finishes.");
      }
      if (limitBytes !== undefined) {
        const shared = path.join(temporary, linked === undefined ? "entry" : "shared");
        await assertGitDirectory(shared);
        if (linked !== undefined) {
          await assertGitHead(path.join(shared, "worktrees", path.basename(linked.admin)));
          await this.rememberWorktree(linked, signal);
        }
        await this.rememberRegisteredWorktrees(linked?.common ?? this.entry, shared, signal);
      }
      if (captured.files.size > 0) {
        await fs.writeFile(path.join(temporary, "files.json"), JSON.stringify(Object.fromEntries(captured.files)), { mode: 0o600 });
      }
      await fs.writeFile(path.join(temporary, "backup.json"), JSON.stringify(backup), { mode: 0o600 });
      throwIfAborted(signal);
      await renameWithWindowsRetry(temporary, this.backupDirectory(backup), { signal });
      return backup;
    } finally {
      await removeTree(temporary).catch(() => {});
    }
  }

  private assertTarget(target: string, resolveLeaf: boolean): void {
    const checked = resolveLeaf ? target : path.dirname(target);
    if (!samePath(checked, canonicalizeForContainment(checked))) {
      throw new Error(`Git restore target now resolves to a different location: ${checked}`);
    }
  }

  async restoreTargets(recovery: RecoveryBackup, scope: RestoreScope): Promise<RestoreTarget[]> {
    const { backup, linked, sharedSource, adminSource } = recovery;
    const directory = this.backupDirectory(backup);
    const own = samePath(backup.root, this.root);
    const targets: RestoreTarget[] = [];
    if (linked !== undefined) {
      const { common, admin } = linked;
      this.assertLayout(linked);
      if (scope === "shared" && sharedSource !== undefined) {
        this.assertTarget(common, true);
        targets.push({ source: sharedSource, target: common, affectsOtherWorktrees: true });
      } else if (scope === "checkout" && adminSource !== undefined) {
        this.assertTarget(admin, true);
        if (!(await statIfPresent(common))?.isDirectory()) {
          throw new Error("Shared Git metadata is missing. Choose the shared Git restore option to recover it.");
        }
        targets.push({ source: adminSource, target: admin });
      } else {
        throw new Error("The selected backup does not contain Git metadata for this restore option.");
      }
    }
    if (!own && linked !== undefined) {
      targets.push({ contents: `gitdir: ${linked.admin}\n`, target: this.entry });
    } else if (!own && sharedSource !== undefined) {
      targets.push({ source: sharedSource, target: this.entry, affectsOtherWorktrees: true });
    } else if (backup.hasEntry) {
      const source = path.join(directory, "entry");
      // The main checkout's .git directory is also the common directory for its linked worktrees.
      const affectsOtherWorktrees = linked === undefined &&
        (await hasWorktrees(source) || await hasWorktrees(this.entry));
      targets.push({ source, target: this.entry, affectsOtherWorktrees });
    }
    return targets;
  }

  async currentState(targets: readonly RestoreTarget[], signal: AbortSignal): Promise<RestoreState> {
    const existing: string[] = [];
    for (const { target } of targets) {
      this.assertTarget(target, target !== this.entry);
      if (await statIfPresent(target)) existing.push(target);
    }
    const { state, lockFiles } = await inventory(targets.map(({ target }) => [target, target]), signal, { locks: "track" });
    return { state, existing, lockFiles };
  }

  async restore(
    backup: GitBackup,
    targets: readonly RestoreTarget[],
    expected: RestoreState,
    signal: AbortSignal,
    ensureNoBackgroundWork: () => Promise<void>,
  ): Promise<string[]> {
    const directory = this.backupDirectory(backup);
    const sources: NamedPath[] = [];
    if (backup.hasEntry) sources.push(["entry", path.join(directory, "entry")]);
    if (backup.hasShared) sources.push(["shared", path.join(directory, "shared")]);
    const snapshot = await inventory(sources, signal, { content: true });
    if (snapshot.digest !== backup.digest) {
      throw new Error("The selected Git backup is missing or damaged.");
    }

    const staged: Array<RestoreTarget & { directory: string; moved: boolean; installed: boolean }> = [];
    const preserved: string[] = [];
    try {
      // Stage on each destination's filesystem so the live entries can be replaced by rename.
      for (const item of targets) {
        throwIfAborted(signal);
        this.assertTarget(item.target, item.target !== this.entry);
        const parent = path.dirname(item.target);
        await fs.mkdir(parent, { recursive: true });
        const staging = await fs.mkdtemp(path.join(parent, ".pocket-harness-git-"));
        staged.push({ ...item, directory: staging, moved: false, installed: false });
        const replacement = path.join(staging, "replacement");
        if (item.source !== undefined) await copyGitMetadata(item.source, replacement, { signal });
        else await fs.writeFile(replacement, item.contents, { flag: "wx" });
      }
      if ((await inventory(sources, signal)).state !== snapshot.state) {
        throw new Error("The selected Git backup changed while preparing the restore.");
      }
      await ensureNoBackgroundWork();
      const current = await this.currentState(targets, signal);
      if (current.state !== expected.state) {
        throw new Error("Git metadata changed after confirmation. Run the restore again to review the current state.");
      }
      ensureNoNewLocks(expected, current);
      throwIfAborted(signal);
      // Keep the originals until all replacements are in place, including the linked worktree pointer.
      for (const item of staged) {
        this.assertTarget(item.target, item.target !== this.entry);
        const existed = expected.existing.includes(item.target);
        if (existed !== ((await statIfPresent(item.target)) !== undefined)) {
          throw new Error("Git metadata changed after confirmation. Run the restore again to review the current state.");
        }
        if (existed) {
          const before = await this.currentState([item], signal);
          ensureNoNewLocks(expected, before);
          await renameWithWindowsRetry(item.target, path.join(item.directory, "original"), {
            signal,
            verifyUnchanged: async () => {
              const retry = await this.currentState([item], signal);
              if (retry.state !== before.state) {
                throw new Error("Git metadata changed after confirmation. Run the restore again to review the current state.");
              }
              ensureNoNewLocks(expected, retry);
            },
          });
          item.moved = true;
        }
        await renameWithWindowsRetry(path.join(item.directory, "replacement"), item.target, {
          signal,
          verifyUnchanged: async () => {
            this.assertTarget(item.target, item.target !== this.entry);
            if (await statIfPresent(item.target)) throw new Error("The Git restore destination was recreated during replacement.");
          },
          verifyBeforeFirstAttempt: true,
        });
        item.installed = true;
      }
    } catch (error) {
      for (const item of staged.toReversed()) {
        try {
          if (item.installed) await renameWithWindowsRetry(item.target, path.join(item.directory, "replacement"));
          if (item.moved) await renameWithWindowsRetry(path.join(item.directory, "original"), item.target, {
            verifyUnchanged: async () => {
              if (await statIfPresent(item.target)) throw new Error("The Git restore destination was recreated during rollback.");
            },
            verifyBeforeFirstAttempt: true,
          });
        } catch {
          preserved.push(item.directory);
        }
      }
      if (preserved.length > 0) {
        throw new Error(`Git restore failed and could not finish rolling back. Recovery files are in ${preserved.join(", ")}.`, { cause: error });
      }
      throw error;
    } finally {
      for (const item of staged) {
        if (preserved.includes(item.directory)) continue;
        try {
          await removeTree(item.directory);
        } catch {
          preserved.push(item.directory);
        }
      }
    }
    return preserved;
  }
}
