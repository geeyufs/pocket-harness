import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { abortError, throwIfAborted } from "../../abort.js";
import { detectShell } from "../../shell.js";
import { readShellOutput, SHELL_OUTPUT_ID, SHELL_OUTPUT_LIMIT_MIB, SHELL_OUTPUT_PAGE_MAX_LINES, SHELL_OUTPUT_QUERY_MAX_CHARS, SHELL_PREVIEW_STREAM_CHARS, ShellOutputCapture, type ShellOutputRequest } from "../../shellOutput.js";
import type { ToolContext, ToolResult } from "../../types.js";
import { boundRawOutputText, booleanArg, decodeChunk, effectiveToolTimeoutMax, integerArg, MAX_ACP_TEXT_CHARS, MAX_FOREGROUND_TIMEOUT_MS, MAX_MODEL_OUTPUT_CHARS, requiredString, stringArg, ToolInputError, truncateMiddle } from "../common.js";
import { buildShellChildEnv, createAnsiStreamStripper, stripAnsi, terminateProcessTree, wrapPowerShellCommand } from "./process.js";

export type ShellJobStatus = "running" | "completed" | "failed" | "timed_out" | "killed";

export type ForegroundCommandStatus = "completed" | "failed" | "timed_out" | "cancelled";

export interface ForegroundCancelResult {
  cancelled: boolean;
  commandId: string;
  status: ForegroundCommandStatus | "cancelling" | "not_found";
}

export interface ShellJobSnapshot {
  persistent?: boolean;
  id: string;
  command: string;
  status: ShellJobStatus;
  pid: number | undefined;
  exitCode: number | null;
  startedAt: string;
  finishedAt?: string;
  stdout: string;
  stderr: string;
  stdoutBytes: number;
  stderrBytes: number;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  unread: boolean;
  stdinOpen: boolean;
  terminationUnconfirmed?: boolean;
}

export interface ShellJobDeltaSnapshot extends ShellJobSnapshot {
  sinceLastRead: true;
  deltaMissedEarlier?: boolean;
}

export interface ShellJobStreamPositions {
  stdout: number;
  stderr: number;
}

export interface ShellJobWaitOptions {
  waitForOutput?: boolean;
  waitForPattern?: string;
  waitAfterPositions?: ShellJobStreamPositions;
}

interface JobWaiter {
  shouldWake: () => boolean;
  wake: () => void;
}

interface ManagedShellJob {
  persistent: boolean;
  id: string;
  command: string;
  child: ChildProcess;
  pid: number | undefined;
  status: ShellJobStatus;
  exitCode: number | null;
  startedAt: string;
  finishedAt?: string;
  stdout: string;
  stderr: string;
  stdoutBytes: number;
  stderrBytes: number;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  stdoutTrimmedChars: number;
  stderrTrimmedChars: number;
  stdoutReadPos: number;
  stderrReadPos: number;
  unread: boolean;
  stdinOpen: boolean;
  timedOut: boolean;
  killRequested: boolean;
  terminationUnconfirmed: boolean;
  timer: NodeJS.Timeout | undefined;
  killFallbackTimer: NodeJS.Timeout | undefined;
  waiters: Set<JobWaiter>;
  closeWaiters: Set<() => void>;
  closed: boolean;
  capture?: ShellOutputCapture;
  onOutputListeners: Set<(stream: "stdout" | "stderr", text: string) => void>;
}

const MAX_JOB_STREAM_CHARS = 200_000;

export const MAX_BACKGROUND_JOB_TIMEOUT_MS = 86_400_000;

export class ShellJobManager {
  private readonly jobs = new Map<string, ManagedShellJob>();
  private readonly foregroundCommands = new Map<string, () => ForegroundCancelResult>();
  private readonly finishedForegroundStatuses = new Map<string, ForegroundCommandStatus>();
  private nextId = 1;

  registerForeground(id: string, cancel: () => ForegroundCancelResult): void {
    this.finishedForegroundStatuses.delete(id);
    this.foregroundCommands.set(id, cancel);
  }

  unregisterForeground(id: string): void {
    this.foregroundCommands.delete(id);
  }

  finishForeground(id: string, status: ForegroundCommandStatus): void {
    this.foregroundCommands.delete(id);
    this.finishedForegroundStatuses.delete(id);
    this.finishedForegroundStatuses.set(id, status);
    if (this.finishedForegroundStatuses.size > 100) {
      const oldest = this.finishedForegroundStatuses.keys().next().value;
      if (oldest !== undefined) this.finishedForegroundStatuses.delete(oldest);
    }
  }

  cancelForeground(id: string): ForegroundCancelResult {
    const cancel = this.foregroundCommands.get(id);
    if (cancel !== undefined) return cancel();
    const finished = this.finishedForegroundStatuses.get(id);
    if (finished !== undefined) {
      return { cancelled: false, commandId: id, status: finished };
    }
    return { cancelled: false, commandId: id, status: "not_found" };
  }

  listForegroundIds(): string[] {
    return [...this.foregroundCommands.keys()];
  }

  private isDirectChildAlive(job: ManagedShellJob): boolean {
    return job.pid !== undefined && job.child.exitCode === null && job.child.signalCode === null;
  }

