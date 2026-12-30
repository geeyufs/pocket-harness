import * as fs from "node:fs";
import { throwIfAborted } from "../../abort.js";
import type { ToolContext, ToolResult } from "../../types.js";
import { boundRawOutputText, DEFAULT_READ_LINES, errorMessage, integerArg, MAX_MODEL_OUTPUT_CHARS, MAX_READ_LINES, MAX_READ_SLICES, stringArg, ToolInputError, truncateMiddle } from "../common.js";
import { openRegularFileReadOnly, sliceWithinChars } from "./common.js";
import { buildFileOutlineResult } from "./outline.js";
import { buildFileMetadataResult } from "./metadata.js";

export async function toolReadFileBatch(
  inputPaths: readonly string[],
  mode: "metadata_only" | "outline",
  context: ToolContext,
  options?: { topLevelOnly?: boolean },
): Promise<ToolResult> {
  const resolvedPaths = inputPaths.map((p) => context.workspace.resolveReadableFile(p));
  throwIfAborted(context.signal);

  const items: Array<Record<string, unknown>> = [];
  const blocks: string[] = [];
  const instructionTargets: string[] = [];
  let totalFiles = 0;
  let totalBytes = 0;
  let totalLines = 0;
  let anyBounded = false;

  for (const filePath of resolvedPaths) {
    throwIfAborted(context.signal);
    const display = context.workspace.display(filePath);
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(filePath);
    } catch (error) {
      const message = `${display}: Error: ${errorMessage(error)}`;
      blocks.push(message);
      items.push({ path: filePath, isError: true, error: errorMessage(error) });
      continue;
    }
    if (stat.isDirectory()) {
      const message = `${display}: Error: is a directory. Use list_dir instead.`;
      blocks.push(message);
      items.push({ path: filePath, isError: true, error: "is a directory" });
      continue;
    }
    if (mode === "metadata_only") {
      try {
        let headSlice: Buffer | undefined;
        if (stat.isFile() && stat.size >= 2) {
          const head = Buffer.alloc(12);
          const { handle: peekHandle } = await openRegularFileReadOnly(filePath, display);
          try {
            const { bytesRead } = await peekHandle.read(head, 0, Math.min(12, stat.size), 0);
            headSlice = head.subarray(0, bytesRead);
          } finally {
            await peekHandle.close();
          }
        }
        const res = await buildFileMetadataResult(filePath, display, stat, headSlice, context.signal);
        blocks.push(res.output);
        const raw = res.rawOutput as Record<string, unknown>;
        items.push(raw);
        totalFiles += 1;
        totalBytes += typeof raw.bytes === "number" ? raw.bytes : 0;
        if (raw.lineCountStatus === "exact" && typeof raw.lines === "number") {
          totalLines += raw.lines;
        } else if (raw.lineCountStatus === "bounded" && typeof raw.minLines === "number") {
          totalLines += raw.minLines;
          anyBounded = true;
        }
      } catch (error) {
        if (context.signal.aborted) throw error;
        const message = `${display}: Error: ${errorMessage(error)}`;
        blocks.push(message);
        items.push({ path: filePath, isError: true, error: errorMessage(error) });
      }
    } else {
      if (!stat.isFile()) {
        const message = `${display}: Error: is not a regular file and cannot be outlined.`;
        blocks.push(message);
        items.push({ path: filePath, isError: true, error: "not a regular file" });
        continue;
      }
      try {
        const res = await buildFileOutlineResult(filePath, display, stat.size, context.signal, {
          ...(options?.topLevelOnly ? { topLevelOnly: true } : {}),
        });
        blocks.push(res.output);
        if (res.instructionTargets !== undefined) instructionTargets.push(...res.instructionTargets);
        items.push(res.rawOutput as Record<string, unknown>);
      } catch (error) {
        if (context.signal.aborted) throw error;
        const message = `${display}: Error: ${errorMessage(error)}`;
        blocks.push(message);
        items.push({ path: filePath, isError: true, error: errorMessage(error) });
      }
    }
  }

  if (mode === "metadata_only") {
    const totalLine =
      totalFiles > 0
        ? `Total: ${totalFiles} ${totalFiles === 1 ? "file" : "files"}, ${totalLines}${anyBounded ? "+" : ""} ${totalLines === 1 && !anyBounded ? "line" : "lines"}, ${totalBytes} bytes`
        : undefined;
    const fullOutput = totalLine !== undefined ? `${blocks.join("\n")}\n${totalLine}` : blocks.join("\n");
    const output = truncateMiddle(fullOutput, MAX_MODEL_OUTPUT_CHARS);
    return {
      output,
      isError: false,
      rawOutput: {
        metadataOnly: true,
        items,
        totals: { files: totalFiles, bytes: totalBytes, lines: totalLines, ...(anyBounded ? { anyBounded: true } : {}) },
        type: "text",
        text: boundRawOutputText(output),
      },
    };
  }

  const joined = blocks.join("\n\n");
  const truncated = joined.length > MAX_MODEL_OUTPUT_CHARS;
  const output = truncated ? truncateMiddle(joined, MAX_MODEL_OUTPUT_CHARS) : joined;
  return {
    output,
    isError: false,
    ...(instructionTargets.length > 0 ? { instructionTargets } : {}),
    rawOutput: {
      outline: true,
      items,
      truncated,
      type: "text",
      text: boundRawOutputText(output),
    },
  };
}

interface ReadFileSliceRequest {
  path: string;
  offset?: number;
  limit?: number;
}

