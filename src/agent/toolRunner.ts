import { abortError, isAbortError, throwIfAborted } from "../abort.js";
import { modelSupportsAudio, modelSupportsImages, modelSupportsPdf } from "../providerProfile.js";
import { sentRequestModel, type LlmToolCall } from "../llm.js";
import { AbortedToolResultError, GIT_WRITE_PREVIEW_ACTIONS, MAX_MODEL_OUTPUT_CHARS, TOOL_DEFINITIONS, describeToolCall, evaluateGitCommandPreview, executeTool, isVerifiedGitPreviewStillFresh, prepareEdit, prepareGitWriteApproval, prepareTurnFileTool, PartialRollbackError, parseToolArguments, toolKindForName, toolResultForAcp, truncateMiddle, webFetchSiteKey, type PreparedGitCommitApproval, type VerifiedGitPreview } from "../tools.js";
import type { AgentHost, McpToolBinding, PermissionRequest, ToolContent, ToolDescriptor } from "../types.js";
import { errorMessage, textUpdate } from "./helpers.js";
import { runGitBackupAction } from "./gitBackupFlow.js";
import { protectionFor } from "./recycleBinFlow.js";
import { type AgentSession, CancelledWithOutputError, FILE_OPERATION_TOOLS, type HookOutcome, LIVE_OUTPUT_CHARS, LIVE_OUTPUT_DELTA_CHARS, LIVE_OUTPUT_INTERVAL_MS, PARALLEL_EDIT_BUILTIN_TOOLS, PLAN_TOOLS, sliceTailChars, SUBAGENT_TOOL_NAME_SET, TOOL_ATTACHMENT_QUOTA_OMISSION, TOOL_IMAGE_QUOTA_OMISSION, type ToolAttachment, type ToolCallMetadata } from "./types.js";
import type { AgentRuntime } from "./runtime.js";

export class ToolRunnerManager {
  constructor(private readonly rt: AgentRuntime) {}

