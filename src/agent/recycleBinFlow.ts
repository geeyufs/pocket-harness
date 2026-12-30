import * as fs from "node:fs/promises";
import * as path from "node:path";
import { throwIfAborted } from "../abort.js";
import { isNoConfigEnv, projectRoot, userConfigDir } from "../config.js";
import { BYTES_PER_MB } from "../config/types.js";
import { acquireBakeryLock } from "../fileLock.js";
import { deletionProtection } from "../recycleBin/deletion.js";
import { inBinScope, projectFor, RecycleBin, type BinContext } from "../recycleBin/store.js";
import type { AgentHost, PromptContent } from "../types.js";
import { userRequest } from "./helpers.js";
import type { AgentRuntime } from "./runtime.js";
import { type AgentSession, CancelledWithOutputError } from "./types.js";

const parents = new WeakMap<AgentSession, AgentSession>();
const overrides = new WeakMap<AgentSession, boolean>();
const rememberOversize = new WeakSet<AgentSession>();
const cancel = { const: "cancel", title: "Cancel" };

export function setRecycleBinParent(child: AgentSession, parent: AgentSession): void {
  parents.set(child, parent);
}

export function matchRecycleBinCommand(prompt: PromptContent): RegExpExecArray | null {
  return /^\/recycle-bin(?:\s+([\s\S]*))?$/u.exec(userRequest(prompt.wrappedRequestText ?? prompt.text).trim());
}

export function recycleBinFileSettings(rt: AgentRuntime, session: AgentSession) {
  let owner = session;
  while (parents.has(owner)) owner = parents.get(owner)!;
  const config = rt.context.configForSession(owner);
  return {
    owner,
    enabled: overrides.get(owner) ?? config.recycleBinEnabled ?? true,
    max: config.recycleBinMaxFileMb,
    maxTotal: rt.config.recycleBinMaxMb,
  };
}

export async function binContext(session: AgentSession): Promise<BinContext> {
  return { session: session.id, project: await projectFor(session.workspace.cwd), title: session.title };
}

async function ask(
  host: AgentHost,
  signal: AbortSignal,
  message: string,
  choices: ReadonlyArray<{ const: string; title: string }>,
  toolCallId?: string,
): Promise<string | undefined> {
  if (host.elicit === undefined || host.supportsFormElicitation === false) {
    throw new Error("Interactive questions are unavailable in this client.");
  }
  throwIfAborted(signal);
  const response = await host.elicit({
    mode: "form",
    message,
    requestedSchema: {
      type: "object",
      properties: { answer: { type: "string", title: message, oneOf: [...choices] } },
      required: ["answer"],
    },
  }, signal, toolCallId);
  throwIfAborted(signal);
  const answer = response.content?.answer;
  return response.action === "accept" && typeof answer === "string" && choices.some((choice) => choice.const === answer)
    ? answer : undefined;
}

export function protectionFor(rt: AgentRuntime, session: AgentSession, host: AgentHost, signal: AbortSignal, toolCallId: string) {
  const { owner, enabled, max, maxTotal } = recycleBinFileSettings(rt, session);
  if (!enabled) return undefined;
  let bin: RecycleBin | undefined;
  return {
    protect: (...args: Parameters<ReturnType<typeof deletionProtection>["protect"]>) => {
      try {
        bin ??= new RecycleBin(rt.config.dataDir);
      } catch {
        throw new Error("Private application storage is unavailable.");
      }
      return deletionProtection({
        bin,
        roots: [...session.workspace.roots, ...owner.workspace.roots],
        days: rt.config.recycleBinDays ?? 1,
        context: () => binContext(owner),
        maxBytes: max === undefined ? undefined : max * BYTES_PER_MB,
        maxTotalBytes: maxTotal === undefined ? undefined : maxTotal * BYTES_PER_MB,
        signal,
        oversize: async (entry) => {
          if (rememberOversize.has(owner)) return "delete";
          const shownPath = session.workspace.display(entry.path);
          let choice: string | undefined;
          try {
            choice = await ask(host, signal,
              `${shownPath} exceeds the Recycle Bin limit of ${max} MB. What should happen to this file?`, [
                { const: "keep", title: "Put in recycle bin anyway" },
                { const: "delete", title: "Delete permanently and ask again" },
                { const: "remember", title: "Delete permanently and remember (this session)" },
                { const: "cancel", title: "Do not delete" },
              ], toolCallId);
          } catch {
            throwIfAborted(signal);
            throw new CancelledWithOutputError("Error: Interactive questions are unavailable in this client. Nothing was deleted.");
          }
          if (choice === undefined) throw new CancelledWithOutputError("Deletion cancelled. Nothing was deleted.");
          if (choice === "cancel") {
            throw new Error(`The user explicitly said not to delete ${JSON.stringify(shownPath)}. Nothing was deleted. ` +
              "Skip this file if the task allows. Otherwise, stop and report that the file could not be deleted. Do not retry the deletion through another tool.");
          }
          if (choice === "keep") return "keep";
          if (choice === "remember") rememberOversize.add(owner);
          return "delete";
        },
        onCannotSave: async (issue) => {
          const sizeMb = Number((issue.bytes / BYTES_PER_MB).toFixed(2));
          const promptText = issue.kind === "exceeds_total_limit"
            ? `These items (${sizeMb} MB) exceed the Recycle Bin total size limit of ${maxTotal} MB. What should happen?`
            : issue.kind === "limit_full_locked"
              ? `Could not free enough space within the Recycle Bin total size limit of ${maxTotal} MB because older recycled items are currently locked. What should happen?`
              : "Not enough disk space to save these items to the Recycle Bin before deleting. What should happen?";
          let choice: string | undefined;
          try {
            choice = await ask(host, signal, promptText, [
              { const: "delete", title: "Delete permanently" },
              { const: "cancel", title: "Do not delete" },
            ], toolCallId);
          } catch {
            throwIfAborted(signal);
            throw new CancelledWithOutputError("Error: Interactive questions are unavailable in this client. Nothing was deleted.");
          }
          if (choice === undefined) throw new CancelledWithOutputError("Deletion cancelled. Nothing was deleted.");
          if (choice === "cancel") {
            throw new Error("The user explicitly said not to delete these items. Nothing was deleted. " +
              "Skip them if the task allows. Otherwise, stop and report that they could not be deleted. Do not retry the deletion through another tool.");
          }
          return "delete";
        },
      }).protect(...args);
    },
  };
}

