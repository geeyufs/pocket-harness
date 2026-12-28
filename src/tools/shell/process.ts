import { spawn, spawnSync } from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { stripVTControlCharacters } from "node:util";
import { abortError, throwIfAborted } from "../../abort.js";
import { buildChildEnv } from "../../config.js";
import { registerProjectWork } from "../../recycleBin/activity.js";
import { SCRIPT_LANGUAGES, detectShell, windowsSystem32Path, type ScriptLanguage } from "../../shell.js";
import { SHELL_OUTPUT_LIMIT_MIB, SHELL_PREVIEW_STREAM_CHARS, ShellOutputCapture } from "../../shellOutput.js";
import type { ToolContext, ToolResult } from "../../types.js";
import { decodeChunk, MAX_ACP_TEXT_CHARS, MAX_MODEL_OUTPUT_CHARS, requiredString, ToolInputError, truncateMiddle } from "../common.js";
import type { ForegroundCancelResult, ForegroundCommandStatus } from "./jobs.js";

// Uses PowerShell's Continue mode and inspects the error stream so warnings,
// clean-exit native stderr, and silenced cmdlet errors (-ErrorAction
// SilentlyContinue/Ignore) exit 0, while real PowerShell errors and nonzero
// native exit codes fail accurately.
// Only sequences that start with ESC count. U+0080 to U+009F appear in ordinary output too: Windows
// PowerShell 5.1 prints them when it reads a UTF-8 file, and dropping them took the rest of the output along.
const ANSI_FAST_CHECK_RE = /\x1b/u;

const COMPLETE_STRING_SEQ_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*\x1b\\/gu;

const TRAILING_INCOMPLETE_ANSI_RE =
  /\x1b(?:\[[^\x40-\x7e]*|\][^\x07\x1b]*\x1b?|[PX^_][^\x1b]*\x1b?|[\x20-\x2f]+|)$/u;

export function stripAnsi(text: string): string {
  if (!ANSI_FAST_CHECK_RE.test(text)) return text;
  // Strip trailing incomplete sequences, complete string-terminated sequences
  // (OSC, DCS, SOS, PM, APC), and ECMA-48 nF / DECSC-DECRC sequences
  // (ESC 7 / ESC 8 / ESC <0x20-0x2f>+ <0x30-0x7e>) that Node's stripVTControlCharacters
  // otherwise misses or misparses.
  const withoutStrings = text
    .replace(TRAILING_INCOMPLETE_ANSI_RE, "")
    .replace(COMPLETE_STRING_SEQ_RE, "")
    .replace(/\x1b(?:[78]|[\x20-\x2f]+[\x30-\x7e])/gu, "");
  // Node also recognizes U+009B as a CSI opener. Keep it as text even when ESC is present.
  if (withoutStrings.includes("\x9b")) {
    return withoutStrings.split("\x9b").map(stripVTControlCharacters).join("\x9b");
  }
  return stripVTControlCharacters(withoutStrings);
}

function splitCompleteAnsiPrefix(text: string): { complete: string; pending: string } {
  const match = TRAILING_INCOMPLETE_ANSI_RE.exec(text);
  if (match === null) return { complete: text, pending: "" };
  const seq = match[0];
  if (seq.length > 2048) {
    // Discard oversized incomplete sequence body while staying in-sequence until terminated.
    const opener = seq.startsWith("\x1b") ? seq.slice(0, 2) : seq.slice(0, 1);
    const trailingEsc = seq.endsWith("\x1b") ? "\x1b" : "";
    return { complete: text.slice(0, match.index), pending: `${opener}${trailingEsc}` };
  }
  return { complete: text.slice(0, match.index), pending: seq };
}

export function createAnsiStreamStripper(): {
  push(text: string): string;
  end(): string;
} {
  let pending = "";
  return {
    push(text: string): string {
      if (text.length === 0) return "";
      const combined = pending.length === 0 ? text : pending + text;
      if (!ANSI_FAST_CHECK_RE.test(combined)) {
        pending = "";
        return combined;
      }
      const { complete, pending: nextPending } = splitCompleteAnsiPrefix(combined);
      pending = nextPending;
      return complete.length === 0 ? "" : stripAnsi(complete);
    },
    end(): string {
      if (pending.length === 0) return "";
      const tail = pending;
      pending = "";
      return stripAnsi(tail);
    },
  };
}

