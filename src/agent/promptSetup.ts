import * as path from "node:path";
import { isAbortError } from "../abort.js";
import { configIssues, type HarnessConfig } from "../config.js";
import { discoverCommands, expandCustomCommand } from "../extensibility.js";
import { compressImageBufferAsync } from "../imageCompress.js";
import { isCompressibleImageMime } from "../imageDecoders.js";
import { sentRequestModel } from "../llm.js";
import { modelSupportsAudio, modelSupportsImages, modelSupportsPdf } from "../providerProfile.js";
import type { StoredCursor, TranscriptEntry } from "../sessionStore.js";
import { MAX_READ_IMAGE_BYTES, MAX_READ_RAW_IMAGE_BYTES } from "../tools/common.js";
import { detectImageMimeType, readBoundedFileBuffer, requiredImageHeaderBytes } from "../tools/read/common.js";
import { TurnFileRecorder } from "../turnFiles.js";
import type { AgentHost, PromptContent, StopReason, WireContentPart, WireImage, WireMessage } from "../types.js";
import { backupGitBeforeTurn, matchRestoreGitCommand, runGitBackupAction, startTimedGitBackup } from "./gitBackupFlow.js";
import { matchRecycleBinCommand, runRecycleBinCommand } from "./recycleBinFlow.js";
import { newId, titleFromPrompt, transcriptEntry, userRequest } from "./helpers.js";
import { base64DecodedBytes, cleanupTempSessionImages, DROPPED_IMAGE_HISTORY_NOTICE, formatImageHandoffNote, linkOrAllowExternalImageFile, saveTempSessionImage } from "./oversizedImages.js";
import type { AgentRuntime } from "./runtime.js";
import { titleInput, type SessionTitleInput } from "./sessionTitles.js";
import { type AgentSession, CancelledWithOutputError, errorMessage, HarnessError, type HookOutcome, MAX_CHECKPOINTS } from "./types.js";

export type ProcessedPromptImage =
  | { kind: "image"; data: string; mimeType: string; note?: string }
  | { kind: "handoff"; text: string };

export interface ProcessedPromptAttachments {
  processedPromptImages: ProcessedPromptImage[];
  compressedPromptParts: Array<{ part: WireContentPart; note?: string; isHandoff?: true }> | undefined;
  createdTempFiles: string[];
  capacityParts: WireContentPart[];
}

const UNSUPPORTED_STEER_COMMANDS = /^\/(undo|redo|branch|compact|config|efficient-mode|operator-mode|yap-mode)(?:\s|$)/u;

export function matchUnsupportedSteerCommand(prompt: PromptContent): string | undefined {
  if (prompt.origin === "tool") return undefined;
  if (matchRecycleBinCommand(prompt) !== null) return "/recycle-bin";
  if (matchRestoreGitCommand(prompt) !== null) return "/restore-git";
  const hasAttachments =
    (prompt.images?.length ?? 0) > 0 || (prompt.parts ?? []).some((part) => part.type !== "text");
  if (hasAttachments) return undefined;
  const raw = userRequest(prompt.wrappedRequestText ?? prompt.text).trim();
  const match = UNSUPPORTED_STEER_COMMANDS.exec(raw);
  if (match !== null) return `/${match[1]}`;
  return undefined;
}

