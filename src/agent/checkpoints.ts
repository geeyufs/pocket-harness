import * as path from "node:path";
import { discoverSkills, filterSkillDiscoveryMessages, loadSkillsByPaths, mergeDiscoveredSkills, remoteSkillToCatalogSkillInfo, skillPathKey } from "../extensibility.js";
import { isDirectoryWithinWorkspace, renderInstructionUpdate, type InstructionFile } from "../instructions.js";
import type { StoredCursor } from "../sessionStore.js";
import type { AgentHost, WireMessage } from "../types.js";
import { errorMessage, isPlainRecord, newId } from "./helpers.js";
import { type AgentSession, HarnessError, MAX_CHECKPOINTS, type SessionCheckpoint } from "./types.js";
import type { AgentRuntime } from "./runtime.js";

export class CheckpointManager {
  constructor(private readonly rt: AgentRuntime) {}

  makeCheckpoint(session: AgentSession): SessionCheckpoint {
    return {
      messages: [...session.messages],
      archivedMessages: [...session.archivedMessages],
      transcript: [...session.transcript],
      ...(session.historySummary === undefined ? {} : { historySummary: session.historySummary }),
      ...(session.lastCompaction === undefined ? {} : { lastCompaction: { ...session.lastCompaction } }),
      ...(session.contextUsedTokens === undefined
        ? {}
        : { contextUsedTokens: session.contextUsedTokens }),
      ...(session.providerPromptTokens === undefined
        ? {}
        : { providerPromptTokens: session.providerPromptTokens }),
      ...(session.providerPromptMessageCount === undefined
        ? {}
        : { providerPromptMessageCount: session.providerPromptMessageCount }),
      ...(session.providerPromptToolsFingerprint === undefined
        ? {}
        : { providerPromptToolsFingerprint: session.providerPromptToolsFingerprint }),
      ...(session.providerPromptToolsUnverified === true
        ? { providerPromptToolsUnverified: true }
        : {}),
      ...(session.tokenEstimateRatio === undefined
        ? {}
        : { tokenEstimateRatio: session.tokenEstimateRatio }),
      ...(session.learnedRequestByteLimit === undefined
        ? {}
        : { learnedRequestByteLimit: session.learnedRequestByteLimit }),
      ...(session.title === undefined ? {} : { title: session.title }),
      todos: (session.todos ?? []).map((todo) => ({ ...todo })),
      loadedSkills: (session.loadedSkills ?? []).map((skill) => ({ ...skill })),
      ...(session.discoveredSkills === undefined
        ? {}
        : { discoveredSkillPaths: session.discoveredSkills.map((skill) => skill.path) }),
      ...(session.openingAmbientInstructions === undefined
        ? {}
        : { openingAmbientInstructions: session.openingAmbientInstructions.map((file) => ({ ...file })) }),
      ...(session.ambientInstructions === undefined
        ? {}
        : { ambientInstructions: session.ambientInstructions.map((file) => ({ ...file })) }),
      ...(session.loadedNestedInstructions === undefined
        ? {}
        : {
            loadedNestedInstructions: [...session.loadedNestedInstructions.entries()].map(
              ([key, entry]) =>
                [
                  key,
                  { directory: entry.directory, file: entry.file === undefined ? undefined : { ...entry.file } },
                ] as [string, { directory: string; file: InstructionFile | undefined }],
            ),
          }),
    };
  }

