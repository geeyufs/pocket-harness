import * as path from "node:path";
import { isAbortError } from "../abort.js";
import { canonicalSkillPathKey, discoverNestedSkills, formatSkillDiscoveryNote, loadSkillsByPaths, mergeDiscoveredSkills, skillMetadataSignature, skillPathKey, type SkillInfo } from "../extensibility.js";
import { isInstructionFilename, readDirectoryInstruction } from "../instructions.js";
import { discoverNestedInstructions, instructionPathKey, logicalPathKey } from "../prompt.js";
import type { HarnessConfig } from "../config.js";
import type { LlmToolCall } from "../llm.js";
import { parseToolArguments } from "../tools.js";
import type { TurnFileRecorder } from "../turnFiles.js";
import type { AgentHost, McpToolBinding, WireMessage } from "../types.js";
import {
  attachmentPart,
  type AgentSession,
  CancelledWithOutputError,
  MAX_PARALLEL_TOOL_CALLS,
  READ_TOOL_CHECKPOINT_WINDOW_MS,
  type ToolAttachment,
  type ToolBatchKind,
  type ToolCallMetadata,
  type ToolCallOutcome,
  toolOutcomeMessage,
} from "./types.js";
import { editPathsOverlap, errorMessage, toolBatchInfo } from "./helpers.js";
import { recycleBinFileSettings } from "./recycleBinFlow.js";
import type { AgentRuntime } from "./runtime.js";

export class PromptToolBatchManager {
  constructor(private readonly rt: AgentRuntime) {}