  private canTerminateJob(job: ManagedShellJob): boolean {
    if (job.pid === undefined) return false;
    return process.platform === "win32" ? this.isDirectChildAlive(job) : true;
  }

  hasRunningJobs(): boolean {
    return [...this.jobs.values()].some(
      (job) => job.status === "running" && (!job.terminationUnconfirmed || this.isDirectChildAlive(job)),
    );
  }

  start(
    command: string,
    timeoutMs: number,
    cwd: string,
    persistent = false,
    onClose?: () => void,
    onOutput?: (stream: "stdout" | "stderr", text: string) => void,
    shellOutputDirectory?: string,
  ): { id: string; pid: number | undefined; status: ShellJobStatus } {
    const shell = detectShell();
    const script = shell.kind === "powershell" ? wrapPowerShellCommand(command) : command;
    const id = `job_${this.nextId++}`;
    const child = spawn(shell.executable, [...shell.argsPrefix, script], {
      cwd,
      env: buildShellChildEnv(),
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    const job: ManagedShellJob = {
      persistent,
      id,
      command,
      child,
      pid: child.pid,
      status: "running",
      exitCode: null,
      startedAt: new Date().toISOString(),
      stdout: "",
      stderr: "",
      stdoutBytes: 0,
      stderrBytes: 0,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutTrimmedChars: 0,
      stderrTrimmedChars: 0,
      stdoutReadPos: 0,
      stderrReadPos: 0,
      unread: false,
      stdinOpen: child.stdin !== null,
      timedOut: false,
      killRequested: false,
      terminationUnconfirmed: false,
      timer:
        timeoutMs > 0
          ? setTimeout(() => {
              if (job.status !== "running") return;
              job.timedOut = true;
              job.stdinOpen = false;
              if (this.canTerminateJob(job)) terminateProcessTree(child.pid);
              if (job.status === "running") {
                job.status = "timed_out";
                job.finishedAt = new Date().toISOString();
                job.unread = true;
                this.resolveWaiters(job);
              }
            }, timeoutMs)
          : undefined,
      killFallbackTimer: undefined,
      waiters: new Set(),
      closeWaiters: new Set(),
      closed: false,
      ...(shellOutputDirectory === undefined ? {} : { capture: new ShellOutputCapture(shellOutputDirectory) }),
      onOutputListeners: onOutput === undefined ? new Set() : new Set([onOutput]),
    };
    job.timer?.unref?.();
    child.stdin?.on("error", () => {
      job.stdinOpen = false;
    });
    child.stdin?.on("close", () => {
      job.stdinOpen = false;
    });
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    const stdoutAnsi = createAnsiStreamStripper();
    const stderrAnsi = createAnsiStreamStripper();
    const appendText = (stream: "stdout" | "stderr", text: string): void => {
      if (text.length === 0) return;
      job.capture?.append(stream, text);
      if (stream === "stdout") {
        job.stdout += text;
        if (job.stdout.length > MAX_JOB_STREAM_CHARS) {
          const excess = job.stdout.length - MAX_JOB_STREAM_CHARS;
          job.stdout = job.stdout.slice(excess);
          job.stdoutTrimmedChars += excess;
          job.stdoutTruncated = true;
        }
      } else {
        job.stderr += text;
        if (job.stderr.length > MAX_JOB_STREAM_CHARS) {
          const excess = job.stderr.length - MAX_JOB_STREAM_CHARS;
          job.stderr = job.stderr.slice(excess);
          job.stderrTrimmedChars += excess;
          job.stderrTruncated = true;
        }
      }
      for (const listener of job.onOutputListeners) {
        try {
          listener(stream, text);
        } catch {
          // Live listeners are best effort.
        }
      }
      this.checkWaiters(job);
    };
    const append = (stream: "stdout" | "stderr", chunk: Buffer | string): void => {
      const byteLen = typeof chunk === "string" ? Buffer.byteLength(chunk, "utf8") : chunk.byteLength;
      if (stream === "stdout") job.stdoutBytes += byteLen;
      else job.stderrBytes += byteLen;
      if (byteLen > 0 && job.status !== "running") {
        job.unread = true;
      }
      const decoder = stream === "stdout" ? stdoutDecoder : stderrDecoder;
      const decoded = decodeChunk(decoder, chunk);
      const clean = stream === "stdout" ? stdoutAnsi.push(decoded) : stderrAnsi.push(decoded);
      appendText(stream, clean);
    };
    child.stdout?.on("data", (chunk: Buffer | string) => append("stdout", chunk));
    child.stderr?.on("data", (chunk: Buffer | string) => append("stderr", chunk));
    child.on("error", (error) => {
      job.stdinOpen = false;
      appendText("stderr", `Could not start shell: ${error.message}\n`);
      job.exitCode = null;
    });
    child.on("close", (code, signal) => {
      job.stdinOpen = false;
      job.closed = true;
      job.onOutputListeners.clear();
      onClose?.();
      const stdoutTail = stdoutAnsi.push(stdoutDecoder.end()) + stdoutAnsi.end();
      if (stdoutTail.length > 0) {
        appendText("stdout", stdoutTail);
        if (job.status !== "running") job.unread = true;
      }
      const stderrTail = stderrAnsi.push(stderrDecoder.end()) + stderrAnsi.end();
      if (stderrTail.length > 0) {
        appendText("stderr", stderrTail);
        if (job.status !== "running") job.unread = true;
      }
      if (job.timer !== undefined) clearTimeout(job.timer);
      if (job.killFallbackTimer !== undefined) clearTimeout(job.killFallbackTimer);
      job.exitCode = code ?? (signal ? 128 : null);
      job.terminationUnconfirmed = false;
      if (job.status === "running") {
        if (job.killRequested) {
          job.status = "killed";
          if (job.stdoutBytes > 0 || job.stderrBytes > 0) job.unread = true;
        } else if (job.timedOut) {
          job.status = "timed_out";
          job.unread = true;
        } else {
          job.status = code === 0 ? "completed" : "failed";
          job.unread = true;
        }
        job.finishedAt = new Date().toISOString();
      }
      this.resolveWaiters(job);
      const closeWaiters = [...job.closeWaiters];
      job.closeWaiters.clear();
      for (const wake of closeWaiters) wake();
    });
    this.jobs.set(id, job);
    return { id, pid: job.pid, status: job.status };
  }

  async waitForClose(id: string, graceMs: number): Promise<ShellJobSnapshot | undefined> {
    const job = this.jobs.get(id);
    if (job === undefined) return undefined;
    if (job.closed) return this.snapshot(job);
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (timedOut: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        job.closeWaiters.delete(onClose);
        if (timedOut && !job.closed) {
          job.terminationUnconfirmed = true;
        }
        resolve();
      };
      const onClose = () => done(false);
      const timer = setTimeout(() => done(true), graceMs);
      timer.unref?.();
      job.closeWaiters.add(onClose);
    });
    return this.snapshot(job);
  }

