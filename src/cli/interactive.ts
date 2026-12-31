import type * as readline from "node:readline/promises";
import type { AgentSession, HarnessCore } from "../agent.js";
import type { LoadedConfig } from "../config.js";
import type { SessionSummary } from "../sessionStore.js";
import type { PromptContent, WireImage } from "../types.js";
import { APP_TITLE, VERSION } from "../version.js";
import { assertConfigured, CliError, type CliOptions, readImageAttachment } from "./args.js";

async function loadRuntimeModules() {
  const [agentMod, catalogMod, cliHostMod, debugLogMod, extensibilityMod, sessionStoreMod, readlineMod] =
    await Promise.all([
      import("../agent.js"),
      import("../catalog.js"),
      import("../cliHost.js"),
      import("../debugLog.js"),
      import("../extensibility.js"),
      import("../sessionStore.js"),
      import("node:readline/promises"),
    ]);
  return {
    HarnessCore: agentMod.HarnessCore,
    ModelCatalog: catalogMod.ModelCatalog,
    STARTUP_CATALOG_GRACE_MS: catalogMod.STARTUP_CATALOG_GRACE_MS,
    applyModelMetadata: catalogMod.applyModelMetadata,
    CliHost: cliHostMod.CliHost,
    formatTokenCount: cliHostMod.formatTokenCount,
    formatUsageReport: cliHostMod.formatUsageReport,
    writeDebugLog: debugLogMod.writeDebugLog,
    discoverCommands: extensibilityMod.discoverCommands,
    SessionStore: sessionStoreMod.SessionStore,
    readline: readlineMod,
  };
}

type RuntimeModules = Awaited<ReturnType<typeof loadRuntimeModules>>;
const TITLE_COMMAND = /^\/title(?:\s+([\s\S]*))?$/u;
const TITLE_SHUTDOWN_GRACE_MS = 30_000;

async function handleTitleCommand(
  core: HarnessCore,
  session: AgentSession,
  host: InstanceType<RuntimeModules["CliHost"]>,
  arg: string | undefined,
  noTitle: boolean | undefined,
  shutdownSignal?: AbortSignal,
): Promise<void> {
  const requested = arg?.trim();
  if (requested && requested.toLowerCase() !== "auto") {
    const title = requested.slice(0, 512);
    core.markSessionTitleManual(session, title);
    await core.persistSessionAsync(session, host, { requireExisting: true });
    await host.sessionTitleChanged(title);
    return;
  }
  if (noTitle) {
    process.stderr.write("Title generation is disabled by --no-title.\n");
    return;
  }
  const job = core.regenerateSessionTitle(session, host);
  if (job === undefined) {
    process.stderr.write("Send a message before generating a title.\n");
    return;
  }
  const feedback = job.then(async (outcome) => {
    if (outcome === "timed_out") await host.showSessionTitleStatus("Title generation timed out.");
    else if (outcome === "failed") await host.showSessionTitleStatus("Could not generate a session title.");
  });
  if (shutdownSignal !== undefined) {
    await core.waitForSessionTitle(session, shutdownSignal);
    await feedback;
  } else {
    void feedback.catch(() => {});
  }
}

function createCore(
  loaded: LoadedConfig,
  runtime: RuntimeModules,
  forceFullAccess = false,
  activeSessions?: () => Iterable<AgentSession>,
): HarnessCore {
  const catalog = new runtime.ModelCatalog(loaded.config, (message) => {
    if (loaded.config.debug) runtime.writeDebugLog(loaded.config.dataDir, message, "debug");
  });
  return new runtime.HarnessCore(
    loaded.config,
    new runtime.SessionStore(loaded.config.dataDir),
    catalog,
    { forceFullAccess, activeSessions },
  );
}