  async executePromptToolBatch(
    session: AgentSession,
    host: AgentHost,
    signal: AbortSignal,
    requestConfig: HarnessConfig,
    stepBindings: readonly McpToolBinding[],
    toolCalls: LlmToolCall[],
    turnFiles: TurnFileRecorder,
    turnSubagents: Set<string>,
  ): Promise<boolean> {
    // Only suppress instructions that are still present in model-visible history.
    // A later access reloads them after compaction, revert, or live removal clears them.
    const seenInstructions = new Set((session.instructionPaths ?? []).map(logicalPathKey));
    const startupCanonicalKeys = new Set((session.instructionPaths ?? []).map(instructionPathKey));
    const skillsEnabled = !(session.disabledTools ?? []).includes("skill");
    for (const message of session.messages) {
      if (Array.isArray(message.removedInstructionPaths)) {
        for (const removed of message.removedInstructionPaths) {
          if (typeof removed === "string") seenInstructions.delete(logicalPathKey(removed));
        }
      }
      if (Array.isArray(message.loadedInstructionPaths)) {
        for (const instruction of message.loadedInstructionPaths) {
          if (typeof instruction === "string") seenInstructions.add(logicalPathKey(instruction));
        }
      }
    }
    let skillTrackingInitialized = false;
    const seenSkillPaths = new Set<string>();
    const seenCanonicalToLogicalPaths = new Map<string, Set<string>>();
    const scannedSkillDirs = new Set<string>();
    const knownSkillSignaturesByPath = new Map<string, string>();
    const ensureSkillTrackingInitialized = () => {
      if (skillTrackingInitialized) return;
      skillTrackingInitialized = true;
      for (const startupPath of session.startupSkillPaths ?? []) {
        seenSkillPaths.add(skillPathKey(startupPath));
        seenSkillPaths.add(canonicalSkillPathKey(startupPath));
      }
      const historyLogicalKeys = new Set<string>();
      for (const message of session.messages) {
        if (Array.isArray(message.discoveredSkillPaths)) {
          for (const skillPath of message.discoveredSkillPaths) {
            if (typeof skillPath === "string") {
              historyLogicalKeys.add(skillPathKey(skillPath));
            }
          }
        }
      }
      // Seed subfolder tracking from the active catalog entries still represented in
      // surviving conversation messages so superseded historical junctions can cleanly
      // take over again if the currently active junction becomes ignored.
      const startupLogicalKeys = new Set((session.startupSkillPaths ?? []).map(skillPathKey));
      for (const existing of session.discoveredSkills ?? []) {
        const logicalKey = skillPathKey(existing.path);
        const sig = skillMetadataSignature(existing);
        knownSkillSignaturesByPath.set(logicalKey, sig);
        if (startupLogicalKeys.has(logicalKey) || !historyLogicalKeys.has(logicalKey)) continue;
        seenSkillPaths.add(logicalKey);
        const canonicalKey = canonicalSkillPathKey(existing.path);
        let paths = seenCanonicalToLogicalPaths.get(canonicalKey);
        if (paths === undefined) {
          paths = new Set<string>();
          seenCanonicalToLogicalPaths.set(canonicalKey, paths);
        }
        paths.add(existing.path);
      }
    };
    const collectSkills = (targets: readonly string[]): SkillInfo[] => {
      if (!skillsEnabled) return [];
      ensureSkillTrackingInitialized();
      const discovered: SkillInfo[] = [];
      for (const target of targets) {
        for (const skill of discoverNestedSkills(
          session.workspace,
          target,
          seenSkillPaths,
          undefined,
          scannedSkillDirs,
          knownSkillSignaturesByPath,
        )) {
          const key = skillPathKey(skill.path);
          const canonicalKey = canonicalSkillPathKey(skill.path);
          const nextSig = skillMetadataSignature(skill);
          if (seenSkillPaths.has(key) && knownSkillSignaturesByPath.get(key) === nextSig) {
            continue;
          }
          // Lazily check whether another currently active logical path pointing to the
          // same canonical skill is still eligible and matches its previously announced metadata.
          const priorLogicalPaths = seenCanonicalToLogicalPaths.get(canonicalKey);
          if (priorLogicalPaths !== undefined && priorLogicalPaths.size > 0) {
            const otherPaths = [...priorLogicalPaths].filter((p) => skillPathKey(p) !== key);
            if (otherPaths.length > 0) {
              const stillValid = loadSkillsByPaths(
                session.workspace.roots,
                otherPaths,
                undefined,
                undefined,
                {
                  metadataOnly: true,
                  ...(requestConfig.skills === undefined ? {} : { configuredSkills: requestConfig.skills }),
                  dataDir: requestConfig.dataDir,
                },
              );
              let suppressedByActiveAlternate = false;
              for (const otherPath of otherPaths) {
                const otherKey = skillPathKey(otherPath);
                const liveOther = stillValid.get(otherPath);
                if (liveOther === undefined) {
                  priorLogicalPaths.delete(otherPath);
                  seenSkillPaths.delete(otherKey);
                  knownSkillSignaturesByPath.delete(otherKey);
                } else {
                  const priorAnnouncedSig = knownSkillSignaturesByPath.get(otherKey);
                  if (priorAnnouncedSig !== undefined && priorAnnouncedSig === nextSig) {
                    suppressedByActiveAlternate = true;
                  } else {
                    // Metadata changed (e.g. switched to manual-only or renamed); supersede the old entry.
                    priorLogicalPaths.delete(otherPath);
                    seenSkillPaths.delete(otherKey);
                    knownSkillSignaturesByPath.delete(otherKey);
                  }
                }
              }
              if (suppressedByActiveAlternate) {
                continue;
              }
            }
          }
          seenSkillPaths.add(key);
          let canonicalSet = seenCanonicalToLogicalPaths.get(canonicalKey);
          if (canonicalSet === undefined) {
            canonicalSet = new Set<string>();
            seenCanonicalToLogicalPaths.set(canonicalKey, canonicalSet);
          }
          canonicalSet.add(skill.path);
          knownSkillSignaturesByPath.set(key, nextSig);
          discovered.push(skill);
        }
      }
      return discovered;
    };
    const collectInstructions = (
      targets: readonly string[],
      includeTarget = false,
    ): Array<{ path: string; directory: string; text: string; content: string }> => {
      const discovered: Array<{ path: string; directory: string; text: string; content: string }> = [];
      for (const target of targets) {
        for (const item of discoverNestedInstructions(
          session.workspace,
          target,
          true,
          includeTarget,
          seenInstructions,
          undefined,
          startupCanonicalKeys,
        )) {
          const key = logicalPathKey(item.path);
          if (seenInstructions.has(key)) continue;
          seenInstructions.add(key);
          discovered.push({
            path: item.path,
            directory: item.directory,
            text: `Instructions from: ${item.path}\n${item.text}`,
            content: item.text,
          });
        }
      }
      return discovered;
    };
    let cancelledDuringTools = false;
    const returnedImages: Array<{ toolName: string; images: ToolAttachment[] }> = [];
    const returnedInstructions: Array<{ path: string; directory: string; text: string; content: string }> = [];
    const returnedSkills: SkillInfo[] = [];
    const directlyReadInstructions: Array<{ path: string; directory: string; content: string }> = [];
    const instructionMessage = (
      entries: readonly { path: string; text: string }[],
    ): WireMessage | undefined => {
      if (entries.length === 0) return undefined;
      return {
        role: "user",
        origin: "tool",
        content: entries.map((entry) => entry.text).join("\n\n"),
        loadedInstructionPaths: entries.map((entry) => entry.path),
      };
    };
    const skillDiscoveryMessage = (entries: readonly SkillInfo[]): WireMessage | undefined => {
      if (entries.length === 0) return undefined;
      return {
        role: "user",
        origin: "tool",
        content: formatSkillDiscoveryNote(entries, session.workspace.cwd, session.discoveredSkills ?? []),
        discoveredSkillPaths: entries.map((entry) => entry.path),
      };
    };
    const imageMessage = (entries: Array<{ toolName: string; images: ToolAttachment[] }>): WireMessage | undefined => {
      const allImages = entries.flatMap((entry) => entry.images);
      if (allImages.length === 0) return undefined;
      const names = [...new Set(entries.map((entry) => entry.toolName))].join(", ");
      return { role: "user", origin: "tool", content: [
        { type: "text", text: allImages.some((item) => "type" in item && (item.type === "file" || item.type === "audio"))
          ? `Attachments returned by tool ${names}` : `Images returned by tool ${names} (${allImages.length} image(s)):` },
        ...allImages.map(attachmentPart),
      ] };
    };
    const enrichedOutcomes = new WeakSet<ToolCallOutcome>();
    const enrichOutcome = (call: LlmToolCall, outcome: ToolCallOutcome) => {
      if (enrichedOutcomes.has(outcome)) return;
      enrichedOutcomes.add(outcome);
      const readsPath = call.name === "read_file" || call.name === "list_dir";
      if (
        !outcome.cancelled &&
        outcome.instructionTargets !== undefined &&
        (readsPath || call.name === "glob" || call.name === "search_files")
      ) {
        try {
          const targets: string[] = [];
          let readArgs: Record<string, unknown> | undefined;
          let directPath: string | undefined;
          let isFullReadRequested = false;
          let isFullReadOutput = false;
          if (readsPath) {
            readArgs = parseToolArguments(call.arguments);
            directPath = typeof readArgs.path === "string" ? readArgs.path : undefined;
            targets.push(directPath ?? ".");
          }
          if (call.name === "read_file" && readArgs !== undefined) {
            isFullReadRequested =
              readArgs.cursor === undefined &&
              readArgs.metadata_only !== true &&
              readArgs.outline !== true &&
              readArgs.symbol === undefined &&
              readArgs.slices === undefined &&
              readArgs.paths === undefined &&
              (readArgs.offset === undefined ||
                (typeof readArgs.offset === "number" && readArgs.offset <= 1)) &&
              readArgs.limit === undefined;
            const firstLine = outcome.output.split("\n", 1)[0] ?? "";
            isFullReadOutput =
              isFullReadRequested &&
              /\(lines 1-(\d+) of \1, \d+ bytes\)$/u.test(firstLine) &&
              !outcome.output.includes("...(output truncated");
          }
          targets.push(...outcome.instructionTargets);
          // When a direct full read_file of an instruction file was clipped by read_file's output cap,
          // include the target itself so the complete <=512 KiB guidance still reaches the model.
          const clippedDirectInstructionRead =
            call.name === "read_file" &&
            directPath !== undefined &&
            isInstructionFilename(directPath) &&
            isFullReadRequested &&
            !isFullReadOutput;
          if (readsPath) {
            const discovered = collectInstructions(targets, clippedDirectInstructionRead);
            if (discovered.length > 0) {
              outcome.discoveredInstructions = discovered;
            }
          }
          const discoveredSkills = collectSkills(targets);
          if (discoveredSkills.length > 0) {
            outcome.discoveredSkills = discoveredSkills;
          }
          // When read_file reads a plain subfolder instruction file in full (no @-imports,
          // no metadata_only/outline/slices/symbol/partial range, and not truncated),
          // still track it for live updates without duplicating the text.
          if (call.name === "read_file" && directPath !== undefined && isFullReadOutput && isInstructionFilename(directPath)) {
            const logicalTarget = path.isAbsolute(directPath)
              ? path.resolve(directPath)
              : path.resolve(session.workspace.cwd, directPath);
            const logicalKey = logicalPathKey(logicalTarget);
            if (!seenInstructions.has(logicalKey)) {
              const dir = path.dirname(logicalTarget);
              const dirInstruction = readDirectoryInstruction(dir, {
                workspace: session.workspace,
              });
              if (
                dirInstruction.kind === "ok" &&
                logicalPathKey(dirInstruction.file.path) === logicalKey
              ) {
                seenInstructions.add(logicalKey);
                outcome.loadedInstructionPaths = [
                  ...(outcome.loadedInstructionPaths ?? []),
                  dirInstruction.file.path,
                ];
                directlyReadInstructions.push({
                  path: dirInstruction.file.path,
                  directory: dir,
                  content: dirInstruction.file.content,
                });
              }
            }
          }
        } catch (error) {
          host.debug?.(`Could not discover nested instructions: ${errorMessage(error)}`);
        }
      }
    };
    // Reserve images as parallel calls finish, before any of them can emit
    // or persist their results, so their combined size obeys the quota.
    const reservedToolImages: ToolAttachment[] = [];
    const batches: Array<{
      kind: ToolBatchKind;
      calls: LlmToolCall[];
      editPaths?: Set<string>;
      subagentTargets?: Array<{ id?: string; mutates?: boolean }>;
    }> = [];
    const { enabled, max } = recycleBinFileSettings(this.rt, session);
    for (const call of toolCalls) {
      const info = toolBatchInfo(session, call, stepBindings, enabled && max !== undefined);
      const previous = batches.at(-1);
      if (
        info.kind === "edit" &&
        previous?.kind === "edit" &&
        previous.editPaths !== undefined &&
        info.editPaths !== undefined &&
        !editPathsOverlap(previous.editPaths, info.editPaths)
      ) {
        previous.calls.push(call);
        for (const target of info.editPaths) previous.editPaths.add(target);
      } else if (
        info.kind === "subagent" &&
        previous?.kind === "subagent"
      ) {
        previous.calls.push(call);
        (previous.subagentTargets ??= []).push({
          ...(info.subagentId === undefined ? {} : { id: info.subagentId }),
          ...(info.subagentMutates === true ? { mutates: true } : {}),
        });
      } else if (
        info.kind !== "sequential" &&
        info.kind !== "edit" &&
        info.kind !== "subagent" &&
        previous?.kind === info.kind
      ) {
        previous.calls.push(call);
      } else {
        batches.push({
          kind: info.kind,
          calls: [call],
          ...(info.editPaths === undefined ? {} : { editPaths: new Set(info.editPaths) }),
          ...(info.kind === "subagent"
            ? {
                subagentTargets: [
                  {
                    ...(info.subagentId === undefined ? {} : { id: info.subagentId }),
                    ...(info.subagentMutates === true ? { mutates: true } : {}),
                  },
                ],
              }
            : {}),
        });
      }
    }
    const executeOneToolCall = async (
      call: LlmToolCall,
      callSignal: AbortSignal,
    ): Promise<ToolCallOutcome> => {
      if (callSignal.aborted) {
        return {
          output: "Error: Cancelled by the user before this tool ran.",
          images: [],
          cancelled: true,
        };
      }
      const pendingImages: ToolAttachment[] = [];
      const toolStarted = performance.now();
      let toolOutcome = "returned";
      if (requestConfig.sessionsLog) host.debug?.(`Performance: tool started session=${session.id} tool=${call.name} call=${call.id}`);
      try {
        const toolMetadata: ToolCallMetadata = {
          turnFiles,
        };
        const output = await this.rt.toolRunner.runToolCall(
          session,
          call,
          host,
          callSignal,
          pendingImages,
          reservedToolImages,
          stepBindings,
          toolMetadata,
        );
        return {
          output,
          images: pendingImages,
          cancelled: false,
          ...(toolMetadata.pausedForPreview ? { pausedForPreview: true } : {}),
          ...(toolMetadata.success ? { instructionTargets: toolMetadata.instructionTargets ?? [] } : {}),
          ...(toolMetadata.loadedInstructionPaths === undefined ? {} : { loadedInstructionPaths: toolMetadata.loadedInstructionPaths }),
          ...(toolMetadata.skillOutputLength === undefined ? {} : { skillOutputLength: toolMetadata.skillOutputLength }),
        };
      } catch (error) {
        toolOutcome = callSignal.aborted || error instanceof CancelledWithOutputError ? "cancelled" : "failed";
        if (error instanceof CancelledWithOutputError) {
          return { output: error.output, images: [], cancelled: true };
        }
        if (callSignal.aborted) {
          const detail =
            isAbortError(error) && error.message.length > 0 && error.message !== "Aborted"
              ? ` ${error.message}`
              : "";
          return {
            output: `Error: The user stopped the turn before a tool result was available.${detail} The tool may have taken effect. Check the current state before retrying.`,
            images: [],
            cancelled: true,
          };
        }
        return {
          output: `Error: ${errorMessage(error)}`,
          images: [],
          cancelled: false,
        };
      } finally {
        if (requestConfig.sessionsLog) host.debug?.(`Performance: tool finished session=${session.id} tool=${call.name} call=${call.id} status=${toolOutcome} duration_ms=${Math.round(performance.now() - toolStarted)}`);
      }
    };

    for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
      const batch = batches[batchIndex]!;
      if (signal.aborted) {
        for (let remainingBatch = batchIndex; remainingBatch < batches.length; remainingBatch++) {
          for (const skipped of batches[remainingBatch]!.calls) {
            session.messages.push({
              role: "tool",
              tool_call_id: skipped.id,
              content: "Error: Cancelled by the user before this tool ran.",
            });
          }
        }
        cancelledDuringTools = true;
        break;
      }

      const batchMessageStart = session.messages.length;
      let outcomes: ToolCallOutcome[];
      if (batch.kind !== "sequential" && batch.calls.length > 1) {
        outcomes = new Array(batch.calls.length);
        const batchController = new AbortController();
        this.rt.turnSubagentsBySignal.set(batchController.signal, turnSubagents);
        const onParentAbort = () => batchController.abort();
        if (signal.aborted) {
          batchController.abort();
        } else {
          signal.addEventListener("abort", onParentAbort, { once: true });
        }
        const savedSlots: number[] = [];
        let readCheckpointTimer: NodeJS.Timeout | undefined;
        let readCheckpointSave: Promise<void> | undefined;
        let readCheckpointFailure: { error: unknown } | undefined;
        let readCheckpointDue: number | undefined;
        let workersFinished = false;
        const scheduleReadCheckpoint = () => {
          if (workersFinished || readCheckpointFailure !== undefined ||
              readCheckpointTimer !== undefined || readCheckpointSave !== undefined ||
              readCheckpointDue === undefined) return;
          readCheckpointTimer = setTimeout(() => {
            readCheckpointTimer = undefined;
            readCheckpointDue = undefined;
            readCheckpointSave = this.rt.core.persistSessionAsync(session, host, { writeSummary: false }).catch((error: unknown) => {
              readCheckpointFailure = { error };
              batchController.abort();
            }).finally(() => {
              readCheckpointSave = undefined;
              scheduleReadCheckpoint();
            });
          }, Math.max(0, readCheckpointDue - performance.now()));
        };
        try {
          // For subagent batches, serialize conflicting operations targeting the same subagent_id
          // using a ready-queue so blocked slots never occupy worker capacity, and never let a
          // subagent_cancel get stuck behind an unbounded subagent_wait on the same subagent_id.
          const slotDeps: number[][] = Array.from({ length: batch.calls.length }, () => []);
          if (batch.kind === "subagent" && batch.subagentTargets !== undefined) {
            const lastCancelIndexBySubagent = new Map<string, number>();
            for (let i = 0; i < batch.calls.length; i++) {
              const target = batch.subagentTargets[i];
              if (target?.id !== undefined && batch.calls[i]!.name === "subagent_cancel") {
                lastCancelIndexBySubagent.set(target.id, i);
              }
            }
            const lastAnyBySubagent = new Map<string, number[]>();
            const lastMutatingBySubagent = new Map<string, number>();
            for (let i = 0; i < batch.calls.length; i++) {
              const target = batch.subagentTargets[i];
              const callName = batch.calls[i]!.name;
              if (target?.id !== undefined) {
                if (target.mutates === true) {
                  const prior = lastAnyBySubagent.get(target.id);
                  const hasLaterCancel = (lastCancelIndexBySubagent.get(target.id) ?? -1) > i;
                  if (prior !== undefined) {
                    for (const depIndex of prior) {
                      if (hasLaterCancel && batch.calls[depIndex]!.name === "subagent_wait") continue;
                      slotDeps[i]!.push(depIndex);
                    }
                  }
                  lastMutatingBySubagent.set(target.id, i);
                  lastAnyBySubagent.set(target.id, [i]);
                } else {
                  const priorMut = lastMutatingBySubagent.get(target.id);
                  if (priorMut !== undefined) {
                    slotDeps[i]!.push(priorMut);
                  }
                  const existing = lastAnyBySubagent.get(target.id);
                  if (existing === undefined) lastAnyBySubagent.set(target.id, [i]);
                  else existing.push(i);
                }
              }
            }
          }
          const remainingDeps = slotDeps.map((deps) => deps.length);
          const dependents: number[][] = Array.from({ length: batch.calls.length }, () => []);
          for (let i = 0; i < slotDeps.length; i++) {
            for (const dep of slotDeps[i]!) dependents[dep]!.push(i);
          }
          const readyQueue: number[] = [];
          for (let i = 0; i < remainingDeps.length; i++) {
            if (remainingDeps[i] === 0) readyQueue.push(i);
          }
          if (batch.kind === "subagent") {
            readyQueue.sort((a, b) => {
              const aWait = batch.calls[a]!.name === "subagent_wait" ? 1 : 0;
              const bWait = batch.calls[b]!.name === "subagent_wait" ? 1 : 0;
              return aWait - bWait || a - b;
            });
          }
          let completedSlots = 0;
          let activeOrdinary = 0;
          let batchWorkerError = false;
          const queueWaiters: Array<() => void> = [];
          const wakeQueueWaiters = () => {
            const waiters = queueWaiters.splice(0);
            for (const wake of waiters) wake();
          };
          const cancelCallCount =
            batch.kind === "subagent"
              ? batch.calls.filter((call) => call.name === "subagent_cancel").length
              : 0;
          const workerCount = Math.min(batch.calls.length, MAX_PARALLEL_TOOL_CALLS + cancelCallCount);
          const pickNextSlot = (): number | undefined => {
            if (readyQueue.length === 0) return undefined;
            if (batch.kind === "subagent") {
              const cancelIndex = readyQueue.findIndex((slotIndex) => batch.calls[slotIndex]!.name === "subagent_cancel");
              if (cancelIndex !== -1) {
                return readyQueue.splice(cancelIndex, 1)[0];
              }
            }
            if (activeOrdinary >= MAX_PARALLEL_TOOL_CALLS) return undefined;
            return readyQueue.shift();
          };
          const workers = Array.from({ length: workerCount }, async () => {
            while (true) {
              let slot = pickNextSlot();
              while (slot === undefined) {
                if (completedSlots >= batch.calls.length || batchWorkerError) return;
                await new Promise<void>((resolve) => {
                  queueWaiters.push(resolve);
                });
                slot = pickNextSlot();
              }
              const isCancel = batch.kind === "subagent" && batch.calls[slot]!.name === "subagent_cancel";
              if (!isCancel) activeOrdinary += 1;
              try {
                if (batchController.signal.aborted) {
                  outcomes[slot] = {
                    output: "Error: Cancelled by the user before this tool ran.",
                    images: [],
                    cancelled: true,
                  };
                  continue;
                }
                const call = batch.calls[slot]!;
                const outcome = await executeOneToolCall(call, batchController.signal);
                enrichOutcome(call, outcome);
                outcomes[slot] = outcome;
                if (outcome.cancelled) {
                  batchController.abort();
                }
                // Checkpoint completed calls even while an earlier call is waiting for approval.
                const nextSaved = savedSlots.findIndex((savedSlot) => savedSlot > slot);
                const offset = nextSaved === -1 ? savedSlots.length : nextSaved;
                savedSlots.splice(offset, 0, slot);
                session.messages.length = batchMessageStart;
                for (const savedSlot of savedSlots) session.messages.push(toolOutcomeMessage(batch.calls[savedSlot]!, outcomes[savedSlot]!));
                const checkpointInstructions = instructionMessage([
                  ...returnedInstructions,
                  ...savedSlots.flatMap((savedSlot) => outcomes[savedSlot]!.discoveredInstructions ?? []),
                ]);
                if (checkpointInstructions !== undefined) session.messages.push(checkpointInstructions);
                const checkpointSkills = skillDiscoveryMessage([
                  ...returnedSkills,
                  ...savedSlots.flatMap((savedSlot) => outcomes[savedSlot]!.discoveredSkills ?? []),
                ]);
                if (checkpointSkills !== undefined) session.messages.push(checkpointSkills);
                const checkpointImages = imageMessage([
                  ...returnedImages,
                  ...savedSlots.map((savedSlot) => ({ toolName: batch.calls[savedSlot]!.name, images: outcomes[savedSlot]!.images })),
                ]);
                if (checkpointImages !== undefined) session.messages.push(checkpointImages);
                if (batch.kind === "read") {
                  readCheckpointDue ??= performance.now() + READ_TOOL_CHECKPOINT_WINDOW_MS;
                  scheduleReadCheckpoint();
                  continue;
                }
                try {
                  await this.rt.core.persistSessionAsync(session, host, { writeSummary: false });
                } catch (error) {
                  batchController.abort();
                  throw error;
                }
              } catch (error) {
                batchWorkerError = true;
                throw error;
              } finally {
                if (!isCancel) activeOrdinary = Math.max(0, activeOrdinary - 1);
                completedSlots += 1;
                for (const depSlot of dependents[slot]!) {
                  remainingDeps[depSlot] = Math.max(0, remainingDeps[depSlot]! - 1);
                  if (remainingDeps[depSlot] === 0) readyQueue.push(depSlot);
                }
                wakeQueueWaiters();
              }
            }
          });
          const settled = await Promise.allSettled(workers);
          // The batch's normal save covers any reads still inside the window.
          workersFinished = true;
          if (readCheckpointTimer !== undefined) clearTimeout(readCheckpointTimer);
          if (readCheckpointSave !== undefined) await readCheckpointSave;
          if (readCheckpointFailure !== undefined) throw readCheckpointFailure.error;
          const failure = settled.find((worker) => worker.status === "rejected");
          if (failure !== undefined) throw failure.reason;
        } finally {
          signal.removeEventListener("abort", onParentAbort);
          this.rt.turnSubagentsBySignal.delete(batchController.signal);
        }
        // Finalize the checkpointed results in call order, including any nested instructions.
        session.messages.length = batchMessageStart;
      } else {
        outcomes = [await executeOneToolCall(batch.calls[0]!, signal)];
      }

      let batchCancelled = false;
      let batchPausedForPreview = false;
      for (let index = 0; index < batch.calls.length; index++) {
        const call = batch.calls[index]!;
        const outcome = outcomes[index]!;
        enrichOutcome(call, outcome);
        session.messages.push(toolOutcomeMessage(call, outcome));
        if (outcome.discoveredInstructions !== undefined && outcome.discoveredInstructions.length > 0) {
          returnedInstructions.push(...outcome.discoveredInstructions);
        }
        if (outcome.discoveredSkills !== undefined && outcome.discoveredSkills.length > 0) {
          returnedSkills.push(...outcome.discoveredSkills);
          session.discoveredSkills = mergeDiscoveredSkills(
            session.discoveredSkills ?? [],
            outcome.discoveredSkills,
          );
        }
        if (outcome.images.length > 0) {
          returnedImages.push({ toolName: call.name, images: outcome.images });
        }
        if (outcome.cancelled) batchCancelled = true;
        if (outcome.pausedForPreview) batchPausedForPreview = true;
      }
      // Invalidate the directory scan cache after any non-read batch (edits, writes, shell commands)
      // so subsequent reads in the same turn discover newly created or modified SKILL.md files.
      if (batch.kind !== "read") {
        scannedSkillDirs.clear();
      }

      if (batchCancelled || signal.aborted) {
        for (let remainingBatch = batchIndex + 1; remainingBatch < batches.length; remainingBatch++) {
          for (const skipped of batches[remainingBatch]!.calls) {
            session.messages.push({
              role: "tool",
              tool_call_id: skipped.id,
              content: "Error: Cancelled by the user before this tool ran.",
            });
          }
        }
        cancelledDuringTools = true;
        break;
      }
      if (batchPausedForPreview) {
        for (let remainingBatch = batchIndex + 1; remainingBatch < batches.length; remainingBatch++) {
          for (const skipped of batches[remainingBatch]!.calls) {
            session.messages.push({
              role: "tool",
              tool_call_id: skipped.id,
              content:
                "Deferred: Not executed because an earlier Git command in this turn paused for a consequence preview. Review the preview, confirm or adjust the Git command, and then retry this action if still needed.",
            });
          }
        }
        break;
      }
      if (batchIndex < batches.length - 1) {
        const checkpointInstructions = instructionMessage(returnedInstructions);
        const checkpointSkills = skillDiscoveryMessage(returnedSkills);
        const checkpointImages = imageMessage(returnedImages);
        if (checkpointInstructions !== undefined) session.messages.push(checkpointInstructions);
        if (checkpointSkills !== undefined) session.messages.push(checkpointSkills);
        if (checkpointImages !== undefined) session.messages.push(checkpointImages);
        await this.rt.core.persistSessionAsync(session, host, { writeSummary: false });
        if (checkpointImages !== undefined) session.messages.pop();
        if (checkpointSkills !== undefined) session.messages.pop();
        if (checkpointInstructions !== undefined) session.messages.pop();
      }
    }
    const finalInstructions = instructionMessage(returnedInstructions);
    if (finalInstructions !== undefined) {
      session.messages.push(finalInstructions);
    }
    const finalSkills = skillDiscoveryMessage(returnedSkills);
    if (finalSkills !== undefined) {
      session.messages.push(finalSkills);
    }
    if (returnedInstructions.length > 0 || directlyReadInstructions.length > 0) {
      const tracked = session.loadedNestedInstructions ?? (session.loadedNestedInstructions = new Map());
      for (const item of directlyReadInstructions) {
        tracked.set(logicalPathKey(item.directory), {
          directory: item.directory,
          file: { path: item.path, content: item.content },
        });
      }
      for (const item of returnedInstructions) {
        tracked.set(logicalPathKey(item.directory), {
          directory: item.directory,
          file: { path: item.path, content: item.content },
        });
      }
    }
    const finalImages = imageMessage(returnedImages);
    if (finalImages !== undefined) session.messages.push(finalImages);
    await this.rt.core.persistSessionAsync(session, host, { writeSummary: false });
    return cancelledDuringTools || signal.aborted;
  }
}