  restoreCheckpoint(session: AgentSession, checkpoint: SessionCheckpoint): void {
    session.messages = [...checkpoint.messages];
    session.archivedMessages = [...checkpoint.archivedMessages];
    session.transcript = [...checkpoint.transcript];
    session.historySummary = checkpoint.historySummary;
    session.lastCompaction =
      checkpoint.lastCompaction === undefined ? undefined : { ...checkpoint.lastCompaction };
    session.contextUsedTokens = checkpoint.contextUsedTokens;
    session.providerPromptTokens = checkpoint.providerPromptTokens;
    session.providerPromptMessageCount = checkpoint.providerPromptMessageCount;
    session.providerPromptToolsFingerprint =
      typeof checkpoint.providerPromptToolsFingerprint === "string" &&
      /^[a-f0-9]{64}$/u.test(checkpoint.providerPromptToolsFingerprint)
        ? checkpoint.providerPromptToolsFingerprint
        : undefined;
    session.providerPromptToolsUnverified =
      checkpoint.providerPromptToolsUnverified === true ||
      (session.providerPromptTokens !== undefined &&
        session.providerPromptToolsFingerprint === undefined)
        ? true
        : undefined;
    session.tokenEstimateRatio = checkpoint.tokenEstimateRatio;
    session.learnedRequestByteLimit = checkpoint.learnedRequestByteLimit;
    if (session.titleManuallySet !== true) session.title = checkpoint.title;
    session.todos = (checkpoint.todos ?? []).map((todo) => ({ ...todo }));
    session.loadedSkills = (checkpoint.loadedSkills ?? []).map((skill) => ({ ...skill }));
    // Always rebuild discoveredSkills for the active workspace so pre-upgrade cursors
    // drop post-cursor discoveries and cross-workspace cursor forks never retain foreign skills.
    if (session.workspace !== undefined) {
      const sessionCfg = this.rt.context.configForSession(session);
      const skillOpts = {
        ...(sessionCfg.skills === undefined ? {} : { configuredSkills: sessionCfg.skills }),
        dataDir: sessionCfg.dataDir,
        ...(session.remoteSkillCatalogs === undefined
          ? {}
          : {
              remoteSkills: session.remoteSkillCatalogs.map(remoteSkillToCatalogSkillInfo),
              remoteSkillCatalogs: session.remoteSkillCatalogs,
            }),
        ...(session.remoteSkillCatalogStatus === undefined
          ? {}
          : { remoteSkillCatalogStatus: session.remoteSkillCatalogStatus }),
      };
      const startupSet = new Set((session.startupSkillPaths ?? []).map(skillPathKey));
      const startupSkills =
        startupSet.size > 0
          ? (session.discoveredSkills ?? []).filter((skill) => startupSet.has(skillPathKey(skill.path)))
          : discoverSkills(session.workspace.roots, undefined, skillOpts);
      const candidatePaths = new Set<string>();
      for (const p of checkpoint.discoveredSkillPaths ?? []) {
        if (typeof p === "string") candidatePaths.add(p);
      }
      for (const skill of checkpoint.discoveredSkills ?? []) {
        if (typeof skill?.path === "string") candidatePaths.add(skill.path);
      }
      for (const message of session.messages) {
        if (Array.isArray(message?.discoveredSkillPaths)) {
          for (const p of message.discoveredSkillPaths) {
            if (typeof p === "string") candidatePaths.add(p);
          }
        }
      }
      for (const loaded of session.loadedSkills ?? []) {
        if (typeof loaded?.path === "string") candidatePaths.add(loaded.path);
      }
      const validByPath = loadSkillsByPaths(
        session.workspace.roots,
        [...candidatePaths],
        undefined,
        undefined,
        { metadataOnly: true, ...skillOpts },
      );
      const mergedRestoredSkills = mergeDiscoveredSkills(startupSkills, [...validByPath.values()]);
      session.messages = filterSkillDiscoveryMessages(
        session.messages,
        validByPath,
        session.workspace.cwd,
        mergedRestoredSkills,
      ).messages;
      session.discoveredSkills = mergedRestoredSkills;
      session.workspace.setReadableSkillDirs(
        (session.loadedSkills ?? [])
          .filter((loaded) => validByPath.has(loaded.path))
          .map((loaded) => path.dirname(loaded.path)),
      );
    }
    // Always preserve the session's active workspace systemPrompt and settings (such as efficientMode
    // and destination workspace rules on cursor-based forks). Align ambientInstructions to what the
    // model actually sees after restoring checkpoint.messages.
    const openingChanged =
      checkpoint.openingAmbientInstructions !== undefined &&
      renderInstructionUpdate(
        session.openingAmbientInstructions ?? [],
        checkpoint.openingAmbientInstructions,
      ) !== undefined;
    if (openingChanged) {
      session.messages = session.messages.filter((message) => message?.instructionUpdate !== true);
      session.ambientInstructions = (session.openingAmbientInstructions ?? []).map((file) => ({ ...file }));
      session.instructionPaths = session.ambientInstructions.map((file) => file.path);
    } else if (checkpoint.ambientInstructions !== undefined) {
      session.ambientInstructions = checkpoint.ambientInstructions.map((file) => ({ ...file }));
      session.instructionPaths = session.ambientInstructions.map((file) => file.path);
    }
    if (checkpoint.loadedNestedInstructions !== undefined) {
      session.loadedNestedInstructions = new Map(
        checkpoint.loadedNestedInstructions
          .filter(([, entry]) => isDirectoryWithinWorkspace(entry.directory, session.workspace))
          .map(([key, entry]) => [
            key,
            { directory: entry.directory, file: entry.file === undefined ? undefined : { ...entry.file } },
          ]),
      );
    }
    session.providerResponseState = undefined;
    session.gitPreviews?.clear();
    this.rt.compaction.resetPrecompute(session, true);
    this.rt.context.repairSessionHistory(session);
  }

