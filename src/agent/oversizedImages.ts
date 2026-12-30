import * as fs from "node:fs";
import * as path from "node:path";
import { throwIfAborted } from "../abort.js";
import { rmdirIfEmpty, unlinkWithRetry } from "../fsCleanup.js";
import type { Workspace } from "../workspace.js";
import { newId } from "./helpers.js";

const MIME_TO_EXTENSION: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/bmp": ".bmp",
  "image/x-ms-bmp": ".bmp",
  "image/tiff": ".tiff",
  "image/avif": ".avif",
  "image/jxl": ".jxl",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "image/svg+xml": ".svg",
};

export function base64DecodedBytes(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

export function formatImageByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function imageExtensionForMime(mimeType: string): string {
  const base = mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return MIME_TO_EXTENSION[base] ?? ".bin";
}

export async function saveTempSessionImage(
  tempDir: string,
  data: string | Buffer,
  mimeType: string,
  workspace: Workspace,
  signal?: AbortSignal,
): Promise<string> {
  if (signal !== undefined) throwIfAborted(signal);
  await fs.promises.mkdir(tempDir, { recursive: true });
  const filePath = path.join(tempDir, `attached-${newId("img")}${imageExtensionForMime(mimeType)}`);
  try {
    try {
      await fs.promises.writeFile(filePath, data, "base64");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await fs.promises.mkdir(tempDir, { recursive: true });
      await fs.promises.writeFile(filePath, data, "base64");
    }
  } catch (error) {
    await fs.promises.unlink(filePath).catch(() => {});
    await rmdirIfEmpty(tempDir).catch(() => {});
    throw error;
  }
  workspace.allowReadableDir(tempDir);
  return filePath;
}

export async function linkOrAllowExternalImageFile(
  tempDir: string,
  sourcePath: string,
  mimeType: string,
  workspace: Workspace,
  signal?: AbortSignal,
): Promise<{ filePath: string; createdTempFile?: string }> {
  if (signal !== undefined) throwIfAborted(signal);
  if (workspace.contains(sourcePath)) {
    return { filePath: sourcePath };
  }
  const ext = path.extname(sourcePath) || imageExtensionForMime(mimeType);
  const linkedPath = path.join(tempDir, `attached-${newId("img")}${ext}`);
  const linkOrCopy = async (): Promise<void> => {
    await fs.promises.mkdir(tempDir, { recursive: true });
    try {
      await fs.promises.link(sourcePath, linkedPath);
    } catch {
      await fs.promises.copyFile(sourcePath, linkedPath, fs.constants.COPYFILE_EXCL);
    }
  };
  try {
    try {
      await linkOrCopy();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await linkOrCopy();
    }
    workspace.allowReadableDir(tempDir);
    return { filePath: linkedPath, createdTempFile: linkedPath };
  } catch {
    await rmdirIfEmpty(tempDir).catch(() => {});
    // Fallback if temp directory is unwritable: grant read access only to this exact file.
    workspace.allowReadableFile(sourcePath);
    return { filePath: sourcePath };
  }
}

export async function cleanupTempSessionImages(paths: readonly string[]): Promise<void> {
  const dirs = new Set<string>();
  for (const filePath of paths) {
    dirs.add(path.dirname(filePath));
    try {
      await unlinkWithRetry(filePath);
    } catch {
      // Best-effort cleanup of uncommitted temporary image files.
    }
  }
  for (const dir of dirs) {
    try {
      await rmdirIfEmpty(dir);
    } catch {
      // Ignore if non-empty or already removed.
    }
  }
}

export function formatImageHandoffNote(
  filePath: string,
  mimeType: string,
  bytes: number,
): string {
  return `[User uploaded an image (${mimeType}, ${formatImageByteSize(bytes)}). The file is available at "${filePath}". The harness could not decode the file. Use an available tool that can read the format or convert it to PNG or JPEG and inspect the result. If no available tool can read it, ask the user for a readable copy.]`;
}

export const DROPPED_IMAGE_HISTORY_NOTICE = "[This image was dropped because of size limits.]";
