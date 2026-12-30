import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { z } from "zod";
import { throwIfAborted } from "./abort.js";
import { hasWindowsAlternateDataStream, type Workspace } from "./workspace.js";

export const TURN_FILE_ID = /^\d{13}-[a-f0-9-]{36}$/u;
export const TURN_FILE_HISTORY_LIMIT = 10;
export const MAX_TURN_FILE_CHECKPOINT_BYTES = 32 * 1024 * 1024;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_PATHS = 200;
const MAX_FILE_DATA_CHARS = MAX_TURN_FILE_CHECKPOINT_BYTES - 256 * 1024;
const STORAGE_LIMIT_ISSUE = "Turn reached the checkpoint storage limit.";

const fileStateSchema = z.object({
  bytes: z.base64().max(Math.ceil(MAX_FILE_BYTES / 3) * 4),
  mode: z.number().int().min(0).max(0o7777),
  encoding: z.enum(["raw", "gzip"]).optional(),
}).nullable();

const checkpointSchema = z.object({
  id: z.string().regex(TURN_FILE_ID),
  cwd: z.string().refine(path.isAbsolute),
  files: z.array(z.object({
    path: z.string().refine(path.isAbsolute),
    before: fileStateSchema.optional(),
    after: fileStateSchema.optional(),
    issue: z.string().optional(),
  })).max(MAX_PATHS),
  incomplete: z.boolean(),
  omittedPaths: z.boolean().optional(),
});

export type TurnFileCheckpoint = z.infer<typeof checkpointSchema>;
export type TurnFileState = z.infer<typeof fileStateSchema>;
type TurnFile = TurnFileCheckpoint["files"][number];

export function isTurnFileComplete(file: TurnFile): boolean {
  return file.issue === undefined && file.before !== undefined && file.after !== undefined;
}

export function parseTurnFileCheckpoint(text: string, id: string): TurnFileCheckpoint {
  const parsed = checkpointSchema.parse(JSON.parse(text));
  if (parsed.id !== id || new Set(parsed.files.map((file) => pathKey(file.path))).size !== parsed.files.length) {
    throw new Error("Invalid turn file checkpoint.");
  }
  return parsed;
}

function pathKey(filePath: string): string {
  return process.platform === "win32" ? filePath.toLowerCase() : filePath;
}

export function validateTurnFilePath(workspace: Workspace, filePath: string): void {
  if (!isInTurnFileScope(workspace, filePath) || pathKey(workspace.resolve(filePath, "write")) !== pathKey(filePath)) {
    throw new Error("Path is outside the checkpoint scope or now resolves to a different file.");
  }
}

function isInTurnFileScope(workspace: Workspace, filePath: string): boolean {
  return path.isAbsolute(filePath) && workspace.contains(filePath) &&
    !filePath.split(path.sep).some((segment) => segment.toLowerCase() === ".git") &&
    !hasWindowsAlternateDataStream(filePath);
}

export function decodeTurnFileBytes(state: TurnFileState): Buffer | null {
  if (state === null) return null;
  const payload = Buffer.from(state.bytes, "base64");
  if (state.encoding === "gzip") {
    return zlib.gunzipSync(payload, { maxOutputLength: MAX_FILE_BYTES });
  }
  if (payload.length > MAX_FILE_BYTES) {
    throw new Error("Checkpoint file snapshot exceeds the 8 MiB limit.");
  }
  return payload;
}

export async function decodeTurnFileBytesAsync(state: TurnFileState): Promise<Buffer | null> {
  if (state === null) return null;
  const payload = Buffer.from(state.bytes, "base64");
  if (state.encoding === "gzip") {
    return await new Promise<Buffer>((resolve, reject) => {
      zlib.gunzip(payload, { maxOutputLength: MAX_FILE_BYTES }, (error, result) => {
        if (error !== null) reject(error);
        else resolve(result);
      });
    });
  }
  if (payload.length > MAX_FILE_BYTES) {
    throw new Error("Checkpoint file snapshot exceeds the 8 MiB limit.");
  }
  return payload;
}

