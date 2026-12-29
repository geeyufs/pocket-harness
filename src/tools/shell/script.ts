import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { throwIfAborted } from "../../abort.js";
import { registerProjectWork } from "../../recycleBin/activity.js";
import { detectScriptRuntime, isWindowsFullyQualifiedPath, listAvailableScriptLanguages, type ScriptLanguage } from "../../shell.js";
import type { ToolContext, ToolResult } from "../../types.js";
import type { Workspace } from "../../workspace.js";
import { AbortedToolResultError, booleanArg, effectiveToolTimeoutMax, integerArg, MAX_FOREGROUND_TIMEOUT_MS, MAX_SCRIPT_CONTENT_CHARS, requiredString, stringArg, textContent, ToolInputError } from "../common.js";
import { parseScriptLanguageArg, runChildProcess, runShellCommand, prependEnvPathList } from "./process.js";
import { formatJobResult, MAX_BACKGROUND_JOB_TIMEOUT_MS } from "./jobs.js";

export function resolveRealPathOrNearestAncestor(target: string): string {
  const absolute = path.resolve(target);
  const trailing: string[] = [];
  let current = absolute;
  while (true) {
    try {
      const real = fs.realpathSync.native(current);
      return trailing.length === 0 ? real : path.join(real, ...trailing.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return absolute;
      trailing.push(path.basename(current));
      current = parent;
    }
  }
}

function isPathInsideAnyRoot(candidate: string, roots: readonly string[]): boolean {
  const resolvedCandidate = resolveRealPathOrNearestAncestor(candidate);
  const normCandidate = process.platform === "win32" ? resolvedCandidate.toLowerCase() : resolvedCandidate;
  for (const root of roots) {
    const resolvedRoot = resolveRealPathOrNearestAncestor(root);
    const normRoot = process.platform === "win32" ? resolvedRoot.toLowerCase() : resolvedRoot;
    const rel = path.relative(normRoot, normCandidate);
    if (rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))) {
      return true;
    }
  }
  return false;
}

async function createScriptTempDir(workspace: Workspace): Promise<string> {
  const candidates: string[] = [os.tmpdir()];
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    candidates.push(path.join(systemRoot, "Temp"));
    if (process.env.LOCALAPPDATA) {
      candidates.push(path.join(process.env.LOCALAPPDATA, "pocket-harness", "tmp"));
    }
  } else {
    candidates.push("/tmp");
  }
  candidates.push(path.join(os.homedir(), ".pocket-harness", "tmp"));

  for (const candidate of candidates) {
    if (isPathInsideAnyRoot(candidate, workspace.roots)) continue;
    try {
      await fs.promises.mkdir(candidate, { recursive: true, mode: 0o700 });
      if (isPathInsideAnyRoot(candidate, workspace.roots)) continue;
      const created = await fs.promises.mkdtemp(path.join(candidate, "pocket-harness-script-"));
      if (!isPathInsideAnyRoot(created, workspace.roots)) {
        return created;
      }
      await fs.promises.rm(created, { recursive: true, force: true }).catch(() => {});
    } catch {
      // Try next candidate directory.
    }
  }
  throw new Error(
    "Could not find a writable temporary directory outside the workspace roots for run_snippet.",
  );
}

