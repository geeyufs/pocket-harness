import { configIssues, type HarnessConfig } from "../config.js";
import { discoverCommands, expandCustomCommand } from "../extensibility.js";
import { sentRequestModel } from "../llm.js";
import { modelSupportsImages } from "../providerProfile.js";
import type { StoredCursor } from "../sessionStore.js";
import { TurnFileRecorder } from "../turnFiles.js";
import type { AgentHost, PromptContent, StopReason, WireContentPart } from "../types.js";
import { newId, titleFromPrompt, transcriptEntry, userRequest } from "./helpers.js";
import type { AgentRuntime } from "./runtime.js";
import { type AgentSession, CancelledWithOutputError, errorMessage, HarnessError, type HookOutcome, MAX_CHECKPOINTS } from "./types.js";

export type PreparedPromptTurn =
  | { kind: "stop"; stopReason: StopReason }
  | {
      kind: "ready";
      sessionCfg: HarnessConfig;
      turnFiles: TurnFileRecorder;
      promptCancelled: () => boolean;
    };

export async function preparePromptTurn(
  rt: AgentRuntime,
  session: AgentSession,
  prompt: PromptContent,
  host: AgentHost,
  signal: AbortSignal,
): Promise<PreparedPromptTurn> {
  const originalUserText = prompt.text;
  let userText = originalUserText;
  const promptImages = prompt.images ?? [];
  const hasAttachments = promptImages.length > 0 || (prompt.parts ?? []).some((part) => part.type !== "text");
  const promptCancelled = () => signal.aborted || session.deleted === true;
  if (promptCancelled()) {
    return { kind: "stop", stopReason: "cancelled" };
  }
  if (!hasAttachments) {
    const configMatch = /^\/config(?:\s+([\s\S]*))?$/u.exec(userRequest(prompt.wrappedRequestText ?? userText).trim());
    if (configMatch !== null) {
      const notice = await rt.sessions.handleConfigCommand(configMatch[1], signal);
      if (promptCancelled()) return { kind: "stop", stopReason: "cancelled" };
      await host.emit({ type: "message_delta", messageId: newId("msg"), text: notice });
      return { kind: "stop", stopReason: "end_turn" };
    }
  }
  const sessionCfg = rt.context.configForSession(session);
  const issues = configIssues(sessionCfg, []);
  if (issues.length > 0) {
    throw new HarnessError(
      `Pocket Harness is not configured. ${issues.join(" ")} Enter /config in chat, save your settings, then start a new thread. You can also run "pocket-harness config" separately and restart the harness.`,
    );
  }
  if (userText.trim().length === 0 && !hasAttachments) {
    throw new HarnessError("Prompt is empty.");
  }
  const activeRequestConfig = rt.context.sessionConfig(session);
  const activeModel = sentRequestModel(activeRequestConfig);
  const textOnly = modelSupportsImages(activeRequestConfig, activeModel) === false;
  if (textOnly && (promptImages.length > 0 || prompt.parts?.some((part) => part.type === "image"))) {
    throw new HarnessError(`Model "${activeModel}" does not support image input. Remove the image or choose a model that supports images.`);
  }
  rt.context.repairSessionHistory(session);
  await rt.store.assertAttachmentCapacityAsync(session.id, session, [
    ...(prompt.parts ?? []),
    ...promptImages.map((image) => ({ type: "image" as const, ...image })),
  ]);
  if (!hasAttachments) {
    const commandText = userText.trim();
    if (commandText === "/undo") {
      const previousCursors = (session.cursors ?? []).map((cursor) => cursor.id);
      const notice = await rt.checkpoints.undoSession(session, { persist: false });
      const removedCursors = previousCursors.filter((id) => !session.cursors?.some((cursor) => cursor.id === id));
      await host.cursorsInvalidated?.(removedCursors);
      await host.emit({ type: "message_delta", messageId: newId("msg"), text: notice });
      await rt.core.persistSessionAsync(session, host);
      for (const cursorId of removedCursors) {
        try { await rt.store.deleteCursorAsync(session.id, cursorId); } catch { /* The persisted cursor list is authoritative. */ }
      }
      return { kind: "stop", stopReason: "end_turn" };
    }
    if (commandText === "/redo") {
      const previousCursors = (session.cursors ?? []).map((cursor) => cursor.id);
      const notice = await rt.checkpoints.redoSession(session, { persist: false });
      const removedCursors = previousCursors.filter((id) => !session.cursors?.some((cursor) => cursor.id === id));
      await host.cursorsInvalidated?.(removedCursors);
      await host.emit({ type: "message_delta", messageId: newId("msg"), text: notice });
      await rt.core.persistSessionAsync(session, host);
      for (const cursorId of removedCursors) {
        try { await rt.store.deleteCursorAsync(session.id, cursorId); } catch { /* The persisted cursor list is authoritative. */ }
      }
      return { kind: "stop", stopReason: "end_turn" };
    }
    const branchMatch = /^\/branch(?:\s+([\s\S]*))?$/u.exec(commandText);
    if (branchMatch !== null) {
      const branch = await rt.sessions.branchSessionAsync(session, branchMatch[1]?.trim());
      const notice = `Created branch session ${branch.id}${branch.title === undefined ? "" : ` (${branch.title})`}.`;
      await host.emit({ type: "message_delta", messageId: newId("msg"), text: notice });
      await rt.core.persistSessionAsync(session, host);
      return { kind: "stop", stopReason: "end_turn" };
    }
    const efficientModeMatch = /^\/efficient-mode(?:\s+([\s\S]*))?$/u.exec(commandText);
    if (efficientModeMatch !== null) {
      const outcome = rt.sessions.handleEfficientModeCommand(session, efficientModeMatch[1]);
      await host.emit({ type: "message_delta", messageId: newId("msg"), text: outcome.notice });
      await rt.core.persistSessionAsync(session, host);
      return { kind: "stop", stopReason: "end_turn" };
    }
    const operatorModeMatch = /^\/operator-mode(?:\s+([\s\S]*))?$/u.exec(
      userRequest(prompt.wrappedRequestText ?? userText).trim(),
    );
    if (operatorModeMatch !== null) {
      const outcome = rt.sessions.handleOperatorModeCommand(session, operatorModeMatch[1]);
      await host.emit({ type: "message_delta", messageId: newId("msg"), text: outcome.notice });
      await rt.core.persistSessionAsync(session, host);
      return { kind: "stop", stopReason: "end_turn" };
    }
  }
  const compactCommand =
    !hasAttachments
      ? /^\/compact(?:\s+([\s\S]*))?$/u.exec(userText.trim())
      : null;
  if (compactCommand !== null) {
    await rt.subagentState.loadStoredSubagents(session);
    if (promptCancelled()) return { kind: "stop", stopReason: "cancelled" };
    return { kind: "stop", stopReason: await rt.compaction.handleManualCompact(
      session,
      host,
      signal,
      rt.context.sessionConfig(session),
      rt.context.sessionTools(session),
      compactCommand[1]?.trim(),
    ) };
  }

  await rt.subagentState.loadStoredSubagents(session);
  if (promptCancelled()) return { kind: "stop", stopReason: "cancelled" };

  try {
    if (!session.planMode) await rt.extensions.ensureExtensionsLoaded(session, host, signal);
  } catch (error) {
    if (promptCancelled() || error instanceof CancelledWithOutputError) return { kind: "stop", stopReason: "cancelled" };
    throw error;
  }
  if (promptCancelled()) return { kind: "stop", stopReason: "cancelled" };
  // A command can replace one text block without changing which attachment
  // the surrounding text refers to. Do not flatten multipart prompts.
  const textPartCount = prompt.parts?.filter((part) => part.type === "text").length ?? 0;
  const customCommandMatch = textPartCount > 1
    ? null
    : /^\/([A-Za-z0-9_-]+)(?:\s+([\s\S]*))?$/u.exec(userText.trim());
  if (customCommandMatch !== null) {
    const commandName = customCommandMatch[1]!.toLowerCase();
    const command = discoverCommands(session.workspace.roots).find(
      (entry) => entry.name === commandName,
    );
    if (command !== undefined) {
      userText = expandCustomCommand(command, customCommandMatch[2] ?? "");
    }
  }
  const textBeforeHooks = userText;

  let promptHook: HookOutcome;
  try {
    promptHook = await rt.extensions.runHooks(
      session,
      "userPromptSubmit",
      { prompt: userText },
      signal,
    );
  } catch (error) {
    if (promptCancelled()) return { kind: "stop", stopReason: "cancelled" };
    throw error;
  }
  if (promptCancelled()) return { kind: "stop", stopReason: "cancelled" };
  if (promptHook.denied) {
    const notice = `Prompt blocked by hook: ${promptHook.reason ?? "no reason given"}`;
    await host.emit({ type: "message_delta", messageId: newId("msg"), text: notice });
    await rt.core.persistSessionAsync(session, host);
    return { kind: "stop", stopReason: "end_turn" };
  }
  if (promptHook.output.length > 0) {
    userText = `${userText}\n\nAdditional context from hooks:\n${promptHook.output}`;
  }

  const checkpoint = host.cursorCreated === undefined ? undefined : rt.checkpoints.makeCheckpoint(session);
  // A cursor anchored after an assistant message must not skip over later
  // tool calls or other visible timeline entities in the same turn.
  let liveAnchorMessageId: string | undefined;
  if (checkpoint !== undefined) {
    for (let index = session.transcript.length - 1; index >= 0; index--) {
      const entry = session.transcript[index]!;
      if (entry.role === "assistant" && entry.text.length > 0) { liveAnchorMessageId = entry.id; break; }
      if (entry.event?.type === "message_delta") { liveAnchorMessageId = entry.event.messageId; break; }
      if (entry.event !== undefined && ["tool_call", "tool_call_update", "thought_delta", "compaction_started", "compaction_completed", "compaction_failed", "subagent_update", "subagent_event", "subagent_message"].includes(entry.event.type)) break;
    }
  }
  if (promptCancelled()) return { kind: "stop", stopReason: "cancelled" };
  rt.checkpoints.pushUndoCheckpoint(session);
  if (session.title === undefined) {
    session.title = titleFromPrompt(prompt.wrappedRequestText ?? originalUserText);
  }
  let promptParts = prompt.parts;
  if (promptParts !== undefined) {
    if (textBeforeHooks !== originalUserText) {
      promptParts = promptParts.map((part) => part.type === "text" ? { type: "text", text: textBeforeHooks } : part);
    } else {
      promptParts = [...promptParts];
    }
    if (promptHook.output.length > 0) {
      promptParts.push({ type: "text", text: `Additional context from hooks:\n${promptHook.output}` });
    }
  }
  const effectiveParts: WireContentPart[] | undefined =
    promptParts !== undefined
      ? structuredClone(promptParts)
      : promptImages.length > 0
        ? [
            ...(userText.length > 0 ? [{ type: "text" as const, text: userText }] : []),
            ...promptImages.map((image) => ({
              type: "image" as const,
              data: image.data,
              mimeType: image.mimeType,
            })),
          ]
        : undefined;
  const userEntry = transcriptEntry("user", userText, effectiveParts);
  const turnFiles = new TurnFileRecorder(session.workspace, (id, text) => rt.store.saveTurnFiles(session.id, id, text));
  if (textOnly && session.messages.some((message) =>
    Array.isArray(message.content) && message.content.some((part) => part.type === "image"))) {
    await host.emit({
      type: "message_delta",
      messageId: newId("msg"),
      text: `Earlier images will be omitted from requests to "${activeModel}" because it does not support image input.`,
    });
  }
  session.transcript.push(userEntry);
  session.messages.push({
    role: "user",
    content: effectiveParts !== undefined ? structuredClone(effectiveParts) : userText,
  });
  await rt.checkpoints.deleteUndoneSubagents(session);
  if (promptCancelled()) {
    await rt.core.persistSessionAsync(session, host);
    return { kind: "stop", stopReason: "cancelled" };
  }
  if (checkpoint !== undefined && host.cursorCreated !== undefined) {
    const cursor: StoredCursor = {
      id: newId("cur"), messageId: userEntry.id,
      ...(liveAnchorMessageId === undefined ? {} : { liveAnchorMessageId }),
    };
    await rt.store.saveCursorAsync(session.id, cursor.id, checkpoint);
    const cursors = session.cursors ?? (session.cursors = []);
    cursors.push(cursor);
    const invalidated = cursors.length > MAX_CHECKPOINTS ? cursors.splice(0, cursors.length - MAX_CHECKPOINTS) : [];
    await rt.core.persistSessionAsync(session, host);
    for (const old of invalidated) {
      try { await rt.store.deleteCursorAsync(session.id, old.id); }
      catch (error) { host.debug?.(`Could not remove expired cursor ${old.id}: ${errorMessage(error)}`); }
    }
    await host.cursorCreated(cursor, invalidated.map((old) => old.id));
  } else {
    await rt.core.persistSessionAsync(session, host);
    if (promptCancelled()) return { kind: "stop", stopReason: "cancelled" };
  }

  return { kind: "ready", sessionCfg, turnFiles, promptCancelled };
}