export function sameTurnFileState(left: TurnFileState, right: TurnFileState): boolean {
  if (left === right) return true;
  if (left === null || right === null || left.mode !== right.mode) return false;
  const leftEnc = left.encoding ?? "raw";
  const rightEnc = right.encoding ?? "raw";
  if (leftEnc === rightEnc && left.bytes === right.bytes) return true;
  if (leftEnc === "raw" && rightEnc === "raw") return false;
  const leftBuf = decodeTurnFileBytes(left);
  const rightBuf = decodeTurnFileBytes(right);
  return leftBuf !== null && rightBuf !== null && leftBuf.equals(rightBuf);
}

function encodeTurnFileState(bytes: Buffer, mode: number): NonNullable<TurnFileState> {
  if (bytes.length > 0) {
    const compressed = zlib.gzipSync(bytes, { level: 1 });
    if (compressed.length < bytes.length) {
      return { bytes: compressed.toString("base64"), mode, encoding: "gzip" };
    }
  }
  return { bytes: bytes.toString("base64"), mode };
}

function sameFileStat(left: BigIntStats | undefined, right: BigIntStats | undefined): boolean {
  return left !== undefined && right !== undefined &&
    left.dev === right.dev && left.ino === right.ino && left.mode === right.mode &&
    left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

async function statForNoopCheck(
  filePath: string,
  lstat: (target: string) => Promise<BigIntStats>,
): Promise<BigIntStats | null | undefined> {
  try {
    return await lstat(filePath);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
  }
}

function sameNoopStat(left: BigIntStats | null | undefined, right: BigIntStats | null | undefined): boolean {
  if (left === undefined || right === undefined) return false;
  if (left === null || right === null) return left === right;
  return sameFileStat(left, right);
}

export async function readTurnFileState(workspace: Workspace, filePath: string): Promise<TurnFileState> {
  validateTurnFilePath(workspace, filePath);
  const stat = await fs.lstat(filePath, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (stat === undefined) return null;
  if (!stat.isFile()) throw new Error("Checkpoint requires a regular file.");
  if (stat.size > MAX_FILE_BYTES) throw new Error("File exceeds the 8 MiB checkpoint limit.");
  const openFlags = process.platform !== "win32" && typeof constants.O_NONBLOCK === "number"
    ? constants.O_RDONLY | constants.O_NONBLOCK
    : "r";
  const handle = await fs.open(filePath, openFlags);
  try {
    const initial = await handle.stat({ bigint: true });
    const matches = (other: typeof stat): boolean =>
      other.isFile() && other.dev === stat.dev && other.ino === stat.ino &&
      other.mode === stat.mode && other.size === stat.size && other.mtimeNs === stat.mtimeNs &&
      other.ctimeNs === stat.ctimeNs;
    if (!matches(initial)) throw new Error("File changed during checkpoint capture.");
    const bytes = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) throw new Error("File changed during checkpoint capture.");
      offset += bytesRead;
    }
    validateTurnFilePath(workspace, filePath);
    if (!matches(await fs.lstat(filePath, { bigint: true }))) throw new Error("File changed during checkpoint capture.");
    return encodeTurnFileState(bytes, process.platform === "win32" ? 0 : Number(stat.mode & 0o7777n));
  } finally {
    await handle.close();
  }
}

export class TurnFileRecorder {
  readonly id = `${Date.now()}-${randomUUID()}`;
  private files = new Map<string, TurnFile>();
  private droppedPaths = new Map<string, string>();
  private omittedPaths = false;
  private fileDataChars = 0;
  private queue = Promise.resolve();

  private readonly maxCheckpointBytes: number;
  private readonly maxFileDataChars: number;
  private readonly statEntry: (filePath: string) => Promise<BigIntStats>;