export async function processPromptAttachments(
  rt: AgentRuntime,
  session: AgentSession,
  prompt: PromptContent,
  signal: AbortSignal,
): Promise<ProcessedPromptAttachments> {
  const promptImages = prompt.images ?? [];
  const createdTempFiles: string[] = [];
  let processedPromptImages: ProcessedPromptImage[] = [];
  let compressedPromptParts: Array<{ part: WireContentPart; note?: string; isHandoff?: true }> | undefined;
  const tempDir = rt.store.tempImageDirectory(session.id);

  const processPromptImage = async (image: WireImage): Promise<ProcessedPromptImage> => {
    const sourcePath = image.data.length === 0 ? image.sourcePath : undefined;
    let bytes = base64DecodedBytes(image.data);
    let buffer: Buffer | undefined;
    if (sourcePath !== undefined) {
      const read = await readBoundedFileBuffer(sourcePath, MAX_READ_RAW_IMAGE_BYTES, signal);
      if (read.kind === "ok") {
        buffer = read.buffer;
        bytes = buffer.length;
      } else {
        bytes = Math.max(read.bytesRead, image.rawBytes ?? 0);
      }
    } else if (bytes <= MAX_READ_RAW_IMAGE_BYTES) {
      buffer = Buffer.from(image.data, "base64");
    }
    const mimeType =
      (buffer === undefined
        ? undefined
        : detectImageMimeType(buffer.subarray(0, requiredImageHeaderBytes(buffer)))) ?? image.mimeType;
    if (buffer === undefined) {
      return { kind: "handoff", text: DROPPED_IMAGE_HISTORY_NOTICE };
    }
    if (isCompressibleImageMime(mimeType)) {
      const compressed = await compressImageBufferAsync(buffer, mimeType, { forceConvert: true, signal });
      if (compressed.converted && compressed.rawBytes <= MAX_READ_IMAGE_BYTES) {
        return {
          kind: "image",
          data: compressed.data,
          mimeType: compressed.mimeType,
          note: compressed.note,
        };
      }
      if (compressed.converted || compressed.exceedsResolutionLimit) {
        return { kind: "handoff", text: DROPPED_IMAGE_HISTORY_NOTICE };
      }
    }

    let filePath: string;
    if (sourcePath !== undefined) {
      const linked = await linkOrAllowExternalImageFile(tempDir, sourcePath, mimeType, session.workspace, signal);
      if (linked.createdTempFile !== undefined) createdTempFiles.push(linked.createdTempFile);
      filePath = linked.filePath;
    } else {
      filePath = await saveTempSessionImage(tempDir, buffer, mimeType, session.workspace, signal);
      createdTempFiles.push(filePath);
    }
    return { kind: "handoff", text: formatImageHandoffNote(filePath, mimeType, bytes) };
  };

  try {
    if (prompt.parts !== undefined && prompt.parts.length > 0) {
      const settled = await Promise.allSettled(
        prompt.parts.map(async (part) => {
          if (part.type !== "image") return { part };
          const processed = await processPromptImage(part);
          if (processed.kind === "handoff") {
            return { part: { type: "text" as const, text: processed.text }, isHandoff: true as const };
          }
          return {
            part: { type: "image" as const, data: processed.data, mimeType: processed.mimeType },
            note: processed.note,
          };
        }),
      );
      const firstRejected = settled.find((item): item is PromiseRejectedResult => item.status === "rejected");
      if (firstRejected !== undefined) throw firstRejected.reason;
      compressedPromptParts = settled.map(
        (item) => (item as PromiseFulfilledResult<{ part: WireContentPart; note?: string; isHandoff?: true }>).value,
      );
    } else if (promptImages.length > 0) {
      const settled = await Promise.allSettled(promptImages.map(processPromptImage));
      const firstRejected = settled.find((item): item is PromiseRejectedResult => item.status === "rejected");
      if (firstRejected !== undefined) throw firstRejected.reason;
      processedPromptImages = settled.map((item) => (item as PromiseFulfilledResult<ProcessedPromptImage>).value);
    }
  } catch (error) {
    if (createdTempFiles.length > 0) {
      await cleanupTempSessionImages(createdTempFiles);
    }
    throw error;
  }

  const capacityParts: WireContentPart[] = [
    ...(compressedPromptParts?.map((entry) => entry.part) ?? []),
    ...processedPromptImages
      .filter((entry): entry is Extract<ProcessedPromptImage, { kind: "image" }> => entry.kind === "image")
      .map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mimeType })),
  ];
  return { processedPromptImages, compressedPromptParts, createdTempFiles, capacityParts };
}

