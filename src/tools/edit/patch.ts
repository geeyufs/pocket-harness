import * as fs from "node:fs";
import type { ToolContext } from "../../types.js";
import { ToolInputError } from "../common.js";
import { buildBatchResult, commitPendingWrites, type PendingFileWrite, readExistingTextFile } from "./atomic.js";
import { preparedEdit, type PreparedEdit, toolEditBatch } from "./ops.js";

interface PatchLine {
  kind: " " | "-" | "+";
  text: string;
}

interface PatchHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: PatchLine[];
  oldNoNewline: boolean;
  newNoNewline: boolean;
}

interface PatchFile {
  oldPath: string | null;
  newPath: string | null;
  hunks: PatchHunk[];
}

function normalizePatchPath(header: string, side: "old" | "new"): string | null {
  const trimmed = header.split("\t")[0]!.trim();
  if (trimmed === "/dev/null") return null;
  if (trimmed.length === 0) throw new ToolInputError("Patch file header has an empty path.");
  if (side === "old" && trimmed.startsWith("a/")) return trimmed.slice(2);
  if (side === "new" && trimmed.startsWith("b/")) return trimmed.slice(2);
  return trimmed;
}

interface PendingPatchSection {
  header?: string;
  headerOldPath?: string;
  headerNewPath?: string;
  indexMode?: string;
  renameFrom?: string;
  renameTo?: string;
  copyFrom?: string;
  copyTo?: string;
  newFileMode?: string;
  deletedFileMode?: string;
  modeChange?: boolean;
  binary?: boolean;
}

function parseDiffGitPaths(header: string): { oldPath?: string; newPath?: string } {
  const rest = header.slice("diff --git ".length);
  if (rest.startsWith('"')) return {};
  if (rest.startsWith("a/") && rest.length >= 7 && (rest.length - 5) % 2 === 0) {
    const pathLen = (rest.length - 5) / 2;
    const left = rest.slice(2, 2 + pathLen);
    const sep = rest.slice(2 + pathLen, 2 + pathLen + 3);
    const right = rest.slice(2 + pathLen + 3);
    if (sep === " b/" && left === right) {
      return { oldPath: left, newPath: right };
    }
  }
  const match = /^a\/(.+?) b\/(.+)$/u.exec(rest);
  if (match === null) return {};
  return { oldPath: match[1]!, newPath: match[2]! };
}

function describeDiffGitTarget(header: string | undefined): string {
  if (header === undefined) return "file";
  const parsed = parseDiffGitPaths(header);
  if (parsed.oldPath !== undefined && parsed.newPath !== undefined) {
    return parsed.oldPath === parsed.newPath ? parsed.oldPath : `${parsed.oldPath} -> ${parsed.newPath}`;
  }
  return header.slice("diff --git ".length).trim() || "file";
}

function rejectUnsupportedPendingPatchSection(section: PendingPatchSection): never {
  const target = describeDiffGitTarget(section.header);
  if (section.binary) {
    throw new ToolInputError(`Binary patches are not supported (${target}).`);
  }
  if (section.renameFrom !== undefined || section.renameTo !== undefined) {
    const from = section.renameFrom ?? target;
    const to = section.renameTo ?? target;
    throw new ToolInputError(`Patch renames are not supported (${from} to ${to}).`);
  }
  if (section.copyFrom !== undefined || section.copyTo !== undefined) {
    const from = section.copyFrom ?? target;
    const to = section.copyTo ?? target;
    throw new ToolInputError(`Patch copies are not supported (${from} to ${to}).`);
  }
  const specialMode = section.indexMode ?? section.newFileMode ?? section.deletedFileMode;
  if (specialMode === "120000") {
    throw new ToolInputError(`Patch symlinks are not supported (${target}).`);
  }
  if (specialMode === "160000") {
    throw new ToolInputError(`Patch submodules are not supported (${target}).`);
  }
  if (section.newFileMode !== undefined) {
    if (section.newFileMode !== "100644" && section.newFileMode !== "") {
      throw new ToolInputError(
        `Patch file mode ${section.newFileMode} is not supported when creating ${target}.`,
      );
    }
    throw new ToolInputError(
      `Patch cannot create empty file ${target} without hunks; use write_file instead.`,
    );
  }
  if (section.deletedFileMode !== undefined) {
    throw new ToolInputError(
      `Patch cannot delete empty file ${target} without hunks (deleting empty files is not supported by apply_patch).`,
    );
  }
  if (section.modeChange) {
    throw new ToolInputError(`Patch file mode changes are not supported (${target}).`);
  }
  throw new ToolInputError(`Patch section for ${target} has no content hunks and is not supported.`);
}