  constructor(
    private readonly workspace: Workspace,
    private readonly save: (id: string, text: string | undefined) => Promise<void>,
    options?: {
      maxCheckpointBytes?: number;
      maxFileDataChars?: number;
      lstat?: (filePath: string) => Promise<BigIntStats>;
    },
  ) {
    this.maxCheckpointBytes = options?.maxCheckpointBytes ?? MAX_TURN_FILE_CHECKPOINT_BYTES;
    this.maxFileDataChars = options?.maxFileDataChars ?? MAX_FILE_DATA_CHARS;
    this.statEntry = options?.lstat ?? ((filePath) => fs.lstat(filePath, { bigint: true }));
  }

  get hasCheckpoint(): boolean {
    return this.omittedPaths || this.files.size > 0;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const work = this.queue.then(fn);
    this.queue = work.then(() => undefined, () => undefined);
    return work;
  }

  private async capture(file: TurnFile): Promise<TurnFileState | undefined> {
    try {
      return await readTurnFileState(this.workspace, file.path);
    } catch (error) {
      this.clearFileData(file);
      file.issue = error instanceof Error ? error.message : String(error);
      return undefined;
    }
  }

  private clearFileData(file: TurnFile): void {
    this.fileDataChars -= file.before?.bytes.length ?? 0;
    this.fileDataChars -= file.after?.bytes.length ?? 0;
    delete file.before;
    delete file.after;
  }

  private setState(
    file: TurnFile,
    key: "before" | "after",
    state: TurnFileState | undefined,
    evictableNewKeys?: readonly string[],
  ): void {
    this.fileDataChars -= file[key]?.bytes.length ?? 0;
    delete file[key];
    const length = state?.bytes.length ?? 0;
    if (this.fileDataChars + length > this.maxFileDataChars && evictableNewKeys !== undefined) {
      // Preserve previously captured files ahead of newly added entries in the same batch.
      for (let i = evictableNewKeys.length - 1; i >= 0 && this.fileDataChars + length > this.maxFileDataChars; i--) {
        const candidate = this.files.get(evictableNewKeys[i]!);
        if (candidate === undefined || candidate === file) continue;
        if (candidate.before === undefined && candidate.after === undefined) continue;
        this.clearFileData(candidate);
        candidate.issue ??= STORAGE_LIMIT_ISSUE;
      }
    }
    if (this.fileDataChars + length > this.maxFileDataChars) {
      // Free any partial snapshot on this overflowing file so later small edits keep room.
      this.clearFileData(file);
      file.issue = STORAGE_LIMIT_ISSUE;
      return;
    }
    if (state !== undefined) file[key] = state;
    this.fileDataChars += length;
  }

