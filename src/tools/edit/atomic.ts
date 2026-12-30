import * as NodeCrypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { abortError, throwIfAborted } from "../../abort.js";
import type { ToolContext, ToolContent, ToolResult } from "../../types.js";
import { decodeTextBuffer, errorMessage, makeConversionAcpNote, makeDiffContent, MAX_EDIT_FILE_BYTES, MAX_MODEL_OUTPUT_CHARS, truncateMiddle } from "../common.js";
import { openRegularFileReadOnly, readRegularFileBuffer } from "../read/common.js";

export interface CreatedDirectory {
  path: string;
  dev: bigint;
  ino: bigint;
}

const EMPTY_DIR_CLEANUP_RETRY_DELAYS_MS = [10, 25, 50] as const;

export async function lstatBigIntWithWindowsRetry(targetPath: string): Promise<fs.BigIntStats> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fs.promises.lstat(targetPath, { bigint: true });
    } catch (error) {
      const delayMs = isWindowsLockError(error) ? EMPTY_DIR_CLEANUP_RETRY_DELAYS_MS[attempt] : undefined;
      if (delayMs === undefined) throw error;
      await sleepMs(delayMs);
    }
  }
}

export async function isSameTrackedDirectory(entry: CreatedDirectory): Promise<boolean> {
  try {
    const currentStat = await lstatBigIntWithWindowsRetry(entry.path);
    return currentStat.isDirectory() && currentStat.dev === entry.dev && currentStat.ino === entry.ino;
  } catch {
    return false;
  }
}

export async function removeTrackedDirectory(entry: CreatedDirectory): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      const currentStat = await fs.promises.lstat(entry.path, { bigint: true });
      if (!currentStat.isDirectory() || currentStat.dev !== entry.dev || currentStat.ino !== entry.ino) {
        return;
      }
      await fs.promises.rmdir(entry.path);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") return;
      const delayMs = isWindowsLockError(error) ? EMPTY_DIR_CLEANUP_RETRY_DELAYS_MS[attempt] : undefined;
      if (delayMs === undefined) throw error;
      await sleepMs(delayMs);
    }
  }
}

export async function unlinkWithWindowsRetry(
  filePath: string,
  beforeAttempt?: () => Promise<boolean>,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    if (beforeAttempt !== undefined && !(await beforeAttempt())) return;
    try {
      await fs.promises.unlink(filePath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") return;
      const delayMs = isWindowsLockError(error) ? EMPTY_DIR_CLEANUP_RETRY_DELAYS_MS[attempt] : undefined;
      if (delayMs === undefined) throw error;
      await sleepMs(delayMs);
    }
  }
}

export async function createDirectoriesTracking(directory: string): Promise<CreatedDirectory[]> {
  const resolved = path.resolve(directory);
  const missing: string[] = [];
  let current = resolved;
  while (true) {
    try {
      const stat = await fs.promises.stat(current);
      if (!stat.isDirectory() && missing.length === 0) {
        missing.push(current);
      }
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") throw error;
      missing.push(current);
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  const created: CreatedDirectory[] = [];
  for (let i = missing.length - 1; i >= 0; i--) {
    const dir = missing[i]!;
    let createdNow = false;
    try {
      await fs.promises.mkdir(dir);
      createdNow = true;
      const createdStat = await lstatBigIntWithWindowsRetry(dir);
      created.push({ path: dir, dev: createdStat.dev, ino: createdStat.ino });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!createdNow && code === "EEXIST") {
        const stat = await fs.promises.stat(dir).catch(() => undefined);
        if (stat?.isDirectory()) continue;
      }
      await removeEmptyDirectories(created);
      throw error;
    }
  }
  return created;
}

export async function removeEmptyDirectories(directories: readonly CreatedDirectory[]): Promise<void> {
  for (let i = directories.length - 1; i >= 0; i--) {
    try {
      await removeTrackedDirectory(directories[i]!);
    } catch {
      // Ignore: directory may now contain other entries or remain locked.
    }
  }
}

const WINDOWS_RETRYABLE_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES", "UNKNOWN"]);

const WINDOWS_USER_MAPPED_SECTION_ERRNO = -4094;

const WINDOWS_RENAME_RETRY_DELAYS_MS = [40, 80, 160, 320, 640] as const;

function isWindowsLockError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const err = error as NodeJS.ErrnoException;
  return (
    (typeof err.code === "string" && WINDOWS_RETRYABLE_FS_CODES.has(err.code)) ||
    err.errno === WINDOWS_USER_MAPPED_SECTION_ERRNO
  );
}

