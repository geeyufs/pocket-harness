import * as path from "node:path";
import { abortError, throwIfAborted } from "../abort.js";
import { canonicalSkillPathKey, downloadRemoteSkill, isCachedRemoteSkillPath, isSkillCatalogUrl, isTopLevelSkillPath, loadSkill, loadSkillsByPaths, parseSkillFile, remoteSkillCacheDir, skillPathKey } from "../extensibility.js";
import type { ToolContext, ToolContent, ToolKind, ToolResult } from "../types.js";
import { AbortedToolResultError, boundRawOutputText, errorMessage, parseArguments, readError, requiredString, stringArg, textContent, ToolInputError } from "./common.js";
import { toolApplyPatch } from "./edit/patch.js";
import { toolReadFile } from "./read/file.js";
import { toolListDir } from "./read/listDir.js";
import { toolSearchFiles } from "./search/files.js";
import { toolGlob } from "./search/glob.js";
import { PartialRollbackError } from "./edit/atomic.js";
import { type PreparedEdit, prepareFileDeletion, prepareFileTransfer, toolEditBatch, toolEditFile, toolWriteFile } from "./edit/ops.js";
import { toolResolveConflicts } from "./edit/conflicts.js";
import { toolReplaceInFiles } from "./edit/replaceInFiles.js";
import { toolJobInput, toolJobKill, toolJobList, toolJobOutput, toolJobWait, toolShellOutput } from "./shell/jobs.js";
import { toolRunScript, toolShell } from "./shell/script.js";
import { toolInspectGit } from "./git/inspect.js";
import { toolGitWrite } from "./git/write.js";
import { toolWebFetch } from "./web/fetch.js";
import { isTransientWebError } from "./web/http.js";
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
      case "git_write":
        return await toolGitWrite(args, context);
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
      case "apply_patch":
      case "resolve_conflicts":
      case "replace_in_files": {
        const edit = await prepareEdit(name, args, context);
        if (edit.descriptor?.explicitApproval) {
          throw new ToolInputError("This deletion requires an interactive client to approve the preview.");
        }
        if (context.commitFileEdit !== undefined && edit.paths !== undefined) {
          if (edit.commitWithCheckpoint !== undefined) {
            await edit.commitWithCheckpoint((mutate) => context.commitFileEdit!(edit.paths!, mutate, edit.unrestorablePaths));
          } else {
            await context.commitFileEdit(edit.paths, edit.commit, edit.unrestorablePaths);
          }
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
      case "job_input":
        return await toolJobInput(args, context);
      case "job_kill":
        return toolJobKill(args, context);
      case "job_list":
        return toolJobList(context);
      case "skill": {
        const id = requiredString(args, "id").trim();
        const skillPath = stringArg(args, "path", { optional: true });
        const normalized = id.toLowerCase();
        const skillOptions = {
          ...(context.config?.skills === undefined ? {} : { configuredSkills: context.config.skills }),
          ...(context.config?.dataDir === undefined ? {} : { dataDir: context.config.dataDir }),
          ...(context.remoteSkillCatalogs === undefined
            ? {}
            : { remoteSkillCatalogs: context.remoteSkillCatalogs }),
          ...(context.remoteSkillCatalogStatus === undefined
            ? {}
            : { remoteSkillCatalogStatus: context.remoteSkillCatalogStatus }),
        };
        const matchingSubfolderPaths = [
          ...new Set(
            (context.discoveredSkills ?? [])
              .filter(
                (entry) =>
                  !isTopLevelSkillPath(context.workspace.roots, entry.path, undefined, skillOptions) &&
                  (entry.id.toLowerCase() === normalized ||
                    entry.name.toLowerCase() === normalized),
              )
              .map((entry) => entry.path),
          ),
        ];
        const matchingRemoteCatalog = (context.remoteSkillCatalogs ?? []).find(
          (entry) =>
            entry.id.toLowerCase() === normalized || entry.name.toLowerCase() === normalized,
        );
        const downloadCatalogEntry = async (entry: NonNullable<typeof matchingRemoteCatalog>) => {
          const dataDir = context.config?.dataDir;
          if (dataDir === undefined || dataDir.length === 0) {
            throw new Error(`Cannot cache remote skill "${entry.id}" without a configured dataDir.`);
          }
          try {
            return await downloadRemoteSkill(entry, parseSkillFile, {
              dataDir,
              allowLocalWebRequests: context.config?.allowLocalWebRequests === true,
              signal: context.signal,
            });
          } catch (error) {
            // Fall back to an already-cached copy from this active catalog ONLY on typed
            // transient transport/outage errors (never on 4xx denials, local-network blocks,
            // redirect blocks, or validation failures).
            if (isTransientWebError(error)) {
              const cachedPath = path.join(
                remoteSkillCacheDir(dataDir, entry.catalogUrl, entry.skillDirName),
                "SKILL.md",
              );
              const cached = loadSkillsByPaths(
                context.workspace.roots,
                [cachedPath],
                undefined,
                undefined,
                skillOptions,
              ).get(cachedPath);
              if (
                cached !== undefined &&
                (cached.id.toLowerCase() === entry.id.toLowerCase() ||
                  cached.name.toLowerCase() === entry.name.toLowerCase())
              ) {
                return cached;
              }
            }
            throw error;
          }
        };
        let skill;
        if (skillPath === undefined) {
          const liveMatches = new Map<
            string,
            | { kind: "local"; skill: NonNullable<ReturnType<typeof loadSkill>> }
            | { kind: "remote"; entry: NonNullable<typeof matchingRemoteCatalog> }
          >();
          const topLevelSkill = loadSkill(context.workspace.roots, id, undefined, skillOptions);
          if (topLevelSkill !== undefined) {
            liveMatches.set(canonicalSkillPathKey(topLevelSkill.path), {
              kind: "local",
              skill: topLevelSkill,
            });
          } else if (matchingRemoteCatalog !== undefined) {
            liveMatches.set(matchingRemoteCatalog.virtualPath, {
              kind: "remote",
              entry: matchingRemoteCatalog,
            });
          } else if (
            context.config?.dataDir !== undefined &&
            context.remoteSkillCatalogStatus !== undefined
          ) {
            // When a remote catalog is transiently unavailable (offline), fall back to any valid
            // cached remote skill already carried in discoveredSkills or loadedSkills (e.g. inherited
            // by a subagent). Never fall back when the catalog was reachable and omitted the skill.
            const cachedRemotePaths = [
              ...new Set(
                [...(context.discoveredSkills ?? []), ...(context.loadedSkills ?? [])]
                  .filter(
                    (entry) =>
                      (entry.id.toLowerCase() === normalized ||
                        ("name" in entry &&
                          typeof entry.name === "string" &&
                          entry.name.toLowerCase() === normalized)) &&
                      isCachedRemoteSkillPath(
                        entry.path,
                        context.config.dataDir,
                        context.config.skills,
                        context.remoteSkillCatalogs,
                        context.remoteSkillCatalogStatus,
                      ),
                  )
                  .map((entry) => entry.path),
              ),
            ];
            if (cachedRemotePaths.length > 0) {
              const reloadedCached = loadSkillsByPaths(
                context.workspace.roots,
                cachedRemotePaths,
                undefined,
                undefined,
                skillOptions,
              );
              for (const loaded of reloadedCached.values()) {
                if (
                  loaded.id.toLowerCase() === normalized ||
                  loaded.name.toLowerCase() === normalized
                ) {
                  liveMatches.set(canonicalSkillPathKey(loaded.path), {
                    kind: "local",
                    skill: loaded,
                  });
                }
              }
            }
          }
          if (matchingSubfolderPaths.length > 0) {
            const reloaded = loadSkillsByPaths(
              context.workspace.roots,
              matchingSubfolderPaths,
              undefined,
              undefined,
              skillOptions,
            );
            for (const loaded of reloaded.values()) {
              if (
                loaded.id.toLowerCase() === normalized ||
                loaded.name.toLowerCase() === normalized
              ) {
                liveMatches.set(canonicalSkillPathKey(loaded.path), {
                  kind: "local",
                  skill: loaded,
                });
              }
            }
          }
          const matchedEntries = [...liveMatches.values()];
          if (matchedEntries.length > 1) {
            const paths = matchedEntries.map((m) =>
              m.kind === "local" ? m.skill.path : m.entry.virtualPath,
            );
            throw new Error(
              `Multiple discovered skills match "${id}". Pass path to choose one: ${paths.join(", ")}`,
            );
          }
          const sole = matchedEntries[0];
          if (sole !== undefined) {
            skill = sole.kind === "local" ? sole.skill : await downloadCatalogEntry(sole.entry);
          }
        } else {
          if (isSkillCatalogUrl(skillPath)) {
            const remoteMatch = (context.remoteSkillCatalogs ?? []).find(
              (entry) => entry.virtualPath === skillPath,
            );
            if (remoteMatch === undefined) {
              throw new Error("Skill path was not loaded in this session (or discovered as a subfolder skill).");
            }
            if (
              remoteMatch.id.toLowerCase() !== normalized &&
              remoteMatch.name.toLowerCase() !== normalized
            ) {
              throw new Error(`Skill at the requested path does not match id "${id}".`);
            }
            skill = await downloadCatalogEntry(remoteMatch);
          } else {
            let knownPath =
              (context.loadedSkills ?? []).some((entry) => entry.path === skillPath) ||
              (context.discoveredSkills ?? []).some((entry) => entry.path === skillPath);
            // Also accept a cached remote skill path if it matches an active remote catalog entry for this id.
            if (!knownPath && context.config?.dataDir !== undefined) {
              const requestedKey = skillPathKey(skillPath);
              knownPath = (context.remoteSkillCatalogs ?? []).some((remote) => {
                if (
                  remote.id.toLowerCase() !== normalized &&
                  remote.name.toLowerCase() !== normalized
                ) {
                  return false;
                }
                const expectedCachedPath = path.join(
                  remoteSkillCacheDir(context.config.dataDir, remote.catalogUrl, remote.skillDirName),
                  "SKILL.md",
                );
                return skillPathKey(expectedCachedPath) === requestedKey;
              });
            }
            // Allow selecting a live top-level skill by path when it collides with a discovered subfolder skill.
            if (!knownPath && matchingSubfolderPaths.length > 0) {
              const topLevelSkill = loadSkill(context.workspace.roots, id, undefined, skillOptions);
              if (
                topLevelSkill !== undefined &&
                skillPathKey(topLevelSkill.path) === skillPathKey(skillPath)
              ) {
                const reloadedSubfolders = loadSkillsByPaths(
                  context.workspace.roots,
                  matchingSubfolderPaths,
                  undefined,
                  undefined,
                  skillOptions,
                );
                const hasSubfolderCollision = [...reloadedSubfolders.values()].some(
                  (loaded) =>
                    loaded.id.toLowerCase() === normalized ||
                    loaded.name.toLowerCase() === normalized,
                );
                if (hasSubfolderCollision) {
                  knownPath = true;
                }
              }
            }
            if (!knownPath) {
              throw new Error("Skill path was not loaded in this session (or discovered as a subfolder skill).");
            }
            skill = loadSkillsByPaths(
              context.workspace.roots,
              [skillPath],
              undefined,
              undefined,
              skillOptions,
            ).get(skillPath);
            if (
              skill !== undefined &&
              skill.id.toLowerCase() !== normalized &&
              skill.name.toLowerCase() !== normalized
            ) {
              throw new Error(`Skill at the requested path does not match id "${id}".`);
            }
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
            disableModelInvocation: skill.disableModelInvocation,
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
      case "message_parent":
        throw new ToolInputError(`${name} is handled by the agent loop.`);
      case "update_todos":
        throw new ToolInputError("update_todos is handled by the agent loop.");
      case "ask_user":
        throw new ToolInputError("ask_user requires an interactive client host.");
      case "restore_git":
        throw new ToolInputError("restore_git requires a session host.");
      case "diff_turn":
      case "restore_turn":
        throw new ToolInputError(`${name} requires an active session.`);
      default:
        throw new ToolInputError(`Unknown tool "${name}".`);
    }
  } catch (error) {
    if (context.signal.aborted) {
      if (error instanceof AbortedToolResultError) {
        throw error;
      }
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
    case "resolve_conflicts":
    case "replace_in_files":
    case "restore_turn":
    case "restore_git":
      return "edit";
    case "git_write":
    case "shell":
    case "run_snippet":
    case "job_wait":
    case "job_input":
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
    case "message_parent":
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
    case "resolve_conflicts": return toolResolveConflicts(args, context);
    case "replace_in_files": return toolReplaceInFiles(args, context);
    default: throw new Error("Expected a file edit.");
  }
}