  private async persist(
    preferredEvictKeys: readonly string[] = [],
    newEntryKeys: readonly string[] = [],
  ): Promise<void> {
    if (!this.hasCheckpoint) return this.save(this.id, undefined);
    const checkpoint = (): TurnFileCheckpoint => {
      const files = [...this.files.values()];
      return {
        id: this.id,
        cwd: this.workspace.cwd,
        files,
        incomplete: this.omittedPaths || files.some((file) => !isTurnFileComplete(file)),
        omittedPaths: this.omittedPaths,
      };
    };
    let text = JSON.stringify(checkpoint());
    if (Buffer.byteLength(text) > this.maxCheckpointBytes) {
      const stripPayload = (key: string): boolean => {
        const entry = this.files.get(key);
        if (entry === undefined || (entry.before === undefined && entry.after === undefined)) return false;
        // Clone before mutating so a failed save() can roll back previousFiles cleanly.
        const next: TurnFile = { ...entry };
        this.clearFileData(next);
        next.issue ??= STORAGE_LIMIT_ISSUE;
        this.files.set(key, next);
        return true;
      };
      const dropEntry = (key: string): boolean => {
        const entry = this.files.get(key);
        if (entry === undefined) return false;
        this.fileDataChars -= (entry.before?.bytes.length ?? 0) + (entry.after?.bytes.length ?? 0);
        this.files.delete(key);
        this.droppedPaths.set(key, entry.issue ?? STORAGE_LIMIT_ISSUE);
        return true;
      };

      const newOrder: string[] = [];
      const seenNew = new Set<string>();
      for (let i = newEntryKeys.length - 1; i >= 0; i--) {
        const key = newEntryKeys[i]!;
        if (!seenNew.has(key) && this.files.has(key)) {
          seenNew.add(key);
          newOrder.push(key);
        }
      }

      const existingTouchedOrder: string[] = [];
      const seenTouched = new Set<string>(seenNew);
      for (let i = preferredEvictKeys.length - 1; i >= 0; i--) {
        const key = preferredEvictKeys[i]!;
        if (!seenTouched.has(key) && this.files.has(key)) {
          seenTouched.add(key);
          existingTouchedOrder.push(key);
        }
      }

      // 1. Drop newly added entries that are already unrestorable before stripping usable new snapshots.
      const newUnrestorableOrder = newOrder.filter((key) => this.files.get(key)?.issue !== undefined);
      const newUsableOrder = newOrder.filter((key) => this.files.get(key)?.issue === undefined);
      for (const key of newUnrestorableOrder) {
        if (Buffer.byteLength(text) <= this.maxCheckpointBytes) break;
        if (dropEntry(key)) {
          this.omittedPaths = true;
          text = JSON.stringify(checkpoint());
        }
      }

      // 2. Strip snapshot payloads from usable newly added entries.
      for (const key of newUsableOrder) {
        if (Buffer.byteLength(text) <= this.maxCheckpointBytes) break;
        if (stripPayload(key)) text = JSON.stringify(checkpoint());
      }

      // 3. Drop newly added entries before evicting payloads from any previously captured file.
      if (Buffer.byteLength(text) > this.maxCheckpointBytes && newUsableOrder.length > 0) {
        for (const key of newUsableOrder) {
          if (Buffer.byteLength(text) <= this.maxCheckpointBytes) break;
          if (dropEntry(key)) {
            this.omittedPaths = true;
            text = JSON.stringify(checkpoint());
          }
        }
      }

      // 4. Only if still over budget, evict payloads from touched existing entries, then remaining older entries.
      const remainingOrder: string[] = [];
      const seenAll = new Set<string>(seenTouched);
      const allKeys = [...this.files.keys()];
      for (let i = allKeys.length - 1; i >= 0; i--) {
        const key = allKeys[i]!;
        if (!seenAll.has(key)) {
          seenAll.add(key);
          remainingOrder.push(key);
        }
      }
      const existingOrder = [...existingTouchedOrder, ...remainingOrder];
      for (const key of existingOrder) {
        if (Buffer.byteLength(text) <= this.maxCheckpointBytes) break;
        if (stripPayload(key)) text = JSON.stringify(checkpoint());
      }
      if (Buffer.byteLength(text) > this.maxCheckpointBytes) {
        for (const key of existingOrder) {
          if (Buffer.byteLength(text) <= this.maxCheckpointBytes) break;
          if (dropEntry(key)) {
            this.omittedPaths = true;
            text = JSON.stringify(checkpoint());
          }
        }
      }
    }
    await this.save(this.id, text);
  }

  private collectIntactNonTargets(
    source: ReadonlyMap<string, TurnFile>,
    targets: ReadonlyMap<string, string>,
  ): Map<string, string> {
    const intact = new Map<string, string>();
    for (const [key, entry] of source) {
      if (!targets.has(key) && isTurnFileComplete(entry)) intact.set(key, entry.path);
    }
    return intact;
  }