async function isWindowsReadOnlyFile(targetPath: string): Promise<boolean> {
  try {
    const stat = await fs.promises.lstat(targetPath);
    return stat.isFile() && (stat.mode & 0o222) === 0;
  } catch {
    return false;
  }
}

function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function readVerifiedRegularFile(
  targetPath: string,
  expectedOriginal: Buffer | string,
  options: { allowMissing?: boolean } = {},
): Promise<{ buffer: Buffer; stat: fs.Stats } | null> {
  const expectedBytes = Buffer.isBuffer(expectedOriginal)
    ? expectedOriginal
    : Buffer.from(expectedOriginal, "utf8");
  let handle: fs.promises.FileHandle;
  let stat: fs.Stats;
  try {
    ({ handle, stat } = await openRegularFileReadOnly(targetPath, targetPath));
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "ENOENT") {
      if (options.allowMissing) return null;
      throw new Error(
        `Aborted edit for ${targetPath}: the file was removed by another process before the edit could be applied.`,
      );
    }
    throw error;
  }
  try {
    if (stat.size !== expectedBytes.length) {
      throw new Error(
        `Aborted edit for ${targetPath}: the file was modified by another process before the edit could be applied.`,
      );
    }
    const maxRead = expectedBytes.length + 1;
    const buf = Buffer.allocUnsafe(maxRead);
    let offset = 0;
    while (offset < maxRead) {
      const { bytesRead } = await handle.read(buf, offset, maxRead - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== expectedBytes.length) {
      throw new Error(
        `Aborted edit for ${targetPath}: the file was modified by another process before the edit could be applied.`,
      );
    }
    const current = buf.subarray(0, offset);
    if (!current.equals(expectedBytes)) {
      throw new Error(
        `Aborted edit for ${targetPath}: the file was modified by another process before the edit could be applied.`,
      );
    }
    return { buffer: current, stat };
  } finally {
    await handle.close();
  }
}

async function verifyTargetUnchanged(
  targetPath: string,
  expectedOriginal: Buffer | string | null,
): Promise<void> {
  if (expectedOriginal === null) {
    const exists = await fs.promises.stat(targetPath).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      },
    );
    if (exists) {
      throw new Error(
        `Aborted edit for ${targetPath}: the file was created by another process before the edit could be applied.`,
      );
    }
    return;
  }
  await readVerifiedRegularFile(targetPath, expectedOriginal);
}

export async function renameWithWindowsRetry(
  sourcePath: string,
  targetPath: string,
  options: {
    platform?: NodeJS.Platform;
    retryDelaysMs?: readonly number[];
    renameFn?: (from: string, to: string) => Promise<void>;
    verifyUnchanged?: () => Promise<void>;
    verifyBeforeFirstAttempt?: boolean;
    signal?: AbortSignal;
  } = {},
): Promise<void> {
  const platform = options.platform ?? process.platform;
  const renameFn = options.renameFn ?? ((from, to) => fs.promises.rename(from, to));
  const retryDelays = platform === "win32" ? (options.retryDelaysMs ?? WINDOWS_RENAME_RETRY_DELAYS_MS) : [];
  let attempt = 0;
  while (true) {
    if (options.signal !== undefined) throwIfAborted(options.signal);
    let renaming = false;
    try {
      if ((attempt > 0 || options.verifyBeforeFirstAttempt === true) && options.verifyUnchanged !== undefined) {
        await options.verifyUnchanged();
        if (options.signal !== undefined) throwIfAborted(options.signal);
      }
      renaming = true;
      await renameFn(sourcePath, targetPath);
      return;
    } catch (error) {
      if (platform !== "win32" || !isWindowsLockError(error)) {
        throw error;
      }
      const err = error as NodeJS.ErrnoException;
      if (renaming && (err.code === "EPERM" || err.code === "EACCES") && (await isWindowsReadOnlyFile(targetPath))) {
        throw new Error(
          `Failed to replace ${targetPath}: the file is read-only (${err.code}: ${err.message}). Clear the read-only attribute before editing or replacing it.`,
          { cause: error },
        );
      }
      if (attempt >= retryDelays.length) {
        const codeLabel = err.code ?? (err.errno !== undefined ? `errno ${err.errno}` : "unknown error");
        const wrapped = new Error(
          `Failed to replace ${targetPath} after ${attempt + 1} attempts (${codeLabel}: ${err.message}). On Windows this usually means another process (such as a test runner, typechecker, or antivirus) has the file open or memory-mapped.`,
          { cause: error },
        );
        throw wrapped;
      }
      await sleepMs(retryDelays[attempt]!, options.signal);
      attempt++;
    }
  }
}