export function buildShellChildEnv(extraEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return mergeChildEnv(buildChildEnv(process.env), {
    ...(process.platform === "win32" ? { NoDefaultCurrentDirectoryInExePath: undefined } : {}),
    ...extraEnv,
    FORCE_COLOR: undefined,
    CLICOLOR_FORCE: undefined,
    NO_COLOR: "1",
    TERM: "dumb",
  });
}

export function wrapPowerShellCommand(command: string): string {
  return [
    "try {",
    "  [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "  $OutputEncoding = [Console]::OutputEncoding",
    "  if ($PSVersionTable.PSVersion.Major -lt 6) {",
    "    $PSDefaultParameterValues['Out-File:Encoding'] = 'utf8'",
    "  }",
    "  if ($null -ne $PSStyle) { $PSStyle.OutputRendering = 'PlainText' }",
    "} catch {}",
    "$ErrorActionPreference = 'Continue'",
    "$global:LASTEXITCODE = 0",
    "$script:__ph_ok = $true",
    "$script:__ph_ps_err = $false",
    "try {",
    "& {",
    command,
    "$script:__ph_ok = $?",
    "} 2>&1 | ForEach-Object {",
    "if ($_ -is [System.Management.Automation.ErrorRecord]) {",
    "if ($_.FullyQualifiedErrorId -notlike 'NativeCommandError*') {",
    "  $script:__ph_ps_err = $true",
    "  [Console]::Error.WriteLine(($_ | Out-String).TrimEnd())",
    "} else { [Console]::Error.WriteLine($_.Exception.Message) }",
    "} else {",
    "$_",
    "}",
    "} | Out-Default",
    "} catch {",
    "$script:__ph_ps_err = $true",
    "[Console]::Error.WriteLine(($_ | Out-String).TrimEnd())",
    "}",
    "if ($script:__ph_ps_err) { if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; exit 1 }",
    "if (-not $script:__ph_ok -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
    "exit 0",
  ].join("\n");
}

export function terminateProcessTree(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  if (process.platform === "win32") {
    const res = spawnSync(windowsSystem32Path("taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
      env: buildChildEnv(process.env),
      stdio: "ignore",
      windowsHide: true,
    });
    return res.status === 0;
  }
  try {
    process.kill(-pid, "SIGKILL");
    return true;
  } catch {
    try {
      process.kill(pid, "SIGKILL");
      return true;
    } catch {
      // The process already exited.
      return false;
    }
  }
}

export interface HookCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
}