  private recordEvictedEarlier(
    intactBefore: ReadonlyMap<string, string>,
    evicted: Map<string, string>,
  ): void {
    for (const [key, filePath] of intactBefore) {
      const after = this.files.get(key);
      if (after === undefined || !isTurnFileComplete(after)) {
        evicted.set(key, filePath);
      }
    }
  }

  private buildIssueWarning(
    targets: ReadonlyMap<string, string>,
    evictedEarlier: ReadonlyMap<string, string>,
  ): string | undefined {
    const issues: Array<{ display: string; reason: string }> = [];
    const seen = new Set<string>();
    const addIssue = (key: string, filePath: string, reason: string): void => {
      if (seen.has(key)) return;
      seen.add(key);
      issues.push({
        display: this.workspace.display(filePath),
        reason: reason.replace(/\.+$/u, ""),
      });
    };
    for (const [key, filePath] of targets) {
      const droppedReason = this.droppedPaths.get(key);
      if (droppedReason !== undefined) {
        addIssue(key, filePath, droppedReason);
        continue;
      }
      const entry = this.files.get(key);
      if (entry !== undefined && !isTurnFileComplete(entry)) {
        addIssue(key, entry.path, entry.issue ?? "Checkpoint capture did not complete.");
      }
    }
    for (const [key, filePath] of evictedEarlier) {
      const droppedReason = this.droppedPaths.get(key);
      if (droppedReason !== undefined) {
        addIssue(key, filePath, droppedReason);
        continue;
      }
      const entry = this.files.get(key);
      if (entry === undefined || !isTurnFileComplete(entry)) {
        addIssue(key, filePath, entry?.issue ?? STORAGE_LIMIT_ISSUE);
      }
    }
    if (issues.length === 0) return undefined;
    if (issues.length === 1) {
      const { display, reason } = issues[0]!;
      return `Warning: Turn checkpoint is incomplete; ${JSON.stringify(display)} cannot be restored from this turn's checkpoint (${reason}).`;
    }
    const preview = issues
      .slice(0, 3)
      .map(({ display, reason }) => `${JSON.stringify(display)} (${reason})`)
      .join(", ");
    const extra = issues.length > 3 ? `, and ${issues.length - 3} more` : "";
    return `Warning: Turn checkpoint is incomplete; ${issues.length} paths cannot be restored from this turn's checkpoint: ${preview}${extra}.`;
  }

