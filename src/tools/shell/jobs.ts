import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { abortError, throwIfAborted } from "../../abort.js";
import { detectShell } from "../../shell.js";
import { readShellOutput, SHELL_OUTPUT_ID, SHELL_OUTPUT_LIMIT_MIB, SHELL_OUTPUT_PAGE_MAX_LINES, SHELL_OUTPUT_QUERY_MAX_CHARS, type ShellOutputRequest } from "../../shellOutput.js";
import type { ToolContext, ToolResult } from "../../types.js";
import { boundRawOutputText, decodeChunk, integerArg, MAX_FOREGROUND_TIMEOUT_MS, MAX_MODEL_OUTPUT_CHARS, requiredString, stringArg, ToolInputError, truncateMiddle } from "../common.js";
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
  terminationUnconfirmed?: boolean;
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
  unread: boolean;
  timedOut: boolean;
  killRequested: boolean;
  terminationUnconfirmed: boolean;
  timer: NodeJS.Timeout | undefined;
  killFallbackTimer: NodeJS.Timeout | undefined;
  waiters: Set<() => void>;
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
  ): { id: string; pid: number | undefined; status: ShellJobStatus } {
    const shell = detectShell();
    const script = shell.kind === "powershell" ? wrapPowerShellCommand(command) : command;
    const id = `job_${this.nextId++}`;
    const child = spawn(shell.executable, [...shell.argsPrefix, script], {
      cwd,
      env: buildShellChildEnv(),
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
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
      unread: false,
      timedOut: false,
      killRequested: false,
      terminationUnconfirmed: false,
      timer:
        timeoutMs > 0
          ? setTimeout(() => {
              if (job.status !== "running") return;
              job.timedOut = true;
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
    };
    job.timer?.unref?.();
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    const stdoutAnsi = createAnsiStreamStripper();
    const stderrAnsi = createAnsiStreamStripper();
    const appendText = (stream: "stdout" | "stderr", text: string): void => {
      if (text.length === 0) return;
      if (stream === "stdout") {
        job.stdout += text;
        if (job.stdout.length > MAX_JOB_STREAM_CHARS) {
          job.stdout = job.stdout.slice(-MAX_JOB_STREAM_CHARS);
          job.stdoutTruncated = true;
        }
      } else {
        job.stderr += text;
        if (job.stderr.length > MAX_JOB_STREAM_CHARS) {
          job.stderr = job.stderr.slice(-MAX_JOB_STREAM_CHARS);
          job.stderrTruncated = true;
        }
      }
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
      appendText("stderr", `Could not start shell: ${error.message}\n`);
      job.exitCode = null;
    });
    child.on("close", (code, signal) => {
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
      if (job.status === "running") {
        job.terminationUnconfirmed = false;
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
    });
    this.jobs.set(id, job);
    return { id, pid: job.pid, status: job.status };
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
      ...(job.terminationUnconfirmed ? { terminationUnconfirmed: true } : {}),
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

  private resolveWaiters(job: ManagedShellJob): void {
    const waiters = [...job.waiters];
    job.waiters.clear();
    for (const waiter of waiters) waiter();
  }

  async wait(id: string, timeoutMs: number, signal: AbortSignal): Promise<ShellJobSnapshot> {
    const job = this.jobs.get(id);
    if (job === undefined) throw new Error(`Unknown background job: ${id}.`);
    if (signal.aborted) throw abortError();
    if (job.status !== "running" || job.terminationUnconfirmed) return this.snapshot(job);
    return await new Promise<ShellJobSnapshot>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        job.waiters.delete(onDone);
      };
      const finish = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(this.snapshot(job));
      };
      const onDone = () => finish();
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(abortError());
      };
      job.waiters.add(onDone);
      signal.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs > 0) {
        timer = setTimeout(finish, timeoutMs);
        timer.unref?.();
      }
    });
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
      if (job.status === "running") {
        job.status = "killed";
        job.finishedAt = new Date().toISOString();
        if (this.canTerminateJob(job)) terminateProcessTree(job.pid);
      }
      this.resolveWaiters(job);
    }
    this.jobs.clear();
  }
}

function formatJobResult(job: ShellJobSnapshot): ToolResult {
  const lines: string[] = [
    `job id: ${job.id}`,
    `status: ${job.status}`,
    `command: ${job.command}`,
  ];
  if (job.exitCode !== null) lines.push(`exit code: ${job.exitCode}`);
  if (job.status === "running") {
    lines.push(
      job.terminationUnconfirmed
        ? "(termination requested; exit not yet confirmed)"
        : "(job is still running)",
    );
  }
  const cleanStdout = stripAnsi(job.stdout);
  const cleanStderr = stripAnsi(job.stderr);
  const stdoutDisplayTruncated = job.stdoutTruncated || cleanStdout.length > 20_000;
  const stderrDisplayTruncated = job.stderrTruncated || cleanStderr.length > 20_000;
  const stdoutRawTruncated = job.stdoutTruncated || cleanStdout.length > 10_000;
  const stderrRawTruncated = job.stderrTruncated || cleanStderr.length > 10_000;
  lines.push(
    `streams: stdout ${job.stdoutBytes} bytes${stdoutDisplayTruncated ? " (truncated)" : ""}, stderr ${job.stderrBytes} bytes${stderrDisplayTruncated ? " (truncated)" : ""}`,
  );
  const stdoutBody = job.stdoutTruncated
    ? cleanStdout.slice(-20_000)
    : truncateMiddle(cleanStdout, 20_000);
  const stderrBody = job.stderrTruncated
    ? cleanStderr.slice(-20_000)
    : truncateMiddle(cleanStderr, 20_000);
  lines.push(
    `stdout:\n${stdoutBody || "(empty)"}${job.stdoutTruncated ? "\n(earlier stdout truncated)" : ""}`,
  );
  lines.push(
    `stderr:\n${stderrBody || "(empty)"}${job.stderrTruncated ? "\n(earlier stderr truncated)" : ""}`,
  );
  const isError = job.status === "failed" || job.status === "timed_out";
  return {
    output: truncateMiddle(lines.join("\n"), MAX_MODEL_OUTPUT_CHARS),
    isError,
    rawOutput: {
      job_id: job.id,
      status: job.status,
      exitCode: job.exitCode,
      stdout: job.stdoutTruncated ? cleanStdout.slice(-10_000) : truncateMiddle(cleanStdout, 10_000),
      stderr: job.stderrTruncated ? cleanStderr.slice(-10_000) : truncateMiddle(cleanStderr, 10_000),
      stdoutBytes: job.stdoutBytes,
      stderrBytes: job.stderrBytes,
      stderrNonEmpty: job.stderrBytes > 0,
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
  const jobs = requireJobs(context);
  const snapshot = jobs.get(jobId);
  if (snapshot === undefined) throw new Error(`Unknown background job: ${jobId}.`);
  if (snapshot.status !== "running") jobs.markRead(jobId);
  return formatJobResult(snapshot);
}

export async function toolJobWait(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
  const jobId = requiredString(args, "job_id");
  const timeoutMs = integerArg(args, "timeout_ms", {
    optional: true,
    min: 1000,
    max: MAX_FOREGROUND_TIMEOUT_MS,
  }) ?? context.config.shellTimeoutMs;
  const jobs = requireJobs(context);
  const snapshot = await jobs.wait(jobId, timeoutMs, context.signal);
  throwIfAborted(context.signal);
  if (snapshot.status !== "running") jobs.markRead(jobId);
  return formatJobResult(snapshot);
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
