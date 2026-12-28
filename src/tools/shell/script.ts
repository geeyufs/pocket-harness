import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { throwIfAborted } from "../../abort.js";
import { registerProjectWork } from "../../recycleBin/activity.js";
import { detectScriptRuntime, isWindowsFullyQualifiedPath, listAvailableScriptLanguages, type ScriptLanguage } from "../../shell.js";
import type { ToolContext, ToolResult } from "../../types.js";
import type { Workspace } from "../../workspace.js";
import { AbortedToolResultError, booleanArg, integerArg, MAX_FOREGROUND_TIMEOUT_MS, MAX_SCRIPT_CONTENT_CHARS, requiredString, stringArg, textContent, ToolInputError } from "../common.js";
import { parseScriptLanguageArg, runChildProcess, runShellCommand, prependEnvPathList } from "./process.js";
import { MAX_BACKGROUND_JOB_TIMEOUT_MS } from "./jobs.js";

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
      max: MAX_FOREGROUND_TIMEOUT_MS,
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
  if (persistent && !background) throw new ToolInputError("persistent requires background: true.");
  const previewId = stringArg(args, "preview_id", { optional: true });
  if (previewId !== undefined && previewId.trim().length === 0) {
    throw new ToolInputError("Argument \"preview_id\" cannot be empty.");
  }
  const timeoutMs = background
    ? integerArg(args, "timeout_ms", {
        optional: true,
        min: 0,
        max: MAX_BACKGROUND_JOB_TIMEOUT_MS,
      }) ?? 0
    : integerArg(args, "timeout_ms", {
        optional: true,
        min: 1000,
        max: MAX_FOREGROUND_TIMEOUT_MS,
      }) ?? context.config.shellTimeoutMs;
  throwIfAborted(context.signal);
  if (background) {
    if (context.jobs === undefined) {
      throw new Error("Background jobs are not available in this context.");
    }
    const release = await registerProjectWork(context.workspace.roots, context.signal);
    let started;
    try {
      throwIfAborted(context.signal);
      started = context.jobs.start(command, timeoutMs, context.workspace.cwd, persistent, release);
    } catch (error) {
      release();
      throw error;
    }
    const output = `Started background job ${started.id}${started.pid === undefined ? "" : ` (pid ${started.pid})`}. Use job_wait, job_output, job_kill, or job_list.`;
    return {
      output,
      isError: false,
      rawOutput: { job_id: started.id, pid: started.pid, status: started.status },
    };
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