  async record(
    paths: readonly string[],
    signal: AbortSignal,
    mutate: () => Promise<void>,
    warn: (message: string) => void,
    unrestorablePaths: readonly string[] = [],
  ): Promise<void> {
    const targets = new Map(paths.filter((filePath) => isInTurnFileScope(this.workspace, filePath))
      .map((filePath) => [pathKey(filePath), filePath]));
    const unrestorable = new Set<string>();
    for (const filePath of unrestorablePaths) {
      if (!path.isAbsolute(filePath) || !this.workspace.contains(filePath)) continue;
      const key = pathKey(filePath);
      unrestorable.add(key);
      targets.set(key, filePath);
    }
    if (targets.size === 0) return mutate();
    const evictedEarlier = new Map<string, string>();
    const preEvictedRestore = new Map<string, {
      previous: TurnFile;
      afterPrePersist: TurnFile | undefined;
      droppedInPre: boolean;
    }>();
    const targetNoopSnapshots = new Map<string, {
      filePath: string;
      previous: TurnFile | undefined;
      afterPrePersist: TurnFile | undefined;
      droppedInPre: boolean;
      preStat: BigIntStats | null | undefined;
    }>();
    const recorded = await this.enqueue(async () => {
      throwIfAborted(signal);
      const previousFiles = new Map(this.files);
      const previousDroppedPaths = new Map(this.droppedPaths);
      const previousDataChars = this.fileDataChars;
      const previouslyOmittedPaths = this.omittedPaths;
      const intactBeforePre = this.collectIntactNonTargets(previousFiles, targets);
      const touched: Array<{
        file: TurnFile;
        current: TurnFileState | undefined;
        newUnrestorable?: boolean;
        isNew?: boolean;
      }> = [];
      for (const [key, filePath] of targets) {
        if (this.droppedPaths.has(key)) {
          this.omittedPaths = true;
          continue;
        }
        const previous = this.files.get(key);
        if (previous === undefined && this.files.size >= MAX_PATHS) {
          this.droppedPaths.set(key, `Turn exceeded the ${MAX_PATHS}-file checkpoint limit.`);
          this.omittedPaths = true;
          continue;
        }
        const file = previous === undefined ? { path: filePath } : { ...previous };
        if (unrestorable.has(key)) {
          this.clearFileData(file);
          file.issue ??= "A turn checkpoint cannot restore this folder entry.";
          this.files.set(key, file);
          touched.push({ file, current: undefined, newUnrestorable: previous === undefined, isNew: previous === undefined });
          continue;
        }
        let current: TurnFileState | undefined;
        if (file.issue === undefined) {
          current = await this.capture(file);
          if (file.issue === undefined) {
            if (previous === undefined) {
              this.setState(file, "before", current);
            } else if (current !== undefined && (file.after === undefined || !sameTurnFileState(file.after, current))) {
              this.clearFileData(file);
              file.issue = "File changed between tool calls in this turn.";
            }
            if (file.issue === undefined) {
              this.setState(file, "after", undefined);
            }
          }
        }
        this.files.set(key, file);
        touched.push({ file, current, isNew: previous === undefined });
      }
      const touchedKeys = touched.map(({ file }) => pathKey(file.path));
      const newEntryKeys = touched.filter((entry) => entry.isNew === true).map(({ file }) => pathKey(file.path));
      try {
        await this.persist(touchedKeys, newEntryKeys);
      } catch (error) {
        this.files = previousFiles;
        this.droppedPaths = previousDroppedPaths;
        this.fileDataChars = previousDataChars;
        this.omittedPaths = previouslyOmittedPaths;
        throw new Error("Could not save the file checkpoint before editing. The file operation did not run.", { cause: error });
      }
      this.recordEvictedEarlier(intactBeforePre, evictedEarlier);
      for (const key of evictedEarlier.keys()) {
        const previous = previousFiles.get(key);
        if (previous !== undefined) {
          preEvictedRestore.set(key, {
            previous,
            afterPrePersist: this.files.get(key),
            droppedInPre: !previousDroppedPaths.has(key) && this.droppedPaths.has(key),
          });
        }
      }
      for (const [key, filePath] of targets) {
        if (unrestorable.has(key)) continue;
        const droppedInPre = !previousDroppedPaths.has(key) && this.droppedPaths.has(key);
        const afterPrePersist = this.files.get(key);
        if (droppedInPre || afterPrePersist === undefined || afterPrePersist.issue !== undefined) {
          targetNoopSnapshots.set(key, {
            filePath,
            previous: previousFiles.get(key),
            afterPrePersist,
            droppedInPre,
            preStat: await statForNoopCheck(filePath, this.statEntry),
          });
        }
      }
      return touched;
    });
    let succeeded = false;
    try {
      throwIfAborted(signal);
      await mutate();
      succeeded = true;
    } finally {
      let issueWarning: string | undefined;
      let saveFailed = false;
      await this.enqueue(async () => {
        const entryDataChars = (entry: TurnFile | undefined): number =>
          (entry?.before?.bytes.length ?? 0) + (entry?.after?.bytes.length ?? 0);
        const restoredNoopKeys = new Set<string>();
        if (!succeeded && targetNoopSnapshots.size > 0) {
          for (const [key, snap] of targetNoopSnapshots) {
            const currentEntry = this.files.get(key);
            if (currentEntry !== snap.afterPrePersist) continue;
            if (snap.droppedInPre && !this.droppedPaths.has(key)) continue;
            const postStat = await statForNoopCheck(snap.filePath, this.statEntry);
            if (!sameNoopStat(snap.preStat, postStat)) continue;
            this.fileDataChars -= entryDataChars(currentEntry);
            if (snap.droppedInPre) this.droppedPaths.delete(key);
            if (snap.previous === undefined) {
              this.files.delete(key);
            } else {
              this.files.set(key, snap.previous);
              this.fileDataChars += entryDataChars(snap.previous);
            }
            restoredNoopKeys.add(key);
          }
          this.omittedPaths = this.droppedPaths.size > 0;
        }
        const touchedKeys = recorded.map(({ file }) => pathKey(file.path));
        const newEntryKeys = recorded.filter((entry) => entry.isNew === true).map(({ file }) => pathKey(file.path));
        // Process previously captured files before newly added entries so a revisited intact file is not displaced.
        const orderedRecorded = [
          ...recorded.filter((entry) => entry.isNew !== true),
          ...recorded.filter((entry) => entry.isNew === true),
        ];
        const intactBeforePost = this.collectIntactNonTargets(this.files, targets);
        let allTargetsUnchanged = !succeeded;
        for (const [key] of targets) {
          if (targetNoopSnapshots.has(key) && !restoredNoopKeys.has(key)) {
            allTargetsUnchanged = false;
          }
        }
        for (const { file, current, newUnrestorable, isNew } of orderedRecorded) {
          const key = pathKey(file.path);
          if (restoredNoopKeys.has(key)) continue;
          if (this.files.get(key) !== file) {
            allTargetsUnchanged = false;
            continue;
          }
          if (file.issue !== undefined) {
            // A failure before the entry was modified or removed does not make it unrecoverable.
            if (!succeeded && newUnrestorable) {
              const remainingEntry = await fs.lstat(file.path).catch(() => undefined);
              if (remainingEntry !== undefined) {
                this.files.delete(key);
                continue;
              }
            }
            allTargetsUnchanged = false;
            continue;
          }
          const after = await this.capture(file);
          if (file.issue !== undefined) {
            allTargetsUnchanged = false;
            continue;
          }
          if (!succeeded && current !== undefined && after !== undefined && !sameTurnFileState(current, after)) {
            this.clearFileData(file);
            file.issue = "File changed while the tool failed. The checkpoint cannot attribute this change to the turn.";
            allTargetsUnchanged = false;
            continue;
          }
          // Check unchanged equality before charging `after` against maxFileDataChars so reverting an edit near the cap succeeds cleanly.
          if (file.before !== undefined && after !== undefined && sameTurnFileState(file.before, after)) {
            this.clearFileData(file);
            this.files.delete(key);
            continue;
          }
          this.setState(file, "after", after, isNew ? undefined : newEntryKeys);
          if (file.issue !== undefined) allTargetsUnchanged = false;
        }
        if (allTargetsUnchanged && preEvictedRestore.size > 0) {
          for (const [key, saved] of preEvictedRestore) {
            const currentEntry = this.files.get(key);
            if (currentEntry !== saved.afterPrePersist) continue;
            this.fileDataChars -= entryDataChars(currentEntry);
            if (saved.droppedInPre) this.droppedPaths.delete(key);
            this.files.set(key, saved.previous);
            this.fileDataChars += entryDataChars(saved.previous);
            evictedEarlier.delete(key);
          }
          this.omittedPaths = this.droppedPaths.size > 0;
        }
        await this.persist(touchedKeys, newEntryKeys);
        this.recordEvictedEarlier(intactBeforePost, evictedEarlier);
        issueWarning = this.buildIssueWarning(targets, evictedEarlier);
      }).catch(() => {
        saveFailed = true;
        warn("Could not finish saving the file checkpoint. Review the working files before relying on this turn's checkpoint.");
      });
      if (!saveFailed && issueWarning !== undefined) {
        warn(issueWarning);
      }
    }
  }
}
