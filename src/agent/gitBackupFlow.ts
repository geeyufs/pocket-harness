import * as fs from "node:fs/promises";
import * as path from "node:path";
import { throwIfAborted } from "../abort.js";
import { isNoConfigEnv, projectRoot, userConfigDir } from "../config.js";
import {
  BYTES_PER_MB,
  DEFAULT_GIT_BACKUP_INTERVAL_MINUTES,
  DEFAULT_GIT_BACKUP_MAX_MB,
  DEFAULT_GIT_BACKUP_RETENTION,
  MAX_GIT_BACKUP_MB,
  MAX_TIMER_DELAY_MS,
} from "../config/types.js";
import { acquireBakeryLock } from "../fileLock.js";
import { GIT_BACKUP_ID } from "../gitBackups/id.js";
import { findGitBackupProject, GitBackupTooLarge, type GitBackup, type RecoveryBackup, type RestoreScope } from "../gitBackups/store.js";
import type { AgentHost, PromptContent, ToolResult } from "../types.js";
import { pathIsWithinRoot } from "../workspace.js";
import { errorMessage, newId, userRequest } from "./helpers.js";
import type { AgentSession } from "./types.js";
import type { AgentRuntime } from "./runtime.js";

const sessionLimits = new WeakMap<AgentSession, { base: number; limit: number }>();
const skippedLimits = new WeakMap<AgentSession, { root: string; limit: number }>();
const cancel = { const: "cancel", title: "Cancel" };
const cancelled = "Git restore cancelled.";
const usage = "Usage: /restore-git [list|latest|BACKUP_ID]. Omit the argument to pick a backup.";
const restoreBusy = "Cannot restore Git metadata while background jobs or subagents are running.";

function hasBackgroundWork(session: AgentSession): boolean {
  return session.shellJobs.hasRunningJobs() || (session.activeSubagents?.size ?? 0) > 0;
}

function canAsk(host: AgentHost): boolean {
  return host.elicit !== undefined && host.supportsFormElicitation !== false;
}

async function ask(
  host: AgentHost,
  signal: AbortSignal,
  message: string,
  choices: Array<{ const: string; title: string; description?: string }>,
  toolCallId?: string,
): Promise<string | undefined> {
  if (!canAsk(host)) throw new Error("Interactive questions are unavailable in this client. Git restore requires explicit confirmation.");
  throwIfAborted(signal);
  const outcome = await host.elicit!({
    mode: "form",
    message,
    requestedSchema: {
      type: "object",
      properties: { answer: { type: "string", title: message, oneOf: choices } },
      required: ["answer"],
    },
  }, signal, toolCallId);
  throwIfAborted(signal);
  const answer = outcome.content?.answer;
  return outcome.action === "accept" && typeof answer === "string" && choices.some((choice) => choice.const === answer)
    ? answer
    : undefined;
}

function usesSavedHarnessLimit(): boolean {
  return !isNoConfigEnv() && !process.env.POCKET_HARNESS_GIT_BACKUP_MAX_MB?.trim();
}

async function saveHarnessLimit(limit: number, signal: AbortSignal): Promise<number> {
  const { ensureDirDurableSync, readJsonFile, writeFileAtomic } = await import("../configUi/validation.js");
  const projectFile = path.join(projectRoot(), "config.json");
  const projectConfig = readJsonFile(projectFile);
  if (projectConfig.issue) throw new Error(projectConfig.issue);
  const file = projectConfig.data.gitBackupMaxMb === undefined ? path.join(userConfigDir(), "config.json") : projectFile;
  ensureDirDurableSync(path.dirname(file));
  const release = await acquireBakeryLock(`${file}.lock`, { lockTimeoutMs: 2_000, lockStaleMs: 10_000 });
  try {
    throwIfAborted(signal);
    const current = readJsonFile(file);
    if (current.issue) throw new Error(current.issue);
    const existing = current.data.gitBackupMaxMb;
    const newLimit = typeof existing === "number" && Number.isSafeInteger(existing) && existing <= MAX_GIT_BACKUP_MB
      ? Math.max(existing, limit) : limit;
    writeFileAtomic(file, `${JSON.stringify({ ...current.data, gitBackupMaxMb: newLimit }, null, 2)}\n`);
    return newLimit;
  } finally {
    release();
  }
}