function buildPowerShellFileRunner(): string {
  return [
    "try {",
    "  [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "  $OutputEncoding = [Console]::OutputEncoding",
    "  if ($PSVersionTable.PSVersion.Major -lt 6) {",
    "    $PSDefaultParameterValues['Out-File:Encoding'] = 'utf8'",
    "  }",
    "  if ($null -ne $PSStyle) { $PSStyle.OutputRendering = 'PlainText' }",
    "} catch {}",
    "$script:__ph_path = $env:__PH_SCRIPT_PATH",
    "Remove-Item Env:__PH_SCRIPT_PATH -ErrorAction SilentlyContinue",
    "$ErrorActionPreference = 'Continue'",
    "$global:LASTEXITCODE = 0",
    "$script:__ph_ps_err = $false",
    "try {",
    "  & $script:__ph_path 2>&1 | ForEach-Object {",
    "    if ($_ -is [System.Management.Automation.ErrorRecord]) {",
    "      if ($_.FullyQualifiedErrorId -notlike 'NativeCommandError*') {",
    "        $script:__ph_ps_err = $true",
    "        [Console]::Error.WriteLine(($_ | Out-String).TrimEnd())",
    "      } else { [Console]::Error.WriteLine($_.Exception.Message) }",
    "    } else {",
    "      $_",
    "    }",
    "  } | Out-Default",
    "} catch {",
    "  [Console]::Error.WriteLine(($_ | Out-String).TrimEnd())",
    "  exit 1",
    "}",
    "if ($global:LASTEXITCODE -is [int] -and $global:LASTEXITCODE -ne 0) { exit $global:LASTEXITCODE }",
    "if ($script:__ph_ps_err) { exit 1 }",
    "exit 0",
  ].join("\n");
}

function buildPowerShellScriptRunner(content: string): string {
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
    "  & {",
    content,
    "    $script:__ph_ok = $?",
    "  } 2>&1 | ForEach-Object {",
    "    if ($_ -is [System.Management.Automation.ErrorRecord]) {",
    "      if ($_.FullyQualifiedErrorId -notlike 'NativeCommandError*') {",
    "        $script:__ph_ps_err = $true",
    "        [Console]::Error.WriteLine(($_ | Out-String).TrimEnd())",
    "      } else { [Console]::Error.WriteLine($_.Exception.Message) }",
    "    } else {",
    "      $_",
    "    }",
    "  } | Out-Default",
    "} catch {",
    "  [Console]::Error.WriteLine(($_ | Out-String).TrimEnd())",
    "  exit 1",
    "}",
    "if (-not $script:__ph_ok -and $global:LASTEXITCODE -is [int] -and $global:LASTEXITCODE -ne 0) { exit $global:LASTEXITCODE }",
    "if ($script:__ph_ps_err -or -not $script:__ph_ok) { exit 1 }",
    "exit 0",
  ].join("\n");
}

export function getEnvCaseInsensitive(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (process.platform !== "win32") return env[name];
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper) return value;
  }
  return undefined;
}

function sanitizePythonPath(existing: string | undefined): string | undefined {
  if (existing === undefined) return undefined;
  const isSafeAbsolute = (entry: string): boolean =>
    process.platform === "win32" ? isWindowsFullyQualifiedPath(entry) : path.isAbsolute(entry);
  const safeEntries = existing
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && isSafeAbsolute(entry));
  return safeEntries.length > 0 ? safeEntries.join(path.delimiter) : undefined;
}

function buildScriptExtraEnv(language: ScriptLanguage, workspaceCwd: string): NodeJS.ProcessEnv | undefined {
  if (language === "node") {
    return {
      NODE_PATH: prependEnvPathList(process.env.NODE_PATH, path.join(workspaceCwd, "node_modules")),
    };
  }
  if (language === "python") {
    const inheritedPythonPath = getEnvCaseInsensitive(process.env, "PYTHONPATH");
    return {
      PYTHONPATH: sanitizePythonPath(inheritedPythonPath),
      PYTHONUTF8: "1",
      PYTHONIOENCODING: "utf-8",
    };
  }
  return undefined;
}