  discardCapture(id: string): void {
    const job = this.jobs.get(id);
    if (job?.capture === undefined) return;
    const capture = job.capture;
    delete job.capture;
    void capture.discard();
  }

  async finishCapture(id: string, deadlineMs = 500): Promise<{ outputId?: string; note: string }> {
    const job = this.jobs.get(id);
    if (job?.capture === undefined) return { note: "" };
    const capture = job.capture;
    delete job.capture;
    const cleanStdout = stripAnsi(job.stdout);
    const cleanStderr = stripAnsi(job.stderr);
    const clipped =
      job.stdoutTruncated ||
      job.stderrTruncated ||
      cleanStdout.length > SHELL_PREVIEW_STREAM_CHARS ||
      cleanStderr.length > SHELL_PREVIEW_STREAM_CHARS ||
      cleanStdout.length + cleanStderr.length > MAX_ACP_TEXT_CHARS - 1_000;
    const controller = new AbortController();
    const saved = await new Promise<Awaited<ReturnType<ShellOutputCapture["finish"]>>>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        controller.abort();
        resolve(undefined);
      }, deadlineMs);
      timer.unref?.();
      void capture.finish(clipped, controller.signal).then(
        (result) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(result);
        },
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(undefined);
        },
      );
    });
    if (saved !== undefined) {
      const truncatedStreams = saved.truncatedStreams;
      const savedTruncation = truncatedStreams.length > 0
        ? `\nSaved ${truncatedStreams.join(" and ")} reached the ${SHELL_OUTPUT_LIMIT_MIB} MiB limit per stream. Later output was omitted from the log.`
        : "";
      return {
        outputId: saved.id,
        note: `\nSaved output ID: ${saved.id}. Use shell_output with this output_id to search or read stdout or stderr.${savedTruncation}`,
      };
    }
    return { note: clipped ? "\nThe clipped shell output could not be saved." : "" };
  }

  removeOutputListener(id: string, listener: (stream: "stdout" | "stderr", text: string) => void): void {
    this.jobs.get(id)?.onOutputListeners.delete(listener);
  }

  private snapshot(job: ManagedShellJob): ShellJobSnapshot {
    return {
      id: job.id,
      ...(job.persistent ? { persistent: true } : {}),
      command: job.command,
      status: job.status,
      pid: job.pid,
      exitCode: job.exitCode,
      startedAt: job.startedAt,
      ...(job.finishedAt === undefined ? {} : { finishedAt: job.finishedAt }),
      stdout: job.stdout,
      stderr: job.stderr,
      stdoutBytes: job.stdoutBytes,
      stderrBytes: job.stderrBytes,
      stdoutTruncated: job.stdoutTruncated,
      stderrTruncated: job.stderrTruncated,
      unread: job.unread,
      stdinOpen: job.stdinOpen,
      ...(job.terminationUnconfirmed ? { terminationUnconfirmed: true } : {}),
    };
  }

  private hasUnreadDelta(job: ManagedShellJob): boolean {
    return (
      job.stdoutTrimmedChars + job.stdout.length > job.stdoutReadPos ||
      job.stderrTrimmedChars + job.stderr.length > job.stderrReadPos
    );
  }

  advanceReadCursor(id: string): void {
    const job = this.jobs.get(id);
    if (job === undefined) return;
    job.stdoutReadPos = job.stdoutTrimmedChars + job.stdout.length;
    job.stderrReadPos = job.stderrTrimmedChars + job.stderr.length;
  }

  readDelta(id: string): ShellJobDeltaSnapshot | undefined {
    const job = this.jobs.get(id);
    if (job === undefined) return undefined;
    const stdoutMissed = job.stdoutReadPos < job.stdoutTrimmedChars;
    const stderrMissed = job.stderrReadPos < job.stderrTrimmedChars;
    const stdoutStart = Math.max(0, job.stdoutReadPos - job.stdoutTrimmedChars);
    const stderrStart = Math.max(0, job.stderrReadPos - job.stderrTrimmedChars);
    const stdoutDelta = job.stdout.slice(stdoutStart);
    const stderrDelta = job.stderr.slice(stderrStart);
    job.stdoutReadPos = job.stdoutTrimmedChars + job.stdout.length;
    job.stderrReadPos = job.stderrTrimmedChars + job.stderr.length;
    return {
      ...this.snapshot(job),
      stdout: stdoutDelta,
      stderr: stderrDelta,
      stdoutTruncated: stdoutMissed,
      stderrTruncated: stderrMissed,
      sinceLastRead: true,
      ...(stdoutMissed || stderrMissed ? { deltaMissedEarlier: true } : {}),
    };
  }

  getStreamPositions(id: string): ShellJobStreamPositions | undefined {
    const job = this.jobs.get(id);
    if (job === undefined) return undefined;
    return {
      stdout: job.stdoutTrimmedChars + job.stdout.length,
      stderr: job.stderrTrimmedChars + job.stderr.length,
    };
  }

  readFromPositions(id: string, pos: ShellJobStreamPositions): ShellJobDeltaSnapshot | undefined {
    const job = this.jobs.get(id);
    if (job === undefined) return undefined;
    const stdoutMissed = pos.stdout < job.stdoutTrimmedChars;
    const stderrMissed = pos.stderr < job.stderrTrimmedChars;
    const stdoutStart = Math.max(0, pos.stdout - job.stdoutTrimmedChars);
    const stderrStart = Math.max(0, pos.stderr - job.stderrTrimmedChars);
    return {
      ...this.snapshot(job),
      stdout: job.stdout.slice(stdoutStart),
      stderr: job.stderr.slice(stderrStart),
      stdoutTruncated: stdoutMissed,
      stderrTruncated: stderrMissed,
      sinceLastRead: true,
      ...(stdoutMissed || stderrMissed ? { deltaMissedEarlier: true } : {}),
    };
  }

  remove(id: string): boolean {
    const job = this.jobs.get(id);
    if (job === undefined) return false;
    if (job.status === "running") return false;
    return this.jobs.delete(id);
  }

  hasUnreadBefore(id: string, pos: ShellJobStreamPositions): boolean {
    const job = this.jobs.get(id);
    if (job === undefined) return false;
    return job.stdoutReadPos < pos.stdout || job.stderrReadPos < pos.stderr;
  }

  async sendInput(
    id: string,
    input?: string,
    eof = false,
    signal?: AbortSignal,
  ): Promise<{ jobId: string; status: ShellJobStatus; writtenBytes: number; stdinOpen: boolean }> {
    if (signal?.aborted) throw abortError();
    const job = this.jobs.get(id);
    if (job === undefined) throw new Error(`Unknown background job: ${id}.`);
    if (job.status !== "running") {
      throw new Error(`Background job ${id} is not running (status ${job.status}).`);
    }
    const stdin = job.child.stdin;
    if (stdin === null || !job.stdinOpen || stdin.destroyed || stdin.writableEnded) {
      job.stdinOpen = false;
      throw new Error(`Input stream for background job ${id} is already closed.`);
    }
    let writtenBytes = 0;
    if (input !== undefined && input.length > 0) {
      const byteLength = Buffer.byteLength(input, "utf8");
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
          stdin.off("error", onError);
          stdin.off("close", onClose);
          signal?.removeEventListener("abort", onAbort);
        };
        const onAbort = () => {
          if (settled) return;
          settled = true;
          job.stdinOpen = false;
          cleanup();
          stdin.destroy();
          reject(abortError("Input write was cancelled and stdin was closed."));
        };
        const onError = (error: Error) => {
          if (settled) return;
          settled = true;
          job.stdinOpen = false;
          cleanup();
          reject(new Error(`Could not write input to background job ${id}: ${error.message}`));
        };
        const onClose = () => {
          if (settled) return;
          settled = true;
          job.stdinOpen = false;
          cleanup();
          reject(new Error(`Input stream for background job ${id} closed before input was accepted.`));
        };
        stdin.once("error", onError);
        stdin.once("close", onClose);
        signal?.addEventListener("abort", onAbort, { once: true });
        try {
          stdin.write(input, "utf8", (error) => {
            if (settled) return;
            settled = true;
            cleanup();
            if (error !== null && error !== undefined) {
              job.stdinOpen = false;
              reject(new Error(`Could not write input to background job ${id}: ${error.message}`));
              return;
            }
            writtenBytes = byteLength;
            resolve();
          });
        } catch (error) {
          if (settled) return;
          settled = true;
          job.stdinOpen = false;
          cleanup();
          reject(
            new Error(
              `Could not write input to background job ${id}: ${error instanceof Error ? error.message : String(error)}`,
            ),
          );
        }
      });
    }
    if (eof) {
      if (signal?.aborted) throw abortError();
      job.stdinOpen = false;
      await new Promise<void>((resolve, reject) => {
        if (stdin.destroyed || stdin.writableEnded) {
          resolve();
          return;
        }
        let settled = false;
        const cleanup = () => {
          stdin.off("error", onError);
          signal?.removeEventListener("abort", onAbort);
        };
        const onAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          stdin.destroy();
          reject(abortError("Closing stdin was cancelled."));
        };
        const onError = (error: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error(`Could not close stdin for background job ${id}: ${error.message}`));
        };
        stdin.once("error", onError);
        signal?.addEventListener("abort", onAbort, { once: true });
        try {
          stdin.end((error?: Error | null) => {
            if (settled) return;
            settled = true;
            cleanup();
            if (error !== null && error !== undefined) {
              reject(new Error(`Could not close stdin for background job ${id}: ${error.message}`));
              return;
            }
            resolve();
          });
        } catch (error) {
          if (settled) return;
          settled = true;
          cleanup();
          reject(
            new Error(
              `Could not close stdin for background job ${id}: ${error instanceof Error ? error.message : String(error)}`,
            ),
          );
        }
      });
    }
    return {
      jobId: job.id,
      status: job.status,
      writtenBytes,
      stdinOpen: job.stdinOpen,
    };
  }

  get(id: string): ShellJobSnapshot | undefined {
    const job = this.jobs.get(id);
    return job === undefined ? undefined : this.snapshot(job);
  }

  markRead(id: string): void {
    const job = this.jobs.get(id);
    if (job !== undefined && job.status !== "running") {
      job.unread = false;
    }
  }

  list(): ShellJobSnapshot[] {
    return [...this.jobs.values()].map((job) => this.snapshot(job));
  }

  private checkWaiters(job: ManagedShellJob): void {
    for (const waiter of [...job.waiters]) {
      if (waiter.shouldWake()) {
        job.waiters.delete(waiter);
        waiter.wake();
      }
    }
  }

  private resolveWaiters(job: ManagedShellJob): void {
    const waiters = [...job.waiters];
    job.waiters.clear();
    for (const waiter of waiters) waiter.wake();
  }

  async waitWithReason(
    id: string,
    timeoutMs: number,
    signal: AbortSignal,
    options?: ShellJobWaitOptions,
  ): Promise<{ snapshot: ShellJobSnapshot; wakeReason: "finished" | "pattern" | "output" | "timeout" }> {
    const job = this.jobs.get(id);
    if (job === undefined) throw new Error(`Unknown background job: ${id}.`);
    if (signal.aborted) throw abortError();
    const classifyWake = (): "finished" | "pattern" | "output" | undefined => {
      if (job.status !== "running" || job.terminationUnconfirmed) return "finished";
      if (options?.waitForPattern !== undefined) {
        if (
          job.stdout.includes(options.waitForPattern) ||
          job.stderr.includes(options.waitForPattern)
        ) {
          return "pattern";
        }
      }
      if (options?.waitAfterPositions !== undefined) {
        if (
          job.stdoutTrimmedChars + job.stdout.length > options.waitAfterPositions.stdout ||
          job.stderrTrimmedChars + job.stderr.length > options.waitAfterPositions.stderr
        ) {
          return "output";
        }
      }
      if (options?.waitForOutput === true && this.hasUnreadDelta(job)) {
        return "output";
      }
      return undefined;
    };
    const immediate = classifyWake();
    if (immediate !== undefined) return { snapshot: this.snapshot(job), wakeReason: immediate };
    return await new Promise((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (reason: "finished" | "pattern" | "output" | "timeout") => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ snapshot: this.snapshot(job), wakeReason: reason });
      };
      const waiter: JobWaiter = {
        shouldWake: () => classifyWake() !== undefined,
        wake: () => finish(classifyWake() ?? "finished"),
      };
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        job.waiters.delete(waiter);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(abortError());
      };
      job.waiters.add(waiter);
      signal.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs > 0) {
        timer = setTimeout(() => finish("timeout"), timeoutMs);
        timer.unref?.();
      }
    });
  }

  async wait(
    id: string,
    timeoutMs: number,
    signal: AbortSignal,
    options?: ShellJobWaitOptions,
  ): Promise<ShellJobSnapshot> {
    const { snapshot } = await this.waitWithReason(id, timeoutMs, signal, options);
    return snapshot;
  }

  kill(id: string): boolean {
    const job = this.jobs.get(id);
    if (job === undefined || job.status !== "running") return false;
    if (job.killRequested) {
      if (!job.terminationUnconfirmed || !this.canTerminateJob(job)) return false;
    }
    job.killRequested = true;
    job.terminationUnconfirmed = false;
    if (job.timer !== undefined) clearTimeout(job.timer);
    if (job.killFallbackTimer !== undefined) clearTimeout(job.killFallbackTimer);
    if (this.canTerminateJob(job)) terminateProcessTree(job.pid);
    job.killFallbackTimer = setTimeout(() => {
      if (job.status !== "running") return;
      job.terminationUnconfirmed = true;
      this.resolveWaiters(job);
    }, 1_500);
    job.killFallbackTimer.unref?.();
    return true;
  }

  closeAll(): void {
    for (const job of this.jobs.values()) {
      if (job.timer !== undefined) clearTimeout(job.timer);
      if (job.killFallbackTimer !== undefined) clearTimeout(job.killFallbackTimer);
      if (job.capture !== undefined) {
        const cap = job.capture;
        delete job.capture;
        void cap.discard();
      }
      if (job.status === "running") {
        job.status = "killed";
        job.finishedAt = new Date().toISOString();
        if (this.canTerminateJob(job)) terminateProcessTree(job.pid);
      }
      this.resolveWaiters(job);
      const closeWaiters = [...job.closeWaiters];
      job.closeWaiters.clear();
      for (const wake of closeWaiters) wake();
    }
    this.jobs.clear();
  }
}