export async function backupGitBeforeTurn(rt: AgentRuntime, session: AgentSession, host: AgentHost, signal: AbortSignal): Promise<void> {
  const config = rt.context.configForSession(session);
  if (config.gitBackups === false || session.subagentParentSessionId !== undefined) return;
  const notice = (text: string) => host.emit({ type: "message_delta", messageId: newId("msg"), text });
  try {
    const project = await findGitBackupProject(session.workspace, config.dataDir);
    if (project === undefined) return;
    const linked = await project.liveLayout(true);
    const base = config.gitBackupMaxMb ?? DEFAULT_GIT_BACKUP_MAX_MB;
    const saved = await project.projectLimit(linked);
    const temporary = sessionLimits.get(session);
    const limit = Math.max(base, saved?.base === base ? saved.limit : 0, temporary?.base === base ? temporary.limit : 0);
    const retention = config.gitBackupRetention ?? DEFAULT_GIT_BACKUP_RETENTION;
    const save = (limitMb: number) => project.withLock([linked], signal, async () => {
      const current = await project.liveLayout(true);
      if (current?.common !== linked?.common || current?.admin !== linked?.admin) {
        throw new Error("The project's Git metadata location changed during backup. Try again on the next turn.");
      }
      const backup = await project.save(linked, signal, { limitBytes: limitMb * BYTES_PER_MB });
      if (backup !== undefined) {
        try {
          await project.prune(retention, backup);
        } catch (error) {
          if (!signal.aborted) host.debug?.(`Older Git backups could not be pruned: ${errorMessage(error)}`);
        }
      }
      return backup;
    });
    try {
      await save(limit);
    } catch (error) {
      if (!(error instanceof GitBackupTooLarge)) throw error;
      const skipped = skippedLimits.get(session);
      if (skipped?.root === project.root && skipped.limit === limit) return;
      const increase = Math.ceil(error.bytes / BYTES_PER_MB);
      const warning = `Git backup skipped. Git metadata for ${project.root} needs ${increase} MB and the automatic backup limit is ${limit} MB.`;
      await notice(warning);
      if (!canAsk(host) || increase > MAX_GIT_BACKUP_MB) return;
      const usesSavedLimit = usesSavedHarnessLimit();
      const choice = await ask(host, signal, `Raise the automatic Git backup limit to ${increase} MB?`, [
        { const: "project", title: "This project", description: "Remember the higher limit for this Git project." },
        { const: "harness", title: "Harness-wide", description: usesSavedLimit ? "Save the higher default in Settings."
          : "Save the higher default for runs that use saved settings and apply it to this session now." },
        { const: "session", title: "This session", description: "Use the higher limit until this session closes." },
        { const: "skip", title: "Skip backup" },
      ]);
      let newLimit = increase;
      if (choice === "project") {
        await project.withLock([linked], signal, () => project.setProjectLimit(linked, base, increase, signal));
      } else if (choice === "harness") {
        newLimit = await saveHarnessLimit(increase, signal);
        if (usesSavedLimit) rt.config.gitBackupMaxMb = newLimit;
        sessionLimits.set(session, { base, limit: newLimit });
      } else if (choice === "session") {
        sessionLimits.set(session, { base, limit: increase });
      } else {
        if (choice === "skip") skippedLimits.set(session, { root: project.root, limit });
        return;
      }
      const backup = await save(newLimit);
      await notice(`Raised the Git backup limit to ${newLimit} MB.${backup === undefined ? "" : " A Git backup is available."}`);
    }
  } catch (error) {
    if (!signal.aborted) await notice(`Git backup could not be completed. ${errorMessage(error)}`);
  }
}

async function backupGitSilently(rt: AgentRuntime, session: AgentSession, host: AgentHost, signal: AbortSignal): Promise<void> {
  const config = rt.context.configForSession(session);
  if (config.gitBackups === false || config.gitBackupTimed !== true || session.subagentParentSessionId !== undefined) return;
  try {
    const project = await findGitBackupProject(session.workspace, config.dataDir);
    if (project === undefined) return;
    const linked = await project.liveLayout(true);
    const base = config.gitBackupMaxMb ?? DEFAULT_GIT_BACKUP_MAX_MB;
    const saved = await project.projectLimit(linked);
    const temporary = sessionLimits.get(session);
    const limit = Math.max(base, saved?.base === base ? saved.limit : 0, temporary?.base === base ? temporary.limit : 0);
    const retention = config.gitBackupRetention ?? DEFAULT_GIT_BACKUP_RETENTION;
    await project.withLock([linked], signal, async () => {
      const current = await project.liveLayout(true);
      if (current?.common !== linked?.common || current?.admin !== linked?.admin) return;
      const backup = await project.save(linked, signal, { limitBytes: limit * BYTES_PER_MB });
      if (backup !== undefined) {
        try {
          await project.prune(retention, backup);
        } catch (error) {
          if (!signal.aborted) host.debug?.(`Older Git backups could not be pruned: ${errorMessage(error)}`);
        }
      }
    });
  } catch (error) {
    if (!signal.aborted) host.debug?.(`Timed Git backup skipped: ${errorMessage(error)}`);
  }
}