export function parseUnifiedPatch(patchText: string): PatchFile[] {
  const lines = patchText.replace(/\r\n/gu, "\n").split("\n");
  const files: PatchFile[] = [];
  let index = 0;
  let pendingSection: PendingPatchSection | undefined;
  const ensurePending = (): PendingPatchSection => {
    if (pendingSection === undefined) pendingSection = {};
    return pendingSection;
  };
  while (index < lines.length) {
    const line = lines[index]!;
    if (line.trim().length === 0) {
      index += 1;
      continue;
    }
    if (line.startsWith("diff --git ")) {
      if (pendingSection !== undefined) rejectUnsupportedPendingPatchSection(pendingSection);
      const parsedPaths = parseDiffGitPaths(line);
      pendingSection = {
        header: line,
        ...(parsedPaths.oldPath === undefined ? {} : { headerOldPath: parsedPaths.oldPath }),
        ...(parsedPaths.newPath === undefined ? {} : { headerNewPath: parsedPaths.newPath }),
      };
      index += 1;
      continue;
    }
    if (line.startsWith("index ")) {
      const section = ensurePending();
      const modeMatch = /^index\s+\S+\.\.\S+\s+(\d+)\s*$/u.exec(line);
      if (modeMatch !== null) section.indexMode = modeMatch[1]!;
      index += 1;
      continue;
    }
    if (line.startsWith("new file mode")) {
      ensurePending().newFileMode = line.slice("new file mode".length).trim();
      index += 1;
      continue;
    }
    if (line.startsWith("deleted file mode")) {
      ensurePending().deletedFileMode = line.slice("deleted file mode".length).trim();
      index += 1;
      continue;
    }
    if (line.startsWith("old mode ") || line.startsWith("new mode ")) {
      ensurePending().modeChange = true;
      index += 1;
      continue;
    }
    if (line.startsWith("similarity index") || line.startsWith("dissimilarity index")) {
      ensurePending();
      index += 1;
      continue;
    }
    if (line.startsWith("rename from ")) {
      ensurePending().renameFrom = line.slice("rename from ".length).trim();
      index += 1;
      continue;
    }
    if (line.startsWith("rename to ")) {
      ensurePending().renameTo = line.slice("rename to ".length).trim();
      index += 1;
      continue;
    }
    if (line.startsWith("copy from ")) {
      ensurePending().copyFrom = line.slice("copy from ".length).trim();
      index += 1;
      continue;
    }
    if (line.startsWith("copy to ")) {
      ensurePending().copyTo = line.slice("copy to ".length).trim();
      index += 1;
      continue;
    }
    if (line.startsWith("Binary files ") || line === "GIT binary patch") {
      const section = ensurePending();
      section.binary = true;
      rejectUnsupportedPendingPatchSection(section);
    }
    if (!line.startsWith("--- ")) {
      if (line.startsWith("@@")) throw new ToolInputError("Patch hunk appears without a file header.");
      throw new ToolInputError(`Unexpected patch line: ${line.slice(0, 120)}`);
    }
    const sectionMeta = pendingSection;
    pendingSection = undefined;
    if (sectionMeta?.copyFrom !== undefined || sectionMeta?.copyTo !== undefined) {
      rejectUnsupportedPendingPatchSection(sectionMeta);
    }
    if (sectionMeta?.modeChange) {
      rejectUnsupportedPendingPatchSection(sectionMeta);
    }
    if (sectionMeta?.indexMode === "120000" || sectionMeta?.indexMode === "160000") {
      rejectUnsupportedPendingPatchSection(sectionMeta);
    }
    if (
      sectionMeta?.newFileMode !== undefined &&
      sectionMeta.newFileMode !== "100644" &&
      sectionMeta.newFileMode !== ""
    ) {
      rejectUnsupportedPendingPatchSection(sectionMeta);
    }
    if (sectionMeta?.deletedFileMode === "120000" || sectionMeta?.deletedFileMode === "160000") {
      rejectUnsupportedPendingPatchSection(sectionMeta);
    }
    const oldPath = normalizePatchPath(line.slice(4), "old");
    index += 1;
    if (index >= lines.length || !lines[index]!.startsWith("+++ ")) {
      throw new ToolInputError("Patch file header is missing its +++ line.");
    }
    const newPath = normalizePatchPath(lines[index]!.slice(4), "new");
    index += 1;
    if (oldPath === null && newPath === null) {
      throw new ToolInputError("Patch file headers cannot both be /dev/null.");
    }
    if (oldPath !== null && newPath !== null && oldPath !== newPath) {
      throw new ToolInputError(`Patch renames are not supported (${oldPath} to ${newPath}).`);
    }
    if (sectionMeta?.renameFrom !== undefined || sectionMeta?.renameTo !== undefined) {
      rejectUnsupportedPendingPatchSection(sectionMeta);
    }
    if (
      (sectionMeta?.headerNewPath !== undefined && newPath !== null && sectionMeta.headerNewPath !== newPath) ||
      (sectionMeta?.headerOldPath !== undefined && oldPath !== null && sectionMeta.headerOldPath !== oldPath)
    ) {
      if (
        sectionMeta.newFileMode !== undefined ||
        sectionMeta.deletedFileMode !== undefined ||
        sectionMeta.renameFrom !== undefined ||
        sectionMeta.copyFrom !== undefined ||
        sectionMeta.modeChange
      ) {
        rejectUnsupportedPendingPatchSection(sectionMeta);
      }
      throw new ToolInputError(
        `Patch header mismatch: diff --git targets ${describeDiffGitTarget(sectionMeta.header)}, but ---/+++ targets ${newPath ?? oldPath}.`,
      );
    }
    if (sectionMeta?.newFileMode !== undefined && oldPath !== null) {
      throw new ToolInputError(
        `Patch header mismatch for ${describeDiffGitTarget(sectionMeta.header)}: "new file mode" requires "--- /dev/null".`,
      );
    }
    if (sectionMeta?.deletedFileMode !== undefined && newPath !== null) {
      throw new ToolInputError(
        `Patch header mismatch for ${describeDiffGitTarget(sectionMeta.header)}: "deleted file mode" requires "+++ /dev/null".`,
      );
    }
    const hunks: PatchHunk[] = [];
    while (index < lines.length && lines[index]!.startsWith("@@")) {
      const header = lines[index]!;
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(header);
      if (match === null) throw new ToolInputError(`Invalid patch hunk header: ${header.slice(0, 120)}`);
      const hunk: PatchHunk = {
        oldStart: Number(match[1]),
        oldCount: Number(match[2] ?? "1"),
        newStart: Number(match[3]),
        newCount: Number(match[4] ?? "1"),
        lines: [],
        oldNoNewline: false,
        newNoNewline: false,
      };
      index += 1;
      let oldSeen = 0;
      let newSeen = 0;
      let lastKind: PatchLine["kind"] | undefined;
      const consumeMarker = (): void => {
        if (lastKind === "-" || lastKind === " ") hunk.oldNoNewline = true;
        if (lastKind === "+" || lastKind === " ") hunk.newNoNewline = true;
        index += 1;
      };
      while (oldSeen < hunk.oldCount || newSeen < hunk.newCount) {
        if (index >= lines.length) break;
        const hunkLine = lines[index]!;
        if (hunkLine.startsWith("\\ No newline")) {
          consumeMarker();
          continue;
        }
        const kind = hunkLine[0];
        if (kind !== " " && kind !== "-" && kind !== "+") break;
        const addsOld = kind !== "+";
        const addsNew = kind !== "-";
        if (
          (addsOld && oldSeen >= hunk.oldCount) ||
          (addsNew && newSeen >= hunk.newCount)
        ) {
          break;
        }
        hunk.lines.push({ kind, text: hunkLine.slice(1) });
        if (addsOld) oldSeen += 1;
        if (addsNew) newSeen += 1;
        lastKind = kind;
        index += 1;
      }
      while (index < lines.length && lines[index]!.startsWith("\\ No newline")) {
        consumeMarker();
      }
      if (oldSeen !== hunk.oldCount || newSeen !== hunk.newCount) {
        throw new ToolInputError(
          `Patch hunk line count mismatch: expected old ${hunk.oldCount}/new ${hunk.newCount}, found ${oldSeen}/${newSeen}.`,
        );
      }
      hunks.push(hunk);
    }
    if (hunks.length === 0) {
      throw new ToolInputError("Patch file section has no hunks.");
    }
    files.push({ oldPath, newPath, hunks });
  }
  if (pendingSection !== undefined) {
    rejectUnsupportedPendingPatchSection(pendingSection);
  }
  if (files.length === 0) {
    throw new ToolInputError("Patch contains no file changes.");
  }
  return files;
}

