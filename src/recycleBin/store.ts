import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { acquireBakeryLock } from "../fileLock.js";
import { removeTree, rmdirIfEmpty } from "../fsCleanup.js";
import { renameWithWindowsRetry } from "../tools/edit/atomic.js";
import { canonicalizeForContainment, pathIsWithinRoot } from "../workspace.js";

export type BinScope = "session" | "project" | "all";
export interface BinContext {
  session: string;
  project: string;
  title?: string;
}

const absolutePath = z.string().refine((value) => path.isAbsolute(value) && path.resolve(value) === value && !value.includes("\0"));
const itemSchema = z.object({
  id: z.uuid(),
  original: absolutePath,
  name: z.string().refine((value) => value.length > 0 && path.basename(value) === value &&
    ![".", "..", "source", ".items.json"].includes(value.toLowerCase()) && !value.includes("\0")),
  kind: z.enum(["file", "folder", "link"]),
  bytes: z.number().nonnegative(),
});
const batchSchema = z.object({
  at: z.iso.datetime(),
  context: z.object({ session: z.string(), project: absolutePath, title: z.string().optional() }),
  items: z.array(itemSchema),
}).refine(({ items }) => new Set(items.map(({ id }) => id)).size === items.length &&
  new Set(items.map(({ name }) => name.toLowerCase())).size === items.length);
type BatchRecord = z.infer<typeof batchSchema>;
export type BinItem = z.infer<typeof itemSchema>;
export interface BinBatch extends BatchRecord {
  date: string;
  thread: string;
  timestamp: string;
  directory: string;
}

export interface BinCapture extends Omit<BinItem, "id" | "name"> {
  source?: string;
  excluded?: ReadonlySet<string>;
}

export function isGitPath(filePath: string): boolean {
  return filePath.split(path.sep).some((part) => part.toLowerCase() === ".git");
}

