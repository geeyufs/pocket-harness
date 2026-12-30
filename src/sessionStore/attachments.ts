import * as NodeCrypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { rmdirIfEmpty } from "../fsCleanup.js";
import { MAX_TURN_FILE_CHECKPOINT_BYTES, TURN_FILE_HISTORY_LIMIT, TURN_FILE_ID, parseTurnFileCheckpoint, type TurnFileCheckpoint } from "../turnFiles.js";
import { SHELL_OUTPUT_COMPLETE_FILE, SHELL_OUTPUT_ID, SHELL_OUTPUT_TRUNCATION_FILES } from "../shellOutput.js";
import type { WireContentPart, WireMessage } from "../types.js";
import { ensureDirDurableAsync, retryWhileLockedAsync, syncParentDirAsync, writeSnapshotAtomicAsync } from "./io.js";
import { ARRAY_FIELDS, ATTACHMENT_REF_PATTERN, ATTACHMENT_REF_PREFIX, ATTACHMENT_REF_SCAN, type JournalRecord, MAX_SESSION_IMAGE_BYTES, SESSION_ID_PATTERN, SessionAttachmentLimitError, SessionNotFoundError, SNAPSHOT_GENERATION_KEY, type TranscriptEntry } from "./types.js";
import { decodeAttachmentData, mapSessionAttachments, parseCursorManifest } from "./validation.js";
import type { SessionStoreRuntime } from "./runtime.js";

const SHELL_OUTPUT_ID_TOKEN = /(?<![a-f0-9])[a-f0-9]{32}(?![a-f0-9])/gu;
const TEMP_IMAGE_BOUNDARY_CHAR = /[A-Za-z0-9_-]/u;

function walkReferenceStrings(value: unknown, visit: (text: string) => boolean): boolean {
  if (typeof value === "string") return visit(value);
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (walkReferenceStrings(item, visit)) return true;
    }
    return false;
  }
  const record = value as Record<string, unknown>;
  const isMediaPart = record.type === "image" || record.type === "audio" || record.type === "file";
  for (const [key, nested] of Object.entries(record)) {
    if (isMediaPart && key === "data") continue;
    if (walkReferenceStrings(nested, visit)) return true;
  }
  return false;
}

function collectReferencedShellOutputIds(
  value: unknown,
  candidates: ReadonlySet<string>,
  found = new Set<string>(),
): Set<string> {
  if (candidates.size === 0 || found.size >= candidates.size) return found;
  walkReferenceStrings(value, (text) => {
    if (text.length < 32) return false;
    for (const match of text.matchAll(SHELL_OUTPUT_ID_TOKEN)) {
      const id = match[0]!;
      if (candidates.has(id)) {
        found.add(id);
        if (found.size >= candidates.size) return true;
      }
    }
    return false;
  });
  return found;
}

function collectReferencedTempImageNames(
  value: unknown,
  tempDir: string,
  candidates: ReadonlySet<string>,
  found = new Set<string>(),
): Set<string> {
  if (candidates.size === 0 || found.size >= candidates.size) return found;
  const caseInsensitive = process.platform === "win32";
  const dirBase = path.basename(tempDir);
  const marker = caseInsensitive ? dirBase.toLowerCase() : dirBase;
  const normalizedCandidates = [...candidates].map((name) => ({
    name,
    needle: caseInsensitive ? name.toLowerCase() : name,
  }));
  walkReferenceStrings(value, (text) => {
    if (text.length <= marker.length) return false;
    const haystack = caseInsensitive ? text.toLowerCase() : text;
    let pos = haystack.indexOf(marker);
    while (pos !== -1) {
      const before = pos > 0 ? haystack[pos - 1] : undefined;
      if (before === undefined || !TEMP_IMAGE_BOUNDARY_CHAR.test(before)) {
        let sepEnd = pos + marker.length;
        while (sepEnd < haystack.length && (haystack[sepEnd] === "/" || haystack[sepEnd] === "\\")) {
          sepEnd += 1;
        }
        if (sepEnd > pos + marker.length) {
          for (const candidate of normalizedCandidates) {
            if (found.has(candidate.name)) continue;
            if (!haystack.startsWith(candidate.needle, sepEnd)) continue;
            const after = haystack[sepEnd + candidate.needle.length];
            if (after !== undefined) {
              if (TEMP_IMAGE_BOUNDARY_CHAR.test(after)) continue;
              if (after === ".") {
                const afterDot = haystack[sepEnd + candidate.needle.length + 1];
                if (afterDot !== undefined && TEMP_IMAGE_BOUNDARY_CHAR.test(afterDot)) continue;
              }
            }
            found.add(candidate.name);
            if (found.size >= candidates.size) return true;
          }
        }
      }
      pos = haystack.indexOf(marker, pos + marker.length);
    }
    return false;
  });
  return found;
}