export function formatJobResult(
  job: ShellJobSnapshot | ShellJobDeltaSnapshot,
  extra?: {
    handedOff?: boolean;
    patternMatched?: boolean;
    wakeReason?: "finished" | "pattern" | "output" | "timeout";
    note?: string;
    commandId?: string;
    cancelled?: boolean;
    outputId?: string;
    savedOutputNote?: string;
  },
): ToolResult {
  const sinceLastRead = "sinceLastRead" in job && job.sinceLastRead === true;
  const lines: string[] = [
    `job id: ${job.id}`,
    `status: ${extra?.cancelled ? "cancelled" : job.status}`,
    `command: ${job.command}`,
  ];
  if (job.exitCode !== null) lines.push(`exit code: ${job.exitCode}`);
  if (job.status === "running" && !extra?.cancelled) {
    lines.push(
      job.terminationUnconfirmed
        ? "(termination requested; exit not yet confirmed)"
        : extra?.handedOff
          ? "(still running in background — use job_wait, job_output, job_input, or job_kill)"
          : "(job is still running)",
    );
    lines.push(`stdin: ${job.stdinOpen ? "open" : "closed"}`);
  } else if (job.terminationUnconfirmed && job.status === "timed_out") {
    lines.push("(timed out; termination could not be confirmed because output streams remained open)");
  }
  if (extra?.patternMatched !== undefined) {
    lines.push(
      extra.patternMatched
        ? "wait result: matched pattern"
        : extra.wakeReason === "output"
          ? "wait result: woke on new output (pattern not yet matched)"
          : job.status === "running"
            ? "wait result: pattern not matched before timeout"
            : "wait result: job exited without matching pattern",
    );
  }
  if (extra?.note !== undefined) lines.push(extra.note);
  const cleanStdout = stripAnsi(job.stdout);
  const cleanStderr = stripAnsi(job.stderr);
  const stdoutDisplayTruncated = job.stdoutTruncated || cleanStdout.length > 20_000;
  const stderrDisplayTruncated = job.stderrTruncated || cleanStderr.length > 20_000;
  const stdoutRawTruncated = job.stdoutTruncated || cleanStdout.length > 10_000;
  const stderrRawTruncated = job.stderrTruncated || cleanStderr.length > 10_000;
  const deltaStdoutBytes = sinceLastRead ? Buffer.byteLength(cleanStdout, "utf8") : job.stdoutBytes;
  const deltaStderrBytes = sinceLastRead ? Buffer.byteLength(cleanStderr, "utf8") : job.stderrBytes;
  lines.push(
    sinceLastRead
      ? `streams (new output): stdout ${deltaStdoutBytes} bytes (total ${job.stdoutBytes})${stdoutDisplayTruncated ? " (truncated)" : ""}, stderr ${deltaStderrBytes} bytes (total ${job.stderrBytes})${stderrDisplayTruncated ? " (truncated)" : ""}`
      : `streams: stdout ${job.stdoutBytes} bytes${stdoutDisplayTruncated ? " (truncated)" : ""}, stderr ${job.stderrBytes} bytes${stderrDisplayTruncated ? " (truncated)" : ""}`,
  );
  const stdoutBody = job.stdoutTruncated
    ? cleanStdout.slice(-20_000)
    : truncateMiddle(cleanStdout, 20_000);
  const stderrBody = job.stderrTruncated
    ? cleanStderr.slice(-20_000)
    : truncateMiddle(cleanStderr, 20_000);
  lines.push(
    `stdout${sinceLastRead ? " (delta)" : ""}:\n${stdoutBody || (sinceLastRead ? "(no new output)" : "(empty)")}${job.stdoutTruncated ? "\n(earlier stdout truncated)" : ""}`,
  );
  lines.push(
    `stderr${sinceLastRead ? " (delta)" : ""}:\n${stderrBody || (sinceLastRead ? "(no new output)" : "(empty)")}${job.stderrTruncated ? "\n(earlier stderr truncated)" : ""}`,
  );
  const isError = extra?.cancelled === true || job.status === "failed" || job.status === "timed_out";
  const savedNote = extra?.savedOutputNote ?? "";
  return {
    output: `${truncateMiddle(lines.join("\n"), MAX_MODEL_OUTPUT_CHARS - savedNote.length)}${savedNote}`,
    isError,
    rawOutput: {
      ...(extra?.commandId === undefined ? {} : { commandId: extra.commandId }),
      job_id: job.id,
      status: extra?.cancelled ? "cancelled" : job.status,
      exitCode: job.exitCode,
      timedOut: job.status === "timed_out",
      ...(extra?.cancelled ? { cancelled: true } : {}),
      stdinOpen: job.stdinOpen,
      ...(extra?.handedOff ? { handedOff: true } : {}),
      ...(sinceLastRead ? { since_last_read: true } : {}),
      ...(extra?.patternMatched === undefined ? {} : { patternMatched: extra.patternMatched }),
      ...(extra?.wakeReason === undefined ? {} : { wakeReason: extra.wakeReason }),
      ...(extra?.outputId === undefined ? {} : { output_id: extra.outputId }),
      stdout: job.stdoutTruncated ? cleanStdout.slice(-10_000) : truncateMiddle(cleanStdout, 10_000),
      stderr: job.stderrTruncated ? cleanStderr.slice(-10_000) : truncateMiddle(cleanStderr, 10_000),
      stdoutBytes: deltaStdoutBytes,
      stderrBytes: deltaStderrBytes,
      ...(sinceLastRead ? { totalStdoutBytes: job.stdoutBytes, totalStderrBytes: job.stderrBytes } : {}),
      stderrNonEmpty: deltaStderrBytes > 0,
      ...(stdoutRawTruncated ? { stdoutTruncated: true } : {}),
      ...(stderrRawTruncated ? { stderrTruncated: true } : {}),
      ...(job.terminationUnconfirmed ? { terminationUnconfirmed: true } : {}),
    },
  };
}

