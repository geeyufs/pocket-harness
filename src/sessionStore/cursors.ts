import * as NodeCrypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { ensureDirDurableAsync, retryWhileLockedAsync, syncParentDirAsync, writeSnapshotAtomicAsync } from "./io.js";
import { ARRAY_FIELDS, type CursorManifest, SessionNotFoundError } from "./types.js";
import { parseCursorManifest } from "./validation.js";
import type { SessionStoreRuntime } from "./runtime.js";

export class SessionStoreCursors {
  private readonly pendingCursorDirSyncs = new Set<string>();

  constructor(private readonly rt: SessionStoreRuntime) {}

  async readCursorChunkAsync(id: string, hash: string): Promise<unknown[]> {
    const text = await fs.promises.readFile(this.rt.paths.cursorChunkPath(id, hash), "utf8");
    if (NodeCrypto.createHash("sha256").update(text).digest("hex") !== hash) throw new Error("Cursor checkpoint chunk is corrupt.");
    const result: unknown = JSON.parse(text);
    if (!Array.isArray(result)) throw new Error("Invalid cursor checkpoint chunk.");
    return result;
  }

  async loadCursorAsync(id: string, cursorId: string): Promise<unknown> {
    const target = this.rt.paths.cursorPath(id, cursorId);
    return await this.rt.paths.enqueueSessionOp(id, () => this.rt.paths.withLockAsync(id, async () => {
      const invalidated = await fs.promises.access(`${target}.deleted`).then(() => true, () => false);
      if (invalidated) {
        throw Object.assign(new Error(`Cursor checkpoint ${cursorId} was deleted.`), { code: "ENOENT" });
      }
      const raw: unknown = JSON.parse(await fs.promises.readFile(target, "utf8"));
      const manifest = parseCursorManifest(raw);
      const checkpoint = { ...manifest.data };
      for (const field of ARRAY_FIELDS) {
        const hashes = manifest.arrays[field];
        if (hashes !== undefined) {
          const chunks = await Promise.all(hashes.map((hash) => this.readCursorChunkAsync(id, hash)));
          checkpoint[field] = chunks.flat();
        }
      }
      return await this.rt.attachments.hydrateAttachmentsAsync(id, checkpoint);
    }));
  }