export async function statIfPresent(filePath: string) {
  try {
    return await fs.lstat(filePath, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function projectFor(cwd: string): Promise<string> {
  let directory = cwd;
  while (true) {
    if (await statIfPresent(path.join(directory, ".git"))) return directory;
    const parent = path.dirname(directory);
    if (parent === directory) return cwd;
    directory = parent;
  }
}

export function safeFolderName(title: string): string {
  const cleaned = [...title.replace(/[<>:"/\\|?*\p{Cc}]/gu, "_").replace(/^[.\s]+/u, "")]
    .slice(0, 50).join("").replace(/[. ]+$/u, "");
  if (!cleaned) return "Untitled";
  return /^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(?:\.|$)/iu.test(cleaned) ? "_" + cleaned : cleaned;
}

function localDateAndTime(now: Date): [string, string] {
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  return [
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
    `${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}.${pad(now.getMilliseconds(), 3)}`,
  ];
}

export function binPath(dataDir: string): string {
  return path.resolve(dataDir, "recycle-bin");
}

const records = ".items.json";
const sourceList = "source";
const consumePrefix = ".consuming-";
const evictingPrefix = ".evicting-";
const consumePayloads = "payloads";
const batchFolderPattern = /^\d{2}-\d{2}-\d{2}\.\d{3} \([0-9a-f-]{36}\)$/u;
const abandonedFolderPattern = /^\.(?:writing-[a-z0-9]{6}|pruning-[0-9a-f-]{36})$/iu;
const restoreCleanupPattern = /^\.restored-[0-9a-f-]{36}$/u;
const restoreCleanupSchema = z.array(z.object({ directory: absolutePath, ids: z.array(z.uuid()).min(1) }));

async function readTrackingRecord(directory: string): Promise<BatchRecord | undefined> {
  try {
    const file = path.join(directory, records);
    if (!(await statIfPresent(file))?.isFile()) return undefined;
    const record = batchSchema.safeParse(JSON.parse(await fs.readFile(file, "utf8")));
    return record.success ? record.data : undefined;
  } catch {
    return undefined;
  }
}

async function readBatchRecord(directory: string): Promise<BatchRecord | undefined> {
  const record = await readTrackingRecord(directory);
  if (record === undefined) return undefined;
  try {
    const entries = new Map((await fs.readdir(directory, { withFileTypes: true })).map((entry) => [entry.name, entry]));
    entries.delete(records);
    entries.delete(sourceList);
    for (const item of record.items) {
      const entry = entries.get(item.name);
      const kind = entry?.isDirectory() ? "folder" : entry?.isSymbolicLink() ? "link" : entry?.isFile() ? "file" : undefined;
      if (kind !== item.kind) return undefined;
      entries.delete(item.name);
    }
    return entries.size === 0 ? record : undefined;
  } catch {
    return undefined;
  }
}

function sourceText(record: BatchRecord): string {
  return record.items.map((item) => `${JSON.stringify(item.name)} <- ${JSON.stringify(item.original)}\n`).join("");
}

async function directories(parent: string): Promise<string[]> {
  try {
    return (await fs.readdir(parent, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function parseDamagedFolderTimestamp(directory: string): number | undefined {
  const timestamp = path.basename(directory);
  const date = path.basename(path.dirname(path.dirname(directory)));
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(date);
  const timeMatch = /^(\d{2})-(\d{2})-(\d{2})\.(\d{3}) \(/u.exec(timestamp);
  if (dateMatch === null || timeMatch === null) return undefined;
  const parsed = new Date(
    Number(dateMatch[1]),
    Number(dateMatch[2]) - 1,
    Number(dateMatch[3]),
    Number(timeMatch[1]),
    Number(timeMatch[2]),
    Number(timeMatch[3]),
    Number(timeMatch[4]),
  ).getTime();
  return Number.isFinite(parsed) ? parsed : undefined;
}

async function damagedBatchTimestamp(directory: string): Promise<number> {
  const record = await readTrackingRecord(directory);
  if (record !== undefined) {
    const parsed = Date.parse(record.at);
    if (Number.isFinite(parsed)) return parsed;
  }
  const fromPath = parseDamagedFolderTimestamp(directory);
  if (fromPath !== undefined) return fromPath;
  const stat = await statIfPresent(directory).catch(() => undefined);
  return stat === undefined ? 0 : Number(stat.mtimeNs / 1_000_000n);
}

async function measureDirectoryBytes(directory: string): Promise<number> {
  let total = 0;
  const visit = async (target: string): Promise<void> => {
    const stat = await statIfPresent(target).catch(() => undefined);
    if (stat === undefined || stat.isSymbolicLink()) return;
    if (stat.isFile()) {
      total += Number(stat.size);
      return;
    }
    if (!stat.isDirectory()) return;
    let names: string[];
    try {
      names = await fs.readdir(target);
    } catch {
      return;
    }
    for (const name of names) {
      await visit(path.join(target, name));
    }
  };
  await visit(directory);
  return total;
}

export interface StagedEviction {
  readonly canFit: boolean;
  readonly remainingBytes: number;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

export class RecycleBin {
  readonly root: string;

  constructor(dataDir: string) {
    this.root = binPath(canonicalizeForContainment(dataDir));
  }

  private assertManagedPath(candidate: string): void {
    if (path.relative(candidate, canonicalizeForContainment(candidate)) !== "") {
      throw new Error("The storage location resolves to a different directory.");
    }
  }

  async locked<T>(action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    this.assertManagedPath(this.root);
    await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
    const lockPath = path.join(this.root, ".lock");
    this.assertManagedPath(`${lockPath}.d`);
    const release = await acquireBakeryLock(lockPath, {
      lockTimeoutMs: signal === undefined ? 5_000 : Number.POSITIVE_INFINITY,
      lockStaleMs: 60_000,
      timeoutMessage: "The Recycle Bin is busy. Try again after the current operation finishes.",
      signal,
    });
    try {
      await this.recoverInterruptedConsumes();
      await this.recoverInterruptedEvictions();
      for (const name of await directories(this.root)) {
        if (restoreCleanupPattern.test(name)) {
          await this.finishRestoreCleanup(path.join(this.root, name)).catch(() => {});
        } else if (/^\.restore-writing-[a-z0-9]{6}$/iu.test(name)) {
          const temporary = path.join(this.root, name);
          this.assertManagedPath(temporary);
          await removeTree(temporary).catch(() => {});
        }
      }
      return await action();
    } finally {
      release();
    }
  }

  private async *threadDirectories() {
    this.assertManagedPath(this.root);
    for (const date of await directories(this.root)) {
      if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) continue;
      const dateDir = path.join(this.root, date);
      for (const thread of await directories(dateDir)) {
        if (!thread.startsWith(".")) yield { date, thread, threadDir: path.join(dateDir, thread) };
      }
    }
  }

  async list(): Promise<BinBatch[]> {
    return (await this.scan()).batches;
  }

  async scan(): Promise<{ batches: BinBatch[]; damaged: string[] }> {
    const batches: BinBatch[] = [];
    const damaged: string[] = [];
    for await (const { date, thread, threadDir } of this.threadDirectories()) {
      for (const timestamp of await directories(threadDir)) {
        if (timestamp.startsWith(".")) continue;
        const directory = path.join(threadDir, timestamp);
        this.assertManagedPath(directory);
        const record = await readBatchRecord(directory);
        if (record === undefined) {
          if (batchFolderPattern.test(timestamp)) damaged.push(directory);
          continue;
        }
        batches.push({ ...record, date, thread, timestamp, directory });
      }
    }
    batches.sort((a, b) => b.at.localeCompare(a.at) || b.timestamp.localeCompare(a.timestamp));
    return { batches, damaged: damaged.sort() };
  }

  // Call with the bin lock held so a hidden batch never belongs to an operation still in progress.
  async prune(
    days: number,
    now = Date.now(),
    protectedBatches: ReadonlySet<string> = new Set(),
    options?: { maxTotalBytes?: number; reserveBytes?: number },
  ): Promise<{ remainingBytes: number }> {
    let lockedHiddenBytes = 0;
    const activeConsumes = new Set<string>();
    for await (const { threadDir } of this.threadDirectories()) {
      for (const name of await directories(threadDir)) {
        if (name.startsWith(consumePrefix)) {
          activeConsumes.add(path.join(threadDir, name.slice(consumePrefix.length)));
          if (options?.maxTotalBytes !== undefined) {
            lockedHiddenBytes += await measureDirectoryBytes(path.join(threadDir, name));
          }
          continue;
        }
        if (name.startsWith(evictingPrefix)) {
          if (options?.maxTotalBytes !== undefined) {
            lockedHiddenBytes += await measureDirectoryBytes(path.join(threadDir, name));
          }
          continue;
        }
        if (!abandonedFolderPattern.test(name)) continue;
        const hiddenDir = path.join(threadDir, name);
        try {
          await this.removeBatch(hiddenDir);
        } catch {
          // Retry on the next cleanup pass if a file is still locked.
          if (options?.maxTotalBytes !== undefined) {
            lockedHiddenBytes += await measureDirectoryBytes(hiddenDir);
          }
        }
      }
    }
    const pruneEntry = async (
      directory: string,
    ): Promise<{ status: "removed" } | { status: "staged_locked"; staging: string } | { status: "locked" }> => {
      const staging = path.join(path.dirname(directory), `.pruning-${randomUUID()}`);
      let renamed = false;
      try {
        // Keep partially removed batches out of the listing, and retry their cleanup later.
        this.assertManagedPath(directory);
        await fs.rename(directory, staging);
        renamed = true;
        await this.removeBatch(staging);
        return { status: "removed" };
      } catch {
        // A locked or inaccessible batch must not block other batches or new captures.
        return renamed ? { status: "staged_locked", staging } : { status: "locked" };
      }
    };
    const cutoff = now - days * 86_400_000;
    const { batches, damaged } = await this.scan();
    const survivingBatches: Array<{ batch: BinBatch; locked: boolean }> = [];
    for (const batch of batches) {
      if (!protectedBatches.has(batch.directory) && (Date.parse(batch.at) <= cutoff || batch.items.length === 0)) {
        const outcome = await pruneEntry(batch.directory);
        if (outcome.status === "removed") continue;
        if (outcome.status === "staged_locked") {
          lockedHiddenBytes += batch.items.reduce((sum, item) => sum + item.bytes, 0);
          continue;
        }
        survivingBatches.push({ batch, locked: true });
        continue;
      }
      survivingBatches.push({ batch, locked: false });
    }
    const survivingDamaged: Array<{ directory: string; at: number; locked: boolean }> = [];
    for (const directory of damaged) {
      const at = await damagedBatchTimestamp(directory);
      if (activeConsumes.has(directory)) {
        survivingDamaged.push({ directory, at, locked: true });
        continue;
      }
      if (!protectedBatches.has(directory) && at <= cutoff) {
        const outcome = await pruneEntry(directory);
        if (outcome.status === "removed") continue;
        if (outcome.status === "staged_locked") {
          if (options?.maxTotalBytes !== undefined) {
            lockedHiddenBytes += await measureDirectoryBytes(outcome.staging);
          }
          continue;
        }
        survivingDamaged.push({ directory, at, locked: true });
        continue;
      }
      survivingDamaged.push({ directory, at, locked: false });
    }
    let totalBytes = lockedHiddenBytes;
    const candidates: Array<{ directory: string; at: number; bytes: number }> = [];
    for (const { batch, locked } of survivingBatches) {
      const bytes = batch.items.reduce((sum, item) => sum + item.bytes, 0);
      totalBytes += bytes;
      if (!locked && !protectedBatches.has(batch.directory)) {
        const parsed = Date.parse(batch.at);
        candidates.push({ directory: batch.directory, at: Number.isFinite(parsed) ? parsed : 0, bytes });
      }
    }
    for (const entry of survivingDamaged) {
      const bytes = options?.maxTotalBytes !== undefined ? await measureDirectoryBytes(entry.directory) : 0;
      totalBytes += bytes;
      if (!entry.locked && !protectedBatches.has(entry.directory)) {
        candidates.push({ directory: entry.directory, at: entry.at, bytes });
      }
    }
    // A locked restore may still have a duplicate payload. Retry its specific cleanup
    // before permanently evicting other batches to make room for that duplicate.
    if (options?.maxTotalBytes !== undefined && !(await directories(this.root)).some((name) => restoreCleanupPattern.test(name))) {
      const budget = Math.max(0, options.maxTotalBytes - (options.reserveBytes ?? 0));
      if (totalBytes > budget) {
        candidates.sort((a, b) => a.at - b.at || a.directory.localeCompare(b.directory));
        for (const candidate of candidates) {
          if (totalBytes <= budget) break;
          if ((await pruneEntry(candidate.directory)).status === "removed") {
            totalBytes -= candidate.bytes;
          }
        }
      }
    }
    return { remainingBytes: totalBytes };
  }

  // Two-phase eviction for operations that must not lose older batches if capture or commit fails.
  async stageEviction(
    days: number,
    now = Date.now(),
    protectedBatches: ReadonlySet<string> = new Set(),
    options: { maxTotalBytes: number; reserveBytes?: number },
  ): Promise<StagedEviction> {
    let lockedHiddenBytes = 0;
    const activeConsumes = new Set<string>();
    for await (const { threadDir } of this.threadDirectories()) {
      for (const name of await directories(threadDir)) {
        if (name.startsWith(consumePrefix)) {
          activeConsumes.add(path.join(threadDir, name.slice(consumePrefix.length)));
          lockedHiddenBytes += await measureDirectoryBytes(path.join(threadDir, name));
          continue;
        }
        if (name.startsWith(evictingPrefix)) {
          lockedHiddenBytes += await measureDirectoryBytes(path.join(threadDir, name));
          continue;
        }
        if (!abandonedFolderPattern.test(name)) continue;
        const hiddenDir = path.join(threadDir, name);
        try {
          await this.removeBatch(hiddenDir);
        } catch {
          lockedHiddenBytes += await measureDirectoryBytes(hiddenDir);
        }
      }
    }
    const cutoff = now - days * 86_400_000;
    const { batches, damaged } = await this.scan();
    let totalBytes = lockedHiddenBytes;
    const candidates: Array<{ directory: string; at: number; bytes: number }> = [];
    for (const batch of batches) {
      const bytes = batch.items.reduce((sum, item) => sum + item.bytes, 0);
      totalBytes += bytes;
      if (!protectedBatches.has(batch.directory)) {
        const parsed = Date.parse(batch.at);
        const expired = parsed <= cutoff || batch.items.length === 0;
        candidates.push({ directory: batch.directory, at: expired ? -1 : (Number.isFinite(parsed) ? parsed : 0), bytes });
      }
    }
    for (const directory of damaged) {
      const at = await damagedBatchTimestamp(directory);
      const bytes = await measureDirectoryBytes(directory);
      totalBytes += bytes;
      if (!protectedBatches.has(directory) && !activeConsumes.has(directory)) {
        candidates.push({ directory, at: at <= cutoff ? -1 : at, bytes });
      }
    }
    const budget = Math.max(0, options.maxTotalBytes - (options.reserveBytes ?? 0));
    const staged: Array<{ original: string; staging: string; bytes: number }> = [];
    let projectedBytes = totalBytes;
    if (projectedBytes > budget) {
      candidates.sort((a, b) => a.at - b.at || a.directory.localeCompare(b.directory));
      for (const candidate of candidates) {
        if (projectedBytes <= budget) break;
        const staging = path.join(path.dirname(candidate.directory), `${evictingPrefix}${path.basename(candidate.directory)}`);
        try {
          this.assertManagedPath(candidate.directory);
          await fs.rename(candidate.directory, staging);
          staged.push({ original: candidate.directory, staging, bytes: candidate.bytes });
          projectedBytes -= candidate.bytes;
        } catch {
          // Locked candidate cannot be evicted; try the next oldest.
        }
      }
    }
    const rollback = async (): Promise<void> => {
      const remaining: Array<{ original: string; staging: string; bytes: number }> = [];
      for (const item of staged.toReversed()) {
        try {
          await renameWithWindowsRetry(item.staging, item.original);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            // Leave under .evicting-* so recoverInterruptedEvictions restores it when the lock clears.
            remaining.push(item);
          }
        }
      }
      staged.length = 0;
      staged.push(...remaining.toReversed());
    };
    if (projectedBytes > budget) {
      await rollback();
      return { canFit: false, remainingBytes: totalBytes, commit: async () => {}, rollback: async () => {} };
    }
    return {
      canFit: true,
      remainingBytes: projectedBytes,
      commit: async () => {
        for (const item of staged) {
          const pruning = path.join(path.dirname(item.staging), `.pruning-${randomUUID()}`);
          try {
            await renameWithWindowsRetry(item.staging, pruning);
            await this.removeBatch(pruning);
          } catch {
            // Committed items remain under .pruning-* (or .evicting-* if rename failed) for later recovery/cleanup.
          }
        }
        staged.length = 0;
      },
      rollback,
    };
  }

  async removePendingStaging(): Promise<void> {
    for await (const { threadDir } of this.threadDirectories()) {
      for (const name of await directories(threadDir)) {
        if (!name.startsWith(evictingPrefix) && !name.startsWith(consumePrefix)) continue;
        await this.removeBatch(path.join(threadDir, name));
      }
    }
  }

  async removeBatch(directory: string): Promise<void> {
    this.assertManagedPath(directory);
    await removeTree(directory);
    const thread = path.dirname(directory);
    for (const folder of [thread, path.dirname(thread)]) {
      await rmdirIfEmpty(folder);
    }
  }

  private async recoverInterruptedEvictions(): Promise<void> {
    for await (const { threadDir } of this.threadDirectories()) {
      for (const name of await directories(threadDir)) {
        if (!name.startsWith(evictingPrefix)) continue;
        const batchName = name.slice(evictingPrefix.length);
        if (!batchFolderPattern.test(batchName)) continue;
        const staging = path.join(threadDir, name);
        const original = path.join(threadDir, batchName);
        try {
          this.assertManagedPath(staging);
          this.assertManagedPath(original);
          if (await statIfPresent(original)) continue;
          await renameWithWindowsRetry(staging, original);
        } catch {
          // Preserve under .evicting-* until the lock clears so it is never deleted as .pruning-*.
        }
      }
    }
  }

  private async recoverInterruptedConsumes(): Promise<void> {
    for await (const { threadDir } of this.threadDirectories()) {
      for (const name of await directories(threadDir)) {
        if (!name.startsWith(consumePrefix)) continue;
        const batchName = name.slice(consumePrefix.length);
        if (!batchFolderPattern.test(batchName)) continue;
        await this.finishConsume(path.join(threadDir, batchName), path.join(threadDir, name)).catch(() => {
          // Preserve anything still locked or unverified for the next operation.
        });
      }
    }
  }

  private async finishConsume(directory: string, staging: string): Promise<void> {
    this.assertManagedPath(directory);
    this.assertManagedPath(staging);
    const stagedRecord = path.join(staging, records);
    if (await statIfPresent(stagedRecord)) {
      // The staged record still exists, so the batch's tracking record was never replaced.
      const payloads = path.join(staging, consumePayloads);
      if (await statIfPresent(payloads)) {
        this.assertManagedPath(payloads);
        const record = await readTrackingRecord(directory);
        const names = await fs.readdir(payloads);
        for (const name of names) {
          if (!record?.items.some((item) => item.name === name)) {
            throw new Error("The saved item no longer matches the batch's tracking record.");
          }
          const target = path.join(directory, name);
          await renameWithWindowsRetry(path.join(payloads, name), target, {
            verifyBeforeFirstAttempt: true,
            verifyUnchanged: async () => {
              this.assertManagedPath(directory);
              if (await statIfPresent(target)) throw new Error("An item already exists at the saved location.");
            },
          });
        }
      }
    } else if (await statIfPresent(directory)) {
      // The tracking record is authoritative. Rebuild the readable index after committing it.
      const record = await readBatchRecord(directory);
      if (record === undefined) throw new Error("The batch's tracking record could not be verified.");
      const stagedSource = path.join(staging, sourceList);
      await fs.rm(stagedSource, { force: true });
      await fs.writeFile(stagedSource, sourceText(record), { flag: "wx", mode: 0o600 });
      await renameWithWindowsRetry(stagedSource, path.join(directory, sourceList));
    }
    await removeTree(staging);
  }

  async saveRestoreCleanup(byBatch: ReadonlyMap<BinBatch, ReadonlySet<string>>): Promise<string> {
    const staging = await fs.mkdtemp(path.join(this.root, ".restore-writing-"));
    const directory = path.join(this.root, ".restored-" + randomUUID());
    try {
      const entries = [...byBatch].map(([batch, ids]) => ({ directory: batch.directory, ids: [...ids] }));
      await fs.writeFile(path.join(staging, records), JSON.stringify(entries), { flag: "wx", mode: 0o600 });
      await renameWithWindowsRetry(staging, directory);
      return directory;
    } finally {
      await removeTree(staging).catch(() => {});
    }
  }

  async finishRestoreCleanup(cleanup: string): Promise<void> {
    this.assertManagedPath(cleanup);
    const record = path.join(cleanup, records);
    this.assertManagedPath(record);
    if (!await statIfPresent(record)) {
      await removeTree(cleanup);
      return;
    }
    const entries = restoreCleanupSchema.parse(JSON.parse(await fs.readFile(record, "utf8")));
    let pending = false;
    for (const { directory, ids } of entries) {
      try {
        const [date, thread, batch, extra] = path.relative(this.root, directory).split(path.sep);
        if (!date || !/^\d{4}-\d{2}-\d{2}$/u.test(date) || !thread || thread.startsWith(".") ||
            !batch || !batchFolderPattern.test(batch) || extra !== undefined) {
          throw new Error("Invalid Recycle Bin restore cleanup location.");
        }
        this.assertManagedPath(directory);
        const consuming = path.join(path.dirname(directory), consumePrefix + batch);
        if (await statIfPresent(consuming)) {
          pending = true;
          continue;
        }
        const live = await readBatchRecord(directory);
        if (live !== undefined) {
          const count = await this.consume({ ...live, directory }, new Set(ids), { transactional: true });
          if (await statIfPresent(consuming)) {
            pending = true;
          } else if (count === live.items.length) {
            await this.removeBatch(directory);
          }
        } else if (await statIfPresent(directory)) {
          throw new Error("The batch's tracking record could not be verified.");
        }
      } catch {
        pending = true;
      }
    }
    if (pending) throw new Error("Restored items could not be removed from the Recycle Bin.");
    await removeTree(cleanup);
  }

  async consume(
    batch: BatchRecord & { directory: string },
    ids: ReadonlySet<string>,
    options?: { transactional?: boolean },
  ): Promise<number> {
    const selected = batch.items.filter((item) => ids.has(item.id));
    if (selected.length === 0) return 0;
    this.assertManagedPath(batch.directory);
    const live = await readBatchRecord(batch.directory);
    if (live === undefined || JSON.stringify(live) !== JSON.stringify(batchSchema.parse(batch))) {
      throw new Error("The batch changed. Refresh the Recycle Bin and try again.");
    }
    if (selected.length === batch.items.length && options?.transactional !== true) {
      await this.removeBatch(batch.directory);
    } else {
      const staging = path.join(path.dirname(batch.directory), consumePrefix + path.basename(batch.directory));
      const payloads = path.join(staging, consumePayloads);
      const stagedRecord = path.join(staging, records);
      await fs.mkdir(staging, { mode: 0o700 });
      try {
        const remaining = batch.items.filter((item) => !ids.has(item.id));
        await fs.writeFile(stagedRecord, JSON.stringify(batchSchema.parse({ ...batch, items: remaining }), null, 2) + "\n",
          { flag: "wx", mode: 0o600 });
        await fs.mkdir(payloads, { mode: 0o700 });
        for (const item of selected) {
          await renameWithWindowsRetry(path.join(batch.directory, item.name), path.join(payloads, item.name));
        }
        // Publishing the record commits the removal. Until then, the staged payloads are recoverable.
        await renameWithWindowsRetry(stagedRecord, path.join(batch.directory, records));
      } catch (error) {
        try {
          await this.finishConsume(batch.directory, staging);
        } catch {
          throw new Error(`Could not finish removing the selected items. Recovery files remain at ${staging}.`, { cause: error });
        }
        throw error;
      }
      await this.finishConsume(batch.directory, staging).catch(() => {
        // The removal is committed. Refresh the source index and clean up when the lock clears.
      });
    }
    return selected.length;
  }

  private async writeRecords(directory: string, record: BatchRecord): Promise<void> {
    const recordFile = path.join(directory, records);
    const sourceFile = path.join(directory, sourceList);
    const id = randomUUID();
    const tempRecord = `${recordFile}.${id}`;
    const tempSource = `${sourceFile}.${id}`;
    try {
      await fs.writeFile(tempRecord, JSON.stringify(batchSchema.parse(record), null, 2) + "\n", { flag: "wx", mode: 0o600 });
      await fs.writeFile(tempSource, sourceText(record), { flag: "wx", mode: 0o600 });
      await renameWithWindowsRetry(tempRecord, recordFile);
      await renameWithWindowsRetry(tempSource, sourceFile);
    } finally {
      await fs.rm(tempRecord, { force: true }).catch(() => {});
      await fs.rm(tempSource, { force: true }).catch(() => {});
    }
  }

  async capture(context: BinContext, captures: readonly BinCapture[], verify: () => void | Promise<void>, now = new Date()): Promise<BinBatch> {
    const [date, clock] = localDateAndTime(now);
    const sessionSuffix = createHash("sha256").update(context.session).digest("hex").slice(0, 10);
    const thread = `${safeFolderName(context.title ?? "")} (${sessionSuffix})`;
    const timestamp = `${clock} (${randomUUID()})`;
    const parent = path.join(this.root, date, thread);
    const directory = path.join(parent, timestamp);
    this.assertManagedPath(parent);
    await fs.mkdir(parent, { recursive: true, mode: 0o700 });
    const temporary = await fs.mkdtemp(path.join(parent, ".writing-"));
    const items: BinItem[] = [];
    const taken = new Set([sourceList, records]);
    try {
      for (const capture of captures) {
        const basename = path.basename(capture.original);
        let name = basename;
        for (let suffix = 2; taken.has(name.toLowerCase()); suffix++) {
          name = `${suffix}-${basename}`;
        }
        taken.add(name.toLowerCase());
        const { original, kind, bytes } = capture;
        await copyItem(capture.source ?? original, path.join(temporary, name), capture.excluded);
        items.push({ id: randomUUID(), original, name, kind, bytes });
      }
      const record = { at: now.toISOString(), context, items };
      await this.writeRecords(temporary, record);
      await renameWithWindowsRetry(temporary, directory, {
        verifyUnchanged: async () => {
          this.assertManagedPath(parent);
          if (await statIfPresent(directory)) throw new Error("A batch already exists at the save location.");
          await verify();
        },
        verifyBeforeFirstAttempt: true,
      });
      return { ...record, date, thread, timestamp, directory };
    } finally {
      await removeTree(temporary).catch(() => {});
    }
  }
}

export function inBinScope(batch: BinBatch, scope: BinScope, context: BinContext): boolean {
  return scope === "all" || (scope === "session" ? batch.context.session === context.session :
    path.relative(batch.context.project, context.project) === "");
}

export async function copyItem(source: string, destination: string, excluded?: ReadonlySet<string>): Promise<void> {
  await fs.cp(source, destination, {
    recursive: true,
    force: false,
    errorOnExist: true,
    verbatimSymlinks: true,
    preserveTimestamps: true,
    ...(excluded === undefined ? {} : { filter: (entry: string) => !excluded.has(entry) && !isGitPath(entry) }),
  });
}
