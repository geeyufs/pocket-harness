#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import { APP_TITLE, VERSION } from "./version.js";
import { parseArgs, USAGE } from "./cli/args.js";
import { runInteractive, runOneShot, runSessions } from "./cli/interactive.js";
import { BYTES_PER_MB, type HarnessConfig } from "./config/types.js";

if (process.platform === "win32") {
  process.env.NoDefaultCurrentDirectoryInExePath = "1";
}

async function pruneRecycleBin(config: HarnessConfig): Promise<void> {
  try {
    if (!fs.existsSync(path.resolve(config.dataDir, "recycle-bin"))) return;
    const { RecycleBin } = await import("./recycleBin/store.js");
    const bin = new RecycleBin(config.dataDir);
    const maxTotalBytes = config.recycleBinMaxMb === undefined ? undefined : config.recycleBinMaxMb * BYTES_PER_MB;
    await bin.locked(() => bin.prune(config.recycleBinDays ?? 1, Date.now(), new Set(), { maxTotalBytes }));
  } catch (error) {
    process.stderr.write(`Could not remove expired Recycle Bin items: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}

async function runEmbeddedNodeScript(
  scriptArg: string | undefined,
  scriptArgs: string[],
): Promise<void> {
  if (!scriptArg || scriptArg.trim().length === 0) {
    process.stderr.write("Error: Missing script path for --run-node-script.\n");
    process.exitCode = 1;
    return;
  }
  const scriptPath = path.resolve(scriptArg);
  if (!fs.existsSync(scriptPath)) {
    process.stderr.write(`Error: Cannot find module '${scriptPath}'\n`);
    process.exitCode = 1;
    return;
  }
  process.argv = [process.execPath, scriptPath, ...scriptArgs];
  const { pathToFileURL } = await import("node:url");
  const scriptUrl = pathToFileURL(scriptPath).href;
  let settled = false;
  const onBeforeExit = (): void => {
    if (!settled && (process.exitCode === undefined || process.exitCode === 0)) {
      process.exitCode = 13;
    }
  };
  process.on("beforeExit", onBeforeExit);
  try {
    await import(scriptUrl);
  } catch (error: unknown) {
    const output = error instanceof Error && error.stack ? error.stack : String(error);
    process.stderr.write(`${output}\n`);
    process.exitCode = process.exitCode && process.exitCode !== 0 ? process.exitCode : 1;
  } finally {
    settled = true;
    process.off("beforeExit", onBeforeExit);
  }
}

async function main(): Promise<void> {
  if (process.argv[2] === "--run-node-script") {
    await runEmbeddedNodeScript(process.argv[3], process.argv.slice(4));
    return;
  }
  const options = parseArgs(process.argv.slice(2));
  if (options.command === "help") {
    process.stdout.write(USAGE);
    return;
  }
  if (options.command === "version") {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (options.noConfig) {
    process.env.POCKET_HARNESS_NO_CONFIG = "1";
  }
  if (options.command === "config") {
    const [{ runConfigUi }, { loadConfig }] = await Promise.all([import("./configUi.js"), import("./config.js")]);
    await pruneRecycleBin(loadConfig().config);
    await runConfigUi({
      ...(options.noOpen ? { open: false } : {}),
      ...(options.port === undefined ? {} : { port: options.port }),
    });
    return;
  }

  if (options.command === "doctor") {
    const [{ formatConfigForDoctor, loadConfig }, { detectShell }] = await Promise.all([
      import("./config.js"),
      import("./shell.js"),
    ]);
    const loaded = loadConfig();
    const shell = detectShell();
    const lines = [
      `${APP_TITLE} ${VERSION}`,
      `node ${process.version} on ${process.platform} ${process.arch}`,
      `default shell: ${shell.label} (${shell.executable})`,
      formatConfigForDoctor(loaded),
    ];
    process.stdout.write(`${lines.join("\n")}\n`);
    if (loaded.issues.length > 0) process.exitCode = 1;
    return;
  }
  if (options.command === "sessions") {
    const { loadConfig } = await import("./config.js");
    await runSessions(loadConfig(), options.archived);
    return;
  }
  if (options.command === "acp") {
    const [{ loadConfig }, { registerRunningAgent }, { writeDebugLog }, { runAcpServer }] =
      await Promise.all([
        import("./config.js"),
        import("./runningAgents.js"),
        import("./debugLog.js"),
        import("./acp.js"),
      ]);
    const registrationStarted = performance.now();
    const release = await registerRunningAgent("acp", options.cwd);
    const registrationMs = Math.round(performance.now() - registrationStarted);
    try {
      const configStarted = performance.now();
      const loaded = loadConfig();
      if (loaded.config.debug) writeDebugLog(loaded.config.dataDir, `Performance: startup mode=acp registration_ms=${registrationMs} config_ms=${Math.round(performance.now() - configStarted)} process_uptime_ms=${Math.round(process.uptime() * 1000)}`, "debug");
      await pruneRecycleBin(loaded.config);
      if (options.fullAccess) loaded.config.fullAccess = true;
      await runAcpServer(loaded.config, { forceFullAccess: options.fullAccess });
    } finally {
      release();
    }
    return;
  }
  if (options.command === "run") {
    const [{ loadConfig }, { registerRunningAgent }] = await Promise.all([
      import("./config.js"),
      import("./runningAgents.js"),
    ]);
    const release = await registerRunningAgent("run", options.cwd);
    try {
      const loaded = loadConfig();
      await pruneRecycleBin(loaded.config);
      if (options.fullAccess) loaded.config.fullAccess = true;
      await runOneShot(loaded, options);
    } finally {
      release();
    }
    return;
  }
  const [{ loadConfig }, { registerRunningAgent }] = await Promise.all([
    import("./config.js"),
    import("./runningAgents.js"),
  ]);
  const release = await registerRunningAgent("interactive", options.cwd);
  try {
    const loaded = loadConfig();
    await pruneRecycleBin(loaded.config);
    if (options.fullAccess) loaded.config.fullAccess = true;
    await runInteractive(loaded, options);
  } finally {
    release();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Error: ${message}\n`);
  process.exitCode = 1;
});
