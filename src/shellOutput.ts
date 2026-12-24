import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export const SHELL_PREVIEW_STREAM_CHARS = 20_000;
export const SHELL_OUTPUT_ID = /^[a-f0-9]{32}$/u;
export const SHELL_OUTPUT_COMPLETE_FILE = ".complete";
export const SHELL_OUTPUT_TRUNCATION_FILES = { stdout: ".stdout-truncated", stderr: ".stderr-truncated" } as const;
export const SHELL_OUTPUT_LIMIT_MIB = 32;
export const SHELL_OUTPUT_PAGE_MAX_LINES = 100;
export const SHELL_OUTPUT_QUERY_MAX_CHARS = 256;
const BATCH_BYTES = 256 * 1024;
const STREAM_LIMIT_BYTES = SHELL_OUTPUT_LIMIT_MIB * 1024 * 1024;
const PAGE_CHARS = 12_000;
const LINE_CHARS = 2_000;
const MATCH_CONTEXT_CHARS = 250;
const STREAMS = ["stdout", "stderr"] as const;
export type ShellOutputStream = (typeof STREAMS)[number];

interface BufferedStream {
  buffer?: Buffer;
  bytes: number;
  acceptedBytes: number;
  truncated?: true;
  file?: fs.promises.FileHandle;
  pending?: Promise<void>;
}

export class ShellOutputCapture {
  private readonly id = randomUUID().replaceAll("-", "");
  private readonly outputDirectory: string;
  private readonly streams: Record<ShellOutputStream, BufferedStream> = {
    stdout: { bytes: 0, acceptedBytes: 0 },
    stderr: { bytes: 0, acceptedBytes: 0 },
  };
  private opening?: Promise<void>;
  private discarding?: Promise<void>;
  private started = false;
  private failed = false;

  constructor(private readonly directory: string) {
    this.outputDirectory = path.join(directory, this.id);
  }

  append(stream: ShellOutputStream, text: string): Promise<void> | undefined {
    if (this.failed || this.discarding !== undefined) return;
    const state = this.streams[stream];
    if (state.truncated || text.length === 0) return;
    try {
      let length = STREAM_LIMIT_BYTES - state.acceptedBytes;
      if (length === 0) {
        state.truncated = true;
        return;
      }
      const input = Buffer.from(text, "utf8");
      if (input.length > length) {
        state.truncated = true;
        // If the limit cuts through a UTF-8 character, drop the whole character.
        while ((input[length]! & 0xc0) === 0x80) length--;
      } else {
        length = input.length;
      }
      state.acceptedBytes += length;
      const write = state.pending === undefined
        ? this.buffer(stream, input, 0, length)
        : state.pending.then(() => this.buffer(stream, input, 0, length));
      if (write === undefined) return;
      const pending = write.catch(() => { this.failed = true; }).finally(() => {
        if (state.pending === pending) delete state.pending;
      });
      state.pending = pending;
      return pending;
    } catch {
      this.failed = true;
    }
  }

  private buffer(stream: ShellOutputStream, input: Buffer, offset: number, length: number): Promise<void> | undefined {
    if (this.failed || this.discarding !== undefined || offset >= length) return;
    const state = this.streams[stream];
    const count = Math.min(length - offset, BATCH_BYTES - state.bytes);
    const size = state.bytes + count;
    const capacity = state.buffer?.length ?? 0;
    if (size > capacity) {
      const expanded = Buffer.allocUnsafe(Math.min(BATCH_BYTES, Math.max(size, capacity * 2, 4096)));
      state.buffer?.copy(expanded, 0, 0, state.bytes);
      state.buffer = expanded;
    }
    input.copy(state.buffer!, state.bytes, offset, offset + count);
    state.bytes = size;
    if (size === BATCH_BYTES) {
      return this.flush(stream).then(() => this.buffer(stream, input, offset + count, length));
    }
  }