function requireJobs(context: ToolContext): ShellJobManager {
  if (context.jobs === undefined) {
    throw new Error("Background jobs are not available in this context.");
  }
  return context.jobs;
}

export function parseShellOutputArgs(args: Record<string, unknown>): ShellOutputRequest {
  const id = requiredString(args, "output_id");
  if (!SHELL_OUTPUT_ID.test(id)) throw new ToolInputError("Invalid shell output ID.");
  const stream = stringArg(args, "stream", { optional: true }) ?? "stdout";
  if (stream !== "stdout" && stream !== "stderr") throw new ToolInputError('Argument "stream" must be stdout or stderr.');
  const startLine = integerArg(args, "start_line", { optional: true, min: 1, max: Number.MAX_SAFE_INTEGER }) ?? 1;
  const startColumn = integerArg(args, "start_column", { optional: true, min: 1, max: Number.MAX_SAFE_INTEGER }) ?? 1;
  const limit = integerArg(args, "limit", { optional: true, min: 1, max: SHELL_OUTPUT_PAGE_MAX_LINES }) ?? 40;
  const query = stringArg(args, "query", { optional: true });
  if (query !== undefined && (query.length === 0 || query.length > SHELL_OUTPUT_QUERY_MAX_CHARS || /[\r\n]/u.test(query))) {
    throw new ToolInputError(`Argument "query" must contain 1–${SHELL_OUTPUT_QUERY_MAX_CHARS} characters on one line.`);
  }
  return { id, stream, startLine, startColumn, limit, query };
}