  pushUndoCheckpoint(session: AgentSession): void {
    const stack = session.undoStack ?? (session.undoStack = []);
    stack.push(this.makeCheckpoint(session));
    if (stack.length > MAX_CHECKPOINTS) stack.shift();
    session.redoStack = [];
  }

  async publishEndCursor(session: AgentSession, host: AgentHost): Promise<void> {
    if (session.deleted === true || host.cursorCreated === undefined) return;
    let anchorId: string | undefined;
    let userId: string | undefined;
    for (let index = session.transcript.length - 1; index >= 0; index--) {
      const entry = session.transcript[index]!;
      if (entry.role === "user") { userId = entry.id; break; }
      if (anchorId === undefined) {
        if (entry.role === "assistant" && entry.text.length > 0) anchorId = entry.id;
        else if (entry.event !== undefined && ["message_delta", "tool_call", "tool_call_update", "thought_delta", "compaction_started", "compaction_completed", "compaction_failed", "subagent_update", "subagent_event", "subagent_message"].includes(entry.event.type)) return;
      }
    }
    if (anchorId === undefined || userId === undefined) return;
    const cursor: StoredCursor = { id: newId("cur"), messageId: userId, endAnchorMessageId: anchorId };
    await this.rt.store.saveCursorAsync(session.id, cursor.id, this.makeCheckpoint(session));
    const cursors = session.cursors ?? (session.cursors = []);
    cursors.push(cursor);
    const invalidated = cursors.length > MAX_CHECKPOINTS ? cursors.splice(0, cursors.length - MAX_CHECKPOINTS) : [];
    await this.rt.core.persistSessionAsync(session, host);
    for (const old of invalidated) {
      try { await this.rt.store.deleteCursorAsync(session.id, old.id); }
      catch (error) { host.debug?.(`Could not remove expired cursor ${old.id}: ${errorMessage(error)}`); }
    }
    await host.cursorCreated(cursor, invalidated.map((old) => old.id));
  }

  async cursorCheckpoint(session: AgentSession, cursorId: string): Promise<SessionCheckpoint> {
    const cursor = session.cursors?.find((entry) => entry.id === cursorId);
    if (cursor === undefined || !session.transcript.some((entry) => entry.role === "user" && entry.id === cursor.messageId) ||
        (cursor.endAnchorMessageId !== undefined && !session.transcript.some((entry) => entry.role === "assistant" && entry.id === cursor.endAnchorMessageId))) {
      throw new HarnessError("Unknown or invalid session cursor.");
    }
    let checkpoint: unknown;
    try { checkpoint = await this.rt.store.loadCursorAsync(session.id, cursorId); }
    catch { throw new HarnessError("Session cursor checkpoint is unavailable."); }
    if (!isPlainRecord(checkpoint) || !Array.isArray(checkpoint.messages) ||
        !Array.isArray(checkpoint.archivedMessages) || !Array.isArray(checkpoint.transcript)) {
      throw new HarnessError("Session cursor checkpoint is invalid.");
    }
    return checkpoint as unknown as SessionCheckpoint;
  }

  applyCursorCheckpoint(session: AgentSession, checkpoint: SessionCheckpoint, preservePlan = false): void {
    const title = session.title;
    const todos = session.todos;
    this.restoreCheckpoint(session, checkpoint);
    session.title = title;
    if (preservePlan) session.todos = todos;
    session.undoStack = [];
    session.redoStack = [];
  }

  async rewindToCursor(
    session: AgentSession,
    cursorId: string,
    options?: { allowEndCursor?: boolean },
  ): Promise<void> {
    const targetCursor = session.cursors?.find((cursor) => cursor.id === cursorId);
    if (options?.allowEndCursor !== true && targetCursor?.endAnchorMessageId !== undefined) {
      throw new HarnessError("This cursor does not support rewind.");
    }
    const checkpoint = await this.cursorCheckpoint(session, cursorId);
    const oldCheckpoint = this.makeCheckpoint(session);
    const oldCursors = session.cursors ?? [];
    const oldProviderResponseState = session.providerResponseState;
    const oldUndoStack = session.undoStack;
    const oldRedoStack = session.redoStack;
    const index = oldCursors.findIndex((cursor) => cursor.id === cursorId);
    this.applyCursorCheckpoint(session, checkpoint, true);
    session.cursors = oldCursors.slice(0, index);
    try { await this.rt.core.persistSessionAsync(session); }
    catch (error) {
      this.restoreCheckpoint(session, oldCheckpoint);
      session.cursors = oldCursors;
      session.providerResponseState = oldProviderResponseState;
      session.undoStack = oldUndoStack;
      session.redoStack = oldRedoStack;
      throw error;
    }
    for (const removed of oldCursors.slice(index)) {
      try { await this.rt.store.deleteCursorAsync(session.id, removed.id); } catch { /* The persisted cursor list is authoritative. */ }
    }
    session.undoneSubagentIds = undefined;
    await this.pruneUnreferencedSubagents(session);
    try {
      await this.rt.store.pruneTempImagesAsync(session.id, {
        onlyReferencedBy: {
          checkpoint: oldCheckpoint,
          undoStack: oldUndoStack,
          redoStack: oldRedoStack,
        },
      });
    } catch { /* The persisted rewind has already completed. */ }
  }