  async runToolCall(
    session: AgentSession,
    call: LlmToolCall,
    host: AgentHost,
    signal: AbortSignal,
    pendingImages: ToolAttachment[],
    reservedImages: ToolAttachment[],
    stepBindings?: readonly McpToolBinding[],
    toolMetadata?: ToolCallMetadata,
  ): Promise<string> {
    const isBuiltinTool = TOOL_DEFINITIONS.some((tool) => tool.function.name === call.name);
    const mcpBinding = isBuiltinTool
      ? undefined
      : (stepBindings ?? this.rt.context.sessionBindings(session)).find(
          (binding) => binding.modelName === call.name,
        );
    let args: Record<string, unknown>;
    try {
      args = parseToolArguments(call.arguments);
    } catch (error) {
      const message = errorMessage(error);
      const title = `Invalid ${mcpBinding?.title ?? (call.name || "tool")} call`;
      const kind = mcpBinding?.kind ?? toolKindForName(call.name);
      await host.emit({
        type: "tool_call",
        toolCallId: call.id,
        name: mcpBinding?.mcpName ?? call.name,
        title,
        kind,
        rawInput: { arguments: call.arguments.slice(0, 500) },
      });
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status: "failed",
        content: textUpdate(`Error: ${message}`),
      });
      return `Error: ${message}`;
    }

    const emitBlockedCall = async (output: string): Promise<string> => {
      await host.emit({
        type: "tool_call",
        toolCallId: call.id,
        name: mcpBinding?.mcpName ?? call.name,
        title: mcpBinding?.title ?? (call.name || "tool"),
        kind: mcpBinding?.kind ?? toolKindForName(call.name),
        rawInput: args,
      });
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status: "failed",
        content: textUpdate(output),
      });
      return output;
    };

    const isReadOnlyDryRun =
      (call.name === "apply_patch" || call.name === "replace_in_files") &&
      args.dry_run === true;
    if (session.planMode && !PLAN_TOOLS.has(call.name) && !isReadOnlyDryRun) {
      return await emitBlockedCall(`Error: Plan mode is read only. Tool "${call.name}" is unavailable.`);
    }
    if ((session.disabledTools ?? []).includes(call.name) ||
        (call.name === "restore_git" && session.subagentParentSessionId !== undefined)) {
      return await emitBlockedCall(`Error: Tool "${call.name}" is not available in this subagent.`);
    }

    const toolHookPayload = {
      tool_name: call.name,
      tool_input: args,
    };
    const beforeHook = await this.rt.extensions.runHooks(session, "beforeTool", toolHookPayload, signal);
    if (beforeHook.denied) {
      return await emitBlockedCall(
        `Error: Blocked by beforeTool hook: ${beforeHook.reason ?? "no reason given"}`,
      );
    }

    if (mcpBinding !== undefined) {
      let output = await this.rt.toolPermissions.runMcpToolCall(session, call, args, mcpBinding, host, signal, pendingImages, reservedImages);
      const afterHook = await this.rt.extensions.runHooks(
        session,
        "afterTool",
        { ...toolHookPayload, tool_output: output },
        signal,
      );
      const extras = [beforeHook.output, afterHook.output || afterHook.reason || ""]
        .filter((entry) => entry.trim().length > 0)
        .join("\n\n");
      if (extras.length > 0) output = `${output}\n\n${extras}`;
      return output;
    }

    let descriptor: ToolDescriptor;
    let edit: Awaited<ReturnType<typeof prepareEdit>> | undefined;
    let commitApproval: PreparedGitCommitApproval | undefined;
    let editPreview: ToolContent[] | undefined;
    try {
      const fileOperation = FILE_OPERATION_TOOLS.has(call.name);
      const checkpointTool = call.name === "diff_turn" || call.name === "restore_turn";
      const sessionConfig = this.rt.context.configForSession(session);
      const describeOptions = { shellTimeoutMs: sessionConfig.shellTimeoutMs };
      const initialDescriptor = fileOperation || checkpointTool ? undefined : describeToolCall(call.name, args, session.workspace, describeOptions);
      const deletionProtection = call.name === "delete_file" || call.name === "apply_patch" ?
        protectionFor(this.rt, session, host, signal, call.id) : undefined;
      const context = { workspace: session.workspace, config: sessionConfig, signal, deletionProtection };
      if (call.name === "diff_turn" || call.name === "restore_turn") {
        edit = await prepareTurnFileTool(call.name, args, context, (id) =>
          this.rt.store.loadTurnFiles(session.id, id, toolMetadata?.turnFiles?.id));
      } else if (
        fileOperation || (call.name === "apply_patch" && deletionProtection !== undefined && !isReadOnlyDryRun) ||
        (session.fullAccess !== true &&
          (PARALLEL_EDIT_BUILTIN_TOOLS.has(call.name) || call.name === "replace_in_files") &&
          initialDescriptor?.requiresPermission !== false)
      ) {
        edit = await prepareEdit(call.name, args, context);
      } else if (
        session.fullAccess !== true &&
        call.name === "git_write" &&
        typeof args.action === "string" &&
        GIT_WRITE_PREVIEW_ACTIONS.has(args.action.trim().toLowerCase())
      ) {
        commitApproval = await prepareGitWriteApproval(args, context);
      }
      editPreview = commitApproval?.preview ?? edit?.preview ?? (checkpointTool ? undefined : edit?.result.acpContent);
      descriptor = edit?.descriptor ?? initialDescriptor ?? describeToolCall(call.name, args, session.workspace, describeOptions);
      if (editPreview !== undefined) {
        const missing = editPreview.some((block) => block.type === "content" && block.content.type === "text" &&
          block.content.text.startsWith("Overwrite without diff:"));
        const partial = editPreview.some((block) => block.type === "content" && block.content.type === "text" &&
          block.content.text.startsWith("Partial preview:"));
        if (missing || partial) {
          descriptor.title = (missing ? "Overwrite existing file without original preview: " : "Partial preview, changes omitted: ") + descriptor.title;
        }
      }
    } catch (error) {
      const message = errorMessage(error);
      const kind = toolKindForName(call.name);
      const rawInput = { arguments: call.arguments.slice(0, 500) };
      await host.emit({
        type: "tool_call",
        toolCallId: call.id,
        name: call.name,
        title: `Invalid ${call.name || "tool"} call`,
        kind,
        rawInput,
      });
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status: "failed",
        content: textUpdate(`Error: ${message}`),
      });
      return `Error: ${message}`;
    }

    const locations = descriptor.locations;
    await host.emit({
      type: "tool_call",
      toolCallId: call.id,
      name: descriptor.name,
      title: descriptor.title,
      kind: descriptor.kind,
      rawInput: descriptor.rawInput,
      ...(editPreview === undefined ? {} : { content: editPreview }),
      ...(locations === undefined ? {} : { locations }),
    });

    if (
      descriptor.name === "ask_user" ||
      descriptor.name === "update_todos" ||
      descriptor.name === "message_parent" ||
      SUBAGENT_TOOL_NAME_SET.has(descriptor.name)
    ) {
      const outcome =
        descriptor.name === "ask_user"
          ? await this.rt.toolPermissions.runAskUserToolCall(call, args, host, signal)
          : descriptor.name === "update_todos"
            ? await this.rt.toolPermissions.runTodoToolCall(session, call, args, host)
            : descriptor.name === "message_parent"
              ? await this.rt.subagentTools.runMessageParentToolCall(session, call, args, host, signal)
              : descriptor.name === "subagent"
                ? await this.rt.subagentTools.runSubagentToolCall(session, call, args, host, signal, reservedImages)
                : descriptor.name === "subagent_status"
                  ? await this.rt.subagentTools.runSubagentStatusToolCall(session, call, args, host)
                  : descriptor.name === "subagent_wait"
                    ? await this.rt.subagentTools.runSubagentWaitToolCall(session, call, args, host, signal)
                    : descriptor.name === "subagent_send"
                      ? await this.rt.subagentTools.runSubagentSendToolCall(session, call, args, host, signal, reservedImages)
                      : descriptor.name === "subagent_cancel"
                        ? await this.rt.subagentTools.runSubagentCancelToolCall(session, call, args, host, signal)
                        : await this.rt.subagentTools.runSubagentListToolCall(session, call, host);
      let afterHook: HookOutcome;
      try {
        afterHook = await this.rt.extensions.runHooks(
          session,
          "afterTool",
          { tool_name: descriptor.name, tool_input: args, tool_output: outcome.output },
          signal,
        );
      } catch (error) {
        if (signal.aborted) {
          const note = [beforeHook.output, "[afterTool hook cancelled]"]
            .filter((entry) => entry.trim().length > 0)
            .join("\n\n");
          const preservedOutput = `${outcome.output}\n\n${note}`;
          await host.emit({
            type: "tool_call_update",
            toolCallId: call.id,
            status: outcome.status,
            content: textUpdate(preservedOutput),
            ...(outcome.rawOutput === undefined ? {} : { rawOutput: outcome.rawOutput }),
          });
          throw new CancelledWithOutputError(preservedOutput);
        }
        const message = errorMessage(error);
        const note = [beforeHook.output, `[afterTool hook failed: ${message}]`]
          .filter((entry) => entry.trim().length > 0)
          .join("\n\n");
        const preservedOutput = `${outcome.output}\n\n${note}`;
        await host.emit({
          type: "tool_call_update",
          toolCallId: call.id,
          status: outcome.status,
          content: textUpdate(preservedOutput),
          ...(outcome.rawOutput === undefined ? {} : { rawOutput: outcome.rawOutput }),
        });
        return preservedOutput;
      }
      const extras = [beforeHook.output, afterHook.output || afterHook.reason || ""]
        .filter((entry) => entry.trim().length > 0)
        .join("\n\n");
      const finalOutput = extras.length > 0 ? `${outcome.output}\n\n${extras}` : outcome.output;
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status: outcome.status,
        content: textUpdate(finalOutput),
        ...(outcome.rawOutput === undefined ? {} : { rawOutput: outcome.rawOutput }),
      });
      return finalOutput;
    }

    const isForegroundCommand =
      (descriptor.name === "shell" && args.background !== true) ||
      descriptor.name === "run_snippet";
    let preSpawnCancelled = false;
    const preSpawnAbort = isForegroundCommand ? new AbortController() : undefined;
    if (isForegroundCommand) {
      session.shellJobs.registerForeground(call.id, () => {
        if (preSpawnCancelled) {
          return { cancelled: false, commandId: call.id, status: "cancelling" };
        }
        preSpawnCancelled = true;
        preSpawnAbort!.abort();
        return { cancelled: true, commandId: call.id, status: "cancelling" };
      });
    }
    const finishPreSpawnCancel = async (): Promise<string> => {
      session.shellJobs.finishForeground(call.id, "cancelled");
      const output = "Error: Command cancelled before execution started.\nstatus: cancelled";
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status: "failed",
        content: textUpdate(output),
        rawOutput: {
          commandId: call.id,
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
      });
      return output;
    };

    const webFetchSite =
      descriptor.name === "web_fetch" &&
      descriptor.rawInput !== null &&
      typeof descriptor.rawInput === "object" &&
      typeof (descriptor.rawInput as { url?: unknown }).url === "string"
        ? webFetchSiteKey((descriptor.rawInput as { url: string }).url)
        : undefined;
    const permissionSignal =
      preSpawnAbort === undefined ? signal : AbortSignal.any([signal, preSpawnAbort.signal]);

    let verifiedGitPreview: VerifiedGitPreview | undefined;
    if (descriptor.name === "shell") {
      try {
        const previewStore = session.gitPreviews ?? (session.gitPreviews = new Map());
        const command = typeof args.command === "string" ? args.command : "";
        const background = args.background === true;
        const persistent = args.persistent === true;
        const yieldMs = typeof args.yield_ms === "number" ? args.yield_ms : undefined;
        const previewId = typeof args.preview_id === "string" ? args.preview_id.trim() : undefined;
        const previewOutcome = await evaluateGitCommandPreview({
          sessionId: session.id,
          workspace: session.workspace,
          command,
          background,
          persistent,
          ...(yieldMs === undefined ? {} : { yieldMs }),
          ...(previewId === undefined ? {} : { previewId }),
          timeoutMs: this.rt.context.configForSession(session).shellTimeoutMs,
          signal: permissionSignal,
          store: previewStore,
        });
        if (preSpawnCancelled && !signal.aborted) return await finishPreSpawnCancel();
        if (previewOutcome.action === "preview") {
          if (isForegroundCommand) {
            session.shellJobs.unregisterForeground(call.id);
          }
          if (toolMetadata !== undefined) {
            toolMetadata.pausedForPreview = true;
          }
          const finalOutput =
            beforeHook.output.trim().length > 0
              ? `${previewOutcome.output}\n\n${beforeHook.output.trim()}`
              : previewOutcome.output;
          await host.emit({
            type: "tool_call_update",
            toolCallId: call.id,
            status: "completed",
            content: textUpdate(finalOutput),
            rawOutput: previewOutcome.rawOutput,
          });
          return finalOutput;
        }
        verifiedGitPreview = previewOutcome.verifiedPreview;
      } catch (error) {
        if (preSpawnCancelled && !signal.aborted && isAbortError(error)) {
          return await finishPreSpawnCancel();
        }
        if (isForegroundCommand) {
          session.shellJobs.unregisterForeground(call.id);
        }
        if (signal.aborted) {
          await host.emit({
            type: "tool_call_update",
            toolCallId: call.id,
            status: "failed",
            content: textUpdate("Cancelled."),
          });
          throw abortError();
        }
        const message = errorMessage(error);
        await host.emit({
          type: "tool_call_update",
          toolCallId: call.id,
          status: "failed",
          content: textUpdate(`Error: ${message}`),
        });
        return `Error: ${message}`;
      }
    }

    const permissionRequest: PermissionRequest = {
      toolCallId: call.id,
      name: descriptor.name,
      title: descriptor.title,
      kind: descriptor.kind,
      rawInput: descriptor.rawInput,
      ...(editPreview === undefined ? {} : { content: editPreview }),
      ...(locations === undefined ? {} : { locations }),
      ...(descriptor.explicitApproval ? { explicitApproval: true } : {}),
      ...(webFetchSite === undefined ? {} : { webSiteScope: webFetchSite }),
    };
    const ensureEditPreview = async (): Promise<void> => {
      if (
        descriptor.name === "git_write" &&
        typeof args.action === "string" &&
        GIT_WRITE_PREVIEW_ACTIONS.has(args.action.trim().toLowerCase()) &&
        commitApproval === undefined
      ) {
        commitApproval = await prepareGitWriteApproval(args, {
          workspace: session.workspace,
          config: this.rt.context.configForSession(session),
          signal,
        });
        permissionRequest.content = commitApproval.preview;
        return;
      }
      if (
        edit !== undefined ||
        (!PARALLEL_EDIT_BUILTIN_TOOLS.has(descriptor.name) && descriptor.name !== "replace_in_files")
      ) return;
      const prepared = await prepareEdit(descriptor.name, args, {
        workspace: session.workspace,
        config: this.rt.context.configForSession(session),
        signal,
      });
      edit = prepared;
      const preview = prepared.preview ?? prepared.result.acpContent;
      if (preview !== undefined) {
        permissionRequest.content = preview;
        const missing = preview.some((block) => block.type === "content" && block.content.type === "text" &&
          block.content.text.startsWith("Overwrite without diff:"));
        const partial = preview.some((block) => block.type === "content" && block.content.type === "text" &&
          block.content.text.startsWith("Partial preview:"));
        if (missing || partial) {
          permissionRequest.title = (missing ? "Overwrite existing file without original preview: " : "Partial preview, changes omitted: ") + descriptor.title;
        }
      }
    };
    const requestPermissionWithPreSpawn = async (): Promise<string | undefined> => {
      try {
        await ensureEditPreview();
        const denied = await this.rt.toolPermissions.requestToolPermission(
          permissionRequest,
          host,
          permissionSignal,
          { suppressCancelUpdate: () => preSpawnCancelled && !signal.aborted },
        );
        if (preSpawnCancelled && !signal.aborted) return await finishPreSpawnCancel();
        if (denied !== undefined && isForegroundCommand) {
          session.shellJobs.unregisterForeground(call.id);
        }
        return denied;
      } catch (error) {
        if (
          preSpawnCancelled &&
          !signal.aborted &&
          (isAbortError(error) || error instanceof CancelledWithOutputError)
        ) {
          return await finishPreSpawnCancel();
        }
        if (isForegroundCommand) {
          session.shellJobs.unregisterForeground(call.id);
        }
        throw error;
      }
    };
    const needsPermission = (): boolean =>
      descriptor.requiresPermission &&
      (descriptor.explicitApproval === true ||
        (session.fullAccess !== true &&
          !(webFetchSite !== undefined && session.approvedWebSites?.has(webFetchSite))));
    const rememberApprovedWebSite = async (): Promise<void> => {
      if (webFetchSite === undefined) return;
      const owner = session.approvedWebSitesOwner ?? session;
      owner.approvedWebSites ??= new Set();
      session.approvedWebSites = owner.approvedWebSites;
      if (owner.approvedWebSites.has(webFetchSite)) return;
      owner.approvedWebSites.add(webFetchSite);
      if (session.deleted !== true) {
        await this.rt.core.persistSessionAsync(session, host);
      }
      if (owner !== session && owner.deleted !== true) {
        await this.rt.core.persistSessionAsync(owner);
      }
    };
    let explicitlyApproved = false;
    if (needsPermission()) {
      const denied = await requestPermissionWithPreSpawn();
      if (denied !== undefined) return denied;
      explicitlyApproved = true;
      await rememberApprovedWebSite();
    }

    if (preSpawnCancelled && !signal.aborted) return await finishPreSpawnCancel();
    await host.emit({
      type: "tool_call_update",
      toolCallId: call.id,
      status: "in_progress",
    });
    if (!explicitlyApproved && needsPermission()) {
      const denied = await requestPermissionWithPreSpawn();
      if (denied !== undefined) return denied;
      explicitlyApproved = true;
      await rememberApprovedWebSite();
    }
    if (preSpawnCancelled && !signal.aborted) return await finishPreSpawnCancel();

    if (descriptor.name === "shell" && explicitlyApproved) {
      try {
        const previewStore = session.gitPreviews ?? (session.gitPreviews = new Map());
        const command = typeof args.command === "string" ? args.command : "";
        const background = args.background === true;
        const persistent = args.persistent === true;
        const yieldMs = typeof args.yield_ms === "number" ? args.yield_ms : undefined;
        const timeoutMs = this.rt.context.configForSession(session).shellTimeoutMs;
        let staleAfterApproval = false;
        if (verifiedGitPreview !== undefined) {
          const stillFresh = await isVerifiedGitPreviewStillFresh(
            verifiedGitPreview,
            session.workspace,
            timeoutMs,
            permissionSignal,
          );
          staleAfterApproval = !stillFresh;
        } else {
          staleAfterApproval = true;
        }
        if (staleAfterApproval) {
          const refreshed = await evaluateGitCommandPreview({
            sessionId: session.id,
            workspace: session.workspace,
            command,
            background,
            persistent,
            ...(yieldMs === undefined ? {} : { yieldMs }),
            ...(verifiedGitPreview === undefined
              ? {}
              : {
                  notice:
                    "Repository state changed while waiting for approval. Review the refreshed preview before proceeding.",
                }),
            timeoutMs,
            signal: permissionSignal,
            store: previewStore,
          });
          if (refreshed.action === "preview") {
            if (isForegroundCommand) {
              session.shellJobs.unregisterForeground(call.id);
            }
            if (toolMetadata !== undefined) {
              toolMetadata.pausedForPreview = true;
            }
            const finalOutput =
              beforeHook.output.trim().length > 0
                ? `${refreshed.output}\n\n${beforeHook.output.trim()}`
                : refreshed.output;
            await host.emit({
              type: "tool_call_update",
              toolCallId: call.id,
              status: "completed",
              content: textUpdate(finalOutput),
              rawOutput: refreshed.rawOutput,
            });
            return finalOutput;
          }
        }
      } catch (error) {
        if (preSpawnCancelled && !signal.aborted && isAbortError(error)) {
          return await finishPreSpawnCancel();
        }
        if (isForegroundCommand) {
          session.shellJobs.unregisterForeground(call.id);
        }
        if (signal.aborted) {
          await host.emit({
            type: "tool_call_update",
            toolCallId: call.id,
            status: "failed",
            content: textUpdate("Cancelled."),
          });
          throw abortError();
        }
        const message = errorMessage(error);
        await host.emit({
          type: "tool_call_update",
          toolCallId: call.id,
          status: "failed",
          content: textUpdate(`Error: ${message}`),
        });
        return `Error: ${message}`;
      }
    }
    if (preSpawnCancelled && !signal.aborted) return await finishPreSpawnCancel();

    let pendingOutput: Promise<void> = Promise.resolve();
    let checkpointWarning: string | undefined;
    let completedResult: Awaited<ReturnType<typeof executeTool>> | undefined;
    let emittedTerminalUpdate = false;
    // Clients replace a tool call's content on every update, so each one carries the recent output
    // so far. They are grouped because PowerShell writes one line at a time.
    let recentOutput = "";
    let unsentOutput = "";
    let unsentStdout = "";
    let unsentStderr = "";
    let outputTimer: NodeJS.Timeout | undefined;
    const sendOutput = (): void => {
      clearTimeout(outputTimer);
      outputTimer = undefined;
      if (unsentOutput.length === 0 && unsentStdout.length === 0 && unsentStderr.length === 0) return;
      const content = textUpdate(recentOutput);
      const delta = unsentOutput;
      const stdoutDelta = unsentStdout;
      const stderrDelta = unsentStderr;
      unsentOutput = "";
      unsentStdout = "";
      unsentStderr = "";
      pendingOutput = pendingOutput
        .then(() =>
          host.emit({
            type: "tool_call_update",
            toolCallId: call.id,
            status: "in_progress",
            content,
            rawOutput: {
              commandId: call.id,
              delta,
              ...(stdoutDelta.length > 0 ? { stdoutDelta } : {}),
              ...(stderrDelta.length > 0 ? { stderrDelta } : {}),
            },
          }),
        )
        .catch(() => {
          // Streaming progress updates are best effort.
        });
    };
    try {
      throwIfAborted(signal);
      let executionArgs = args;
      if (
        descriptor.name === "run_snippet" &&
        descriptor.rawInput !== null &&
        typeof descriptor.rawInput === "object" &&
        typeof (descriptor.rawInput as { path?: unknown }).path === "string"
      ) {
        const approvedPath = (descriptor.rawInput as { path: string }).path;
        const currentResolved = session.workspace.resolve(approvedPath, "read");
        const same =
          process.platform === "win32"
            ? currentResolved.toLowerCase() === approvedPath.toLowerCase()
            : currentResolved === approvedPath;
        if (!same) {
          throw new Error(
            `Aborted run_snippet: approved path ${approvedPath} now resolves to a different location.`,
          );
        }
        executionArgs = { ...args, path: approvedPath };
      }
      const recorder = toolMetadata?.turnFiles;
      const commitFileEdit = recorder === undefined ? undefined :
        (paths: readonly string[], commit: () => Promise<void>, unrestorablePaths?: readonly string[]) =>
          recorder.record(paths, signal, commit, (warning) => {
            checkpointWarning = checkpointWarning === undefined ? warning : `${checkpointWarning}\n${warning}`;
            host.debug?.(warning);
          }, unrestorablePaths);
      if (edit !== undefined) {
        if (edit.paths !== undefined && commitFileEdit !== undefined) {
          const editPaths = edit.paths;
          const editUnrestorable = edit.unrestorablePaths;
          if (edit.commitWithCheckpoint !== undefined) {
            await edit.commitWithCheckpoint((mutate) => commitFileEdit(editPaths, mutate, editUnrestorable));
          } else {
            await commitFileEdit(editPaths, edit.commit, editUnrestorable);
          }
        } else {
          await edit.commit();
        }
      }
      const usesSavedShellOutput = descriptor.name === "shell" || descriptor.name === "run_snippet" || descriptor.name === "shell_output";
      const requestConfig = this.rt.context.sessionConfig(session);
      const gitRecovery = descriptor.name === "restore_git"
        ? await runGitBackupAction(this.rt, session, host, signal,
            args.action === "list" ? "list" : typeof args.backup_id === "string" ? args.backup_id : "latest", call.id)
        : undefined;
      let result = gitRecovery ?? edit?.result ?? await executeTool(descriptor.name, executionArgs, {
        workspace: session.workspace,
        config: this.rt.context.configForSession(session),
        supportsImages: modelSupportsImages(requestConfig, sentRequestModel(requestConfig)),
        supportsPdf: modelSupportsPdf(requestConfig, sentRequestModel(requestConfig)),
        supportsAudio: modelSupportsAudio(requestConfig, sentRequestModel(requestConfig)),
        signal,
        commitFileEdit,
        ...(commitApproval === undefined ? {} : { expectedGitCommitSnapshot: commitApproval.snapshot }),
        ...(descriptor.name === "web_fetch"
          ? {
              isWebSiteApproved: (siteKey: string) =>
                session.fullAccess === true || (session.approvedWebSites?.has(siteKey) ?? false),
            }
          : {}),
        jobs: session.shellJobs,
        commandId: call.id,
        ...(preSpawnAbort === undefined ? {} : { commandSignal: preSpawnAbort.signal }),
        shellOutputDirectory: usesSavedShellOutput ? this.rt.store.shellOutputDirectory(session.id) : undefined,
        loadedSkills: session.loadedSkills ?? [],
        discoveredSkills: session.discoveredSkills ?? [],
        remoteSkillCatalogs: session.remoteSkillCatalogs ?? [],
        ...(session.remoteSkillCatalogStatus === undefined
          ? {}
          : { remoteSkillCatalogStatus: session.remoteSkillCatalogStatus }),
        onOutput: (stream, text) => {
          let offset = 0;
          while (offset < text.length) {
            const remaining = LIVE_OUTPUT_DELTA_CHARS - unsentOutput.length;
            if (remaining <= 0) {
              sendOutput();
              continue;
            }
            const piece = text.slice(offset, offset + remaining);
            offset += piece.length;
            recentOutput = sliceTailChars(recentOutput + piece, LIVE_OUTPUT_CHARS);
            unsentOutput += piece;
            if (stream === "stdout") unsentStdout += piece;
            else unsentStderr += piece;
            if (unsentOutput.length >= LIVE_OUTPUT_DELTA_CHARS) {
              sendOutput();
            } else {
              outputTimer ??= setTimeout(sendOutput, LIVE_OUTPUT_INTERVAL_MS);
            }
          }
        },
      });
      sendOutput();
      await pendingOutput;
      completedResult = result;
      if (signal.aborted) {
        const extras = [beforeHook.output, checkpointWarning ?? "", "[Cancelled before post-tool hooks completed.]"]
          .filter((entry) => entry.trim().length > 0)
          .join("\n\n");
        const preservedOutput = `${result.output}\n\n${extras}`;
        emittedTerminalUpdate = true;
        await host.emit({
          type: "tool_call_update",
          toolCallId: call.id,
          status: result.isError ? "failed" : "completed",
          content: textUpdate(preservedOutput),
          rawOutput: result.rawOutput ?? { output: preservedOutput },
          ...(locations === undefined ? {} : { locations }),
        });
        throw new CancelledWithOutputError(preservedOutput);
      }
      const skillOutputLength = descriptor.name === "skill" && !result.isError ? result.output.length : undefined;
      const afterHook = await this.rt.extensions.runHooks(
        session,
        "afterTool",
        { tool_name: descriptor.name, tool_input: args, tool_output: result.output },
        signal,
      );
      const extras = [beforeHook.output, afterHook.output || afterHook.reason || "", checkpointWarning ?? ""]
        .filter((entry) => entry.trim().length > 0)
        .join("\n\n");
      if (extras.length > 0) {
        result = {
          ...result,
          output: `${result.output}\n\n${extras}`,
          acpContent:
            result.acpContent === undefined
              ? undefined
              : [...result.acpContent, { type: "content", content: { type: "text", text: extras } }],
        };
      }
      const imageCandidates: ToolAttachment[] = [...(result.images ?? [])];
      if (result.file !== undefined) imageCandidates.push(result.file);
      for (const block of result.acpContent ?? []) {
        if (block.type === "content" && block.content.type === "image") {
          imageCandidates.push(block.content);
        }
      }
      if (imageCandidates.length > 0) {
        const { acceptedData, omitted } = await this.rt.toolPermissions.reserveSessionImages(session, reservedImages, imageCandidates);
        if (result.file !== undefined && acceptedData.has(result.file.data)) pendingImages.push(result.file);
        const acceptedImages = result.images?.filter((image) => acceptedData.has(image.data));
        if (acceptedImages !== undefined) {
          pendingImages.push(...acceptedImages);
        }
        const filteredAcpContent = result.acpContent?.filter(
          (block) =>
            block.type !== "content" ||
            block.content.type !== "image" ||
            acceptedData.has(block.content.data),
        );
        if (omitted) {
          const omittedFile = result.file !== undefined && !acceptedData.has(result.file.data);
          const quotaNote = omittedFile ? TOOL_ATTACHMENT_QUOTA_OMISSION : TOOL_IMAGE_QUOTA_OMISSION;
          if (filteredAcpContent !== undefined) {
            filteredAcpContent.push({
              type: "content",
              content: { type: "text", text: quotaNote },
            });
          }
          const updatedOutput = truncateMiddle(`${result.output}\n${quotaNote}`, MAX_MODEL_OUTPUT_CHARS);
          const updatedRawOutput =
            result.rawOutput !== null &&
            typeof result.rawOutput === "object" &&
            !Array.isArray(result.rawOutput) &&
            "output" in result.rawOutput
              ? { ...(result.rawOutput as Record<string, unknown>), output: updatedOutput }
              : result.rawOutput;
          result = {
            ...result,
            output: updatedOutput,
            ...(acceptedImages === undefined ? {} : { images: acceptedImages }),
            ...(updatedRawOutput === undefined ? {} : { rawOutput: updatedRawOutput }),
            ...(filteredAcpContent === undefined ? {} : { acpContent: filteredAcpContent }),
          };
        } else if (filteredAcpContent !== undefined) {
          result = { ...result, acpContent: filteredAcpContent };
        }
      }
      const status = result.isError ? "failed" : "completed";
      if (toolMetadata !== undefined && !result.isError) {
        toolMetadata.success = true;
        toolMetadata.instructionTargets = result.instructionTargets;
      }
      if (descriptor.name === "skill" && !result.isError) {
        const raw = result.rawOutput as { id?: unknown; path?: unknown } | undefined;
        if (typeof raw?.id === "string" && typeof raw?.path === "string") {
          this.rt.context.recordLoadedSkill(session, raw.id, raw.path);
          if (toolMetadata !== undefined && skillOutputLength !== undefined) {
            toolMetadata.skillOutputLength = skillOutputLength;
          }
        }
      }
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status,
        content: toolResultForAcp(result),
        rawOutput: result.rawOutput ?? { output: result.output },
        ...(locations === undefined ? {} : { locations }),
      });
      return result.output;
    } catch (error) {
      sendOutput();
      await pendingOutput;
      if (isForegroundCommand && session.shellJobs.listForegroundIds().includes(call.id)) {
        session.shellJobs.finishForeground(call.id, signal.aborted ? "cancelled" : "failed");
      }
      if (emittedTerminalUpdate && error instanceof CancelledWithOutputError) {
        throw error;
      }
      if (signal.aborted) {
        if (completedResult !== undefined) {
          const extras = [beforeHook.output, checkpointWarning ?? "", "[afterTool hook cancelled]"]
            .filter((entry) => entry.trim().length > 0)
            .join("\n\n");
          const preservedOutput = `${completedResult.output}\n\n${extras}`;
          emittedTerminalUpdate = true;
          await host.emit({
            type: "tool_call_update",
            toolCallId: call.id,
            status: completedResult.isError ? "failed" : "completed",
            content: textUpdate(preservedOutput),
            rawOutput: completedResult.rawOutput ?? { output: preservedOutput },
            ...(locations === undefined ? {} : { locations }),
          });
          throw new CancelledWithOutputError(preservedOutput);
        }
        if (error instanceof AbortedToolResultError) {
          const preserved = error.result;
          const extras = [beforeHook.output, checkpointWarning ?? ""]
            .filter((entry) => entry.trim().length > 0)
            .join("\n\n");
          const finalOutput = extras.length > 0 ? `${preserved.output}\n\n${extras}` : preserved.output;
          const finalResult =
            extras.length > 0
              ? {
                  ...preserved,
                  output: finalOutput,
                  acpContent:
                    preserved.acpContent === undefined
                      ? undefined
                      : [...preserved.acpContent, { type: "content" as const, content: { type: "text" as const, text: extras } }],
                }
              : preserved;
          await host.emit({
            type: "tool_call_update",
            toolCallId: call.id,
            status: finalResult.isError ? "failed" : "completed",
            content: toolResultForAcp(finalResult),
            rawOutput: finalResult.rawOutput ?? { output: finalOutput },
            ...(locations === undefined ? {} : { locations }),
          });
          throw new CancelledWithOutputError(finalOutput);
        }
        const detailedAbort =
          error instanceof PartialRollbackError ||
          (isAbortError(error) && error.message.length > 0 && error.message !== "Aborted");
        const cancelNote = detailedAbort ? `Cancelled. ${error.message}` : "Cancelled.";
        const hasRecentOutput = recentOutput.trim().length > 0;
        if (hasRecentOutput || checkpointWarning !== undefined) {
          const preservedOutput = [hasRecentOutput ? recentOutput : "", cancelNote, checkpointWarning ?? ""]
            .filter((entry) => entry.length > 0)
            .join("\n\n");
          await host.emit({
            type: "tool_call_update",
            toolCallId: call.id,
            status: "failed",
            content: textUpdate(preservedOutput),
          });
          throw new CancelledWithOutputError(preservedOutput);
        }
        await host.emit({
          type: "tool_call_update",
          toolCallId: call.id,
          status: "failed",
          content: textUpdate(cancelNote),
        });
        throw abortError(detailedAbort ? error.message : "Aborted");
      }
      const message = [error instanceof CancelledWithOutputError ? error.output : `Error: ${errorMessage(error)}`, checkpointWarning]
        .filter(Boolean).join("\n\n");
      await host.emit({
        type: "tool_call_update",
        toolCallId: call.id,
        status: "failed",
        content: textUpdate(message),
      });
      if (error instanceof CancelledWithOutputError) {
        throw checkpointWarning === undefined ? error : new CancelledWithOutputError(message);
      }
      return message;
    }
  }
}
