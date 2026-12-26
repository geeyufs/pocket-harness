import { abortError, throwIfAborted } from "../abort.js";
import { loadSkill, loadSkillsByPaths } from "../extensibility.js";
import type { ToolContext, ToolContent, ToolKind, ToolResult } from "../types.js";
import { boundRawOutputText, errorMessage, parseArguments, readError, requiredString, stringArg, textContent, ToolInputError } from "./common.js";
import { toolApplyPatch } from "./edit/patch.js";
import { toolReadFile } from "./read/file.js";
import { toolListDir } from "./read/listDir.js";
import { toolSearchFiles } from "./search/files.js";
import { toolGlob } from "./search/glob.js";
import { PartialRollbackError } from "./edit/atomic.js";
import { type PreparedEdit, prepareFileDeletion, prepareFileTransfer, toolEditBatch, toolEditFile, toolWriteFile } from "./edit/ops.js";
import { toolJobKill, toolJobList, toolJobOutput, toolJobWait, toolShellOutput } from "./shell/jobs.js";
import { toolRunScript, toolShell } from "./shell/script.js";
import { toolInspectGit } from "./git/inspect.js";
import { toolWebFetch } from "./web/fetch.js";
import { toolWebSearch } from "./web/search.js";

export async function executeTool(
  name: string,
  args: Record<string, unknown>,
  context: ToolContext,
): Promise<ToolResult> {
  try {
    throwIfAborted(context.signal);
    switch (name) {
      case "read_file":
        return await toolReadFile(args, context);
      case "list_dir":
        return await toolListDir(args, context);
      case "search_files":
        return await toolSearchFiles(args, context);
      case "glob":
        return await toolGlob(args, context);
      case "inspect_git":
        return await toolInspectGit(args, context);
      case "web_fetch":
        return await toolWebFetch(args, context);
      case "web_search":
        return await toolWebSearch(args, context);
      case "write_file":
      case "delete_file":
      case "move_file":
      case "copy_file":
      case "edit_file":
      case "edit_batch":
      case "apply_patch": {
        const edit = await prepareEdit(name, args, context);
        if (edit.descriptor?.explicitApproval) {
          throw new ToolInputError("Glob deletion requires an interactive client to confirm the matched paths.");
        }
        if (context.commitFileEdit !== undefined && edit.paths !== undefined) {
          await context.commitFileEdit(edit.paths, edit.commit);
        } else {
          await edit.commit();
        }
        return edit.result;
      }
      case "shell":
        return await toolShell(args, context);
      case "run_snippet":
        return await toolRunScript(args, context);
      case "shell_output":
        return await toolShellOutput(args, context);
      case "job_output":
        return toolJobOutput(args, context);
      case "job_wait":
        return await toolJobWait(args, context);
      case "job_kill":
        return toolJobKill(args, context);
      case "job_list":
        return toolJobList(context);
      case "skill": {
        const id = requiredString(args, "id").trim();
        const skillPath = stringArg(args, "path", { optional: true });
        let skill;
        if (skillPath === undefined) {
          skill = loadSkill(context.workspace.roots, id);
        } else {
          if (!(context.loadedSkills ?? []).some((entry) => entry.path === skillPath)) {
            throw new Error("Skill path was not loaded in this session.");
          }
          skill = loadSkillsByPaths(context.workspace.roots, [skillPath]).get(skillPath);
          if (skill !== undefined && skill.id.toLowerCase() !== id.toLowerCase()) {
            throw new Error(`Skill at the requested path does not match id "${id}".`);
          }
        }
        if (skill === undefined) {
          throw new Error(`Unknown skill "${id}".`);
        }
        const output = `Skill ${skill.id} (${skill.path}):\n\n${skill.body.trim()}`;
        return {
          output,
          isError: false,
          rawOutput: {
            id: skill.id,
            name: skill.name,
            path: skill.path,
            type: "text",
            text: boundRawOutputText(output),
          },
        };
      }
      case "subagent":
      case "subagent_status":
      case "subagent_wait":
      case "subagent_send":
      case "subagent_cancel":
      case "subagent_list":
        throw new ToolInputError(`${name} is handled by the agent loop.`);
      case "update_todos":
        throw new ToolInputError("update_todos is handled by the agent loop.");
      case "ask_user":
        throw new ToolInputError("ask_user requires an interactive client host.");
      case "diff_turn":
      case "restore_turn":
        throw new ToolInputError(`${name} requires an active session.`);
      default:
        throw new ToolInputError(`Unknown tool "${name}".`);
    }
  } catch (error) {
    if (context.signal.aborted) {
      if (error instanceof PartialRollbackError) {
        throw abortError(error.message);
      }
      throw abortError();
    }
    return readError(errorMessage(error));
  }
}

export function toolResultForAcp(result: ToolResult): ToolContent[] {
  if (result.acpContent !== undefined) return result.acpContent;
  return textContent(result.output);
}

export function parseToolArguments(raw: string | undefined): Record<string, unknown> {
  return parseArguments(raw);
}

export function toolKindForName(name: string): ToolKind {
  switch (name) {
    case "read_file":
    case "inspect_git":
    case "diff_turn":
      return "read";
    case "list_dir":
    case "search_files":
    case "web_search":
    case "glob":
      return "search";
    case "web_fetch":
      return "fetch";
    case "write_file":
    case "delete_file":
    case "move_file":
    case "copy_file":
    case "edit_file":
    case "edit_batch":
    case "apply_patch":
    case "restore_turn":
      return "edit";
    case "shell":
    case "run_snippet":
    case "job_wait":
    case "job_kill":
      return "execute";
    case "shell_output":
    case "job_output":
    case "job_list":
    case "subagent_status":
    case "subagent_list":
      return "read";
    case "skill":
      return "read";
    case "subagent":
    case "subagent_wait":
    case "subagent_send":
    case "subagent_cancel":
    case "update_todos":
      return "other";
    case "ask_user":
      return "other";
    default:
      return "other";
  }
}

export async function prepareEdit(name: string, args: Record<string, unknown>, context: ToolContext): Promise<PreparedEdit> {
  switch (name) {
    case "delete_file": return prepareFileDeletion(args, context);
    case "move_file":
    case "copy_file": return prepareFileTransfer(name, args, context);
    case "write_file": return toolWriteFile(args, context);
    case "edit_file": return toolEditFile(args, context);
    case "edit_batch": return toolEditBatch(args, context);
    case "apply_patch": return toolApplyPatch(args, context);
    default: throw new Error("Expected a file edit.");
  }
}