  async referencedSubagentIds(session: AgentSession): Promise<Set<string>> {
    const retainedChildren = new Set<string>();
    for (const entry of session.transcript) {
      const event = entry.event;
      if (event?.type === "subagent_update" || event?.type === "subagent_message" || event?.type === "subagent_event") {
        retainedChildren.add(event.sessionId);
      } else if (event?.type === "tool_call_update" && isPlainRecord(event.rawOutput)) {
        if (typeof event.rawOutput.session_id === "string") retainedChildren.add(event.rawOutput.session_id);
        if (typeof event.rawOutput.subagent_id === "string") retainedChildren.add(event.rawOutput.subagent_id);
      }
    }
    const candidateIds = new Set<string>(session.subagents?.keys() ?? []);
    try {
      for (const child of await this.rt.store.listSubagentSessionsAsync(session.id)) {
        candidateIds.add(child.id);
      }
    } catch {
      // Fall back to in-memory candidates if store listing fails.
    }
    const remaining = [...candidateIds].filter((id) => !retainedChildren.has(id));
    if (remaining.length > 0) {
      const scanMessages = (messages: readonly WireMessage[]) => {
        for (const message of messages) {
          if (message.role !== "tool" || typeof message.content !== "string") continue;
          for (const id of remaining) {
            if (
              !retainedChildren.has(id) &&
              (message.content.includes(`Subagent ${id} finished:`) ||
                message.content.includes(`background subagent ${id}`) ||
                message.content.includes(`subagent ${id}`) ||
                message.content.includes(`subagent_id: ${id}`))
            ) {
              retainedChildren.add(id);
            }
          }
        }
      };
      scanMessages(session.messages);
      scanMessages(session.archivedMessages);
    }
    return retainedChildren;
  }

  async pruneUnreferencedSubagents(session: AgentSession): Promise<void> {
    const retainedChildren = await this.referencedSubagentIds(session);
    try {
      await this.rt.store.deleteSubagentSessionsAsync(session.id, retainedChildren);
      if (session.subagents !== undefined) {
        for (const id of [...session.subagents.keys()]) {
          if (!retainedChildren.has(id)) session.subagents.delete(id);
        }
      }
      if (session.storedSubagentSummaries !== undefined) {
        for (const id of [...session.storedSubagentSummaries.keys()]) {
          if (!retainedChildren.has(id)) session.storedSubagentSummaries.delete(id);
        }
      }
    } catch { /* The persisted rewind/undo has already completed; parent deletion can retry cleanup. */ }
  }

  pruneCursors(session: AgentSession): StoredCursor[] {
    const messageIds = new Set(session.transcript.filter((entry) => entry.role === "user").map((entry) => entry.id));
    const assistantIds = new Set(session.transcript.filter((entry) => entry.role === "assistant").map((entry) => entry.id));
    const isValid = (cursor: StoredCursor): boolean => messageIds.has(cursor.messageId) &&
      (cursor.endAnchorMessageId === undefined || assistantIds.has(cursor.endAnchorMessageId));
    const removed = (session.cursors ?? []).filter((cursor) => !isValid(cursor));
    session.cursors = (session.cursors ?? []).filter(isValid);
    return removed;
  }

  async deleteUndoneSubagents(session: AgentSession): Promise<void> {
    const ids = session.undoneSubagentIds;
    if (ids === undefined || ids.size === 0) return;
    session.undoneSubagentIds = undefined;
    for (const id of ids) {
      session.subagents?.delete(id);
      session.storedSubagentSummaries?.delete(id);
      try {
        const summary = await this.rt.store.getSummaryAsync(id);
        if (summary.subagentParentSessionId === session.id) {
          await this.rt.store.deleteAsync(id);
        }
      } catch {
        // Ignore if already deleted.
      }
    }
  }