async function applyCatalogMetadata(
  core: HarnessCore,
  session: AgentSession,
  runtime: RuntimeModules,
): Promise<void> {
  if (core.catalog === undefined || !core.isLiveConfigSession(session)) return;
  const models = await core.catalog.ensureLoaded({ maxWaitMs: runtime.STARTUP_CATALOG_GRACE_MS });
  if (!core.isLiveConfigSession(session)) return;
  runtime.applyModelMetadata(session, session.config ?? core.config, models);
}

function formatSessionLine(
  session: SessionSummary,
  formatTokenCount: (count: number) => string,
): string {
  const title = session.title?.trim() || "(untitled)";
  const label = session.archived === true ? `[archived] ${title}` : title;
  const tokens =
    session.tokenUsage === undefined
      ? "-"
      : `${formatTokenCount(session.tokenUsage.totalTokens)} tokens`;
  return `${session.id}\t${session.updatedAt}\t${tokens}\t${label}\t${session.cwd}\n`;
}

function filterSessions(
  sessions: readonly SessionSummary[],
  archived: CliOptions["archived"],
): SessionSummary[] {
  return sessions.filter((session) => {
    if (session.subagentParentSessionId !== undefined) return false;
    if (archived === "exclude" && session.archived === true) return false;
    if (archived === "only" && session.archived !== true) return false;
    return true;
  });
}

export async function runSessions(loaded: LoadedConfig, archived: CliOptions["archived"]): Promise<void> {
  const [{ SessionStore }, { formatTokenCount }] = await Promise.all([
    import("../sessionStore.js"),
    import("../format.js"),
  ]);
  const store = new SessionStore(loaded.config.dataDir);
  const sessions = filterSessions(await store.listAsync(), archived);
  if (sessions.length === 0) {
    process.stdout.write("No saved sessions.\n");
    return;
  }
  process.stdout.write(sessions.map((session) => formatSessionLine(session, formatTokenCount)).join(""));
}