function applyPatchHunksToText(
  displayPath: string,
  original: string,
  hunks: readonly PatchHunk[],
): string {
  const newline = original.includes("\r\n") ? "\r\n" : "\n";
  const resultLines = (original.match(/[^\n]*\n|[^\n]+$/gu) ?? []).map((line) => {
    const ending = line.endsWith("\r\n") ? "\r\n" : line.endsWith("\n") ? "\n" : "";
    return { text: ending.length > 0 ? line.slice(0, -ending.length) : line, ending };
  });
  let offset = 0;
  for (let hunkIndex = 0; hunkIndex < hunks.length; hunkIndex++) {
    const hunk = hunks[hunkIndex]!;
    const oldLines = hunk.lines.filter((line) => line.kind !== "+").map((line) => line.text);
    const newLines = hunk.lines.filter((line) => line.kind !== "-").map((line) => line.text);
    const startIndex =
      (hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart - 1) + offset;
    if (startIndex < 0 || startIndex + oldLines.length > resultLines.length) {
      throw new Error(
        `Patch hunk ${hunkIndex + 1} in ${displayPath} is out of range for the file.`,
      );
    }
    for (let lineIndex = 0; lineIndex < oldLines.length; lineIndex++) {
      if (resultLines[startIndex + lineIndex]!.text !== oldLines[lineIndex]) {
        throw new Error(
          `Patch hunk ${hunkIndex + 1} in ${displayPath} does not match at line ${hunk.oldStart + lineIndex}.`,
        );
      }
    }
    const removedEndings: string[] = [];
    let originalIndex = 0;
    for (const line of hunk.lines) {
      if (line.kind === "-") removedEndings.push(resultLines[startIndex + originalIndex]!.ending);
      if (line.kind !== "+") originalIndex++;
    }
    originalIndex = 0;
    let removedIndex = 0;
    const replacements = hunk.lines.flatMap((line) => {
      if (line.kind === "-") {
        originalIndex++;
        return [];
      }
      if (line.kind === " ") return [resultLines[startIndex + originalIndex++]!];
      const nearby = resultLines[Math.min(startIndex + originalIndex, resultLines.length - 1)]?.ending;
      const ending = removedEndings[removedIndex++] || nearby || newline;
      return [{ text: line.text, ending }];
    });
    resultLines.splice(startIndex, oldLines.length, ...replacements);
    offset += newLines.length - oldLines.length;
  }
  const lastHunk = hunks[hunks.length - 1];
  let hasFinalNewline = original.length === 0 || original.endsWith("\n");
  if (
    lastHunk !== undefined &&
    (lastHunk.oldNoNewline || lastHunk.newNoNewline)
  ) {
    hasFinalNewline = !lastHunk.newNoNewline;
  }
  return resultLines.map((line, index) => {
    const isLast = index === resultLines.length - 1;
    return line.text + (isLast && !hasFinalNewline ? "" : line.ending || newline);
  }).join("");
}

