import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { z } from "zod";
import { throwIfAborted } from "./abort.js";
import type { Workspace } from "./workspace.js";

export const TURN_FILE_ID = /^\d{13}-[a-f0-9-]{36}$/u;
export const TURN_FILE_HISTORY_LIMIT = 10;
export const MAX_TURN_FILE_CHECKPOINT_BYTES = 32 * 1024 * 1024;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_PATHS = 200;
const MAX_FILE_DATA_CHARS = MAX_TURN_FILE_CHECKPOINT_BYTES - 256 * 1024;

const fileStateSchema = z.object({
  bytes: z.base64().max(Math.ceil(MAX_FILE_BYTES / 3) * 4),
  mode: z.number().int().min(0).max(0o7777),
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
});

export type TurnFileCheckpoint = z.infer<typeof checkpointSchema>;
export type TurnFileState = z.infer<typeof fileStateSchema>;
type TurnFile = TurnFileCheckpoint["files"][number];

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
    (process.platform !== "win32" || !filePath.slice(path.parse(filePath).root.length).includes(":"));
}

export function sameTurnFileState(left: TurnFileState, right: TurnFileState): boolean {
  return left === right || (left !== null && right !== null && left.mode === right.mode && left.bytes === right.bytes);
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
  const handle = await fs.open(filePath, "r");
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
    return { bytes: bytes.toString("base64"), mode: process.platform === "win32" ? 0 : Number(stat.mode & 0o7777n) };
  } finally {
    await handle.close();
  }
}

export class TurnFileRecorder {
  readonly id = `${Date.now()}-${randomUUID()}`;
  private files = new Map<string, TurnFile>();
  private incomplete = false;
  private fileDataChars = 0;
  private queue = Promise.resolve();

  constructor(
    private readonly workspace: Workspace,
    private readonly save: (id: string, text: string | undefined) => Promise<void>,
  ) {}

  get hasCheckpoint(): boolean {
    return this.incomplete || this.files.size > 0;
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
      file.issue = error instanceof Error ? error.message : String(error);
      return undefined;
    }
  }

  private setState(file: TurnFile, key: "before" | "after", state: TurnFileState | undefined): void {
    this.fileDataChars -= file[key]?.bytes.length ?? 0;
    delete file[key];
    const length = state?.bytes.length ?? 0;
    if (this.fileDataChars + length > MAX_FILE_DATA_CHARS) {
      file.issue = "Turn reached the checkpoint storage limit.";
      return;
    }
    if (state !== undefined) file[key] = state;
    this.fileDataChars += length;
  }

  private async persist(): Promise<void> {
    if (!this.hasCheckpoint) return this.save(this.id, undefined);
    const checkpoint = (): TurnFileCheckpoint => ({
      id: this.id, cwd: this.workspace.cwd, files: [...this.files.values()], incomplete: this.incomplete,
    });
    let text = JSON.stringify(checkpoint());
    if (Buffer.byteLength(text) > MAX_TURN_FILE_CHECKPOINT_BYTES) {
      this.incomplete = true;
      this.files.clear();
      this.fileDataChars = 0;
      text = JSON.stringify(checkpoint());
    }
    await this.save(this.id, text);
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
    const recorded = await this.enqueue(async () => {
      throwIfAborted(signal);
      const previousFiles = new Map(this.files);
      const previousDataChars = this.fileDataChars;
      const previouslyIncomplete = this.incomplete;
      const touched: Array<{ file: TurnFile; current: TurnFileState | undefined; newUnrestorable?: boolean }> = [];
      for (const [key, filePath] of targets) {
        const previous = this.files.get(key);
        if (previous === undefined && this.files.size >= MAX_PATHS) {
          this.incomplete = true;
          continue;
        }
        const file = previous === undefined ? { path: filePath } : { ...previous };
        if (unrestorable.has(key)) {
          file.issue ??= "A turn checkpoint cannot restore this folder entry.";
          this.files.set(key, file);
          touched.push({ file, current: undefined, newUnrestorable: previous === undefined });
          continue;
        }
        let current: TurnFileState | undefined;
        if (file.issue === undefined) {
          current = await this.capture(file);
          if (previous === undefined) {
            this.setState(file, "before", current);
          } else if (current !== undefined && (file.after === undefined || !sameTurnFileState(file.after, current))) {
            file.issue = "File changed between tool calls in this turn.";
          }
          this.setState(file, "after", undefined);
        }
        this.files.set(key, file);
        touched.push({ file, current });
      }
      try {
        await this.persist();
      } catch (error) {
        this.files = previousFiles;
        this.fileDataChars = previousDataChars;
        this.incomplete = previouslyIncomplete;
        throw new Error("Could not save the file checkpoint before editing. The file operation did not run.", { cause: error });
      }
      return touched;
    });
    let succeeded = false;
    try {
      throwIfAborted(signal);
      await mutate();
      succeeded = true;
    } finally {
      await this.enqueue(async () => {
        for (const { file, current, newUnrestorable } of recorded) {
          const key = pathKey(file.path);
          if (this.files.get(key) !== file) continue;
          if (file.issue !== undefined) {
            // A failure before the entry was removed does not make it unrecoverable.
            if (!succeeded && newUnrestorable) {
              const remainingEntry = await fs.lstat(file.path).catch(() => undefined);
              if (remainingEntry !== undefined) this.files.delete(key);
            }
            continue;
          }
          const after = await this.capture(file);
          if (!succeeded && current !== undefined && after !== undefined && !sameTurnFileState(current, after)) {
            file.issue = "File changed while the tool failed. The checkpoint cannot attribute this change to the turn.";
            continue;
          }
          this.setState(file, "after", after);
          if (file.before !== undefined && file.after !== undefined && sameTurnFileState(file.before, file.after)) {
            this.setState(file, "before", undefined);
            this.setState(file, "after", undefined);
            this.files.delete(key);
          }
        }
        await this.persist();
      }).catch(() => {
        warn("Could not finish saving the file checkpoint. Review the working files before relying on this turn's checkpoint.");
      });
    }
  }
}