export type PreparedPromptTurn =
  | { kind: "stop"; stopReason: StopReason }
  | {
      kind: "ready";
      sessionCfg: HarnessConfig;
      turnFiles: TurnFileRecorder;
      promptCancelled: () => boolean;
      stopTimedGitBackup: () => Promise<void>;
      firstTitle?: SessionTitleInput;
      wakeMessage?: WireMessage;
      wakeRemovedInSetup?: boolean;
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
  const recycleBin = matchRecycleBinCommand(prompt);
  if (recycleBin !== null) {
    let notice: string;
    try {
      notice = await runRecycleBinCommand(rt, session, host, signal, recycleBin[1] ?? "");
    } catch (error) {
      notice = `Error: ${errorMessage(error)}`;
    }
    if (promptCancelled()) return { kind: "stop", stopReason: "cancelled" };
    await host.emit({ type: "message_delta", messageId: newId("msg"), text: notice });
    return { kind: "stop", stopReason: "end_turn" };
  }
  const restoreGit = matchRestoreGitCommand(prompt);
  if (restoreGit !== null) {
    try {
      const { output } = await runGitBackupAction(rt, session, host, signal, restoreGit[1]?.trim() ?? "");
      await host.emit({ type: "message_delta", messageId: newId("msg"), text: output });
    } catch (error) {
      if (!promptCancelled()) throw error;
    }
    return { kind: "stop", stopReason: promptCancelled() ? "cancelled" : "end_turn" };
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
  const noPdf = modelSupportsPdf(activeRequestConfig, activeModel) === false;
  if (
    noPdf &&
    prompt.parts?.some(
      (part) => part.type === "file" && part.mimeType.split(";", 1)[0]!.trim().toLowerCase() === "application/pdf",
    )
  ) {
    throw new HarnessError(`Model "${activeModel}" does not support PDF input. Remove the PDF or choose a model that supports PDFs.`);
  }
  const noAudio = modelSupportsAudio(activeRequestConfig, activeModel) === false;
  if (noAudio && prompt.parts?.some((part) => part.type === "audio")) {
    throw new HarnessError(`Model "${activeModel}" does not support audio input. Remove the audio or choose a model that supports audio.`);
  }
  const createdTempFiles: string[] = [];
  let committedTempFiles = false;
  let stopTimedGitBackup: (() => Promise<void>) | undefined;
  let handedOffTimedBackup = false;
  let turnMutated = false;
  let turnCommitted = false;
  let rollbackPendingTurn: (() => void) | undefined;
  try {
  let processedPromptImages: ProcessedPromptImage[] = [];
  let compressedPromptParts: Array<{ part: WireContentPart; note?: string; isHandoff?: true }> | undefined;
  let capacityParts: WireContentPart[] = [];
  try {
    const processed = await processPromptAttachments(rt, session, prompt, signal);
    processedPromptImages = processed.processedPromptImages;
    compressedPromptParts = processed.compressedPromptParts;
    createdTempFiles.push(...processed.createdTempFiles);
    capacityParts = processed.capacityParts;
  } catch (error) {
    if (promptCancelled() || isAbortError(error)) {
      return { kind: "stop", stopReason: "cancelled" };
    }
    throw error;
  }
  if (promptCancelled()) {
    return { kind: "stop", stopReason: "cancelled" };
  }
  rt.context.repairSessionHistory(session);
  await rt.store.assertAttachmentCapacityAsync(session.id, session, capacityParts);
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
    const yapModeMatch = /^\/yap-mode(?:\s+([\s\S]*))?$/u.exec(
      userRequest(prompt.wrappedRequestText ?? userText).trim(),
    );
    if (yapModeMatch !== null) {
      const outcome = rt.sessions.handleYapModeCommand(session, yapModeMatch[1]);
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

  await backupGitBeforeTurn(rt, session, host, signal);
  if (promptCancelled()) return { kind: "stop", stopReason: "cancelled" };
  stopTimedGitBackup = startTimedGitBackup(rt, session, host, signal);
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
  let localCommand = false;
  if (customCommandMatch !== null) {
    const commandName = customCommandMatch[1]!.toLowerCase();
    const command = discoverCommands(session.workspace.roots).find(
      (entry) => entry.name === commandName,
    );
    if (command !== undefined) {
      localCommand = true;
      userText = expandCustomCommand(command, customCommandMatch[2] ?? "");
    }
  }
  const textBeforeHooks = userText;

  let promptHook: HookOutcome;
  if (prompt.origin === "tool") {
    promptHook = { denied: false, output: "" };
  } else {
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

  const checkpoint =
    prompt.origin === "tool" || host.cursorCreated === undefined
      ? undefined
      : rt.checkpoints.makeCheckpoint(session);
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
  let promptParts = compressedPromptParts?.map((entry) => entry.part);
  let modelPromptParts: WireContentPart[] | undefined;
  if (compressedPromptParts !== undefined) {
    modelPromptParts = [];
    for (const entry of compressedPromptParts) {
      const part =
        entry.part.type === "text" && entry.isHandoff !== true && textBeforeHooks !== originalUserText
          ? { type: "text" as const, text: textBeforeHooks }
          : structuredClone(entry.part);
      modelPromptParts.push(part);
      if (entry.note !== undefined) {
        modelPromptParts.push({ type: "text", text: entry.note });
      }
    }
    if (textBeforeHooks !== originalUserText) {
      promptParts = compressedPromptParts.map((entry) =>
        entry.part.type === "text" && entry.isHandoff !== true
          ? { type: "text" as const, text: textBeforeHooks }
          : structuredClone(entry.part),
      );
    } else {
      promptParts = [...promptParts!];
    }
    if (promptHook.output.length > 0) {
      const hookPart = { type: "text" as const, text: `Additional context from hooks:\n${promptHook.output}` };
      promptParts.push(hookPart);
      modelPromptParts.push(hookPart);
    }
  }
  const effectiveParts: WireContentPart[] | undefined =
    promptParts !== undefined
      ? structuredClone(promptParts)
      : processedPromptImages.length > 0
        ? [
            ...(userText.length > 0 ? [{ type: "text" as const, text: userText }] : []),
            ...processedPromptImages.map((entry): WireContentPart =>
              entry.kind === "image"
                ? { type: "image" as const, data: entry.data, mimeType: entry.mimeType }
                : { type: "text" as const, text: entry.text },
            ),
          ]
        : undefined;
  const effectiveModelParts: WireContentPart[] | undefined =
    modelPromptParts !== undefined
      ? modelPromptParts
      : processedPromptImages.length > 0
        ? [
            ...(userText.length > 0 ? [{ type: "text" as const, text: userText }] : []),
            ...processedPromptImages.flatMap((entry): WireContentPart[] =>
              entry.kind === "image"
                ? [
                    { type: "image" as const, data: entry.data, mimeType: entry.mimeType },
                    ...(entry.note === undefined ? [] : [{ type: "text" as const, text: entry.note }]),
                  ]
                : [{ type: "text" as const, text: entry.text }],
            ),
          ]
        : undefined;
  const userEntry = transcriptEntry("user", userText, effectiveParts);
  const automaticTitles = Boolean(prompt.generateTitle) && sessionCfg.automaticSessionTitles !== false;
  const titleRequest = prompt.wrappedRequestText ?? prompt.titleText ?? originalUserText;
  let firstTitle: SessionTitleInput | undefined;
  let pendingTitle: string | undefined;
  if (localCommand) {
    userEntry.titleText = null;
    if ((!automaticTitles || prompt.generateTitle === "acp") && session.subagentParentSessionId === undefined) {
      if (session.title === undefined) {
        pendingTitle = titleFromPrompt(titleRequest);
      }
    }
  } else if (session.subagentParentSessionId === undefined) {
    const originalTitleText = userRequest(titleRequest);
    const text = titleInput(originalTitleText);
    userEntry.titleText = text;
    if (session.title === undefined && !session.transcript.some((entry) => entry.role === "user" && entry.titleText !== null)) {
      pendingTitle = titleFromPrompt(originalTitleText) ?? (hasAttachments || prompt.titleText === "" ? "Attachment" : undefined);
      if (automaticTitles && !session.titleManuallySet) {
        firstTitle = { messageId: userEntry.id, text };
      }
    }
  }
  const turnFiles = new TurnFileRecorder(session.workspace, (id, text) => rt.store.saveTurnFiles(session.id, id, text));
  if (textOnly && session.messages.some((message) =>
    Array.isArray(message.content) && message.content.some((part) => part.type === "image"))) {
    await host.emit({
      type: "message_delta",
      messageId: newId("msg"),
      text: `Earlier images will be omitted from requests to "${activeModel}" because it does not support image input.`,
    });
  }
  if (promptCancelled()) return { kind: "stop", stopReason: "cancelled" };
  let cursor: StoredCursor | undefined;
  if (checkpoint !== undefined && host.cursorCreated !== undefined) {
    cursor = {
      id: newId("cur"), messageId: userEntry.id,
      ...(liveAnchorMessageId === undefined ? {} : { liveAnchorMessageId }),
    };
    try {
      await rt.store.saveCursorAsync(session.id, cursor.id, checkpoint);
    } catch (error) {
      await rt.store.deleteCursorAsync(session.id, cursor.id).catch(() => {});
      throw error;
    }
    if (promptCancelled()) {
      await rt.store.deleteCursorAsync(session.id, cursor.id).catch(() => {});
      return { kind: "stop", stopReason: "cancelled" };
    }
  }
  const previousUndoStack = session.undoStack === undefined ? undefined : [...session.undoStack];
  const previousRedoStack = session.redoStack === undefined ? undefined : [...session.redoStack];
  const previousTitle = session.title;
  const previousTitleManuallySet = session.titleManuallySet;
  const previousCursors = session.cursors === undefined ? undefined : [...session.cursors];
  let assignedTitle: string | undefined;
  let pushedUserEntry: TranscriptEntry | undefined;
  let pushedUserMessage: WireMessage | undefined;
  rollbackPendingTurn = () => {
    if (pushedUserEntry !== undefined) {
      const idx = session.transcript.lastIndexOf(pushedUserEntry);
      if (idx !== -1) session.transcript.splice(idx, 1);
    }
    if (pushedUserMessage !== undefined) {
      const idx = session.messages.lastIndexOf(pushedUserMessage);
      if (idx !== -1) session.messages.splice(idx, 1);
    }
    if (
      assignedTitle !== undefined &&
      session.title === assignedTitle &&
      session.titleManuallySet === previousTitleManuallySet
    ) {
      session.title = previousTitle;
    }
    session.undoStack = previousUndoStack;
    session.redoStack = previousRedoStack;
    session.cursors = previousCursors;
  };
  turnMutated = true;
  if (prompt.origin !== "tool") {
    rt.checkpoints.pushUndoCheckpoint(session);
  }
  if (pendingTitle !== undefined && session.title === undefined) {
    session.title = pendingTitle;
    assignedTitle = pendingTitle;
  }
  if (promptCancelled()) return { kind: "stop", stopReason: "cancelled" };
  if (prompt.resolveText !== undefined) {
    const resolved = prompt.resolveText();
    if (resolved === undefined) {
      return { kind: "stop", stopReason: "end_turn" };
    }
    userText = resolved;
  } else if (prompt.shouldDeliver !== undefined && !prompt.shouldDeliver()) {
    return { kind: "stop", stopReason: "end_turn" };
  }
  const userMessage: WireMessage = {
    role: "user",
    ...(prompt.origin === "tool" ? { origin: "tool" as const } : {}),
    content: effectiveModelParts !== undefined ? effectiveModelParts : userText,
  };
  if (prompt.origin !== "tool") {
    session.transcript.push(userEntry);
    pushedUserEntry = userEntry;
  }
  session.messages.push(userMessage);
  pushedUserMessage = userMessage;
  let invalidated: StoredCursor[] = [];
  if (cursor !== undefined) {
    const cursors = session.cursors ?? (session.cursors = []);
    cursors.push(cursor);
    invalidated = cursors.length > MAX_CHECKPOINTS ? cursors.splice(0, cursors.length - MAX_CHECKPOINTS) : [];
  }
  const cleanupDiscardedRedoState = async (): Promise<void> => {
    await rt.checkpoints.deleteUndoneSubagents(session);
    if (previousRedoStack !== undefined && previousRedoStack.length > 0) {
      await rt.store.pruneTempImagesAsync(session.id, { onlyReferencedBy: previousRedoStack }).catch(() => {});
    }
  };
  try {
    await rt.core.persistSessionAsync(session, host);
    turnCommitted = true;
    if (session.deleted !== true) committedTempFiles = true;
  } catch (error) {
    if (cursor !== undefined) {
      await rt.store.deleteCursorIfUnreferencedAsync(session.id, cursor.id).catch(() => {});
    }
    throw error;
  }
  if (prompt.resolveText !== undefined) {
    const resolvedAfterSave = prompt.resolveText();
    if (resolvedAfterSave === undefined) {
      rollbackPendingTurn?.();
      if (session.deleted !== true) {
        await rt.core.persistSessionAsync(session, host);
      }
      if ((session.activeTurnSteer?.pending.length ?? 0) > 0 && !promptCancelled()) {
        handedOffTimedBackup = true;
        return {
          kind: "ready",
          sessionCfg,
          turnFiles,
          promptCancelled,
          stopTimedGitBackup: stopTimedGitBackup ?? (async () => {}),
          firstTitle,
          wakeRemovedInSetup: true,
        };
      }
      return { kind: "stop", stopReason: "end_turn" };
    }
    if (resolvedAfterSave !== userText) {
      userText = resolvedAfterSave;
      userMessage.content = effectiveModelParts !== undefined ? effectiveModelParts : userText;
      if (session.deleted !== true) {
        await rt.core.persistSessionAsync(session, host);
      }
    }
  } else if (prompt.shouldDeliver !== undefined && !prompt.shouldDeliver()) {
    rollbackPendingTurn?.();
    if (session.deleted !== true) {
      await rt.core.persistSessionAsync(session, host);
    }
    if ((session.activeTurnSteer?.pending.length ?? 0) > 0 && !promptCancelled()) {
      handedOffTimedBackup = true;
      return {
        kind: "ready",
        sessionCfg,
        turnFiles,
        promptCancelled,
        stopTimedGitBackup: stopTimedGitBackup ?? (async () => {}),
        firstTitle,
        wakeRemovedInSetup: true,
      };
    }
    return { kind: "stop", stopReason: "end_turn" };
  }
  if (prompt.origin !== "tool" && session.deleted !== true) await cleanupDiscardedRedoState();
  if (cursor !== undefined && host.cursorCreated !== undefined) {
    for (const old of invalidated) {
      try { await rt.store.deleteCursorAsync(session.id, old.id); }
      catch (error) { host.debug?.(`Could not remove expired cursor ${old.id}: ${errorMessage(error)}`); }
    }
    await host.cursorCreated(cursor, invalidated.map((old) => old.id));
  }
  if (promptCancelled()) {
    if (prompt.origin === "tool") {
      rollbackPendingTurn?.();
      if (session.deleted !== true) {
        await rt.core.persistSessionAsync(session, host);
      }
    }
    return { kind: "stop", stopReason: "cancelled" };
  }

  handedOffTimedBackup = true;
  return {
    kind: "ready",
    sessionCfg,
    turnFiles,
    promptCancelled,
    stopTimedGitBackup: stopTimedGitBackup ?? (async () => {}),
    firstTitle,
    ...(prompt.origin === "tool" ? { wakeMessage: userMessage } : {}),
  };
  } finally {
    if (turnMutated && !turnCommitted) {
      rollbackPendingTurn?.();
    }
    if (!handedOffTimedBackup && stopTimedGitBackup !== undefined) {
      await stopTimedGitBackup();
    }
    if (!committedTempFiles && createdTempFiles.length > 0) {
      if (turnMutated && session.deleted !== true) {
        await rt.store.pruneTempImagesAsync(session.id, {
          onlyNames: new Set(createdTempFiles.map((filePath) => path.basename(filePath))),
        }).catch(() => {});
      } else {
        await cleanupTempSessionImages(createdTempFiles);
      }
    }
  }
}