export async function runHookCommand(
  command: string,
  cwd: string,
  input: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<HookCommandResult> {
  if (signal.aborted) throw abortError();
  const shell = detectShell();
  const script = shell.kind === "powershell" ? wrapPowerShellCommand(command) : command;
  return await new Promise<HookCommandResult>((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    let timer: NodeJS.Timeout | undefined;
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    const stderrAnsi = createAnsiStreamStripper();
    const child = spawn(shell.executable, [...shell.argsPrefix, script], {
      cwd,
      env: buildShellChildEnv(),
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      stdout += stdoutDecoder.end();
      stderr += stderrAnsi.push(stderrDecoder.end()) + stderrAnsi.end();
      resolve({
        stdout: stdout.slice(-100_000),
        stderr: stderr.slice(-100_000),
        exitCode: code,
        timedOut,
      });
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      terminateProcessTree(child.pid);
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      timedOut = true;
      terminateProcessTree(child.pid);
      const fallback = setTimeout(() => finish(null), 1_000);
      fallback.unref?.();
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += decodeChunk(stdoutDecoder, chunk);
      if (stdout.length > 200_000) stdout = stdout.slice(-200_000);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += stderrAnsi.push(decodeChunk(stderrDecoder, chunk));
      if (stderr.length > 200_000) stderr = stderr.slice(-200_000);
    });
    child.stdin?.on("error", () => {
      // The child may close stdin early.
    });
    child.on("error", (error) => {
      stderr += `Hook could not start: ${error.message}\n`;
    });
    child.on("close", (code, closeSignal) => {
      finish(code ?? (closeSignal ? 128 : null));
    });
    try {
      child.stdin?.write(input, "utf8");
      child.stdin?.end();
    } catch {
      // Ignore stdin write failures; the close handler reports the failure.
    }
  });
}

export function parseScriptLanguageArg(args: Record<string, unknown>): ScriptLanguage {
  const raw = requiredString(args, "language").trim().toLowerCase();
  if ((SCRIPT_LANGUAGES as readonly string[]).includes(raw)) {
    return raw as ScriptLanguage;
  }
  throw new ToolInputError(
    `Argument "language" must be one of: ${SCRIPT_LANGUAGES.join(", ")}.`,
  );
}

export async function runChildProcess(
  executable: string,
  execArgs: readonly string[],
  timeoutMs: number,
  context: ToolContext,
  processLabel: string,
  extraEnv?: NodeJS.ProcessEnv,
): Promise<{ result: ToolResult; timedOut: boolean }> {
  const maxStreamChars = 200_000;
  const shutdownGraceMs = 2000;
  const commandId = context.commandId ?? `cmd_${NodeCrypto.randomUUID().replaceAll("-", "")}`;
  if (context.commandSignal?.aborted) {
    context.jobs?.finishForeground(commandId, "cancelled");
    const output = "Error: Command cancelled before execution started.\nstatus: cancelled";
    return {
      timedOut: false,
      result: {
        output,
        isError: true,
        rawOutput: {
          commandId,
          status: "cancelled",
          cancelled: true,
          exitCode: null,
          timedOut: false,
          stdout: "",
          stderr: "",
          stdoutBytes: 0,
          stderrBytes: 0,
          stderrNonEmpty: false,
        },
      },
    };
  }
  const capture = context.shellOutputDirectory === undefined ? undefined : new ShellOutputCapture(context.shellOutputDirectory);

  const signal = context.commandSignal === undefined ? context.signal : AbortSignal.any([context.signal, context.commandSignal]);
  const release = await registerProjectWork(context.workspace.roots, signal);
  return await new Promise<{ result: ToolResult; timedOut: boolean }>((resolve) => {
    throwIfAborted(signal);
    let settled = false;
    let completing = false;
    let timedOut = false;
    let aborted = false;
    let commandCancelled = false;
    let killSucceeded = false;
    let finalStatus: ForegroundCommandStatus | undefined;
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let spawnError: Error | undefined;
    let abortFallback: NodeJS.Timeout | undefined;
    let timeoutFallback: NodeJS.Timeout | undefined;
    let captureFallback: NodeJS.Timeout | undefined;
    let captureDeadlineShortened = false;
    let giveUpCapture: (() => void) | undefined;
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    const stdoutAnsi = createAnsiStreamStripper();
    const stderrAnsi = createAnsiStreamStripper();

    const child = spawn(executable, [...execArgs], {
      cwd: context.workspace.cwd,
      env: buildShellChildEnv(extraEnv),
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.once("close", release);

    const isCancelled = (): boolean => aborted || commandCancelled;

    const computeStatus = (exitCode: number | null): ForegroundCommandStatus => {
      if (timedOut) return "timed_out";
      if (isCancelled()) return "cancelled";
      if (spawnError !== undefined || exitCode !== 0) return "failed";
      return "completed";
    };

    const buildResult = (
      code: number | null,
      closeSignal: NodeJS.Signals | null,
      terminationUnconfirmed = false,
      saved?: Awaited<ReturnType<ShellOutputCapture["finish"]>>,
    ): { result: ToolResult; status: ForegroundCommandStatus } => {
      const exitCode = code ?? (closeSignal ? 128 : null);
      const cancelled = isCancelled();
      const status = computeStatus(exitCode);
      const cleanStdout = stripAnsi(stdout);
      const cleanStderr = stripAnsi(stderr);
      const stdoutText = stdoutTruncated ? cleanStdout.slice(-SHELL_PREVIEW_STREAM_CHARS) : truncateMiddle(cleanStdout, SHELL_PREVIEW_STREAM_CHARS);
      const stderrText = stderrTruncated ? cleanStderr.slice(-SHELL_PREVIEW_STREAM_CHARS) : truncateMiddle(cleanStderr, SHELL_PREVIEW_STREAM_CHARS);
      const stdoutDisplayTruncated = stdoutTruncated || cleanStdout.length > SHELL_PREVIEW_STREAM_CHARS;
      const stderrDisplayTruncated = stderrTruncated || cleanStderr.length > SHELL_PREVIEW_STREAM_CHARS;
      const clipped =
        stdoutDisplayTruncated ||
        stderrDisplayTruncated ||
        cleanStdout.length + cleanStderr.length > MAX_ACP_TEXT_CHARS - 1_000;
      const lines: string[] = [];
      if (timedOut) {
        lines.push(
          terminationUnconfirmed
            ? `Error: Command timed out after ${timeoutMs} ms; termination could not be confirmed because output streams remained open.`
            : `Error: Command timed out after ${timeoutMs} ms and was terminated.`,
        );
      } else if (cancelled) {
        lines.push(
          terminationUnconfirmed
            ? "Error: Command cancelled; termination could not be confirmed because output streams remained open."
            : "Error: Command cancelled and was terminated.",
        );
      } else if (spawnError !== undefined) {
        lines.push(`Error: Could not start ${processLabel}: ${spawnError.message}`);
      }
      const stdoutRawTruncated = stdoutTruncated || cleanStdout.length > 10_000;
      const stderrRawTruncated = stderrTruncated || cleanStderr.length > 10_000;
      lines.push(`status: ${status}`);
      lines.push(`exit code: ${exitCode === null ? "unknown" : exitCode}`);
      lines.push(
        `streams: stdout ${stdoutBytes} bytes${stdoutDisplayTruncated ? " (truncated)" : ""}, stderr ${stderrBytes} bytes${stderrDisplayTruncated ? " (truncated)" : ""}`,
      );
      lines.push(`stdout:\n${stdoutText || "(empty)"}${stdoutTruncated ? "\n(earlier stdout truncated)" : ""}`);
      lines.push(`stderr:\n${stderrText || "(empty)"}${stderrTruncated ? "\n(earlier stderr truncated)" : ""}`);
      const truncatedStreams = saved?.truncatedStreams ?? [];
      const savedTruncation = truncatedStreams.length > 0
        ? `\nSaved ${truncatedStreams.join(" and ")} reached the ${SHELL_OUTPUT_LIMIT_MIB} MiB limit per stream. Later output was omitted from the log.`
        : "";
      const note = saved !== undefined
        ? `\nSaved output ID: ${saved.id}. Use shell_output with this output_id to search or read stdout or stderr.${savedTruncation}`
        : capture !== undefined && clipped ? "\nThe clipped shell output could not be saved." : "";
      const output = `${truncateMiddle(lines.join("\n"), MAX_MODEL_OUTPUT_CHARS - note.length)}${note}`;
      const isError = status !== "completed";
      return {
        status,
        result: {
          output,
          isError,
          rawOutput: {
            commandId,
            status,
            exitCode,
            timedOut,
            ...(cancelled ? { cancelled: true } : {}),
            ...(terminationUnconfirmed ? { terminationUnconfirmed: true } : {}),
            stdout: stdoutTruncated ? cleanStdout.slice(-10_000) : truncateMiddle(cleanStdout, 10_000),
            stderr: stderrTruncated ? cleanStderr.slice(-10_000) : truncateMiddle(cleanStderr, 10_000),
            stdoutBytes,
            stderrBytes,
            stderrNonEmpty: stderrBytes > 0,
            ...(saved === undefined ? {} : { output_id: saved.id }),
            ...(truncatedStreams.length === 0 ? {} : { savedOutputTruncatedStreams: truncatedStreams }),
            ...(stdoutRawTruncated ? { stdoutTruncated: true } : {}),
            ...(stderrRawTruncated ? { stderrTruncated: true } : {}),
            ...(spawnError === undefined ? {} : { error: spawnError.message }),
          },
        },
      };
    };

    const finish = (result: ToolResult, status: ForegroundCommandStatus) => {
      if (settled) return;
      settled = true;
      finalStatus = status;
      clearTimeout(timer);
      if (abortFallback !== undefined) clearTimeout(abortFallback);
      if (timeoutFallback !== undefined) clearTimeout(timeoutFallback);
      if (captureFallback !== undefined) clearTimeout(captureFallback);
      context.signal.removeEventListener("abort", onAbort);
      context.jobs?.finishForeground(commandId, status);
      resolve({ result, timedOut });
    };

    const timer = setTimeout(() => {
      if (settled || completing || isCancelled()) return;
      timedOut = true;
      terminateProcessTree(child.pid);
      timeoutFallback = setTimeout(() => {
        if (giveUpCapture !== undefined) giveUpCapture();
        else void complete(child.exitCode, child.signalCode, true);
      }, shutdownGraceMs);
      timeoutFallback.unref?.();
    }, timeoutMs);

    const onAbort = () => {
      if (settled) return;
      if (completing) {
        if (!captureDeadlineShortened && giveUpCapture !== undefined) {
          captureDeadlineShortened = true;
          if (captureFallback !== undefined) clearTimeout(captureFallback);
          captureFallback = setTimeout(giveUpCapture, 500);
          captureFallback.unref?.();
        }
        return;
      }
      // Preserve any output already buffered in the pipes before stopping reads.
      drainBufferedPipes();
      aborted = true;
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) {
        terminateProcessTree(child.pid);
      } else if (process.platform !== "win32") {
        terminateProcessTree(child.pid);
      }
      if (abortFallback === undefined) {
        abortFallback = setTimeout(() => {
          if (giveUpCapture !== undefined) giveUpCapture();
          else void complete(child.exitCode, child.signalCode, true);
        }, shutdownGraceMs);
        abortFallback.unref?.();
      }
    };

    const drainBufferedPipes = (): void => {
      for (const [pipe, stream, decoder] of [
        [child.stdout, "stdout", stdoutDecoder] as const,
        [child.stderr, "stderr", stderrDecoder] as const,
      ]) {
        if (pipe === null) continue;
        for (let chunk: Buffer | string | null; (chunk = pipe.read()) !== null;) {
          const bytes = typeof chunk === "string" ? Buffer.byteLength(chunk, "utf8") : chunk.byteLength;
          if (stream === "stdout") stdoutBytes += bytes;
          else stderrBytes += bytes;
          appendOutput(stream, decodeChunk(decoder, chunk));
        }
      }
    };

    const cancelCommand = (): ForegroundCancelResult => {
      if (settled) {
        return { cancelled: false, commandId, status: finalStatus ?? "completed" };
      }
      if (completing) {
        const exitStatus = timedOut
          ? "timed_out"
          : isCancelled()
            ? "cancelled"
            : spawnError === undefined && child.exitCode === 0
              ? "completed"
              : "failed";
        return { cancelled: false, commandId, status: exitStatus };
      }
      if (isCancelled()) {
        return { cancelled: false, commandId, status: "cancelling" };
      }
      if (timedOut) {
        return { cancelled: false, commandId, status: "timed_out" };
      }
      // Preserve any output already buffered in the pipes before stopping reads.
      drainBufferedPipes();
      commandCancelled = true;
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) {
        killSucceeded = terminateProcessTree(child.pid);
      } else if (process.platform !== "win32") {
        // Parent exited while a descendant still holds pipes open; signal its process group.
        killSucceeded = terminateProcessTree(child.pid);
      } else {
        // On Windows, do not signal an already-exited parent PID (PID reuse risk);
        // the fallback timer below will close lingering pipes and settle as cancelled
        // if close does not arrive naturally.
        killSucceeded = false;
      }
      if (abortFallback === undefined) {
        abortFallback = setTimeout(() => {
          if (giveUpCapture !== undefined) giveUpCapture();
          else void complete(child.exitCode, child.signalCode, true);
        }, shutdownGraceMs);
        abortFallback.unref?.();
      }
      return { cancelled: true, commandId, status: "cancelling" };
    };

    context.jobs?.registerForeground(commandId, cancelCommand);

    const appendClean = (stream: "stdout" | "stderr", clean: string): Promise<void> | undefined => {
      if (settled || clean.length === 0) return;
      const write = capture?.append(stream, clean);
      if (stream === "stdout") {
        if (!isCancelled() && !timedOut) context.onOutput?.("stdout", clean);
        stdout += clean;
        if (stdout.length > maxStreamChars) {
          stdout = stdout.slice(-maxStreamChars);
          stdoutTruncated = true;
        }
      } else {
        if (!isCancelled() && !timedOut) context.onOutput?.("stderr", clean);
        stderr += clean;
        if (stderr.length > maxStreamChars) {
          stderr = stderr.slice(-maxStreamChars);
          stderrTruncated = true;
        }
      }
      return write;
    };
    const appendOutput = (stream: "stdout" | "stderr", text: string): Promise<void> | undefined => {
      if (settled || text.length === 0) return;
      const clean = stream === "stdout" ? stdoutAnsi.push(text) : stderrAnsi.push(text);
      return appendClean(stream, clean);
    };
    const complete = async (
      code: number | null,
      closeSignal: NodeJS.Signals | null,
      terminationUnconfirmed = false,
    ): Promise<void> => {
      if (settled || completing) return;
      completing = true;
      clearTimeout(timer);
      // If cancellation raced with natural process exit and termination did not kill a live process,
      // preserve the natural completion outcome.
      if (
        commandCancelled &&
        !aborted &&
        !killSucceeded &&
        !terminationUnconfirmed &&
        closeSignal === null &&
        code !== null
      ) {
        commandCancelled = false;
      }
      appendClean("stdout", stdoutAnsi.push(stdoutDecoder.end()) + stdoutAnsi.end());
      appendClean("stderr", stderrAnsi.push(stderrDecoder.end()) + stderrAnsi.end());
      if (terminationUnconfirmed) {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
      const preserveCaptureOnUnconfirmedCancel =
        terminationUnconfirmed && (commandCancelled || aborted) && capture !== undefined;
      if ((terminationUnconfirmed && !preserveCaptureOnUnconfirmedCancel) || capture === undefined) {
        if (terminationUnconfirmed) void capture?.discard();
        const built = buildResult(code, closeSignal, terminationUnconfirmed);
        finish(built.result, built.status);
        return;
      }
      const captureDeadline = new AbortController();
      giveUpCapture = () => {
        captureDeadline.abort();
        const built = buildResult(code, closeSignal, terminationUnconfirmed);
        finish(built.result, built.status);
      };
      captureFallback = setTimeout(
        giveUpCapture,
        preserveCaptureOnUnconfirmedCancel || aborted || context.signal.aborted ? 500 : shutdownGraceMs,
      );
      captureFallback.unref?.();
      const cleanStdoutLen = stripAnsi(stdout).length;
      const cleanStderrLen = stripAnsi(stderr).length;
      const clipped = stdoutTruncated || stderrTruncated ||
        cleanStdoutLen > SHELL_PREVIEW_STREAM_CHARS ||
        cleanStderrLen > SHELL_PREVIEW_STREAM_CHARS ||
        cleanStdoutLen + cleanStderrLen > MAX_ACP_TEXT_CHARS - 1_000;
      const saved = await capture.finish(clipped, captureDeadline.signal);
      if (!settled) {
        const built = buildResult(code, closeSignal, terminationUnconfirmed, saved);
        finish(built.result, built.status);
      }
    };
    const readPipe = (
      pipe: NonNullable<typeof child.stdout>,
      stream: "stdout" | "stderr",
      decoder: StringDecoder,
    ): void => {
      let writing = false;
      const drain = (): void => {
        if (writing || settled || completing) return;
        for (let chunk: Buffer | string | null; (chunk = pipe.read()) !== null;) {
          // A detached child can keep writing after timeout; on cancel, keep draining
          // buffered pipe bytes until process exit or abortFallback closes the pipes.
          if (timedOut) continue;
          const bytes = typeof chunk === "string" ? Buffer.byteLength(chunk, "utf8") : chunk.byteLength;
          if (stream === "stdout") stdoutBytes += bytes;
          else stderrBytes += bytes;
          const write = appendOutput(stream, decodeChunk(decoder, chunk));
          if (write === undefined) continue;
          writing = true;
          void write.then(() => {
            writing = false;
            drain();
          });
          return;
        }
      };
      // Pull chunks only when the capture can accept them. ChildProcess can
      // resume stdio itself on exit, so pausing a flowing pipe is insufficient.
      pipe.on("readable", drain);
    };
    if (child.stdout !== null) readPipe(child.stdout, "stdout", stdoutDecoder);
    if (child.stderr !== null) readPipe(child.stderr, "stderr", stderrDecoder);
    child.on("error", (error) => {
      spawnError = error;
    });
    child.on("close", (code, closeSignal) => {
      void complete(code, closeSignal);
    });
    if (context.signal.aborted) onAbort();
    else context.signal.addEventListener("abort", onAbort, { once: true });
  }).catch((error: unknown) => {
    release();
    throw error;
  });
}

export async function runShellCommand(
  command: string,
  timeoutMs: number,
  context: ToolContext,
): Promise<{ result: ToolResult; timedOut: boolean }> {
  const shell = detectShell();
  const script = shell.kind === "powershell" ? wrapPowerShellCommand(command) : command;
  return await runChildProcess(
    shell.executable,
    [...shell.argsPrefix, script],
    timeoutMs,
    context,
    "shell",
  );
}

export function prependEnvPathList(existing: string | undefined, entry: string): string {
  if (existing === undefined || existing.trim().length === 0) return entry;
  return `${entry}${path.delimiter}${existing}`;
}

export function mergeChildEnv(
  base: NodeJS.ProcessEnv,
  extra?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...base };
  if (extra === undefined) return result;
  const caseInsensitive = process.platform === "win32";
  for (const [key, value] of Object.entries(extra)) {
    if (caseInsensitive) {
      const upper = key.toUpperCase();
      for (const existingKey of Object.keys(result)) {
        if (existingKey.toUpperCase() === upper) {
          delete result[existingKey];
        }
      }
    } else {
      delete result[key];
    }
    if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}