export async function toolRunScript(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
  const language = parseScriptLanguageArg(args);
  const content = stringArg(args, "content", { optional: true });
  const inputPath = stringArg(args, "path", { optional: true });
  if ((content === undefined) === (inputPath === undefined)) {
    throw new ToolInputError('Provide either "content" or "path", not both.');
  }
  const timeoutMs =
    integerArg(args, "timeout_ms", {
      optional: true,
      min: 1000,
      max: effectiveToolTimeoutMax(MAX_FOREGROUND_TIMEOUT_MS, context.config.shellTimeoutMs),
    }) ?? context.config.shellTimeoutMs;
  throwIfAborted(context.signal);

  const runtime = detectScriptRuntime(language);
  if (runtime === undefined) {
    const available = listAvailableScriptLanguages();
    throw new Error(
      `Script runtime "${language}" is not installed on this machine. Available script languages: ${available.join(", ") || "none"}.`,
    );
  }

  if (inputPath !== undefined) {
    if (inputPath.trim().length === 0) {
      throw new ToolInputError('Argument "path" cannot be empty.');
    }
    const filePath = context.workspace.resolve(inputPath, "read");
    const display = context.workspace.display(filePath);
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(`File not found: ${display}.`);
      }
      throw error;
    }
    if (!stat.isFile()) {
      throw new Error(`${display} is not a regular file.`);
    }
    throwIfAborted(context.signal);
    const execArgs =
      language === "powershell"
        ? process.platform === "win32"
          ? [
              "-NoLogo",
              "-NoProfile",
              "-NonInteractive",
              "-ExecutionPolicy",
              "Bypass",
              "-Command",
              buildPowerShellFileRunner(),
            ]
          : ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", buildPowerShellFileRunner()]
        : runtime.argsForFile(filePath);
    const baseExtraEnv = buildScriptExtraEnv(language, context.workspace.cwd);
    const extraEnv =
      language === "powershell"
        ? { ...baseExtraEnv, __PH_SCRIPT_PATH: filePath }
        : baseExtraEnv;
    const { result } = await runChildProcess(
      runtime.executable,
      execArgs,
      timeoutMs,
      context,
      runtime.label,
      extraEnv,
    );
    const rawOutput =
      result.rawOutput !== null && typeof result.rawOutput === "object" && !Array.isArray(result.rawOutput)
        ? {
            ...(result.rawOutput as Record<string, unknown>),
            language: runtime.language,
            runtime: runtime.label,
            path: filePath,
          }
        : { language: runtime.language, runtime: runtime.label, path: filePath };
    const finalResult: ToolResult = {
      ...result,
      rawOutput,
      ...(result.acpContent === undefined ? { acpContent: textContent(result.output) } : {}),
    };
    if (context.signal.aborted) {
      throw new AbortedToolResultError(finalResult);
    }
    return finalResult;
  }

  const snippet = content!;
  if (snippet.trim().length === 0) {
    throw new ToolInputError('Argument "content" cannot be empty.');
  }
  if (snippet.length > MAX_SCRIPT_CONTENT_CHARS) {
    throw new ToolInputError(
      `Argument "content" exceeds maximum length of ${MAX_SCRIPT_CONTENT_CHARS} characters.`,
    );
  }

  const tempDir = await createScriptTempDir(context.workspace);
  const scriptPath = path.join(tempDir, `script${runtime.extension}`);
  try {
    const normalizedContent = language === "bash" ? snippet.replace(/\r\n/gu, "\n") : snippet;
    const rawBody =
      language === "powershell" ? buildPowerShellScriptRunner(normalizedContent) : normalizedContent;
    const payload = runtime.utf8Bom ? `\uFEFF${rawBody}` : rawBody;
    await fs.promises.writeFile(scriptPath, payload, { encoding: "utf8", mode: 0o600 });
    throwIfAborted(context.signal);
    const { result } = await runChildProcess(
      runtime.executable,
      runtime.argsForFile(scriptPath),
      timeoutMs,
      context,
      runtime.label,
      buildScriptExtraEnv(language, context.workspace.cwd),
    );
    const rawOutput =
      result.rawOutput !== null && typeof result.rawOutput === "object" && !Array.isArray(result.rawOutput)
        ? { ...(result.rawOutput as Record<string, unknown>), language: runtime.language, runtime: runtime.label }
        : { language: runtime.language, runtime: runtime.label };
    const finalResult: ToolResult = {
      ...result,
      rawOutput,
      ...(result.acpContent === undefined ? { acpContent: textContent(result.output) } : {}),
    };
    if (context.signal.aborted) {
      throw new AbortedToolResultError(finalResult);
    }
    return finalResult;
  } finally {
    try {
      await fs.promises.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Best-effort temp script cleanup.
    }
  }
}

