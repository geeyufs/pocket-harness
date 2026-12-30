import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { z } from "zod";
import { activeProjectRoots, projectsOverlap, registerProjectRestore, RESTORE_BUSY } from "./activity.js";
import { prepareRestore, restore, type RestoreChoice, type RestorePlanItem, type SelectedItem } from "./restore.js";
import { RecycleBin, type BinContext } from "./store.js";

const idsSchema = z.array(z.uuid()).min(1);
const operationSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("empty") }),
  z.object({ action: z.literal("delete"), ids: idsSchema }),
  z.object({ action: z.literal("prepare"), ids: idsSchema }),
  z.object({ action: z.literal("restore"), confirmation: z.uuid(), choices: z.record(z.uuid(), z.enum(["replace", "backup", "skip"])) }),
  z.object({ action: z.literal("open-folder") }),
]);

export interface BrowserBinOptions {
  dataDir: () => string;
  days: () => number;
  maxTotalBytes?: () => number | undefined;
  context: () => Promise<BinContext>;
  isBusy: (affected: readonly string[]) => Promise<boolean>;
}

export class BrowserBin {
  private readonly confirmations = new Map<string, { expires: number; plan: RestorePlanItem[] }>();

  constructor(private readonly options: BrowserBinOptions) {}

  private affected(items: readonly SelectedItem[]): string[] {
    return [...new Set(items.flatMap(({ batch, item }) => [batch.context.project, item.original]))];
  }

  async list() {
    const bin = new RecycleBin(this.options.dataDir());
    const { batches, damaged } = await bin.locked(async () => {
      await bin.prune(this.options.days());
      return bin.scan();
    });
    const activeRoots = await activeProjectRoots();
    const isBusy = (location: string) => projectsOverlap([location], activeRoots) || this.options.isBusy([location]);
    const visible = await Promise.all(batches.filter((batch) => batch.items.length > 0).map(async (batch) => {
      const { directory: _, ...details } = batch;
      const busyIds = [];
      if (await isBusy(batch.context.project)) {
        busyIds.push(...batch.items.map((item) => item.id));
      } else {
        for (const item of batch.items) {
          if (await isBusy(item.original)) busyIds.push(item.id);
        }
      }
      return { ...details, busyIds };
    }));
    return { batches: visible, damaged };
  }

  async perform(input: unknown, openFolder: (folder: string) => Promise<void>) {
    const parsed = operationSchema.safeParse(input);
    if (!parsed.success) throw new Error("Invalid Recycle Bin request.");
    const action = parsed.data;
    const bin = new RecycleBin(this.options.dataDir());
    return bin.locked(async () => {
      if (action.action === "open-folder") {
        await openFolder(bin.root);
        return { ok: true };
      }
      const { batches, damaged } = await bin.scan();
      if (action.action === "empty") {
        await bin.removePendingStaging();
        let count = 0;
        for (const batch of batches) {
          await bin.removeBatch(batch.directory);
          count += batch.items.length;
        }
        for (const directory of damaged) await bin.removeBatch(directory);
        return damaged.length === 0 ? { count } : { count, damagedCount: damaged.length };
      }
      const byId = new Map(batches.flatMap((batch) => batch.items.map((item) => [item.id, { batch, item }] as const)));
      const select = (ids: readonly string[]) => [...new Set(ids)].map((id) => {
        const entry = byId.get(id);
        if (entry === undefined) throw new Error("The selection changed. Refresh the Recycle Bin and try again.");
        return entry;
      });
      if (action.action === "delete") {
        const selected = select(action.ids);
        const ids = new Set(selected.map(({ item }) => item.id));
        for (const batch of new Set(selected.map(({ batch }) => batch))) await bin.consume(batch, ids);
        return { count: selected.length };
      }
      const now = Date.now();
      for (const [key, confirmation] of this.confirmations) {
        if (confirmation.expires <= now) this.confirmations.delete(key);
      }
      if (action.action === "prepare") {
        const selected = select(action.ids);
        const affected = this.affected(selected);
        if (projectsOverlap(affected, await activeProjectRoots()) || await this.options.isBusy(affected)) {
          throw new Error(RESTORE_BUSY);
        }
        const plan = await prepareRestore(bin, selected);
        if (this.confirmations.size >= 20) this.confirmations.delete(this.confirmations.keys().next().value!);
        const confirmation = randomUUID();
        this.confirmations.set(confirmation, { expires: Date.now() + 10 * 60_000, plan });
        return {
          confirmation,
          items: plan.map(({ item, state }) => ({ id: item.id, original: item.original, existing: state.kind })),
        };
      }
      const confirmed = this.confirmations.get(action.confirmation);
      this.confirmations.delete(action.confirmation);
      if (confirmed === undefined) throw new Error("Restore confirmation expired. Review the selection again.");
      if (confirmed.plan.some(({ item, state }) => state.kind !== undefined && action.choices[item.id] === undefined)) {
        throw new Error("Choose how to handle every existing item before restoring.");
      }
      const pending = confirmed.plan.filter(({ item, state }) => state.kind === undefined || action.choices[item.id] !== "skip");
      const skipped = confirmed.plan.length - pending.length;
      if (pending.length === 0) return { count: 0, skipped, notices: [] };
      const selected = select(pending.map(({ item }) => item.id));
      const plan = pending.map((entry, index) => {
        const current = selected[index]!;
        if (path.relative(entry.batch.directory, current.batch.directory) !== "" ||
            JSON.stringify(entry.item) !== JSON.stringify(current.item)) {
          throw new Error("The selection changed. Review the restore again.");
        }
        return { ...current, state: entry.state };
      });
      const choices = new Map<string, RestoreChoice>();
      for (const { item } of plan) {
        const choice = action.choices[item.id];
        if (choice === "replace" || choice === "backup") choices.set(item.id, choice);
      }
      const affected = this.affected(plan);
      const context = await this.options.context();
      const release = await registerProjectRestore(affected);
      try {
        const notices = await restore(bin, plan, choices, context, this.options.days(), async () => {
          if (await this.options.isBusy(affected)) throw new Error(RESTORE_BUSY);
        }, this.options.maxTotalBytes?.());
        return { count: plan.length, skipped, notices };
      } finally {
        release();
      }
    });
  }
}