  async setSubagentUndoneFlag(session: AgentSession, subagentId: string, undone: boolean): Promise<void> {
    const entry = session.subagents?.get(subagentId);
    if (entry !== undefined) {
      await this.rt.subagentState.persistSubagentState(session, entry, undone, { requireExisting: undone });
      return;
    }
    try {
      await this.rt.store.updateAsync(subagentId, (stored) => {
        if (stored.subagentParentSessionId !== session.id) return false;
        const base = stored.subagentState ?? {
          status: "completed" as const,
          turns: Math.max(1, stored.transcript.filter((item) => item.role === "user").length),
          startedAt: stored.createdAt,
          finishedAt: stored.updatedAt,
          stopReason: "end_turn",
        };
        stored.subagentState = undone
          ? { ...base, undone: true }
          : (() => {
              const { undone: _removed, ...rest } = base;
              return rest;
            })();
        return true;
      });
    } catch {
      // Best-effort metadata update.
    }
  }

  async undoSession(session: AgentSession, options?: { persist?: boolean }): Promise<string> {
    if (session.shellJobs.hasRunningJobs() || (session.activeSubagents?.size ?? 0) > 0) {
      return "Cannot undo while background jobs or subagents are running.";
    }
    const undoStack = session.undoStack ?? [];
    if (undoStack.length === 0) return "Nothing to undo.";
    const beforeIds = await this.referencedSubagentIds(session);
    const redoStack = session.redoStack ?? (session.redoStack = []);
    redoStack.push(this.makeCheckpoint(session));
    const checkpoint = undoStack.pop()!;
    this.restoreCheckpoint(session, checkpoint);
    const afterIds = await this.referencedSubagentIds(session);
    for (const id of beforeIds) {
      if (!afterIds.has(id)) {
        (session.undoneSubagentIds ??= new Set()).add(id);
        await this.setSubagentUndoneFlag(session, id, true);
      }
    }
    const removed = this.pruneCursors(session);
    if (options?.persist !== false) {
      await this.rt.core.persistSessionAsync(session);
      for (const cursor of removed) {
        try { await this.rt.store.deleteCursorAsync(session.id, cursor.id); } catch { /* The persisted cursor list is authoritative. */ }
      }
    }
    return "Undid the previous turn.";
  }

  async redoSession(session: AgentSession, options?: { persist?: boolean }): Promise<string> {
    if (session.shellJobs.hasRunningJobs() || (session.activeSubagents?.size ?? 0) > 0) {
      return "Cannot redo while background jobs or subagents are running.";
    }
    const redoStack = session.redoStack ?? [];
    if (redoStack.length === 0) return "Nothing to redo.";
    const undoStack = session.undoStack ?? (session.undoStack = []);
    undoStack.push(this.makeCheckpoint(session));
    const checkpoint = redoStack.pop()!;
    this.restoreCheckpoint(session, checkpoint);
    if (session.undoneSubagentIds !== undefined && session.undoneSubagentIds.size > 0) {
      const restoredIds = await this.referencedSubagentIds(session);
      if (Boolean(session.deleted) || Boolean(session.backgroundWorkCancelled)) {
        const previous = undoStack.pop();
        if (previous !== undefined) this.restoreCheckpoint(session, previous);
        redoStack.push(checkpoint);
        return "Cannot redo after the session was closed.";
      }
      for (const id of restoredIds) {
        if (session.undoneSubagentIds?.has(id)) {
          await this.setSubagentUndoneFlag(session, id, false);
          if (Boolean(session.deleted) || Boolean(session.backgroundWorkCancelled)) {
            await this.setSubagentUndoneFlag(session, id, true);
            break;
          }
          session.undoneSubagentIds?.delete(id);
        }
      }
      if (session.undoneSubagentIds?.size === 0) session.undoneSubagentIds = undefined;
    }
    if (Boolean(session.deleted) || Boolean(session.backgroundWorkCancelled)) {
      const previous = undoStack.pop();
      if (previous !== undefined) this.restoreCheckpoint(session, previous);
      redoStack.push(checkpoint);
      return "Cannot redo after the session was closed.";
    }
    const removed = this.pruneCursors(session);
    if (options?.persist !== false) {
      await this.rt.core.persistSessionAsync(session);
      for (const cursor of removed) {
        try { await this.rt.store.deleteCursorAsync(session.id, cursor.id); } catch { /* The persisted cursor list is authoritative. */ }
      }
    }
    return "Redid the undone turn.";
  }
}