export async function toolShellOutput(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
  const request = parseShellOutputArgs(args);
  if (context.shellOutputDirectory === undefined) throw new ToolInputError("Saved shell output is unavailable outside a session.");
  const result = await readShellOutput(context.shellOutputDirectory, request, context.signal);
  const continuation = result.next === undefined ? "" :
    `\nTo continue, call shell_output with ${JSON.stringify({
      output_id: request.id, stream: request.stream, start_line: result.next.line, start_column: result.next.column,
      limit: request.limit, query: request.query,
    })}.`;
  const detail = result.lines.length > 0 ? result.lines.join("\n") : request.query === undefined ? "No output at this line." : "No matching lines.";
  const truncation = result.truncated
    ? `\nSaved ${request.stream} reached the ${SHELL_OUTPUT_LIMIT_MIB} MiB limit. Later output was omitted from the log.`
    : "";
  return {
    output: `Saved shell output ${request.id} (${request.stream})\n${detail}${continuation}${truncation}`,
    isError: false,
    rawOutput: {
      output_id: request.id,
      stream: request.stream,
      lines: result.lines,
      ...(result.truncated === true ? { truncated: true } : {}),
      ...(result.next === undefined ? {} : { next_line: result.next.line, next_column: result.next.column }),
    },
  };
}