export async function toolApplyPatch(args: Record<string, unknown>, context: ToolContext): Promise<PreparedEdit> {
  const hasPatch = args.patch !== undefined;
  const hasEdits = args.edits !== undefined;
  if (hasPatch === hasEdits) {
    throw new ToolInputError('Provide either "patch" or "edits", not both.');
  }
  if (!hasPatch) return await toolEditBatch(args, context);
  if (typeof args.patch !== "string" || args.patch.trim().length === 0) {
    throw new ToolInputError('Argument "patch" must be a non-empty unified diff string.');
  }
  const files = parseUnifiedPatch(args.patch);
  const pending = new Map<string, PendingFileWrite>();
  for (const filePatch of files) {
    const relativePath = filePatch.newPath ?? filePatch.oldPath;
    if (relativePath === null) throw new ToolInputError("Patch target path is missing.");
    const filePath = context.workspace.resolve(relativePath, "write");
    const displayPath = context.workspace.display(filePath);
    if (pending.has(filePath)) {
      throw new ToolInputError(`Patch contains multiple sections for ${displayPath}.`);
    }
    const creating = filePatch.oldPath === null;
    const deleting = filePatch.newPath === null;
    let original = "";
    let originalBytes: Buffer | undefined;
    let convertedFrom: string | undefined;
    let existed = false;
    if (creating) {
      if (fs.existsSync(filePath)) {
        throw new Error(`Patch cannot create ${displayPath}: the file already exists.`);
      }
    } else {
      const read = await readExistingTextFile(filePath, displayPath);
      original = read.text;
      originalBytes = read.bytes;
      convertedFrom = read.convertedFrom;
      existed = true;
    }
    let text = applyPatchHunksToText(displayPath, original, filePatch.hunks);
    if (deleting) {
      if (text.length > 0) {
        throw new Error(`Deletion patch for ${displayPath} did not remove every line.`);
      }
      text = "";
    }
    pending.set(filePath, {
      filePath,
      original,
      ...(originalBytes === undefined ? {} : { originalBytes }),
      ...(convertedFrom === undefined ? {} : { convertedFrom }),
      existed,
      text,
      deleted: deleting,
      replacements: filePatch.hunks.length,
    });
  }
  const fileList = [...pending.values()];
  const result = buildBatchResult(
    context,
    fileList,
    [
      `Applied patch to ${fileList.length} file(s):`,
      ...fileList.map((file) => {
        const display = context.workspace.display(file.filePath);
        if (file.deleted) return `- deleted ${display}`;
        if (!file.existed) return `- created ${display}`;
        const conversionNote = file.convertedFrom === undefined ? "" : ` (converted from ${file.convertedFrom} to UTF-8)`;
        return `- updated ${display}${conversionNote}`;
      }),
    ],
    {
      files: fileList.map((file) => ({
        path: file.filePath,
        action: file.deleted ? "deleted" : file.existed ? "updated" : "created",
        ...(file.deleted || file.convertedFrom === undefined ? {} : { convertedFrom: file.convertedFrom }),
      })),
    },
  );
  return preparedEdit(context, fileList.map((file) => file.filePath), () => commitPendingWrites(fileList, context.signal), result);
}
