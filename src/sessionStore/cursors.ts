import * as NodeCrypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { ARRAY_FIELDS, type CursorManifest } from "./types.js";
import { parseCursorManifest } from "./validation.js";
import type { SessionStoreRuntime } from "./runtime.js";

export class SessionStoreCursors {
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
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      const temp = `${target}.${NodeCrypto.randomUUID()}.tmp`;
      let replacing = false;
      try {
        await fs.promises.access(target);
        replacing = true;
      } catch {
        replacing = false;
      }
      let committed = false;
      try {
        const stored = await this.rt.attachments.prepareAttachmentsAsync(id, checkpointSnapshot, true);
        if (stored === null || typeof stored !== "object" || Array.isArray(stored)) {
          throw new Error("Cursor checkpoint must be an object.");
        }
        const data = { ...(stored as Record<string, unknown>) };
        const arrays: CursorManifest["arrays"] = {};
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
              await fs.promises.mkdir(path.dirname(chunk), { recursive: true });
              const chunkTemp = `${chunk}.${NodeCrypto.randomUUID()}.tmp`;
              let chunkRenamed = false;
              try {
                await fs.promises.writeFile(chunkTemp, text, { encoding: "utf8", mode: 0o600 });
                await fs.promises.rename(chunkTemp, chunk);
                chunkRenamed = true;
              } finally {
                if (!chunkRenamed) {
                  try { await fs.promises.unlink(chunkTemp); } catch { /* Renamed or never created. */ }
                }
              }
            }
            hashes.push(hash);
          }
          arrays[field] = hashes;
          delete data[field];
        }
        const persisted: CursorManifest = { __pocketHarnessCursor: 1, data, arrays };
        await fs.promises.writeFile(temp, JSON.stringify(persisted), { encoding: "utf8", mode: 0o600 });
        await fs.promises.rename(temp, target);
        committed = true;
      } finally {
        if (!committed) {
          try { await fs.promises.unlink(temp); } catch { /* Renamed or never created. */ }
        }
        if (!committed || replacing) {
          try { await this.rt.attachments.pruneAttachmentsAsync(id); } catch { /* Keep data if cleanup cannot safely complete. */ }
        }
      }
    }));
  }

  async deleteCursorAsync(id: string, cursorId: string): Promise<void> {
    const target = this.rt.paths.cursorPath(id, cursorId);
    await this.rt.paths.enqueueSessionOp(id, () => this.rt.paths.withLockAsync(id, async () => {
      try { await fs.promises.unlink(target); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      this.rt.cursorReferences.delete(target);
      await this.rt.attachments.pruneAttachmentsAsync(id);
    }));
  }
}