export function startTimedGitBackup(
  rt: AgentRuntime,
  session: AgentSession,
  host: AgentHost,
  signal: AbortSignal,
  intervalMsOverride?: number,
): () => Promise<void> {
  const config = rt.context.configForSession(session);
  if (config.gitBackups === false || config.gitBackupTimed !== true || session.subagentParentSessionId !== undefined) {
    return async () => {};
  }
  const intervalMinutes = config.gitBackupIntervalMinutes ?? DEFAULT_GIT_BACKUP_INTERVAL_MINUTES;
  const intervalMs = Math.max(1, Math.min(intervalMsOverride ?? intervalMinutes * 60_000, MAX_TIMER_DELAY_MS));
  const timerController = new AbortController();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;

  const scheduleNext = () => {
    if (stopped || timerController.signal.aborted || session.deleted === true) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (stopped || timerController.signal.aborted || session.deleted === true) return;
      inFlight = backupGitSilently(rt, session, host, timerController.signal).finally(() => {
        inFlight = undefined;
        scheduleNext();
      });
    }, intervalMs);
    timer.unref?.();
  };

  const onAbort = () => {
    stopped = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    timerController.abort();
  };

  if (signal.aborted) {
    onAbort();
  } else {
    signal.addEventListener("abort", onAbort, { once: true });
    scheduleNext();
  }

  return async () => {
    signal.removeEventListener("abort", onAbort);
    onAbort();
    await inFlight;
  };
}

export function matchRestoreGitCommand(prompt: PromptContent): RegExpExecArray | null {
  if ((prompt.images?.length ?? 0) > 0 || prompt.parts?.some((part) => part.type !== "text")) return null;
  return /^\/restore-git(?:\s+([\s\S]*))?$/u.exec(userRequest(prompt.wrappedRequestText ?? prompt.text).trim());
}

function backupLabel(backup: GitBackup): string {
  return `${new Date(Number(backup.id.slice(0, 13))).toISOString()} · ${Number((backup.bytes / BYTES_PER_MB).toFixed(2))} MB${backup.beforeReplacement ? " · before replacement" : ""}`;
}

function recoveryLabel(recovery: RecoveryBackup, root: string): string {
  const { backup } = recovery;
  return `${backupLabel(backup)}${path.relative(root, backup.root) === "" ? "" : ` · ${backup.root}`}`;
}

function listBackups(backups: RecoveryBackup[], root: string): string {
  return `Git backups, newest first:\n${backups.map((recovery) => `- ${recovery.backup.id} (${recoveryLabel(recovery, root)})`).join("\n")}`;
}

async function pickBackup(backups: RecoveryBackup[], root: string, host: AgentHost, signal: AbortSignal): Promise<RecoveryBackup | undefined> {
  for (let offset = 0; offset < backups.length; offset += 10) {
    const page = backups.slice(offset, offset + 10);
    const answer = await ask(host, signal, "Which Git backup do you want to restore?", [
      ...page.map((recovery, index) => ({ const: recovery.backup.id, title: `${recoveryLabel(recovery, root)}${offset + index === 0 ? " (latest)" : ""}` })),
      ...(offset + page.length < backups.length ? [{ const: "more", title: "Older backups" }] : []),
      cancel,
    ]);
    if (answer !== "more") return page.find((recovery) => recovery.backup.id === answer);
  }
  return undefined;
}

