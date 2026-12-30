import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { BYTES_PER_MB } from "../config/types.js";
import { removeTree } from "../fsCleanup.js";
import { renameWithWindowsRetry } from "../tools/edit/atomic.js";
import { canonicalizeForContainment, pathIsWithinRoot } from "../workspace.js";
import { sameEntry } from "./deletion.js";
import { copyItem, isGitPath, statIfPresent, type BinBatch, type BinCapture, type BinContext, type BinItem, type RecycleBin, type StagedEviction } from "./store.js";

export interface SelectedItem {
  batch: BinBatch;
  item: BinItem;
}
export type RestoreChoice = "replace" | "backup";

interface DestinationState {
  digest: string;
  rootChangedAt?: bigint;
  kind?: BinItem["kind"];
  bytes: number;
  parent: string;
  ancestors: Array<{ directory: string; identity?: string }>;
}

export interface RestorePlanItem extends SelectedItem {
  state: DestinationState;
}

function validateDestination(target: string, bin: RecycleBin): void {
  const parent = path.dirname(target);
  if (parent === target || isGitPath(target) ||
      pathIsWithinRoot(target, bin.root) || pathIsWithinRoot(bin.root, target) ||
      path.relative(parent, canonicalizeForContainment(parent)) !== "") {
    throw new Error(`The original location cannot be safely restored: ${target}`);
  }
}

async function destinationState(target: string, bin: RecycleBin): Promise<DestinationState> {
  validateDestination(target, bin);
  const ancestors: DestinationState["ancestors"] = [];
  let directory = path.dirname(target);
  let parent: string | undefined;
  while (true) {
    const stat = await statIfPresent(directory);
    if (stat !== undefined && !stat.isDirectory()) {
      throw new Error(`A parent of the original location is no longer a directory: ${directory}`);
    }
    if (stat !== undefined) parent ??= directory;
    ancestors.push({ directory, identity: stat && [stat.dev, stat.ino, stat.mode].join(":") });
    const next = path.dirname(directory);
    if (next === directory) break;
    directory = next;
  }
  const hash = createHash("sha256");
  let bytes = 0;
  let rootChangedAt: bigint | undefined;
  const visit = async (filePath: string) => {
    const stat = await statIfPresent(filePath);
    if (stat === undefined) return undefined;
    if (isGitPath(filePath)) {
      throw new Error(`Restore cannot replace a destination containing Git metadata: ${filePath}`);
    }
    const relative = path.relative(target, filePath);
    const identity = [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs];
    // The root's change time can change on rename. Track it separately for pre-move checks.
    if (relative === "") rootChangedAt = stat.ctimeNs;
    else identity.push(stat.ctimeNs);
    hash.update(JSON.stringify([relative, identity.map(String)]));
    let kind: BinItem["kind"];
    if (stat.isDirectory()) {
      kind = "folder";
      for (const name of (await fs.readdir(filePath)).sort()) {
        if (await visit(path.join(filePath, name)) === undefined) throw changed(target);
      }
    } else if (stat.isSymbolicLink()) {
      kind = "link";
      hash.update(JSON.stringify(await fs.readlink(filePath)));
    } else if (stat.isFile()) {
      kind = "file";
      const contents = createHash("sha256");
      for await (const chunk of createReadStream(filePath)) contents.update(chunk);
      hash.update(contents.digest());
      bytes += Number(stat.size);
    } else {
      throw new Error(`The original location contains an unsupported special file: ${filePath}`);
    }
    if (!sameEntry(await statIfPresent(filePath), stat)) throw changed(target);
    return kind;
  };
  const kind = await visit(target);
  return { digest: hash.digest("hex"), rootChangedAt, kind, bytes, parent: parent!, ancestors };
}

function changed(target: string): Error {
  return new Error(`The destination changed while you were confirming. Review the restore again for ${target}.`);
}

async function prepareEmptyDestination(target: string, bin: RecycleBin): Promise<() => Promise<void>> {
  const empty = await destinationState(target, bin);
  if (empty.kind !== undefined) throw changed(target);
  return async () => {
    const live = await destinationState(target, bin);
    if (live.kind !== undefined || JSON.stringify(live.ancestors) !== JSON.stringify(empty.ancestors)) {
      throw changed(target);
    }
  };
}

function sameDestinationContent(before: DestinationState, after: DestinationState): boolean {
  return before.digest === after.digest && before.rootChangedAt === after.rootChangedAt;
}

async function installFile(incoming: string, target: string): Promise<boolean> {
  try {
    await fs.link(incoming, target);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOTSUP" && code !== "EOPNOTSUPP" && code !== "EPERM" && code !== "ENOSYS") throw error;
    await fs.copyFile(incoming, target, constants.COPYFILE_EXCL);
    return false;
  }
}

