import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { z } from "zod";
import { acquireBakeryLock, isProcessAlive, warmCurrentProcessIdentity } from "../fileLock.js";
import { defaultRunningAgentsDir } from "../runningAgents.js";
import { canonicalizeForContainment, pathIsWithinRoot } from "../workspace.js";
import { projectFor } from "./store.js";

export const RESTORE_BUSY = "Restore is blocked while background commands or subagents are active in the affected project.";

const activitySchema = z.object({
  kind: z.enum(["work", "restore"]),
  pid: z.number().int().positive(),
  pidIdentity: z.string().optional(),
  startedAt: z.number(),
  roots: z.array(z.string().refine(path.isAbsolute)).min(1),
});
type ProjectActivity = z.infer<typeof activitySchema>;

function activityDirectory(): string {
  return path.join(canonicalizeForContainment(defaultRunningAgentsDir()), "project-activity");
}

export function projectsOverlap(left: readonly string[], right: readonly string[]): boolean {
  return left.some((a) => right.some((b) => pathIsWithinRoot(a, b) || pathIsWithinRoot(b, a)));
}

async function* activeProjects(directory: string): AsyncGenerator<ProjectActivity> {
  const entries = await fs.readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const name of entries) {
    if (!/^[0-9a-f-]{36}\.json$/u.test(name)) continue;
    const marker = path.join(directory, name);
    const raw = await fs.readFile(marker, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (raw === undefined) continue;
    const activity = activitySchema.parse(JSON.parse(raw));
    // Checking the process start time catches recycled PIDs for older records.
    // On Windows this requires a system query, so recent records use a PID check.
    const identity = Date.now() - activity.startedAt >= 5 * 60_000 ? activity.pidIdentity : undefined;
    if (!isProcessAlive(activity.pid, identity)) {
      await fs.rm(marker, { force: true });
      continue;
    }
    yield activity;
  }
}

export async function activeProjectRoots(): Promise<string[]> {
  const roots = new Set<string>();
  for await (const activity of activeProjects(activityDirectory())) {
    for (const root of activity.roots) roots.add(root);
  }
  return [...roots];
}

async function registerActivity(
  roots: readonly string[], kind: ProjectActivity["kind"], signal?: AbortSignal,
): Promise<() => void> {
  const directory = activityDirectory();
  const pidIdentity = await warmCurrentProcessIdentity();
  const unlock = await acquireBakeryLock(path.join(directory, ".lock"), {
    lockTimeoutMs: 5_000,
    lockStaleMs: 60_000,
    signal,
    timeoutMessage: "Could not check whether the project is busy. Try again.",
  });
  const marker = path.join(directory, `${randomUUID()}.json`);
  const temporary = `${marker}.tmp`;
  try {
    for await (const activity of activeProjects(directory)) {
      if ((kind === "restore" || activity.kind === "restore") && projectsOverlap(roots, activity.roots)) {
        throw new Error(kind === "restore" && activity.kind === "work" ? RESTORE_BUSY :
          "The affected project is busy. Try again after the current operation finishes.");
      }
    }
    signal?.throwIfAborted();
    const activity: ProjectActivity = { kind, pid: process.pid, pidIdentity, startedAt: Date.now(), roots: [...new Set(roots)] };
    await fs.writeFile(temporary, JSON.stringify(activity), { mode: 0o600, flag: "wx" });
    await fs.rename(temporary, marker);
  } finally {
    try {
      await fs.rm(temporary, { force: true });
    } finally {
      unlock();
    }
  }
  return () => {
    try {
      rmSync(marker, { force: true });
    } catch {
      // A concurrent scan can briefly have the marker open on Windows.
      void fs.rm(marker, { force: true, recursive: true, maxRetries: 3, retryDelay: 25 }).catch(() => {});
    }
  };
}

export async function registerProjectWork(roots: readonly string[], signal?: AbortSignal): Promise<() => void> {
  const projects = await Promise.all(roots.map(projectFor));
  return registerActivity(projects, "work", signal);
}

export function registerProjectRestore(roots: readonly string[]): Promise<() => void> {
  return registerActivity(roots, "restore");
}