  async finish(clipped: boolean, signal: AbortSignal): Promise<{ id: string; truncatedStreams: ShellOutputStream[] } | undefined> {
    let published = false;
    try {
      if (!clipped || signal.aborted || this.discarding !== undefined) return;
      await Promise.all(STREAMS.map((stream) => this.streams[stream].pending));
      if (this.failed || signal.aborted) return;
      const writes = await Promise.allSettled(STREAMS.map((stream) => this.flush(stream)));
      if (writes.some((write) => write.status === "rejected")) return;
      for (const stream of STREAMS) await this.close(stream);
      const truncatedStreams = STREAMS.filter((stream) => this.streams[stream].truncated);
      for (const stream of truncatedStreams) {
        await fs.promises.writeFile(path.join(this.outputDirectory, SHELL_OUTPUT_TRUNCATION_FILES[stream]), "", { flag: "wx", mode: 0o600 });
      }
      // Publish only after both streams are closed. Renaming a directory on
      // Windows can fail while an indexer has a handle to one of its files.
      if (signal.aborted) return;
      await fs.promises.writeFile(path.join(this.outputDirectory, SHELL_OUTPUT_COMPLETE_FILE), "", { flag: "wx", mode: 0o600 });
      if (signal.aborted) return;
      published = true;
      this.started = false;
      return { id: this.id, truncatedStreams };
    } catch {
      // Keep the command result on storage failure.
      return undefined;
    } finally {
      if (!published) await this.discard();
    }
  }

  discard(): Promise<void> {
    this.discarding ??= this.removeOutput();
    return this.discarding;
  }

  private async removeOutput(): Promise<void> {
    await Promise.all(STREAMS.map((stream) => this.streams[stream].pending));
    await Promise.allSettled(STREAMS.map((stream) => this.close(stream)));
    for (const stream of STREAMS) delete this.streams[stream].buffer;
    if (!this.started) return;
    await fs.promises.rm(this.outputDirectory, { recursive: true, force: true }).catch(() => {});
  }

  private async close(stream: ShellOutputStream): Promise<void> {
    const state = this.streams[stream];
    const file = state.file;
    delete state.file;
    await file?.close();
  }

  private async openDirectory(): Promise<void> {
    await fs.promises.mkdir(this.directory, { recursive: true, mode: 0o700 });
    if (!(await fs.promises.lstat(this.directory)).isDirectory()) throw new Error("Invalid shell output directory.");
    await fs.promises.mkdir(this.outputDirectory, { mode: 0o700 });
    this.started = true;
  }

  private async flush(stream: ShellOutputStream): Promise<void> {
    const state = this.streams[stream];
    if (state.bytes === 0) return;
    this.opening ??= this.openDirectory();
    await this.opening;
    state.file ??= await fs.promises.open(path.join(this.outputDirectory, `${stream}.log`), "wx", 0o600);
    for (let offset = 0; offset < state.bytes;) {
      const { bytesWritten } = await state.file.write(state.buffer!, offset, state.bytes - offset);
      if (bytesWritten === 0) throw new Error("Shell log write made no progress.");
      offset += bytesWritten;
    }
    state.bytes = 0;
  }
}

export interface ShellOutputRequest {
  id: string;
  stream: ShellOutputStream;
  startLine: number;
  startColumn: number;
  limit: number;
  query?: string;
}

interface ShellOutputPosition {
  line: number;
  column: number;
}

function avoidSplittingSurrogate(text: string, index: number): number {
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff ? index - 1 : index;
}