async function saveEnabled(enabled: boolean, signal: AbortSignal): Promise<void> {
  const { ensureDirDurableSync, readJsonFile, writeFileAtomic } = await import("../configUi/validation.js");
  const project = path.join(projectRoot(), "config.json");
  const projectSettings = readJsonFile(project);
  if (projectSettings.issue) throw new Error(projectSettings.issue);
  const file = projectSettings.data.recycleBinEnabled !== undefined ? project : path.join(userConfigDir(), "config.json");
  ensureDirDurableSync(path.dirname(file));
  const release = await acquireBakeryLock(`${file}.lock`, { lockTimeoutMs: 2_000, lockStaleMs: 10_000 });
  try {
    throwIfAborted(signal);
    const current = readJsonFile(file);
    if (current.issue) throw new Error(current.issue);
    writeFileAtomic(file, JSON.stringify({ ...current.data, recycleBinEnabled: enabled }, null, 2) + "\n");
  } finally {
    release();
  }
}

export async function runRecycleBinCommand(
  rt: AgentRuntime, session: AgentSession, host: AgentHost, signal: AbortSignal, argument: string,
): Promise<string> {
  if (session.subagentParentSessionId !== undefined) return "This local command is available in the parent session.";
  const arg = argument.trim().toLowerCase();
  if (["", "--no-open", "no-open", "close", "stop"].includes(arg)) {
    return rt.sessions.handleConfigCommand(arg, signal, session);
  }
  if (arg === "status") {
    const override = overrides.get(session);
    const { enabled, max, maxTotal } = recycleBinFileSettings(rt, session);
    return `Recycle Bin is ${enabled ? "enabled" : "disabled"}${override === undefined ? "" : " for this session"}. Keeps items for ${rt.config.recycleBinDays ?? 1} day(s). Maximum size per file is ${max === undefined ? "unlimited" : `${max} MB`}. Maximum total size is ${maxTotal === undefined ? "unlimited" : `${maxTotal} MB`}.`;
  }
  if (arg === "on" || arg === "off") {
    const enabled = arg === "on";
    const choice = await ask(host, signal, `${enabled ? "Enable" : "Disable"} the Recycle Bin for which scope?`, [
      { const: "session", title: "This session only" },
      { const: "general", title: "General settings" },
      cancel,
    ]);
    if (choice === "session") overrides.set(session, enabled);
    else if (choice === "general") {
      await saveEnabled(enabled, signal);
      overrides.delete(session);
      const overriddenByEnv = Boolean(process.env.POCKET_HARNESS_RECYCLE_BIN_ENABLED?.trim());
      if (overriddenByEnv) {
        return "Saved the general setting. POCKET_HARNESS_RECYCLE_BIN_ENABLED overrides it in this run.";
      }
      rt.config.recycleBinEnabled = enabled;
      rt.context.configForSession(session).recycleBinEnabled = enabled;
      if (isNoConfigEnv()) {
        return `Recycle Bin ${enabled ? "enabled" : "disabled"} for this session and new sessions in this run. Saved for runs that use settings files.`;
      }
    } else return "Recycle Bin setting unchanged.";
    return `Recycle Bin ${enabled ? "enabled" : "disabled"}${choice === "session" ? " for this session" : " in general settings"}.`;
  }
  if (arg === "empty") {
    const context = await binContext(session);
    const scope = await ask(host, signal, "Permanently empty the Recycle Bin for which scope?", [
      { const: "session", title: "Current session only" },
      { const: "project", title: `Current project (${context.project})` },
      { const: "all", title: "Entire recycle bin" },
      cancel,
    ]);
    if (scope !== "session" && scope !== "project" && scope !== "all") return "Empty Recycle Bin cancelled.";
    const bin = new RecycleBin(rt.config.dataDir);
    const { count, damagedCount } = await bin.locked(async () => {
      throwIfAborted(signal);
      const { batches, damaged } = await bin.scan();
      if (scope === "all") {
        await bin.removePendingStaging();
      }
      let count = 0;
      for (const batch of batches) {
        if (!inBinScope(batch, scope, context)) continue;
        throwIfAborted(signal);
        await bin.removeBatch(batch.directory);
        count += batch.items.length;
      }
      if (scope === "all") {
        for (const directory of damaged) {
          throwIfAborted(signal);
          await bin.removeBatch(directory);
        }
      }
      return { count, damagedCount: damaged.length };
    });
    const damagedNotice = damagedCount === 0 ? "" : scope === "all"
      ? ` Permanently removed ${damagedCount} damaged batch(es).`
      : ` Kept ${damagedCount} damaged batch(es) whose scope could not be verified.`;
    return `Permanently removed ${count} item(s) from the Recycle Bin.${damagedNotice}`;
  }
  return "Usage: /recycle-bin [--no-open|close|empty|on|off|status]";
}