export class SessionStoreAttachments {
  constructor(private readonly rt: SessionStoreRuntime) {}

  async turnFileIds(id: string): Promise<string[]> {
    try {
      const names = await fs.promises.readdir(this.rt.paths.turnFileDirectory(id));
      return names.filter((name) => name.endsWith(".json") && TURN_FILE_ID.test(name.slice(0, -5)))
        .map((name) => name.slice(0, -5)).sort().reverse();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  async saveTurnFiles(id: string, turnId: string, text: string | undefined): Promise<void> {
    const directory = this.rt.paths.turnFileDirectory(id);
    if (!TURN_FILE_ID.test(turnId) || (text !== undefined && Buffer.byteLength(text) > MAX_TURN_FILE_CHECKPOINT_BYTES)) {
      throw new Error("Invalid turn file checkpoint.");
    }
    const file = path.join(directory, `${turnId}.json`);
    await this.rt.paths.enqueueSessionOp(id, () => this.rt.paths.withLockAsync(id, async () => {
      if (!this.rt.summaries.exists(id)) throw new SessionNotFoundError(id);
      if (text === undefined) {
        await fs.promises.unlink(file).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
      } else {
        await writeSnapshotAtomicAsync(file, text, this.rt.snapshotFsync, true, 0o600);
      }
      if (this.rt.snapshotFsync) await syncParentDirAsync(file);
    }));
  }

  async pruneTurnFiles(id: string): Promise<void> {
    const directory = this.rt.paths.turnFileDirectory(id);
    await this.rt.paths.enqueueSessionOp(id, () => this.rt.paths.withLockAsync(id, async () => {
      for (const expired of (await this.turnFileIds(id)).slice(TURN_FILE_HISTORY_LIMIT)) {
        await retryWhileLockedAsync(() => fs.promises.unlink(path.join(directory, `${expired}.json`))).catch(() => {});
      }
      let entries: string[];
      try { entries = await fs.promises.readdir(directory); }
      catch { return; }
      for (const name of entries) {
        if (/\.json\.[^/\\]+\.tmp$/u.test(name)) {
          await retryWhileLockedAsync(() => fs.promises.unlink(path.join(directory, name))).catch(() => {});
        }
      }
    }));
  }

  async loadTurnFiles(id: string, turnId: string | undefined, activeTurnId: string | undefined): Promise<TurnFileCheckpoint | undefined> {
    if (turnId !== undefined && !TURN_FILE_ID.test(turnId)) throw new Error("Invalid turn_id.");
    if (turnId !== undefined && turnId === activeTurnId) throw new Error("The current turn is still in progress.");
    const candidates = turnId === undefined ? (await this.turnFileIds(id)).filter((candidate) => candidate !== activeTurnId) : [turnId];
    for (const selected of candidates) {
      const file = path.join(this.rt.paths.turnFileDirectory(id), `${selected}.json`);
      try {
        if ((await fs.promises.stat(file)).size > MAX_TURN_FILE_CHECKPOINT_BYTES) {
          throw new Error("Turn file checkpoint exceeds its storage limit.");
        }
        const checkpoint = parseTurnFileCheckpoint(await fs.promises.readFile(file, "utf8"), selected);
        if (turnId !== undefined || checkpoint.incomplete || checkpoint.files.length > 0) return checkpoint;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return undefined;
  }

  async copyShellOutputAsync(
    sourceId: string,
    targetId: string,
    options?: { includeIds?: ReadonlySet<string>; referencedBy?: unknown },
  ): Promise<void> {
    if (options?.includeIds !== undefined && options.includeIds.size === 0) return;
    const source = this.rt.paths.shellOutputDirectory(sourceId);
    const target = this.rt.paths.shellOutputDirectory(targetId);
    let captures: fs.Dirent[];
    try {
      if (!(await fs.promises.lstat(source)).isDirectory()) return;
      captures = await fs.promises.readdir(source, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    let eligible = captures.filter(
      (capture) =>
        capture.isDirectory() &&
        SHELL_OUTPUT_ID.test(capture.name) &&
        (options?.includeIds === undefined || options.includeIds.has(capture.name)),
    );
    if (eligible.length === 0) return;
    if (options?.referencedBy !== undefined) {
      const referenced = collectReferencedShellOutputIds(
        options.referencedBy,
        new Set(eligible.map((capture) => capture.name)),
      );
      eligible = eligible.filter((capture) => referenced.has(capture.name));
      if (eligible.length === 0) return;
    }
    try {
      for (const capture of eligible) {
        const from = path.join(source, capture.name);
        const files = await fs.promises.readdir(from, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return [];
          throw error;
        });
        if (!files.some((file) => file.isFile() && file.name === SHELL_OUTPUT_COMPLETE_FILE)) continue;
        const to = path.join(target, capture.name);
        await fs.promises.mkdir(to, { recursive: true, mode: 0o700 });
        for (const file of files) {
          if (!file.isFile() || (file.name !== "stdout.log" && file.name !== "stderr.log" &&
            file.name !== SHELL_OUTPUT_TRUNCATION_FILES.stdout && file.name !== SHELL_OUTPUT_TRUNCATION_FILES.stderr)) continue;
          const fromFile = path.join(from, file.name);
          const toFile = path.join(to, file.name);
          try { await fs.promises.link(fromFile, toFile); }
          catch { await fs.promises.copyFile(fromFile, toFile, fs.constants.COPYFILE_EXCL); }
        }
        await fs.promises.writeFile(path.join(to, SHELL_OUTPUT_COMPLETE_FILE), "", { flag: "wx", mode: 0o600 });
      }
    } catch (error) {
      await fs.promises.rm(target, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  async copyTempImagesAsync(
    sourceId: string,
    targetId: string,
    options?: { includeNames?: ReadonlySet<string>; referencedBy?: unknown },
  ): Promise<void> {
    if (options?.includeNames !== undefined && options.includeNames.size === 0) return;
    const source = this.rt.paths.tempImageDirectory(sourceId);
    const target = this.rt.paths.tempImageDirectory(targetId);
    let entries: fs.Dirent[];
    try {
      if (!(await fs.promises.lstat(source)).isDirectory()) return;
      entries = await fs.promises.readdir(source, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    let files = entries.filter(
      (entry) =>
        entry.isFile() &&
        (options?.includeNames === undefined || options.includeNames.has(entry.name)),
    );
    if (files.length === 0) return;
    if (options?.referencedBy !== undefined) {
      const referenced = collectReferencedTempImageNames(
        options.referencedBy,
        source,
        new Set(files.map((file) => file.name)),
      );
      files = files.filter((file) => referenced.has(file.name));
      if (files.length === 0) return;
    }
    try {
      await fs.promises.mkdir(target, { recursive: true, mode: 0o700 });
      for (const file of files) {
        const fromFile = path.join(source, file.name);
        const toFile = path.join(target, file.name);
        try {
          await fs.promises.link(fromFile, toFile);
        } catch {
          await fs.promises.copyFile(fromFile, toFile, fs.constants.COPYFILE_EXCL);
        }
      }
    } catch (error) {
      await fs.promises.rm(target, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  async pruneTempImagesAsync(
    id: string,
    options?: { onlyNames?: ReadonlySet<string>; onlyReferencedBy?: unknown },
  ): Promise<void> {
    if (!SESSION_ID_PATTERN.test(id)) throw new Error("Invalid session id.");
    if (options?.onlyNames !== undefined && options.onlyNames.size === 0) return;
    await this.rt.paths.enqueueSessionOp(id, () => this.rt.paths.withLockAsync(id, async () => {
      const dir = this.rt.paths.tempImageDirectory(id);
      let entries: fs.Dirent[];
      try {
        if (!(await fs.promises.lstat(dir)).isDirectory()) return;
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      let candidateNames = new Set(
        entries
          .filter((entry) => entry.isFile() && (options?.onlyNames === undefined || options.onlyNames.has(entry.name)))
          .map((entry) => entry.name),
      );
      if (candidateNames.size === 0) {
        if (entries.length === 0) await rmdirIfEmpty(dir).catch(() => {});
        return;
      }
      if (options?.onlyReferencedBy !== undefined) {
        candidateNames = collectReferencedTempImageNames(options.onlyReferencedBy, dir, candidateNames);
        if (candidateNames.size === 0) return;
      }
      if (!(await this.rt.cursors.ensurePendingCursorDirSyncedAsync(id))) return;
      let composite: Awaited<ReturnType<SessionStoreRuntime["summaries"]["readCompositeLockedAsync"]>> | undefined;
      try {
        composite = await this.rt.summaries.readCompositeLockedAsync(id, false, false);
      } catch (error) {
        if (error instanceof SessionNotFoundError) {
          if (options?.onlyNames === undefined) return;
          composite = undefined;
        } else {
          throw error;
        }
      }
      const referenced = composite === undefined
        ? new Set<string>()
        : collectReferencedTempImageNames(composite.state, dir, candidateNames);
      if (referenced.size < candidateNames.size) {
        const cursors = path.join(this.rt.sessionsDir, `${id}.cursors`);
        let cursorNames: string[] = [];
        try { cursorNames = await fs.promises.readdir(cursors); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        const deletedCursorNames = new Set<string>();
        for (const name of cursorNames) {
          const deletedMatch = /^(.+\.json)\.deleted$/u.exec(name);
          if (deletedMatch !== null) deletedCursorNames.add(deletedMatch[1]!);
        }
        const referencedChunks = new Set<string>();
        for (const name of cursorNames) {
          if (!name.endsWith(".json") || deletedCursorNames.has(name)) continue;
          let raw: string;
          try { raw = await fs.promises.readFile(path.join(cursors, name), "utf8"); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
            throw error;
          }
          const parsed: unknown = JSON.parse(raw);
          const manifest = parseCursorManifest(parsed);
          collectReferencedTempImageNames(parsed, dir, candidateNames, referenced);
          if (referenced.size >= candidateNames.size) break;
          if (manifest !== undefined) {
            for (const field of ARRAY_FIELDS) {
              for (const hash of manifest.arrays[field] ?? []) referencedChunks.add(hash);
            }
          }
        }
        if (referenced.size < candidateNames.size) {
          for (const hash of referencedChunks) {
            const chunkFile = this.rt.paths.cursorChunkPath(id, hash);
            let raw: string;
            try { raw = await fs.promises.readFile(chunkFile, "utf8"); }
            catch (error) {
              if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                throw new Error("Cursor checkpoint chunk is missing.");
              }
              throw error;
            }
            const parsed: unknown = JSON.parse(raw);
            if (!Array.isArray(parsed) || NodeCrypto.createHash("sha256").update(raw).digest("hex") !== hash) {
              throw new Error("Cursor checkpoint chunk is corrupt.");
            }
            collectReferencedTempImageNames(parsed, dir, candidateNames, referenced);
            if (referenced.size >= candidateNames.size) break;
          }
        }
      }
      for (const name of candidateNames) {
        if (referenced.has(name)) continue;
        try {
          await retryWhileLockedAsync(() => fs.promises.unlink(path.join(dir, name)));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      await rmdirIfEmpty(dir).catch(() => {});
    }));
  }

  async attachmentInventoryAsync(id: string): Promise<Map<string, number>> {
    const dir = this.rt.paths.attachmentDir(id);
    let names: string[];
    try { names = await fs.promises.readdir(dir); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
      throw error;
    }
    const result = new Map<string, number>();
    for (const name of names) {
      if (!/^[a-f0-9]{64}$/u.test(name)) continue;
      const stat = await fs.promises.lstat(path.join(dir, name));
      if (!stat.isFile()) throw new Error(`Invalid attachment storage entry: ${name}`);
      result.set(name, stat.size);
    }
    return result;
  }

    async prepareAttachmentsAsync<T>(id: string, value: T, write: boolean): Promise<T> {
    const inventory = await this.attachmentInventoryAsync(id);
    const pending = new Map<string, Buffer>();
    const refsByData = new Map<string, string>();
    const mapped = mapSessionAttachments(value, (data) => {
      const ref = ATTACHMENT_REF_PATTERN.exec(data);
      if (ref !== null) {
        if (!inventory.has(ref[1]!)) throw new Error("A saved attachment is missing.");
        return data;
      }
      const cached = refsByData.get(data);
      if (cached !== undefined) return cached;
      const known = this.rt.largeStrings.attachment(data);
      let hash = known?.hash;
      let bytes: Buffer | undefined;
      if (hash === undefined || !inventory.has(hash)) {
        bytes = decodeAttachmentData(data);
        hash ??= NodeCrypto.createHash("sha256").update(bytes).digest("hex");
        this.rt.largeStrings.rememberAttachment(data, hash, bytes.length);
      }
      if (!inventory.has(hash)) pending.set(hash, bytes!);
      const marker = `${ATTACHMENT_REF_PREFIX}${hash}`;
      refsByData.set(data, marker);
      return marker;
    });
    if (!write || pending.size === 0) return mapped;
    const dir = this.rt.paths.attachmentDir(id);
    await ensureDirDurableAsync(dir, this.rt.snapshotFsync);
    for (const [hash, bytes] of pending) {
      const target = path.join(dir, hash);
      const temp = path.join(dir, `.${hash}.${NodeCrypto.randomUUID()}.tmp`);
      let renamed = false;
      try {
        const handle = await fs.promises.open(temp, "wx", 0o600);
        try {
          await handle.writeFile(bytes);
          if (this.rt.snapshotFsync) await handle.sync();
        } finally { await handle.close(); }
        await retryWhileLockedAsync(() => fs.promises.rename(temp, target));
        renamed = true;
      } finally {
        if (!renamed) {
          try { await retryWhileLockedAsync(() => fs.promises.unlink(temp)); } catch { /* Renamed or never created. */ }
        }
      }
    }
    if (this.rt.snapshotFsync) await syncParentDirAsync(path.join(dir, "entry"));
    return mapped;
  }

  async assertAttachmentCapacityAsync(
    id: string,
    value: { messages: WireMessage[]; archivedMessages: WireMessage[]; transcript: TranscriptEntry[] },
    parts: readonly WireContentPart[] = [],
  ): Promise<void> {
    if (!SESSION_ID_PATTERN.test(id)) throw new Error("Invalid session id.");
    const incoming = parts.filter((part): part is Extract<WireContentPart, { type: "audio" | "file" | "image" }> => part.type === "audio" || part.type === "file" || part.type === "image");
    if (incoming.length === 0) return;
    await this.rt.paths.enqueueSessionOp(id, () => this.rt.paths.withLockAsync(id, async () => {
      await this.pruneAttachmentsAsync(id, { retryCompaction: true });
      const retained = await this.attachmentInventoryAsync(id);
      mapSessionAttachments(value, (data) => {
        const ref = ATTACHMENT_REF_PATTERN.exec(data);
        if (ref !== null) {
          if (!retained.has(ref[1]!)) throw new Error("A saved attachment is missing.");
        } else {
          let known = this.rt.largeStrings.attachment(data);
          if (known === undefined) {
            const bytes = decodeAttachmentData(data);
            known = { hash: NodeCrypto.createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length };
            this.rt.largeStrings.rememberAttachment(data, known.hash, known.bytes);
          }
          retained.set(known.hash, known.bytes);
        }
        return data;
      });
      let total = [...retained.values()].reduce((sum, size) => sum + size, 0);
      for (const part of incoming) {
        let known = this.rt.largeStrings.attachment(part.data);
        if (known === undefined) {
          const bytes = decodeAttachmentData(part.data);
          known = { hash: NodeCrypto.createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length };
          this.rt.largeStrings.rememberAttachment(part.data, known.hash, known.bytes);
        }
        const limit = part.type === "image" ? Math.min(this.rt.maxAttachmentBytes, MAX_SESSION_IMAGE_BYTES) : this.rt.maxAttachmentBytes;
        if (known.bytes > limit) throw new SessionAttachmentLimitError(`An attachment exceeds the ${limit} byte limit.`);
        if (retained.has(known.hash)) continue;
        total += known.bytes;
        if (total > this.rt.maxSessionAttachmentBytes) {
          throw new SessionAttachmentLimitError(`Attachments exceed the ${this.rt.maxSessionAttachmentBytes} byte session limit.`);
        }
        retained.set(known.hash, known.bytes);
      }
    }));
  }

    async hydrateAttachmentsAsync<T>(id: string, value: T): Promise<T> {
    const hashes = new Set<string>();
  mapSessionAttachments(value, (data) => {
      const match = ATTACHMENT_REF_PATTERN.exec(data);
      if (match === null) throw new Error("Invalid saved attachment reference.");
      hashes.add(match[1]!);
      return data;
    });
    if (hashes.size === 0) return value;
    const cache = new Map<string, string>();
    for (const hash of hashes) {
      const target = path.join(this.rt.paths.attachmentDir(id), hash);
      if (!(await fs.promises.lstat(target)).isFile()) throw new Error("Invalid saved attachment.");
      const bytes = await fs.promises.readFile(target);
      if (NodeCrypto.createHash("sha256").update(bytes).digest("hex") !== hash) throw new Error("Saved attachment is corrupt.");
      cache.set(hash, bytes.toString("base64"));
    }
    return mapSessionAttachments(value, (data) => {
      const match = ATTACHMENT_REF_PATTERN.exec(data);
      if (match === null) throw new Error("Invalid saved attachment reference.");
      return cache.get(match[1]!)!;
    });
  }

  async pruneAttachmentsAsync(id: string, options?: { retryCompaction: boolean }): Promise<void> {
    const dir = this.rt.paths.attachmentDir(id);
    let names: string[];
    try { names = await fs.promises.readdir(dir); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      names = [];
    }
    const referenced = new Set<string>();
    const readText = async (filename: string): Promise<string | undefined> => {
      try { return await fs.promises.readFile(filename, "utf8"); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    };
    const collect = (text: string): void => {
      for (const match of text.matchAll(ATTACHMENT_REF_SCAN)) referenced.add(match[1]!);
    };
    const snapshot = await readText(this.rt.paths.snapshotPath(id));
    let snapshotGeneration: number | undefined;
    if (snapshot !== undefined) {
      collect(snapshot);
      try {
        const parsed: unknown = JSON.parse(snapshot);
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && (parsed as { id?: unknown }).id === id) {
          const raw = (parsed as Record<string, unknown>)[SNAPSHOT_GENERATION_KEY];
          if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1) {
            snapshotGeneration = raw;
          }
        }
      } catch {
        // If the snapshot cannot be interpreted, retain all journal references.
      }
    }
    const journal = await readText(this.rt.paths.journalPath(id));
    let retryCompaction = false;
    if (journal !== undefined) {
      for (const line of journal.split(/\r?\n/u)) {
        let stale = false;
        if (snapshotGeneration !== undefined) {
          try {
            const parsed: unknown = JSON.parse(line);
            if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && [1, 2].includes((parsed as { v?: unknown }).v as number)) {
              const { g: raw, compactAttachments } = parsed as Partial<JournalRecord>;
              if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1) {
                stale = raw < snapshotGeneration;
                if (raw === snapshotGeneration && compactAttachments === true) retryCompaction = true;
              }
            }
          } catch {
            // A malformed record is conservatively kept for this cleanup.
          }
        }
        if (!stale) collect(line);
      }
    }
    if (options?.retryCompaction && retryCompaction) {
      // A previous save committed the journal record but could not replace its snapshot.
      const loaded = await this.rt.summaries.readCompositeLockedAsync(id, false, false);
      const generation = loaded.generation + 1;
      const journalStat = await this.rt.mutations.compactJournalAsync(id, loaded.state, generation);
      const entry = this.rt.cache.get(id);
      if (entry?.signature === loaded.signature) {
        entry.generation = generation;
        entry.journalRecords = 0;
        try { entry.signature = await this.rt.paths.fileSignatureAsync(id, journalStat); }
        catch { entry.signature = "unavailable-after-commit"; }
      }
      await this.pruneAttachmentsAsync(id);
      return;
    }
    if (!(await this.rt.cursors.ensurePendingCursorDirSyncedAsync(id))) return;
    const cursors = path.join(this.rt.sessionsDir, `${id}.cursors`);
    let cursorNames: string[] = [];
    try { cursorNames = await fs.promises.readdir(cursors); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const scanCursorFile = async (file: string, isChunk: boolean): Promise<{ references: string[]; chunks: string[] } | undefined> => {
      let stat: fs.BigIntStats;
      try { stat = await fs.promises.stat(file, { bigint: true }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
      const signature = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      let cached = this.rt.cursorReferences.get(file);
      if (cached?.signature !== signature) {
        const cursor = await readText(file);
        if (cursor === undefined) return undefined;
        const parsed: unknown = JSON.parse(cursor);
        const manifest = isChunk ? undefined : parseCursorManifest(parsed);
        if (isChunk) {
          const hash = path.basename(file, ".json");
          if (!Array.isArray(parsed) || NodeCrypto.createHash("sha256").update(cursor).digest("hex") !== hash) {
            throw new Error("Cursor checkpoint chunk is corrupt.");
          }
        }
        const references = [...cursor.matchAll(ATTACHMENT_REF_SCAN)].map((match) => match[1]!);
        const chunks = manifest === undefined ? [] : ARRAY_FIELDS.flatMap((field) => manifest.arrays[field] ?? []);
        cached = { signature, references, chunks };
        this.rt.cursorReferences.delete(file);
        this.rt.cursorReferences.set(file, cached);
        while (this.rt.cursorReferences.size > 256) this.rt.cursorReferences.delete(this.rt.cursorReferences.keys().next().value!);
      }
      return cached;
    };
    const deletedCursorNames = new Set<string>();
    for (const name of cursorNames) {
      const deletedMatch = /^(.+\.json)\.deleted$/u.exec(name);
      if (deletedMatch !== null) deletedCursorNames.add(deletedMatch[1]!);
    }
    const referencedChunks = new Set<string>();
    for (const name of cursorNames) {
      if (!name.endsWith(".json") || deletedCursorNames.has(name)) continue;
      const cursor = await scanCursorFile(path.join(cursors, name), false);
      if (cursor === undefined) continue;
      for (const hash of cursor.references) referenced.add(hash);
      for (const hash of cursor.chunks) referencedChunks.add(hash);
    }
    for (const hash of referencedChunks) {
      const chunk = await scanCursorFile(this.rt.paths.cursorChunkPath(id, hash), true);
      if (chunk === undefined) throw new Error("Cursor checkpoint chunk is missing.");
      for (const reference of chunk.references) referenced.add(reference);
    }
    const unlinkBestEffort = async (file: string): Promise<boolean> => {
      try {
        await retryWhileLockedAsync(() => fs.promises.unlink(file));
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT";
      }
    };
    for (const name of names) {
      if ((/^[a-f0-9]{64}$/u.test(name) && !referenced.has(name)) || /^\.[a-f0-9]{64}\.[a-f0-9-]+\.tmp$/u.test(name)) {
        await unlinkBestEffort(path.join(dir, name));
      }
    }
    for (const name of deletedCursorNames) {
      const cursorFile = path.join(cursors, name);
      if (await unlinkBestEffort(cursorFile)) {
        this.rt.cursorReferences.delete(cursorFile);
        await unlinkBestEffort(`${cursorFile}.deleted`);
      }
    }
    for (const name of cursorNames) {
      if (/\.json\.[^/\\]+\.tmp$/u.test(name)) {
        await unlinkBestEffort(path.join(cursors, name));
      }
    }
    let chunkNames: string[] = [];
    try { chunkNames = await fs.promises.readdir(this.rt.paths.cursorChunkDir(id)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    for (const name of chunkNames) {
      const match = /^([a-f0-9]{64})\.json$/u.exec(name);
      const isStaleTemp = /^[a-f0-9]{64}\.json\.[^/\\]+\.tmp$/u.test(name);
      if ((match !== null && !referencedChunks.has(match[1]!)) || isStaleTemp) {
        const file = path.join(this.rt.paths.cursorChunkDir(id), name);
        if (await unlinkBestEffort(file)) {
          this.rt.cursorReferences.delete(file);
        }
      }
    }
  }
}