async function statIfPresent(file: string): Promise<fs.Stats | undefined> {
  try { return await fs.promises.lstat(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

export async function readShellOutput(directory: string, request: ShellOutputRequest, signal: AbortSignal): Promise<{
  lines: string[];
  next?: ShellOutputPosition;
  truncated?: true;
}> {
  const { id, stream, startLine, startColumn, limit, query } = request;
  if (!SHELL_OUTPUT_ID.test(id)) throw new Error("Invalid shell output ID.");
  const log = path.join(directory, id);
  for (const dir of [directory, log]) {
    const stat = await statIfPresent(dir);
    if (stat?.isDirectory() !== true) throw new Error("Saved shell output was not found in this session.");
  }
  if ((await statIfPresent(path.join(log, SHELL_OUTPUT_COMPLETE_FILE)))?.isFile() !== true) {
    throw new Error("Saved shell output was not found in this session.");
  }
  const file = path.join(log, `${stream}.log`);
  const fileStat = await statIfPresent(file);
  if (fileStat === undefined) return { lines: [] };
  if (!fileStat.isFile()) throw new Error("Invalid saved shell output stream.");

  const truncated = (await statIfPresent(path.join(log, SHELL_OUTPUT_TRUNCATION_FILES[stream])))?.isFile()
    ? true as const : undefined;
  const lines: string[] = [];
  let used = 0;
  let line = 1;
  let column = 1;
  let pending = "";
  let searchedBefore = 1;
  let openLine = false;
  let next: ShellOutputPosition | undefined;

  function emit(text: string, atColumn: number): boolean {
    const row = `${line}${atColumn === 1 ? "" : `:${atColumn}`} | ${text}`;
    if (lines.length >= limit || used + row.length + 1 > PAGE_CHARS) {
      next = { line, column: atColumn };
      return false;
    }
    lines.push(row);
    used += row.length + 1;
    return true;
  }

  function advance(length: number): void {
    column += length;
    pending = pending.slice(length);
  }

  function readSegments(firstColumn: number, endOfLine: boolean): boolean {
    advance(Math.max(0, Math.min(firstColumn - column, pending.length)));
    if (endOfLine && column === 1 && firstColumn === 1 && pending.length === 0) return emit("", 1);
    while (pending.length > LINE_CHARS || (endOfLine && pending.length > 0)) {
      const length = avoidSplittingSurrogate(pending, Math.min(LINE_CHARS, pending.length));
      if (!emit(pending.slice(0, length), column)) return false;
      advance(length);
    }
    return true;
  }

  function searchSegments(needle: string, firstColumn: number, endOfLine: boolean): boolean {
    // Keep enough lookahead for the match and its following context, even when
    // either spans two reads. Keep only the small amount of preceding context needed next.
    const searchable = endOfLine ? pending.length : Math.max(0, pending.length - needle.length - MATCH_CONTEXT_CHARS);
    let start = Math.max(firstColumn, searchedBefore, column) - column;
    while (start < searchable) {
      const found = pending.indexOf(needle, start);
      if (found < 0 || found >= searchable) break;
      const left = avoidSplittingSurrogate(pending, Math.max(0, found - MATCH_CONTEXT_CHARS));
      const right = avoidSplittingSurrogate(pending, Math.min(pending.length, found + needle.length + MATCH_CONTEXT_CHARS));
      const excerpt = `${column + left > 1 ? "…" : ""}${pending.slice(left, right)}${right < pending.length || !endOfLine ? "…" : ""}`;
      if (!emit(excerpt, column + found)) return false;
      start = found + needle.length;
    }
    searchedBefore = column + Math.max(start, searchable);
    const discard = Math.max(0, Math.min(pending.length, searchedBefore - column - MATCH_CONTEXT_CHARS));
    advance(avoidSplittingSurrogate(pending, discard));
    return true;
  }

  function accept(fragment: string, endOfLine: boolean): boolean {
    if (line >= startLine) {
      const firstColumn = line === startLine ? startColumn : 1;
      pending += fragment;
      if (endOfLine && pending.endsWith("\r")) pending = pending.slice(0, -1);
      const complete = query === undefined ? readSegments(firstColumn, endOfLine) : searchSegments(query, firstColumn, endOfLine);
      if (!complete) return false;
    }
    if (endOfLine) {
      line++;
      column = 1;
      pending = "";
      searchedBefore = 1;
      openLine = false;
    } else if (fragment.length > 0) {
      openLine = true;
    }
    return true;
  }

  for await (const chunk of fs.createReadStream(file, { encoding: "utf8", signal })) {
    const fragments = (chunk as string).split("\n");
    for (let i = 0; i < fragments.length; i++) {
      if (!accept(fragments[i]!, i < fragments.length - 1)) return { lines, next, truncated };
    }
  }
  if (openLine && !accept("", true)) return { lines, next, truncated };
  return { lines, truncated };
}