export async function runGitBackupAction(
  rt: AgentRuntime,
  session: AgentSession,
  host: AgentHost,
  signal: AbortSignal,
  selector: string,
  toolCallId?: string,
): Promise<ToolResult> {
  const result = (output: string, isError = false): ToolResult => ({ output, isError });
  try {
    if (session.subagentParentSessionId !== undefined) return result("Git backup and restore are available in the parent session.", true);
    if (!["", "list", "latest"].includes(selector) && !GIT_BACKUP_ID.test(selector)) return result(usage, true);
    if (selector !== "list" && hasBackgroundWork(session)) return result(restoreBusy, true);
    const config = rt.context.configForSession(session);
    const project = await findGitBackupProject(session.workspace, config.dataDir);
    const backups = await project?.listRecovery();
    if (project === undefined || backups === undefined || backups.length === 0) {
      return result("No Git backups are available for this project.");
    }
    if (selector === "list") return result(listBackups(backups, project.root));
    if (!canAsk(host)) {
      return result(`Interactive questions are unavailable in this client. Git restore requires explicit confirmation.${selector === "" ? `\n${listBackups(backups, project.root)}` : ""}`, true);
    }
    const recovery = selector === ""
      ? await pickBackup(backups, project.root, host, signal)
      : selector === "latest" ? backups[0] : backups.find((entry) => entry.backup.id === selector);
    if (recovery === undefined) return selector === "" ? result(cancelled) : result("Git backup not found. Use /restore-git list to see available IDs.", true);
    const { backup } = recovery;
    const repositories = [project.entry, recovery.linked?.common, await project.commonDirectory()];
    const ensureNoBackgroundWork = async () => {
      if (hasBackgroundWork(session)) throw new Error(restoreBusy);
      for (const other of rt.activeSessions?.() ?? []) {
        if (other === session || (!hasBackgroundWork(other) && other.shellJobs.listForegroundIds().length === 0)) continue;
        if (other.workspace.roots.some((root) => repositories.some((git) => git !== undefined &&
            (pathIsWithinRoot(root, path.dirname(git)) || pathIsWithinRoot(git, root))))) {
          throw new Error(restoreBusy);
        }
        const otherProject = await findGitBackupProject(other.workspace, rt.context.configForSession(other).dataDir).catch(() => undefined);
        const otherCommon = await otherProject?.commonDirectory();
        if (otherCommon !== undefined && repositories.some((git) => git !== undefined && path.relative(git, otherCommon) === "")) {
          throw new Error(restoreBusy);
        }
      }
    };
    await ensureNoBackgroundWork();

    let scope: RestoreScope = "checkout";
    if (recovery.linked !== undefined) {
      const answer = await ask(host, signal, "Which Git metadata should this linked worktree restore?", [
        ...(recovery.adminSource !== undefined ? [{ const: "checkout", title: "Current worktree", description: "Restore this worktree's .git pointer and private Git metadata." }] : []),
        ...(recovery.sharedSource !== undefined ? [{ const: "shared", title: "Shared Git metadata", description: "Restore the Git directory used by all linked worktrees, including shared refs and other worktrees' metadata." }] : []),
        cancel,
      ], toolCallId);
      if (answer !== "checkout" && answer !== "shared") return result(cancelled);
      scope = answer;
    }
    const targets = await project.restoreTargets(recovery, scope);
    const current = await project.currentState(targets, signal);
    const details = `Restore Git backup from ${backupLabel(backup)} for ${project.root}?`;
    const reminder = targets.some((target) => target.affectsOtherWorktrees)
      ? " This can roll back shared refs and Git state for other worktrees." : "";
    const replace = { const: "replace", title: "Replace" };
    const preserve = { const: "backup", title: "Back up current .git, then replace" };
    const existing = current.existing.length > 0;
    const paths = existing
      ? ` The existing Git metadata at ${current.existing.join(", ")} will be replaced.`
      : ` The backup will be installed at ${targets.map(({ target }) => target).join(", ")}.`;
    const answer = await ask(host, signal, `${details}${reminder}${paths}`,
      existing ? [replace, preserve, cancel] : [{ const: "replace", title: "Restore" }, cancel], toolCallId);
    if (answer !== "replace" && answer !== "backup") return result(cancelled);

    const liveLayout = await project.liveLayout().catch(() => undefined);
    return await project.withLock([recovery.linked, liveLayout], signal, async () => {
      await ensureNoBackgroundWork();
      if ((await project.currentState(targets, signal)).state !== current.state) {
        return result("Git metadata changed after confirmation. Run the restore again to review the current state.", true);
      }
      const selected = (await project.listRecovery()).find((entry) => entry.backup.id === backup.id && entry.backup.digest === backup.digest &&
        entry.linked?.common === recovery.linked?.common && entry.linked?.admin === recovery.linked?.admin);
      if (selected === undefined) return result("The selected Git backup is no longer available.", true);
      const displaced: GitBackup[] = [];
      if (answer === "backup") {
        const own = await project.save(liveLayout, signal);
        if (own !== undefined) displaced.push(own);
        const external = recovery.linked;
        if (external !== undefined && external.common !== liveLayout?.common && current.existing.some((target) => target !== project.entry)) {
          const shared = await project.save(external, signal, { includeEntry: false });
          if (shared === undefined) return result("Could not save a backup of the current shared Git metadata. Restore stopped.", true);
          displaced.push(shared);
        }
        if (displaced.length === 0) return result("Could not save a backup of the current Git metadata. Restore stopped.", true);
      }
      const leftovers = await project.restore(selected.backup, targets, current, signal, ensureNoBackgroundWork);
      const warnings = leftovers.map((folder) => `The original Git metadata could not be removed from ${folder}.`);
      for (const item of displaced) {
        try {
          await project.prune(config.gitBackupRetention ?? DEFAULT_GIT_BACKUP_RETENTION, item);
        } catch (error) {
          warnings.push(`Older Git backups could not be pruned. ${errorMessage(error)}`);
        }
      }
      return result([
        `Restored ${scope === "shared" ? "shared Git metadata" : ".git"} from backup ${backup.id}.`,
        ...displaced.map((item) => `Saved the previous Git metadata as ${item.id}.`),
        ...warnings,
      ].join("\n"));
    });
  } catch (error) {
    throwIfAborted(signal);
    return result(errorMessage(error), true);
  }
}