export function toolJobOutput(args: Record<string, unknown>, context: ToolContext): ToolResult {
  const jobId = requiredString(args, "job_id");
  const sinceLastRead = booleanArg(args, "since_last_read") ?? false;
  const jobs = requireJobs(context);
  const snapshot = sinceLastRead ? jobs.readDelta(jobId) : jobs.get(jobId);
  if (snapshot === undefined) throw new Error(`Unknown background job: ${jobId}.`);
  if (!sinceLastRead) jobs.advanceReadCursor(jobId);
  if (snapshot.status !== "running") jobs.markRead(jobId);
  return formatJobResult(snapshot);
}

export async function toolJobWait(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
  const jobId = requiredString(args, "job_id");
  const timeoutMs = integerArg(args, "timeout_ms", {
    optional: true,
    min: 1000,
    max: effectiveToolTimeoutMax(MAX_FOREGROUND_TIMEOUT_MS, context.config.shellTimeoutMs),
  }) ?? context.config.shellTimeoutMs;
  const waitForOutput = booleanArg(args, "wait_for_output") ?? false;
  const waitForPattern = stringArg(args, "wait_for_pattern", { optional: true });
  if (
    waitForPattern !== undefined &&
    (waitForPattern.length === 0 || waitForPattern.length > SHELL_OUTPUT_QUERY_MAX_CHARS || /[\r\n]/u.test(waitForPattern))
  ) {
    throw new ToolInputError(`Argument "wait_for_pattern" must contain 1–${SHELL_OUTPUT_QUERY_MAX_CHARS} characters on one line.`);
  }
  const sinceLastRead = booleanArg(args, "since_last_read") ?? false;
  const jobs = requireJobs(context);
  const { snapshot, wakeReason } = await jobs.waitWithReason(jobId, timeoutMs, context.signal, {
    waitForOutput,
    ...(waitForPattern === undefined ? {} : { waitForPattern }),
  });
  throwIfAborted(context.signal);
  const patternMatched =
    waitForPattern === undefined
      ? undefined
      : snapshot.stdout.includes(waitForPattern) || snapshot.stderr.includes(waitForPattern);
  const resultSnapshot = sinceLastRead ? (jobs.readDelta(jobId) ?? snapshot) : snapshot;
  if (!sinceLastRead) jobs.advanceReadCursor(jobId);
  if (resultSnapshot.status !== "running") jobs.markRead(jobId);
  return formatJobResult(resultSnapshot, {
    ...(patternMatched === undefined ? {} : { patternMatched }),
    wakeReason,
  });
}