  async saveCursorAsync(id: string, cursorId: string, checkpoint: unknown): Promise<void> {
    const target = this.rt.paths.cursorPath(id, cursorId);
    const startEpoch = this.rt.deleteEpochs.get(id) ?? 0;
    const checkpointSnapshot = structuredClone(checkpoint);
    await this.rt.paths.enqueueSessionOp(id, () => this.rt.paths.withLockAsync(id, async () => {
      if ((this.rt.deleteEpochs.get(id) ?? 0) !== startEpoch) return;
      const cursorDir = path.dirname(target);
      await ensureDirDurableAsync(cursorDir, this.rt.snapshotFsync);
      let replacing = false;
      try {
        await fs.promises.access(target);
        replacing = true;
      } catch {
        replacing = false;
      }
      let committed = false;
      let dirSyncFailed = false;
      try {
        const stored = await this.rt.attachments.prepareAttachmentsAsync(id, checkpointSnapshot, true);
        if (stored === null || typeof stored !== "object" || Array.isArray(stored)) {
          throw new Error("Cursor checkpoint must be an object.");
        }
        const data = { ...(stored as Record<string, unknown>) };
        const arrays: CursorManifest["arrays"] = {};
        let lastChunkPath: string | undefined;
        for (const field of ARRAY_FIELDS) {
          const items = data[field];
          if (!Array.isArray(items)) continue;
          const hashes: string[] = [];
          for (let offset = 0; offset < items.length; offset += 128) {
            const text = JSON.stringify(items.slice(offset, offset + 128));
            const hash = NodeCrypto.createHash("sha256").update(text).digest("hex");
            const chunk = this.rt.paths.cursorChunkPath(id, hash);
            let chunkExists = false;
            try {
              await fs.promises.access(chunk);
              chunkExists = true;
            } catch {
              chunkExists = false;
            }
            if (!chunkExists) {
              await writeSnapshotAtomicAsync(chunk, text, this.rt.snapshotFsync, true, 0o600);
              lastChunkPath = chunk;
            }
            hashes.push(hash);
          }
          arrays[field] = hashes;
          delete data[field];
        }
        if (this.rt.snapshotFsync && lastChunkPath !== undefined) {
          await syncParentDirAsync(lastChunkPath);
        }
        const marker = `${target}.deleted`;
        const hadDeletedMarker = await fs.promises.access(marker).then(() => true, () => false);
        if (hadDeletedMarker) {
          // Remove the old invalidated checkpoint before clearing its tombstone so a failed write cannot resurrect it.
          try {
            await retryWhileLockedAsync(() => fs.promises.unlink(target));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
          try {
            await retryWhileLockedAsync(() => fs.promises.unlink(marker));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        }
        const persisted: CursorManifest = { __pocketHarnessCursor: 1, data, arrays };
        await writeSnapshotAtomicAsync(target, JSON.stringify(persisted), this.rt.snapshotFsync, false, 0o600);
        if (this.rt.snapshotFsync) {
          this.pendingCursorDirSyncs.add(cursorDir);
          try {
            await syncParentDirAsync(target);
            this.pendingCursorDirSyncs.delete(cursorDir);
          } catch (error) {
            dirSyncFailed = true;
            throw error;
          }
        }
        committed = true;
      } finally {
        if (!dirSyncFailed && !this.pendingCursorDirSyncs.has(cursorDir) && (!committed || replacing)) {
          try { await this.rt.attachments.pruneAttachmentsAsync(id); } catch { /* Keep data if cleanup cannot safely complete. */ }
        }
      }
    }));
  }

  async ensurePendingCursorDirSyncedAsync(id: string): Promise<boolean> {
    if (!this.rt.snapshotFsync) return true;
    const cursorDir = path.join(this.rt.sessionsDir, `${id}.cursors`);
    if (!this.pendingCursorDirSyncs.has(cursorDir)) return true;
    try {
      await syncParentDirAsync(path.join(cursorDir, "entry"));
      this.pendingCursorDirSyncs.delete(cursorDir);
      return true;
    } catch {
      return false;
    }
  }

  clearPendingCursorDirSync(id: string): void {
    this.pendingCursorDirSyncs.delete(path.join(this.rt.sessionsDir, `${id}.cursors`));
  }

  private async deleteCursorLockedAsync(id: string, target: string): Promise<void> {
    const marker = `${target}.deleted`;
    let unlinkError: unknown;
    try {
      await retryWhileLockedAsync(() => fs.promises.unlink(target));
      await retryWhileLockedAsync(() => fs.promises.unlink(marker)).catch(() => {});
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        unlinkError = error;
        await fs.promises.writeFile(marker, "", { mode: 0o600 }).catch(() => {});
      } else {
        await retryWhileLockedAsync(() => fs.promises.unlink(marker)).catch(() => {});
      }
    }
    this.rt.cursorReferences.delete(target);
    if (unlinkError !== undefined) {
      await this.rt.attachments.pruneAttachmentsAsync(id).catch(() => {});
      throw unlinkError;
    }
    await this.rt.attachments.pruneAttachmentsAsync(id);
  }

  async deleteCursorAsync(id: string, cursorId: string): Promise<void> {
    const target = this.rt.paths.cursorPath(id, cursorId);
    await this.rt.paths.enqueueSessionOp(id, () => this.rt.paths.withLockAsync(id, () => this.deleteCursorLockedAsync(id, target)));
  }

  async deleteCursorIfUnreferencedAsync(id: string, cursorId: string): Promise<void> {
    const target = this.rt.paths.cursorPath(id, cursorId);
    await this.rt.paths.enqueueSessionOp(id, () => this.rt.paths.withLockAsync(id, async () => {
      try {
        const composite = await this.rt.summaries.readCompositeLockedAsync(id, false, false);
        if (composite.state.cursors?.some((cursor) => cursor.id === cursorId)) return;
      } catch (error) {
        if (!(error instanceof SessionNotFoundError)) throw error;
      }
      await this.deleteCursorLockedAsync(id, target);
    }));
  }
}