export async function toolShell(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
  const command = requiredString(args, "command");
  if (command.trim().length === 0) throw new Error("Argument \"command\" cannot be empty.");
  const background = booleanArg(args, "background") ?? false;
  const persistent = booleanArg(args, "persistent") ?? false;
  const yieldMs = integerArg(args, "yield_ms", {
    optional: true,
    min: 500,
    max: MAX_FOREGROUND_TIMEOUT_MS,
  });
  if (background && yieldMs !== undefined) {
    throw new ToolInputError("yield_ms cannot be combined with background: true.");
  }
  if (persistent && !background && yieldMs === undefined) {
    throw new ToolInputError("persistent requires background: true or yield_ms.");
  }
  const previewId = stringArg(args, "preview_id", { optional: true });
  if (previewId !== undefined && previewId.trim().length === 0) {
    throw new ToolInputError("Argument \"preview_id\" cannot be empty.");
  }
  const timeoutMs =
    background || yieldMs !== undefined
      ? integerArg(args, "timeout_ms", {
          optional: true,
          min: 0,
          max: MAX_BACKGROUND_JOB_TIMEOUT_MS,
        }) ?? 0
      : integerArg(args, "timeout_ms", {
          optional: true,
          min: 1000,
          max: effectiveToolTimeoutMax(MAX_FOREGROUND_TIMEOUT_MS, context.config.shellTimeoutMs),
        }) ?? context.config.shellTimeoutMs;
  throwIfAborted(context.signal);
  if (background || yieldMs !== undefined) {
    if (context.jobs === undefined) {
      throw new Error("Background jobs are not available in this context.");
    }
    const preSpawnCancelledResult = (): ToolResult => {
      if (context.commandId !== undefined) {
        context.jobs!.finishForeground(context.commandId, "cancelled");
      }
      const output = "Error: Command cancelled before execution started.\nstatus: cancelled";
      return {
        output,
        isError: true,
        acpContent: textContent(output),
        rawOutput: {
          ...(context.commandId === undefined ? {} : { commandId: context.commandId }),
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
      };
    };
    if (yieldMs !== undefined && context.commandSignal?.aborted) {
      return preSpawnCancelledResult();
    }
    const waitSignal =
      yieldMs !== undefined && context.commandSignal !== undefined
        ? AbortSignal.any([context.signal, context.commandSignal])
        : context.signal;
    let release: () => void;
    try {
      release = await registerProjectWork(context.workspace.roots, waitSignal);
    } catch (error) {
      if (yieldMs !== undefined && context.commandSignal?.aborted && !context.signal.aborted) {
        return preSpawnCancelledResult();
      }
      throw error;
    }
    if (yieldMs !== undefined && context.commandSignal?.aborted && !context.signal.aborted) {
      release();
      return preSpawnCancelledResult();
    }
    const liveListener = yieldMs !== undefined ? context.onOutput : undefined;
    let started;
    try {
      throwIfAborted(context.signal);
      if (yieldMs !== undefined && context.commandSignal?.aborted) {
        release();
        return preSpawnCancelledResult();
      }
      started = context.jobs.start(
        command,
        timeoutMs,
        context.workspace.cwd,
        persistent,
        release,
        liveListener,
        yieldMs !== undefined ? context.shellOutputDirectory : undefined,
      );
    } catch (error) {
      release();
      throw error;
    }
    if (yieldMs === undefined) {
      const output = `Started background job ${started.id}${started.pid === undefined ? "" : ` (pid ${started.pid})`}. Use job_wait, job_output, job_input, or job_kill.`;
      return {
        output,
        isError: false,
        rawOutput: { job_id: started.id, pid: started.pid, status: started.status, stdinOpen: true },
      };
    }
    try {
      let snapshot = await context.jobs.wait(started.id, yieldMs, waitSignal);
      if (liveListener !== undefined) context.jobs.removeOutputListener(started.id, liveListener);
      if (snapshot.status === "timed_out") {
        snapshot = (await context.jobs.waitForClose(started.id, 1500)) ?? snapshot;
      }
      context.jobs.advanceReadCursor(started.id);
      if (snapshot.status !== "running") {
        context.jobs.markRead(started.id);
        if (context.commandId !== undefined) {
          context.jobs.finishForeground(
            context.commandId,
            snapshot.status === "completed"
              ? "completed"
              : snapshot.status === "timed_out"
                ? "timed_out"
                : snapshot.status === "killed"
                  ? "cancelled"
                  : "failed",
          );
        }
        const saved = await context.jobs.finishCapture(started.id);
        if (!snapshot.terminationUnconfirmed) {
          context.jobs.remove(started.id);
        }
        const result = formatJobResult(snapshot, {
          ...(context.commandId === undefined ? {} : { commandId: context.commandId }),
          ...(saved.outputId === undefined ? {} : { outputId: saved.outputId }),
          savedOutputNote: saved.note,
        });
        return {
          ...result,
          ...(result.acpContent === undefined ? { acpContent: textContent(result.output) } : {}),
        };
      }
      context.jobs.discardCapture(started.id);
      if (context.commandId !== undefined) {
        context.jobs.finishForeground(context.commandId, "completed");
      }
      const handedOff = formatJobResult(snapshot, {
        handedOff: true,
        ...(context.commandId === undefined ? {} : { commandId: context.commandId }),
      });
      return {
        ...handedOff,
        ...(handedOff.acpContent === undefined ? { acpContent: textContent(handedOff.output) } : {}),
      };
    } catch (error) {
      if (liveListener !== undefined) context.jobs.removeOutputListener(started.id, liveListener);
      if (waitSignal.aborted) {
        if (context.commandId !== undefined) {
          context.jobs.finishForeground(context.commandId, "cancelled");
        }
        context.jobs.kill(started.id);
        const settled = await context.jobs
          .wait(started.id, 1500, new AbortController().signal)
          .catch(() => context.jobs!.get(started.id));
        if (settled !== undefined) {
          context.jobs.advanceReadCursor(started.id);
          context.jobs.markRead(started.id);
          const saved = await context.jobs.finishCapture(started.id);
          if (settled.status !== "running") context.jobs.remove(started.id);
          const cancelNote = settled.terminationUnconfirmed
            ? "Error: Command cancelled; termination could not be confirmed because output streams remained open."
            : "Error: Command cancelled and was terminated.";
          const cancelledResult = formatJobResult(settled, {
            note: cancelNote,
            cancelled: true,
            ...(context.commandId === undefined ? {} : { commandId: context.commandId }),
            ...(saved.outputId === undefined ? {} : { outputId: saved.outputId }),
            savedOutputNote: saved.note,
          });
          const finalCancelled: ToolResult = {
            ...cancelledResult,
            isError: true,
            acpContent: textContent(cancelledResult.output),
          };
          if (context.signal.aborted) {
            throw new AbortedToolResultError(finalCancelled);
          }
          return finalCancelled;
        }
      }
      throw error;
    }
  }
  const { result } = await runShellCommand(command, timeoutMs, context);
  const finalResult: ToolResult = {
    ...result,
    ...(result.acpContent === undefined ? { acpContent: textContent(result.output) } : {}),
  };
  if (context.signal.aborted) {
    throw new AbortedToolResultError(finalResult);
  }
  return finalResult;
}
