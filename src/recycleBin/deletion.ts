import type { BigIntStats } from "node:fs";
import * as path from "node:path";
import { throwIfAborted } from "../abort.js";
import { pathIsWithinRoot } from "../workspace.js";
import { isGitPath, RecycleBin, statIfPresent, type BinCapture, type BinContext } from "./store.js";

export interface DeletionEntry {
  path: string;
  stat: BigIntStats;
}

export interface DeletionProtection {
  protect(
    groups: readonly (readonly DeletionEntry[])[],
    verify: (entry: DeletionEntry) => void | Promise<void>,
    commit: () => Promise<void>,
  ): Promise<void>;
}

export function sameEntry(a: BigIntStats | undefined, b: BigIntStats): boolean {
  return a !== undefined && a.dev === b.dev && a.ino === b.ino && a.mode === b.mode &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.size === b.size;
}

export function deletionProtection(options: {
  bin: RecycleBin;
  roots: readonly string[];
  context: () => Promise<BinContext>;
  days: number;
  maxBytes?: number;
  oversize: (entry: DeletionEntry) => Promise<"keep" | "delete">;
  signal: AbortSignal;
}): DeletionProtection {
  const { bin, signal, roots, maxBytes } = options;
  return {
    async protect(groups, verify, commit) {
      const captures: BinCapture[] = [];
      const eligibleGroups: Array<readonly DeletionEntry[]> = [];
      if (groups.some((group) => pathIsWithinRoot(bin.root, group[0]!.path) || pathIsWithinRoot(group[0]!.path, bin.root))) {
        throw new Error("Cannot delete a path that overlaps private application storage.");
      }
      for (const entries of groups) {
        const target = entries[0]!;
        if (isGitPath(target.path)) continue;
        const excluded = new Set<string>();
        let bytes = 0;
        for (const entry of entries) {
          throwIfAborted(signal);
          if (isGitPath(entry.path)) continue;
          if (!entry.stat.isFile() && !entry.stat.isDirectory() && !entry.stat.isSymbolicLink()) {
            throw new Error("This deletion contains a special file that cannot be safely saved.");
          }
          const size = entry.stat.isFile() ? Number(entry.stat.size) : 0;
          if (maxBytes !== undefined && size > maxBytes) {
            const choice = await options.oversize(entry);
            if (choice === "delete") {
              excluded.add(entry.path);
              continue;
            }
          }
          bytes += size;
        }
        if (excluded.has(target.path)) continue;
        eligibleGroups.push(entries);
        captures.push({
          original: target.path,
          kind: target.stat.isDirectory() ? "folder" : target.stat.isSymbolicLink() ? "link" : "file",
          bytes,
          excluded,
        });
      }
      throwIfAborted(signal);
      if (captures.length === 0) return commit();
      if (roots.some((root) => pathIsWithinRoot(bin.root, root))) {
        throw new Error("Private application storage must be outside the workspace. Change the Session Data Folder in Settings.");
      }
      let verificationFailure: { error: unknown } | undefined;
      const verifyAll = async () => {
        try {
          for (const group of groups) {
            for (const entry of group) {
              throwIfAborted(signal);
              await verify(entry);
            }
          }
        } catch (error) {
          verificationFailure = { error };
          throw error;
        }
      };
      const context = await options.context();
      let committing = false;
      await bin.locked(async () => {
        await bin.prune(options.days);
        await verifyAll();
        const batch = await bin.capture(context, captures, verifyAll);
        try {
          committing = true;
          await commit();
        } catch (error) {
          // Keep the saved copy of anything the operation may have removed.
          const intact = new Set<string>();
          for (const [index, group] of eligibleGroups.entries()) {
            let unchanged = true;
            for (const entry of group) {
              if (!sameEntry(await statIfPresent(entry.path).catch(() => undefined), entry.stat)) {
                unchanged = false;
                break;
              }
            }
            if (unchanged) intact.add(batch.items[index]!.id);
          }
          await bin.consume(batch, intact).catch(() => {});
          throw error;
        }
      }, signal).catch((error: unknown) => {
        throwIfAborted(signal);
        if (verificationFailure !== undefined) throw verificationFailure.error;
        if (!committing) {
          throw new Error("Could not safely save the items before deletion. Nothing was deleted.");
        }
        throw error;
      });
    },
  };
}