export async function toolJobInput(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
  const jobId = requiredString(args, "job_id");
  const input = stringArg(args, "input", { optional: true });
  const eof = booleanArg(args, "eof") ?? false;
  if (input === undefined && !eof) {
    throw new ToolInputError('Provide "input" or set "eof": true.');
  }
  const waitMs = integerArg(args, "wait_ms", { optional: true, min: 0, max: 30_000 }) ?? 0;
  const jobs = requireJobs(context);
  const beforePos = waitMs > 0 ? jobs.getStreamPositions(jobId) : undefined;
  const sent = await jobs.sendInput(jobId, input, eof, context.signal);
  if (waitMs > 0 && beforePos !== undefined) {
    await jobs.wait(jobId, waitMs, context.signal, { waitAfterPositions: beforePos });
    throwIfAborted(context.signal);
    const delta = jobs.readFromPositions(jobId, beforePos);
    if (delta !== undefined) {
      if (delta.status !== "running" && !jobs.hasUnreadBefore(jobId, beforePos)) {
        jobs.markRead(jobId);
      }
      const summary = [
        sent.writtenBytes > 0 ? `Sent ${sent.writtenBytes} byte(s) to ${jobId}.` : undefined,
        eof ? "Closed stdin (EOF)." : undefined,
      ]
        .filter(Boolean)
        .join(" ");
      return formatJobResult(delta, { note: summary });
    }
  }
  const output = [
    sent.writtenBytes > 0 ? `Sent ${sent.writtenBytes} byte(s) to background job ${jobId}.` : undefined,
    eof ? `Closed stdin (EOF) for background job ${jobId}.` : undefined,
    `stdin: ${sent.stdinOpen ? "open" : "closed"}`,
  ]
    .filter(Boolean)
    .join("\n");
  return {
    output,
    isError: false,
    rawOutput: {
      job_id: jobId,
      status: sent.status,
      writtenBytes: sent.writtenBytes,
      stdinOpen: sent.stdinOpen,
      ...(eof ? { eof: true } : {}),
    },
  };
}

export function toolJobKill(args: Record<string, unknown>, context: ToolContext): ToolResult {
  const jobId = requiredString(args, "job_id");
  const jobs = requireJobs(context);
  const before = jobs.get(jobId);
  if (before === undefined) throw new Error(`Unknown background job: ${jobId}.`);
  const killed = jobs.kill(jobId);
  const snapshot = jobs.get(jobId) ?? before;
  const output = killed
    ? `Termination requested for background job ${jobId} (exit not yet confirmed).`
    : snapshot.status === "running"
      ? `Termination already requested for background job ${jobId} (exit not yet confirmed).`
      : `Background job ${jobId} is not running (status ${snapshot.status}).`;
  return {
    output,
    isError: false,
    rawOutput: { job_id: jobId, killed, status: snapshot.status },
  };
}

export function toolJobList(context: ToolContext): ToolResult {
  const jobs = requireJobs(context).list();
  if (jobs.length === 0) {
    const output = "No background jobs.";
    return { output, isError: false, rawOutput: { jobs: [], type: "text", text: output } };
  }
  const lines = jobs.map(
    (job) =>
      `${job.id}\t${job.status}${job.unread ? " (unread)" : ""}\t${job.exitCode === null ? "-" : String(job.exitCode)}\t${job.command}`,
  );
  const output = lines.join("\n");
  return {
    output,
    isError: false,
    rawOutput: {
      jobs: jobs.map((job) => ({
        job_id: job.id,
        status: job.status,
        ...(job.unread ? { unread: true } : {}),
      })),
      type: "text",
      text: boundRawOutputText(output),
    },
  };
}