async function loadSessionForCli(
  core: HarnessCore,
  sessionId: string,
  cwd: string,
  cwdExplicit: boolean,
  fullAccess = false,
): Promise<AgentSession> {
  try {
    const session = await core.loadSessionAsync(sessionId, cwdExplicit ? cwd : undefined);
    core.setSessionFullAccess(session, fullAccess);
    return session;
  } catch (error) {
    throw new CliError(
      `Could not resume session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function runOneShot(
  loaded: LoadedConfig,
  options: CliOptions,
): Promise<void> {
  await assertConfigured(loaded.config, loaded.issues);
  const attachments = options.images.map((imagePath) => readImageAttachment(imagePath));
  const prompt = options.prompt ?? "";
  if (prompt.trim().length === 0 && attachments.length === 0) {
    throw new CliError("No prompt given. Try: pocket-harness run \"list the files\"");
  }
  const runtime = await loadRuntimeModules();
  const core = createCore(loaded, runtime, options.fullAccess);
  const session =
    options.resume === undefined
      ? await core.newSession(options.cwd)
      : await loadSessionForCli(core, options.resume, options.cwd, options.cwdExplicit, core.config.fullAccess === true);
  if (core.catalog instanceof runtime.ModelCatalog) {
    core.catalog.setUpdatedListener((models) => {
      if (core.isLiveConfigSession(session)) {
        runtime.applyModelMetadata(session, session.config ?? core.config, models);
      }
    });
  }
  await applyCatalogMetadata(core, session, runtime);
  const host = new runtime.CliHost(session.model, options.autoApprove, {
    ...(process.stdin.isTTY === undefined ? {} : { isTTY: process.stdin.isTTY }),
    debug: loaded.config.sessionsLog,
    dataDir: loaded.config.dataDir,
  });
  const controller = new AbortController();
  const onSigint = () => {
    controller.abort();
    session.autoWakeController?.abort();
  };
  process.once("SIGINT", onSigint);
  const rl = process.stdin.isTTY
    ? runtime.readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true })
    : undefined;
  rl?.on("SIGINT", onSigint);
  host.setReadline(rl);
  const content: PromptContent = {
    text: prompt,
    generateTitle: !options.noTitle,
    ...(attachments.length === 0
      ? {}
      : { images: attachments.map((attachment) => attachment.image) }),
  };
  try {
    const titleCommand = TITLE_COMMAND.exec(prompt.trim());
    if (titleCommand !== null) {
      await handleTitleCommand(core, session, host, titleCommand[1], options.noTitle, controller.signal);
      if (controller.signal.aborted) process.exitCode = 130;
      return;
    }
    host.startTurn();
    session.waitForTurnWork = true;
    session.onSubagentWake = async (wakeSession, wakePrompt) => {
      if (controller.signal.aborted || wakeSession.deleted === true || wakeSession.backgroundWorkCancelled === true) {
        return "cancelled";
      }
      const wakeStop = await core.prompt(wakeSession, wakePrompt, host, controller.signal);
      return wakeStop === "cancelled" || controller.signal.aborted ? "cancelled" : "delivered";
    };
    const stopReason = await core.prompt(session, content, host, controller.signal);
    while (!controller.signal.aborted) {
      if (session.autoWakePromise !== undefined) {
        await session.autoWakePromise;
        continue;
      }
      const unreadFinished = [...(session.subagents?.values() ?? [])].filter(
        (entry) =>
          entry.runPromise === undefined &&
          entry.status !== "running" &&
          entry.status !== "cancelled" &&
          entry.unread === true,
      );
      if (unreadFinished.length > 0) {
        const snapshots = unreadFinished.map((entry) => ({
          entry,
          runId: entry.runId,
          unreadIds: new Set((entry.unreadChildMessages ?? []).map((item) => item.id)),
          notice:
            entry.status === "failed"
              ? `[Subagent ${entry.id} (${entry.title}) failed]\nError: ${entry.error ?? "Subagent failed."}`
              : `[Subagent ${entry.id} (${entry.title}) completed]\n${entry.result ?? "(subagent returned no final text)"}`,
        }));
        const deliveryStop = await core.prompt(
          session,
          { text: snapshots.map((item) => item.notice).join("\n\n"), origin: "tool" },
          host,
          controller.signal,
        );
        if (deliveryStop !== "cancelled" && !controller.signal.aborted) {
          for (const { entry, runId, unreadIds } of snapshots) {
            if (entry.runId === runId) {
              entry.unread = false;
            }
            if (entry.unreadChildMessages !== undefined && unreadIds.size > 0) {
              entry.unreadChildMessages = entry.unreadChildMessages.filter((item) => !unreadIds.has(item.id));
              if (entry.unreadChildMessages.length === 0) entry.unreadChildMessages = undefined;
            }
            await core.persistSubagentState(session, entry);
          }
        }
        continue;
      }
      const pendingSubagents = [...(session.subagents?.values() ?? [])].filter(
        (entry) => entry.runPromise !== undefined,
      );
      if (pendingSubagents.length > 0) {
        let onAbort: (() => void) | undefined;
        const abortPromise = new Promise<void>((resolve) => {
          onAbort = () => resolve();
          controller.signal.addEventListener("abort", onAbort, { once: true });
        });
        try {
          await Promise.race([
            ...pendingSubagents.map((entry) => entry.runPromise),
            abortPromise,
          ]);
        } finally {
          if (onAbort !== undefined) {
            controller.signal.removeEventListener("abort", onAbort);
          }
        }
        // Allow any completion-triggered autoWakePromise scheduled on microtasks to attach.
        await Promise.resolve();
        continue;
      }
      break;
    }
    host.endTurn(session.tokenUsage);
    if (stopReason !== "end_turn") {
      process.stderr.write(`[stopped: ${stopReason}]\n`);
    }
    if (stopReason !== "cancelled") {
      const titleDeadline = AbortSignal.any([controller.signal, AbortSignal.timeout(TITLE_SHUTDOWN_GRACE_MS)]);
      await core.waitForSessionTitle(session, titleDeadline);
    }
    if (stopReason === "cancelled" || controller.signal.aborted) process.exitCode = 130;
  } catch (error) {
    host.endTurn(session.tokenUsage);
    throw error;
  } finally {
    core.cancelBackgroundWork(session);
    await core.closeConfigUi();
    if (core.catalog instanceof runtime.ModelCatalog) core.catalog.dispose();
    process.removeListener("SIGINT", onSigint);
    rl?.close();
  }
}

export async function runInteractive(loaded: LoadedConfig, options: CliOptions): Promise<void> {
  await assertConfigured(loaded.config, loaded.issues);
  const runtime = await loadRuntimeModules();
  let session: AgentSession;
  const core = createCore(loaded, runtime, options.fullAccess, () => session === undefined ? [] : [session]);
  session =
    options.resume === undefined
      ? await core.newSession(options.cwd)
      : await loadSessionForCli(core, options.resume, options.cwd, options.cwdExplicit, core.config.fullAccess === true);
  if (core.catalog instanceof runtime.ModelCatalog) {
    core.catalog.setUpdatedListener((models) => {
      if (core.isLiveConfigSession(session)) {
        runtime.applyModelMetadata(session, session.config ?? core.config, models);
      }
    });
  }
  await applyCatalogMetadata(core, session, runtime);
  let pendingImages: Array<{ name: string; image: WireImage }> = options.images.map((imagePath) =>
    readImageAttachment(imagePath),
  );
  const host = new runtime.CliHost(session.model, options.autoApprove, {
    ...(process.stdin.isTTY === undefined ? {} : { isTTY: process.stdin.isTTY }),
    debug: loaded.config.sessionsLog,
    dataDir: loaded.config.dataDir,
  });
  let rl!: readline.Interface;
  let activeController: AbortController | undefined;
  let activeTurnPromise: Promise<void> | undefined;

  const CLI_ONLY_COMMANDS = /^\/(exit|quit|help|clear|resume|title|model|usage|sessions|image|images|clear-images|tree)(?:\s|$)/u;
  const matchCliOnlyCommand = (text: string): string | undefined => {
    const match = CLI_ONLY_COMMANDS.exec(text.trim());
    return match === null ? undefined : `/${match[1]}`;
  };
  let queuedNextPrompt: string | undefined;

  const attachSubagentWake = (target: typeof session) => {
    target.onSubagentWake = async (wakeSession, wakePrompt) => {
      if (wakeSession !== session || wakeSession.deleted === true || wakeSession.backgroundWorkCancelled === true) {
        return "cancelled";
      }
      if (activeController !== undefined || activeTurnPromise !== undefined) {
        const steered = core.steerSession(wakeSession, wakePrompt, {
          force: true,
          noRewind: true,
          rejectAtMaxSteps: true,
        });
        if (steered.accepted) return "delivered";
        await activeTurnPromise?.catch(() => {});
        return "retry";
      }
      const wakeController = new AbortController();
      activeController = wakeController;
      wakeSession.autoWakeController = wakeController;
      let wakeOutcome: "delivered" | "cancelled" = "cancelled";
      let runWake!: Promise<void>;
      runWake = (async () => {
        const resumeIdlePrompt = await host.suspendIdlePrompt();
        const steerStopController = new AbortController();
        let steerLoop: Promise<void> | undefined;
        let wakeQueuedNextPrompt: string | undefined;
        host.startTurn();
        try {
          const sessionCfg = wakeSession.config ?? core.config;
          host.setLogging(sessionCfg.sessionsLog, sessionCfg.dataDir);
          steerLoop =
            process.stdin.isTTY === true && sessionCfg.steerMode !== false
              ? (async () => {
                  while (!steerStopController.signal.aborted) {
                    const steerLine = await host.readSteerPrompt(steerStopController.signal);
                    if (steerLine === undefined || steerStopController.signal.aborted) break;
                    const steerText = steerLine.trim();
                    if (steerText.length === 0) continue;
                    const cliCmd = matchCliOnlyCommand(steerText);
                    if (cliCmd !== undefined) {
                      process.stderr.write(
                        `\n  [steer] Command "${cliCmd}" cannot be used while a turn is running. Wait for the turn to finish or cancel it first.\n`,
                      );
                      continue;
                    }
                    const steered = core.steerSession(wakeSession, { text: steerText });
                    if (steered.accepted) {
                      process.stderr.write(
                        steered.rewinding
                          ? "\n  [steer] Rewinding current step with your message...\n"
                          : "\n  [steer] Queued for next step.\n",
                      );
                    } else if (steered.reason === "not_active") {
                      wakeQueuedNextPrompt =
                        wakeQueuedNextPrompt === undefined ? steerText : `${wakeQueuedNextPrompt}\n${steerText}`;
                      process.stderr.write("\n  [steer] Turn finishing; queued as your next message.\n");
                    } else if (steered.error !== undefined) {
                      process.stderr.write(`\n  [steer] ${steered.error}\n`);
                    }
                  }
                })()
              : undefined;
          let stopReason: import("../types.js").StopReason;
          try {
            stopReason = await core.prompt(wakeSession, wakePrompt, host, wakeController.signal);
          } finally {
            steerStopController.abort();
            if (steerLoop !== undefined) await steerLoop;
          }
          wakeOutcome = stopReason === "cancelled" ? "cancelled" : "delivered";
          host.endTurn(wakeSession.tokenUsage);
          if (stopReason !== "end_turn") {
            process.stderr.write(`[stopped: ${stopReason}]\n`);
          }
        } catch (error) {
          steerStopController.abort();
          if (steerLoop !== undefined) await steerLoop.catch(() => {});
          host.endTurn(wakeSession.tokenUsage);
          process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
        } finally {
          if (wakeSession.autoWakeController === wakeController) {
            wakeSession.autoWakeController = undefined;
          }
          if (activeController === wakeController) activeController = undefined;
          if (activeTurnPromise === runWake) activeTurnPromise = undefined;
          resumeIdlePrompt(wakeQueuedNextPrompt);
        }
      })();
      activeTurnPromise = runWake;
      await runWake;
      return wakeOutcome;
    };
  };
  attachSubagentWake(session);

  const onSigint = () => {
    if (activeController !== undefined) {
      activeController.abort();
      return;
    }
    rl.close();
  };
  const attachReadline = () => {
    rl = runtime.readline.createInterface({
      input: process.stdin,
      output: process.stderr,
      terminal: process.stdin.isTTY,
      historySize: 200,
    });
    rl.on("SIGINT", onSigint);
    host.setReadline(rl, () => {
      const previous = rl;
      attachReadline();
      previous.close();
    });
  };
  attachReadline();

  const printSessions = async (archived: CliOptions["archived"] = "exclude") => {
    const sessions = filterSessions(await core.store.listAsync(), archived);
    if (sessions.length === 0) {
      process.stderr.write("No saved sessions.\n");
      return;
    }
    process.stderr.write(
      sessions.map((entry) => formatSessionLine(entry, runtime.formatTokenCount)).join(""),
    );
  };

  process.stderr.write(
    `${APP_TITLE} ${VERSION} | model: ${session.model} | cwd: ${session.cwd}\n` +
      `${options.resume === undefined ? "Session" : "Resumed session"}: ${session.id}\n` +
      `Type a prompt, or /help. Commands: /help, /clear, /config [--no-open|close], /model, /usage, /title [auto|new title], /image FILE, /images, /clear-images, /resume ID, /sessions [all|archived], /undo, /redo, /restore-git, /recycle-bin, /branch [title], /tree, /exit.\n`,
  );

  try {
    while (true) {
      let line: string;
      if (queuedNextPrompt !== undefined) {
        line = queuedNextPrompt;
        queuedNextPrompt = undefined;
      } else {
        try {
          line = await host.readUserPrompt("› ");
        } catch {
          break;
        }
      }
      const trimmed = line.trim();
      if (trimmed.length === 0 && pendingImages.length === 0) continue;
      if (trimmed === "/exit" || trimmed === "/quit") break;
      if (trimmed === "/help") {
        const customCommands = runtime.discoverCommands(session.workspace.roots);
        process.stderr.write(
          "Commands: /help, /clear (fresh session), /config [--no-open|close] (open local settings page), /model (show model and session), /usage (show token usage), /title [auto|new title] (generate or rename the session title), /efficient-mode [on|off|status], /operator-mode [on|off|status], /yap-mode [on|off|status], /image FILE (queue an image for the next prompt), /images, /clear-images, /resume ID, /sessions [all|archived], /undo, /redo, /restore-git [list|latest|BACKUP_ID], /recycle-bin [--no-open|close|empty|on|off|status], /branch [title], /tree, /exit\n" +
            (customCommands.length > 0
              ? `Custom commands: ${customCommands.map((command) => `/${command.name}`).join(", ")}\n`
              : "") +
            "Permission prompts accept y/yes. Type a message during a turn to steer it, or press Ctrl+C to cancel. Question prompts accept a choice or text; leave blank to cancel.\n",
        );
        continue;
      }
      if (trimmed === "/config" || trimmed.startsWith("/config ")) {
        const arg = trimmed.slice("/config".length).trim();
        process.stderr.write(`${await core.handleConfigCommand(arg)}\n`);
        continue;
      }
      if (trimmed === "/undo") {
        if (activeTurnPromise !== undefined) await activeTurnPromise.catch(() => {});
        process.stderr.write(`${await core.undoSession(session)}\n`);
        continue;
      }
      if (trimmed === "/redo") {
        if (activeTurnPromise !== undefined) await activeTurnPromise.catch(() => {});
        process.stderr.write(`${await core.redoSession(session)}\n`);
        continue;
      }
      const titleCommand = TITLE_COMMAND.exec(trimmed);
      if (titleCommand !== null) {
        try {
          await handleTitleCommand(core, session, host, titleCommand[1], options.noTitle);
        } catch (error) {
          process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
        }
        continue;
      }
      if (trimmed === "/efficient-mode" || trimmed.startsWith("/efficient-mode ")) {
        const arg = trimmed.slice("/efficient-mode".length).trim();
        const outcome = core.handleEfficientModeCommand(session, arg);
        if (outcome.changed) await core.persistSessionAsync(session);
        process.stderr.write(`${outcome.notice}\n`);
        continue;
      }
      if (trimmed === "/operator-mode" || trimmed.startsWith("/operator-mode ")) {
        const arg = trimmed.slice("/operator-mode".length).trim();
        const outcome = core.handleOperatorModeCommand(session, arg);
        if (outcome.changed) await core.persistSessionAsync(session);
        process.stderr.write(`${outcome.notice}\n`);
        continue;
      }
      if (trimmed === "/yap-mode" || trimmed.startsWith("/yap-mode ")) {
        const arg = trimmed.slice("/yap-mode".length).trim();
        const outcome = core.handleYapModeCommand(session, arg);
        if (outcome.changed) await core.persistSessionAsync(session);
        process.stderr.write(`${outcome.notice}\n`);
        continue;
      }
      if (trimmed === "/branch" || trimmed.startsWith("/branch ")) {
        if (activeTurnPromise !== undefined) await activeTurnPromise.catch(() => {});
        const title = trimmed.slice("/branch".length).trim();
        const branch = await core.branchSessionAsync(session, title);
        core.cancelBackgroundWork(session);
        if (activeTurnPromise !== undefined) {
          activeController?.abort();
          await activeTurnPromise.catch(() => {});
        }
        host.clearQueuedUserPrompts();
        queuedNextPrompt = undefined;
        await applyCatalogMetadata(core, branch, runtime);
        session = branch;
        attachSubagentWake(session);
        pendingImages = [];
        process.stderr.write(
          `Created branch session ${branch.id}${branch.title === undefined ? "" : ` (${branch.title})`}. Switched to the branch.\n`,
        );
        continue;
      }
      if (trimmed === "/tree") {
        const children = session.childSessionIds ?? [];
        process.stderr.write(
          `current: ${session.id}\nparent: ${session.parentSessionId ?? "(none)"}\nchildren: ${children.length === 0 ? "(none)" : children.join(", ")}\n`,
        );
        continue;
      }
      if (trimmed === "/model") {
        process.stderr.write(
          `model: ${session.model}\nreasoning_effort: ${session.reasoningEffort}\nsession: ${session.id}\nbaseUrl: ${(session.config ?? core.config).baseUrl}\n`,
        );
        continue;
      }
      if (trimmed === "/usage") {
        const usageWindow = core.usageWindow(session);
        process.stderr.write(
          runtime.formatUsageReport({
            contextUsed: session.contextUsedTokens,
            contextWindow: usageWindow.size,
            inputLimit: usageWindow.inputLimit,
            tokenUsage: session.tokenUsage,
          }),
        );
        continue;
      }
      if (trimmed === "/sessions" || trimmed.startsWith("/sessions ")) {
        const arg = trimmed.slice("/sessions".length).trim().toLowerCase();
        if (arg === "all" || arg === "include") await printSessions("include");
        else if (arg === "archived" || arg === "only") await printSessions("only");
        else await printSessions("exclude");
        continue;
      }
      if (trimmed === "/images") {
        if (pendingImages.length === 0) {
          process.stderr.write("No queued images.\n");
        } else {
          process.stderr.write(
            pendingImages
              .map((entry, index) => `${index + 1}. ${entry.name} (${entry.image.mimeType})`)
              .join("\n") + "\n",
          );
        }
        continue;
      }
      if (trimmed === "/clear-images") {
        pendingImages = [];
        process.stderr.write("Cleared queued images.\n");
        continue;
      }
      if (trimmed.startsWith("/image ")) {
        const imagePath = trimmed.slice("/image ".length).trim();
        if (imagePath.length === 0) {
          process.stderr.write("Usage: /image FILE\n");
          continue;
        }
        try {
          const attachment = readImageAttachment(imagePath);
          pendingImages.push(attachment);
          process.stderr.write(`Queued ${attachment.name} (${attachment.image.mimeType}) for the next prompt.\n`);
        } catch (error) {
          process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
        }
        continue;
      }
      if (trimmed.startsWith("/resume ")) {
        const sessionId = trimmed.slice("/resume ".length).trim();
        if (sessionId.length === 0) {
          process.stderr.write("Usage: /resume ID\n");
          continue;
        }
        try {
          if (sessionId === session.id) {
            core.cancelBackgroundWork(session);
            if (activeTurnPromise !== undefined) {
              activeController?.abort();
              await activeTurnPromise.catch(() => {});
            }
          }
          const resumed = await loadSessionForCli(core, sessionId, options.cwd, false, core.config.fullAccess === true);
          core.cancelBackgroundWork(session);
          if (activeTurnPromise !== undefined) {
            activeController?.abort();
            await activeTurnPromise.catch(() => {});
          }
          host.clearQueuedUserPrompts();
          queuedNextPrompt = undefined;
          await applyCatalogMetadata(core, resumed, runtime);
          session = resumed;
          attachSubagentWake(session);
          process.stderr.write(`Resumed session ${session.id} | model: ${session.model} | cwd: ${session.cwd}\n`);
        } catch (error) {
          process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
        }
        continue;
      }
      if (trimmed === "/clear") {
        const previous = session;
        core.cancelBackgroundWork(previous);
        if (activeTurnPromise !== undefined) {
          activeController?.abort();
          await activeTurnPromise.catch(() => {});
        }
        host.clearQueuedUserPrompts();
        queuedNextPrompt = undefined;
        const fresh = await core.newSession(previous.cwd);
        await applyCatalogMetadata(core, fresh, runtime);
        session = fresh;
        attachSubagentWake(session);
        pendingImages = [];
        process.stderr.write(`Started a fresh session: ${session.id}\n`);
        continue;
      }

      if (activeTurnPromise !== undefined) {
        await activeTurnPromise.catch(() => {});
      }
      const controller = new AbortController();
      activeController = controller;
      let resolveUserTurn!: () => void;
      const userTurnPromise = new Promise<void>((resolve) => {
        resolveUserTurn = resolve;
      });
      activeTurnPromise = userTurnPromise;
      host.startTurn();
      const localCommand = /^\/(?:restore-git|recycle-bin)(?:\s|$)/u.test(trimmed);
      const content: PromptContent = {
        text: trimmed,
        generateTitle: !options.noTitle,
        ...(localCommand || pendingImages.length === 0
          ? {}
          : { images: pendingImages.map((entry) => entry.image) }),
      };
      if (!localCommand) pendingImages = [];
      try {
        const sessionCfg = session.config ?? core.config;
        host.setLogging(sessionCfg.sessionsLog, sessionCfg.dataDir);
        const steerStopController = new AbortController();
        const steerLoop =
          process.stdin.isTTY === true && !localCommand && sessionCfg.steerMode !== false
            ? (async () => {
                while (!steerStopController.signal.aborted) {
                  const steerLine = await host.readSteerPrompt(steerStopController.signal);
                  if (steerLine === undefined || steerStopController.signal.aborted) break;
                  const steerText = steerLine.trim();
                  if (steerText.length === 0) continue;
                  const cliCmd = matchCliOnlyCommand(steerText);
                  if (cliCmd !== undefined) {
                    process.stderr.write(
                      `\n  [steer] Command "${cliCmd}" cannot be used while a turn is running. Wait for the turn to finish or cancel it first.\n`,
                    );
                    continue;
                  }
                  const steered = core.steerSession(session, { text: steerText });
                  if (steered.accepted) {
                    process.stderr.write(
                      steered.rewinding
                        ? "\n  [steer] Rewinding current step with your message...\n"
                        : "\n  [steer] Queued for next step.\n",
                    );
                  } else if (steered.reason === "not_active") {
                    queuedNextPrompt =
                      queuedNextPrompt === undefined ? steerText : `${queuedNextPrompt}\n${steerText}`;
                    process.stderr.write("\n  [steer] Turn finishing; queued as your next message.\n");
                  } else if (steered.error !== undefined) {
                    process.stderr.write(`\n  [steer] ${steered.error}\n`);
                  }
                }
              })()
            : undefined;
        let stopReason: import("../types.js").StopReason;
        try {
          stopReason = await core.prompt(session, content, host, controller.signal);
        } finally {
          steerStopController.abort();
          if (steerLoop !== undefined) await steerLoop;
        }
        host.endTurn(localCommand ? undefined : session.tokenUsage);
        if (stopReason !== "end_turn") {
          process.stderr.write(`[stopped: ${stopReason}]\n`);
        }
      } catch (error) {
        host.endTurn(localCommand ? undefined : session.tokenUsage);
        process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
      } finally {
        if (activeController === controller) activeController = undefined;
        if (activeTurnPromise === userTurnPromise) activeTurnPromise = undefined;
        resolveUserTurn();
      }
    }
  } finally {
    if (core.catalog instanceof runtime.ModelCatalog) core.catalog.dispose();
    const runningSubagents = session.activeSubagents?.size ?? 0;
    if (runningSubagents > 0) {
      process.stderr.write(`Cancelling ${runningSubagents} running subagent${runningSubagents === 1 ? "" : "s"} on exit...\n`);
    }
    core.cancelBackgroundWork(session);
    await core.closeConfigUi();
    rl.close();
  }
}