export function parseReadSlicesArg(rawSlices: unknown): ReadFileSliceRequest[] {
  if (!Array.isArray(rawSlices) || rawSlices.length === 0 || rawSlices.length > MAX_READ_SLICES) {
    throw new ToolInputError(
      `Argument "slices" must be an array of 1 to ${MAX_READ_SLICES} slice objects.`,
    );
  }
  const allowedKeys = new Set(["path", "offset", "limit"]);
  const parsed: ReadFileSliceRequest[] = [];
  for (let i = 0; i < rawSlices.length; i++) {
    const entry = rawSlices[i];
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw new ToolInputError(`Argument "slices[${i}]" must be an object with a "path" string.`);
    }
    const record = entry as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (!allowedKeys.has(key)) {
        throw new ToolInputError(`Unknown property "${key}" in "slices[${i}]".`);
      }
    }
    const slicePath = stringArg(record, "path");
    if (slicePath === undefined || slicePath.trim().length === 0) {
      throw new ToolInputError(`Argument "slices[${i}].path" must be a non-empty string.`);
    }
    const offset = integerArg(record, "offset", { optional: true, min: 1 });
    if (offset !== undefined && !Number.isSafeInteger(offset)) {
      throw new ToolInputError(`Argument "slices[${i}].offset" must be a safe integer.`);
    }
    const limit = integerArg(record, "limit", { optional: true, min: 1, max: MAX_READ_LINES });
    parsed.push({
      path: slicePath,
      ...(offset === undefined ? {} : { offset }),
      ...(limit === undefined ? {} : { limit }),
    });
  }
  return parsed;
}

export async function toolReadFileSlices(
  slices: readonly ReadFileSliceRequest[],
  context: ToolContext,
  readSingleFile: (
    args: Record<string, unknown>,
    context: ToolContext,
    options?: { maxOutputChars?: number; allowImages?: boolean },
  ) => Promise<ToolResult>,
): Promise<ToolResult> {
  // Enforce workspace boundaries upfront for every requested slice.
  const resolvedSlices = slices.map((slice) => ({
    ...slice,
    filePath: context.workspace.resolveReadableFile(slice.path),
  }));
  throwIfAborted(context.signal);

  const FOOTER_RESERVE = 256;
  const maxBodyChars = MAX_MODEL_OUTPUT_CHARS - FOOTER_RESERVE;
  let remainingBudget = maxBodyChars;
  const blocks: string[] = [];
  const items: Array<Record<string, unknown>> = [];
  const instructionTargets: string[] = [];
  let emittedSlices = 0;
  let truncated = false;

  for (let i = 0; i < resolvedSlices.length; i++) {
    throwIfAborted(context.signal);
    const slice = resolvedSlices[i]!;
    const display = context.workspace.display(slice.filePath);
    const sepCost = blocks.length > 0 ? 2 : 0;
    if (remainingBudget - sepCost < 160) {
      truncated = true;
      break;
    }
    const sliceBudget = remainingBudget - sepCost;
    try {
      const result = await readSingleFile(
        {
          path: slice.path,
          ...(slice.offset === undefined ? {} : { offset: slice.offset }),
          ...(slice.limit === undefined ? {} : { limit: slice.limit }),
        },
        context,
        { maxOutputChars: sliceBudget, allowImages: false },
      );
      let blockText = result.output;
      let blockClipped = false;
      if (blockText.length > sliceBudget) {
        blockText = `${sliceWithinChars(blockText, Math.max(0, sliceBudget - 40))}\n... (slice truncated by output budget)`;
        blockClipped = true;
      }
      blocks.push(blockText);
      remainingBudget -= sepCost + blockText.length;
      emittedSlices += 1;
      instructionTargets.push(display);
      const raw = (result.rawOutput ?? {}) as Record<string, unknown>;
      items.push({
        ...raw,
        requestedOffset: slice.offset ?? 1,
        requestedLimit: slice.limit ?? DEFAULT_READ_LINES,
      });
      const sliceTruncated =
        blockClipped ||
        (raw.linesTruncated === true &&
          (raw.stopReason === "output_limit" || raw.stopReason === "scan_limit"));
      if (sliceTruncated) {
        truncated = true;
        if (blockClipped || raw.stopReason === "output_limit") {
          break;
        }
      }
    } catch (error) {
      if (context.signal.aborted) throw error;
      const errMsg = errorMessage(error);
      let blockText = `${display}: Error: ${errMsg}`;
      if (blockText.length > sliceBudget) {
        blockText = sliceWithinChars(blockText, sliceBudget);
        truncated = true;
      }
      blocks.push(blockText);
      remainingBudget -= sepCost + blockText.length;
      emittedSlices += 1;
      items.push({
        path: slice.filePath,
        requestedOffset: slice.offset ?? 1,
        requestedLimit: slice.limit ?? DEFAULT_READ_LINES,
        isError: true,
        error: errMsg,
      });
      if (truncated) break;
    }
  }

  const omittedSlices = resolvedSlices.length - emittedSlices;
  if (omittedSlices > 0) truncated = true;
  const footer =
    omittedSlices > 0
      ? `\n\n... (output limit reached; omitted ${omittedSlices} of ${resolvedSlices.length} requested ${resolvedSlices.length === 1 ? "slice" : "slices"})`
      : "";
  const fullOutput = `${blocks.join("\n\n")}${footer}`;
  const output = fullOutput.length <= MAX_MODEL_OUTPUT_CHARS ? fullOutput : truncateMiddle(fullOutput, MAX_MODEL_OUTPUT_CHARS);

  return {
    output,
    isError: false,
    ...(instructionTargets.length > 0 ? { instructionTargets } : {}),
    rawOutput: {
      slices: items,
      requestedSlices: resolvedSlices.length,
      emittedSlices,
      omittedSlices,
      truncated,
      type: "text",
      text: boundRawOutputText(output),
    },
  };
}