export class PartialRollbackError extends Error {
  override readonly name = "PartialRollbackError";
}

async function verifyTargetStatUnchanged(
  targetPath: string,
  expected: { size: number; mtimeMs: number },
  signal?: AbortSignal,
): Promise<void> {
  if (signal !== undefined) throwIfAborted(signal);
  let current: fs.Stats;
  try {
    current = await fs.promises.stat(targetPath);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "ENOENT") {
      throw new Error(
        `Aborted edit for ${targetPath}: the file was removed by another process before the edit could be applied.`,
      );
    }
    throw error;
  }
  if (current.size !== expected.size || current.mtimeMs !== expected.mtimeMs) {
    throw new Error(
      `Aborted edit for ${targetPath}: the file was modified by another process before the edit could be applied.`,
    );
  }
}

export async function writeTextFileAtomic(
  filePath: string,
  content: string,
  existed: boolean,
  signal?: AbortSignal,
  expectedOriginal?: Buffer | string | null,
  expectedStat?: { size: number; mtimeMs: number },
): Promise<void> {
  if (signal !== undefined) throwIfAborted(signal);
  const verifyUnchanged =
    expectedOriginal !== undefined
      ? () => verifyTargetUnchanged(filePath, expectedOriginal)
      : expectedStat !== undefined
        ? () => verifyTargetStatUnchanged(filePath, expectedStat, signal)
        : undefined;
  if (!existed && verifyUnchanged !== undefined) {
    await verifyUnchanged();
    if (signal !== undefined) throwIfAborted(signal);
  }
  const directory = path.dirname(filePath);
  const createdDirs = await createDirectoriesTracking(directory);
  const tempPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${NodeCrypto.randomUUID()}.tmp`,
  );
  let renamed = false;
  try {
    const existingMode =
      existed && process.platform !== "win32"
        ? (await fs.promises.stat(filePath)).mode & 0o7777
        : undefined;
    await fs.promises.writeFile(tempPath, content, {
      encoding: "utf8",
      ...(existingMode === undefined ? {} : { mode: existingMode }),
    });
    if (existingMode !== undefined) await fs.promises.chmod(tempPath, existingMode);
    await renameWithWindowsRetry(tempPath, filePath, {
      verifyBeforeFirstAttempt: true,
      signal,
      ...(verifyUnchanged === undefined ? {} : { verifyUnchanged }),
    });
    renamed = true;
  } finally {
    if (!renamed) {
      try {
        await unlinkWithWindowsRetry(tempPath);
      } catch {
        // Best-effort temp cleanup.
      }
      await removeEmptyDirectories(createdDirs);
    }
  }
}

export interface PendingFileWrite {
  filePath: string;
  original: string;
  originalBytes?: Buffer;
  loadOriginalBytes?: () => Buffer;
  convertedFrom?: string;
  existed: boolean;
  text: string;
  bytes?: Buffer;
  loadBytes?: () => Buffer;
  mode?: number;
  deleted: boolean;
  replacements: number;
}

export async function readExistingTextFile(
  filePath: string,
  displayPath: string,
): Promise<{ text: string; bytes: Buffer; convertedFrom?: string }> {
  let buffer: Buffer;
  try {
    buffer = (await readRegularFileBuffer(filePath, displayPath, MAX_EDIT_FILE_BYTES)).buffer;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`File not found: ${displayPath}.`);
    }
    throw error;
  }
  const { text, convertedFrom } = decodeTextBuffer(buffer, displayPath);
  return { text, bytes: buffer, ...(convertedFrom === undefined ? {} : { convertedFrom }) };
}

export function buildBatchResult(
  context: ToolContext,
  pending: readonly PendingFileWrite[],
  summaryLines: readonly string[],
  rawOutput: Record<string, unknown>,
): ToolResult {
  const diffs: ToolContent[] = [];
  for (const file of pending) {
    const diff = makeDiffContent(
      file.filePath,
      file.existed ? file.original : null,
      file.deleted ? "" : file.text,
    );
    diffs.push(...diff);
    if (!file.deleted && file.convertedFrom !== undefined) {
      diffs.push(makeConversionAcpNote(context.workspace.display(file.filePath), file.convertedFrom));
    }
  }
  const output = truncateMiddle(summaryLines.join("\n"), MAX_MODEL_OUTPUT_CHARS);
  return {
    output,
    isError: false,
    rawOutput,
    ...(diffs.length > 0 ? { acpContent: diffs } : {}),
  };
}

export async function commitPendingWrites(
  pending: readonly PendingFileWrite[],
  signal?: AbortSignal,
  checkPath?: (filePath: string) => void,
): Promise<void> {
  interface StagedWrite {
    file: PendingFileWrite;
    tempPath?: string;
    backupPath?: string;
  }
  const staged: StagedWrite[] = [];
  const createdDirs: CreatedDirectory[] = [];
  const verifiedModes = new Map<PendingFileWrite, number>();
  let committedCount = 0;
  const removeIfPresent = async (filePath: string | undefined): Promise<void> => {
    if (filePath === undefined) return;
    await unlinkWithWindowsRetry(filePath);
  };
  try {
    // Verify all targets and check cancellation before creating any new directories or staging files.
    for (const file of pending) {
      if (signal !== undefined) throwIfAborted(signal);
      checkPath?.(file.filePath);
      if (!file.existed) {
        await verifyTargetUnchanged(file.filePath, null);
      } else {
        const expectedOriginal =
          file.originalBytes ?? file.loadOriginalBytes?.() ?? file.original;
        const verified = await readVerifiedRegularFile(file.filePath, expectedOriginal);
        verifiedModes.set(file, verified!.stat.mode & 0o7777);
      }
    }
    for (const file of pending) {
      if (signal !== undefined) throwIfAborted(signal);
      checkPath?.(file.filePath);
      const entry: StagedWrite = { file };
      staged.push(entry);
      const directory = path.dirname(file.filePath);
      const token = `${process.pid}.${NodeCrypto.randomUUID()}`;
      const verifiedMode = verifiedModes.get(file);
      if (!file.deleted) {
        createdDirs.push(...(await createDirectoriesTracking(directory)));
        entry.tempPath = path.join(
          directory,
          `.${path.basename(file.filePath)}.${token}.tmp`,
        );
        const existingMode = file.mode ?? (file.existed && process.platform !== "win32"
          ? (verifiedMode !== undefined ? verifiedMode : (await fs.promises.stat(file.filePath)).mode & 0o7777)
          : undefined);
        const writePayload = file.bytes ?? file.loadBytes?.() ?? file.text;
        await fs.promises.writeFile(entry.tempPath, writePayload, {
          encoding: "utf8",
          ...(existingMode === undefined ? {} : { mode: existingMode }),
        });
        if (existingMode !== undefined) await fs.promises.chmod(entry.tempPath, existingMode);
      }
      if (file.existed) {
        entry.backupPath = path.join(
          directory,
          `.${path.basename(file.filePath)}.${token}.bak`,
        );
        if (process.platform === "win32") {
          await fs.promises.copyFile(file.filePath, entry.backupPath);
        } else {
          const backupMode = verifiedMode!;
          const expectedOriginal =
            file.originalBytes ?? file.loadOriginalBytes?.() ?? file.original;
          const backupBytes = Buffer.isBuffer(expectedOriginal)
            ? expectedOriginal
            : Buffer.from(expectedOriginal, "utf8");
          const backupHandle = await fs.promises.open(
            entry.backupPath,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
            backupMode & 0o777,
          );
          try {
            await backupHandle.writeFile(backupBytes);
            await backupHandle.chmod(backupMode);
          } finally {
            await backupHandle.close();
          }
        }
      }
    }
    for (const entry of staged) {
      if (signal !== undefined) throwIfAborted(signal);
      checkPath?.(entry.file.filePath);
      if (entry.file.deleted) {
        await verifyTargetUnchanged(
          entry.file.filePath,
          entry.file.originalBytes ?? entry.file.loadOriginalBytes?.() ?? entry.file.original,
        );
        try {
          await fs.promises.unlink(entry.file.filePath);
        } catch (error) {
          const err = error as NodeJS.ErrnoException;
          if (err.code === "ENOENT") {
            // Already removed.
          } else if (
            process.platform === "win32" &&
            (err.code === "EPERM" || err.code === "EACCES") &&
            (await isWindowsReadOnlyFile(entry.file.filePath))
          ) {
            throw new Error(
              `Failed to delete ${entry.file.filePath}: the file is read-only (${err.code}: ${err.message}). Clear the read-only attribute before deleting it.`,
              { cause: error },
            );
          } else {
            throw error;
          }
        }
      } else {
        await renameWithWindowsRetry(entry.tempPath!, entry.file.filePath, {
          verifyBeforeFirstAttempt: true,
          signal,
          verifyUnchanged: () => {
            checkPath?.(entry.file.filePath);
            const expectedOriginal = entry.file.existed
              ? (entry.file.originalBytes ?? entry.file.loadOriginalBytes?.() ?? entry.file.original)
              : null;
            return verifyTargetUnchanged(entry.file.filePath, expectedOriginal);
          },
        });
        entry.tempPath = undefined;
      }
      committedCount += 1;
    }
    for (const entry of staged) {
      try {
        await removeIfPresent(entry.backupPath);
        await removeIfPresent(entry.tempPath);
      } catch {
        // Best-effort cleanup after a successful commit.
      }
    }
    return;
  } catch (error) {
    const preservedBackups = new Set<string>();
    const rollbackFailures: string[] = [];
    for (let index = committedCount - 1; index >= 0; index--) {
      const entry = staged[index]!;
      if (entry.file.existed) {
        const backupPath = entry.backupPath;
        if (backupPath !== undefined) {
          const verifyRollbackTarget = () => {
            checkPath?.(entry.file.filePath);
            const expectedDuringRollback = entry.file.deleted
              ? null
              : (entry.file.bytes ?? entry.file.loadBytes?.() ?? entry.file.text);
            return verifyTargetUnchanged(entry.file.filePath, expectedDuringRollback);
          };
          try {
            await renameWithWindowsRetry(backupPath, entry.file.filePath, {
              verifyUnchanged: verifyRollbackTarget,
              verifyBeforeFirstAttempt: true,
            });
            entry.backupPath = undefined;
          } catch (rollbackError) {
            const concurrentChange =
              rollbackError instanceof Error &&
              rollbackError.message.startsWith("Aborted edit for ");
            preservedBackups.add(backupPath);
            if (concurrentChange) {
              rollbackFailures.push(
                `${entry.file.filePath} (skipped rollback because file changed concurrently; backup preserved at ${backupPath})`,
              );
            } else {
              // Do not fall back to non-atomic in-place overwrite, which could leave a half-written file.
              rollbackFailures.push(
                `${entry.file.filePath} (rollback failed; backup preserved at ${backupPath})`,
              );
            }
          }
        }
      } else {
        try {
          await renameWithWindowsRetry(entry.file.filePath, entry.file.filePath, {
            verifyUnchanged: async () => {
              checkPath?.(entry.file.filePath);
              const expectedCreated =
                entry.file.bytes ?? entry.file.loadBytes?.() ?? Buffer.from(entry.file.text, "utf8");
              await readVerifiedRegularFile(entry.file.filePath, expectedCreated, { allowMissing: true });
            },
            verifyBeforeFirstAttempt: true,
            renameFn: async () => {
              try {
                await fs.promises.unlink(entry.file.filePath);
              } catch (unlinkErr) {
                if ((unlinkErr as NodeJS.ErrnoException).code !== "ENOENT") throw unlinkErr;
              }
            },
          });
        } catch (unlinkError) {
          const concurrentChange =
            unlinkError instanceof Error &&
            unlinkError.message.startsWith("Aborted edit for ");
          if (concurrentChange) {
            rollbackFailures.push(
              `${entry.file.filePath} (skipped removing newly created file because it changed concurrently)`,
            );
          } else if ((unlinkError as NodeJS.ErrnoException).code !== "ENOENT") {
            rollbackFailures.push(`${entry.file.filePath} (could not remove newly created file during rollback)`);
          }
        }
      }
    }
    for (const entry of staged) {
      try {
        await removeIfPresent(entry.tempPath);
        if (entry.backupPath === undefined || !preservedBackups.has(entry.backupPath)) {
          await removeIfPresent(entry.backupPath);
        }
      } catch {
        // Best-effort cleanup; keep the original error below.
      }
    }
    await removeEmptyDirectories(createdDirs);
    if (rollbackFailures.length > 0) {
      throw new PartialRollbackError(
        `${errorMessage(error)} Partial rollback warning — could not restore: ${rollbackFailures.join("; ")}.`,
        { cause: error },
      );
    }
    throw error;
  }
}