export async function prepareRestore(bin: RecycleBin, selected: SelectedItem[]): Promise<RestorePlanItem[]> {
  const paths = selected.map(({ item }) => item.original);
  for (const [index, target] of paths.entries()) {
    if (paths.some((other, otherIndex) => index !== otherIndex &&
        (pathIsWithinRoot(target, other) || pathIsWithinRoot(other, target)))) {
      throw new Error("The selection includes overlapping destinations. Restore those items separately.");
    }
  }
  const plan: RestorePlanItem[] = [];
  for (const entry of selected) {
    plan.push({ ...entry, state: await destinationState(entry.item.original, bin) });
  }
  return plan;
}

export async function restore(
  bin: RecycleBin,
  plan: RestorePlanItem[],
  choices: ReadonlyMap<string, RestoreChoice>,
  context: BinContext,
  days: number,
  assertIdle: () => Promise<void>,
  maxTotalBytes?: number,
): Promise<string[]> {
  const staged: Array<{
    item: RestorePlanItem;
    dir: string;
    displaced: boolean;
    displacedState?: DestinationState;
    installed: boolean;
    installedDigest?: string;
  }> = [];
  const createdParents: string[] = [];
  const backups: BinBatch[] = [];
  const byBatch = new Map<BinBatch, Set<string>>();
  for (const { batch, item } of plan) {
    const ids = byBatch.get(batch) ?? new Set<string>();
    ids.add(item.id);
    byBatch.set(batch, ids);
  }
  let eviction: StagedEviction | undefined;
  let restoreCleanup: string | undefined;
  const notices: string[] = [];
  const verifyAll = async () => {
    for (const { item, state } of plan) {
      const live = await destinationState(item.original, bin);
      if (!sameDestinationContent(state, live) || JSON.stringify(live.ancestors) !== JSON.stringify(state.ancestors)) {
        throw changed(item.original);
      }
    }
    await assertIdle();
  };
  await verifyAll();
  try {
    for (const entry of plan) {
      const dir = await fs.mkdtemp(path.join(entry.state.parent, ".pocket-restore-"));
      staged.push({ item: entry, dir, displaced: false, installed: false });
      const stored = path.join(entry.batch.directory, entry.item.name);
      const stat = await statIfPresent(stored);
      const kind = stat?.isDirectory() ? "folder" : stat?.isSymbolicLink() ? "link" : stat?.isFile() ? "file" : undefined;
      if (kind !== entry.item.kind) throw new Error("A selected item is no longer available in the Recycle Bin.");
      await copyItem(stored, path.join(dir, "incoming"));
    }
    const backupsByProject = new Map<string, BinCapture[]>();
    for (const { batch, item, state } of plan) {
      if (state.kind === undefined || choices.get(item.id) !== "backup") continue;
      const project = batch.context.project;
      const captures = backupsByProject.get(project) ?? [];
      captures.push({ original: item.original, kind: state.kind, bytes: state.bytes, excluded: new Set<string>() });
      backupsByProject.set(project, captures);
    }
    if (backupsByProject.size > 0) {
      const backupBytes = [...backupsByProject.values()].flat().reduce((sum, item) => sum + item.bytes, 0);
      const restoredBytes = plan.reduce((sum, { item }) => sum + item.bytes, 0);
      if (maxTotalBytes !== undefined && backupBytes > maxTotalBytes) {
        const sizeMb = Number((backupBytes / BYTES_PER_MB).toFixed(2));
        const limitMb = Number((maxTotalBytes / BYTES_PER_MB).toFixed(2));
        throw new Error(
          `The current items (${sizeMb} MB) exceed the Recycle Bin total size limit of ${limitMb} MB and cannot be backed up. Raise the Recycle Bin total size limit or choose Replace instead.`,
        );
      }
      if (maxTotalBytes === undefined) {
        await bin.prune(days, Date.now(), new Set(plan.map(({ batch }) => batch.directory)));
      } else {
        eviction = await bin.stageEviction(days, Date.now(), new Set(plan.map(({ batch }) => batch.directory)), {
          maxTotalBytes,
          reserveBytes: backupBytes - restoredBytes,
        });
        if (!eviction.canFit) {
          const limitMb = Number((maxTotalBytes / BYTES_PER_MB).toFixed(2));
          throw new Error(
            `Could not free enough space within the Recycle Bin total size limit of ${limitMb} MB to back up the current items. Raise the Recycle Bin total size limit or choose Replace instead.`,
          );
        }
      }
      for (const [project, captures] of backupsByProject) {
        backups.push(await bin.capture({ ...context, project }, captures, verifyAll));
      }
    }
    await verifyAll();
    for (const stage of staged) {
      const { item, state } = stage.item;
      // Another restore in this selection may have created shared parent directories.
      const current = await destinationState(item.original, bin);
      if (!sameDestinationContent(state, current) ||
          current.ancestors.some(({ directory, identity }, index) => identity !== state.ancestors[index]?.identity &&
            !createdParents.includes(directory))) {
        throw changed(item.original);
      }
      await assertIdle();
      const missing: string[] = [];
      for (let parent = path.dirname(item.original); parent !== current.parent; parent = path.dirname(parent)) {
        missing.unshift(parent);
      }
      for (const parent of missing) {
        await fs.mkdir(parent);
        createdParents.push(parent);
      }
      validateDestination(item.original, bin);
      if (state.kind !== undefined) {
        const displaced = path.join(stage.dir, "previous");
        await renameWithWindowsRetry(item.original, displaced, {
          verifyBeforeFirstAttempt: true,
          verifyUnchanged: async () => {
            await assertIdle();
            const live = await destinationState(item.original, bin);
            if (!sameDestinationContent(state, live) || JSON.stringify(live.ancestors) !== JSON.stringify(current.ancestors)) {
              throw changed(item.original);
            }
          },
        });
        stage.displaced = true;
        stage.displacedState = await destinationState(displaced, bin);
        if (stage.displacedState.digest !== state.digest) throw changed(item.original);
      }
      const incoming = path.join(stage.dir, "incoming");
      const verifyEmpty = await prepareEmptyDestination(item.original, bin);
      stage.installedDigest = (await destinationState(incoming, bin)).digest;
      await renameWithWindowsRetry(incoming, item.original, {
        // The exclusive install for files preserves the no-overwrite guarantee.
        renameFn: item.kind === "file" ? async (from, to) => {
          if (!await installFile(from, to)) {
            // An exclusive copy has a new inode. Rollback cannot prove it still owns that path.
            stage.installedDigest = undefined;
          }
        } : undefined,
        verifyUnchanged: async () => {
          await assertIdle();
          await verifyEmpty();
        },
        verifyBeforeFirstAttempt: true,
      });
      stage.installed = true;
    }
    if (eviction !== undefined) {
      restoreCleanup = await bin.saveRestoreCleanup(byBatch);
    }
  } catch (error) {
    for (const stage of staged.toReversed()) {
      const target = stage.item.item.original;
      try {
        validateDestination(target, bin);
        const rollback = path.join(stage.dir, "rollback");
        if (stage.installed) {
          await renameWithWindowsRetry(target, rollback, {
            verifyBeforeFirstAttempt: true,
            verifyUnchanged: async () => {
              if (stage.installedDigest === undefined || (await destinationState(target, bin)).digest !== stage.installedDigest) {
                throw changed(target);
              }
            },
          });
          // An edit between the check and move can still reach the displaced inode.
          if ((await destinationState(rollback, bin)).digest !== stage.installedDigest) {
            const verifyEmpty = await prepareEmptyDestination(target, bin);
            await renameWithWindowsRetry(rollback, target, { verifyBeforeFirstAttempt: true, verifyUnchanged: verifyEmpty });
            throw changed(target);
          }
        }
        if (stage.displaced) {
          const verifyEmpty = await prepareEmptyDestination(target, bin);
          await renameWithWindowsRetry(path.join(stage.dir, "previous"), target, {
            verifyBeforeFirstAttempt: true,
            verifyUnchanged: verifyEmpty,
          });
        }
        if (stage.installed && (await destinationState(rollback, bin)).digest !== stage.installedDigest) throw changed(target);
        await removeTree(stage.dir);
      } catch {
        notices.push(`Restore rollback needs attention at ${stage.dir}.`);
      }
    }
    for (const directory of createdParents.toReversed()) await fs.rmdir(directory).catch(() => {});
    await eviction?.rollback();
    if (notices.length === 0) {
      for (const backup of backups) {
        await bin.removeBatch(backup.directory).catch(() => {
          notices.push(`A backup from the cancelled restore remains at ${backup.directory}.`);
        });
      }
    }
    if (notices.length > 0) {
      throw new Error([error instanceof Error ? error.message : String(error), ...notices].join(" "));
    }
    throw error;
  }

  for (const stage of staged) {
    if (stage.displacedState !== undefined) {
      const previous = path.join(stage.dir, "previous");
      const live = await destinationState(previous, bin).catch(() => undefined);
      if (live === undefined || !sameDestinationContent(stage.displacedState, live)) {
        notices.push(`The displaced item changed or could not be verified. Recover it at ${previous}.`);
        continue;
      }
    }
    await removeTree(stage.dir).catch(() => {
      notices.push(`Temporary files from the restore remain at ${stage.dir}.`);
    });
  }
  await eviction?.commit();
  const notifyCleanupFailure = () => {
    notices.push("Restored items could not be removed from the Recycle Bin.");
  };
  if (restoreCleanup !== undefined) {
    await bin.finishRestoreCleanup(restoreCleanup).catch(notifyCleanupFailure);
  } else {
    for (const [batch, ids] of byBatch) {
      await bin.consume(batch, ids).catch(notifyCleanupFailure);
    }
  }
  return notices;
}
