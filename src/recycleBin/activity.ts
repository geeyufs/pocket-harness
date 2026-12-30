import { randomUUID } from "node:crypto";
import { promises as fs, rmSync } from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { acquireBakeryLock, isProcessAlive, warmCurrentProcessIdentity } from "../fileLock.js";
import { defaultRunningAgentsDir } from "../runningAgents.js";
import { renameWithWindowsRetry } from "../tools/edit/atomic.js";
import { canonicalizeForContainment, pathIsWithinRoot } from "../workspace.js";
import { projectFor } from "./store.js";

export const RESTORE_BUSY = "Restore is blocked while background commands or subagents are active in the affected project.";

const MARKER_PATTERN = /^[0-9a-f-]{36}\.json$/u;
const TEMP_MARKER_PATTERN = /^[0-9a-f-]{36}\.json\.tmp$/u;
const TRANSIENT_READ_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);

const activitySchema = z.object({
  kind: z.enum(["work", "restore"]),
  pid: z.number().int().positive(),
  pidIdentity: z.string().optional(),
  startedAt: z.number().finite(),
  roots: z.array(z.string().refine((value) => path.isAbsolute(value) && !value.includes("\0"))).min(1),
});
type ProjectActivity = z.infer<typeof activitySchema>;

function activityDirectory(): string {
  return path.join(canonicalizeForContainment(defaultRunningAgentsDir()), "project-activity");
}

export function projectsOverlap(left: readonly string[], right: readonly string[]): boolean {
  return left.some((a) => right.some((b) => pathIsWithinRoot(a, b) || pathIsWithinRoot(b, a)));
}

async function removeMarker(marker: string): Promise<void> {
  await fs.rm(marker, { force: true, maxRetries: 3, retryDelay: 25 }).catch(() => {});
}

async function readMarkerText(marker: string): Promise<string | undefined> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fs.readFile(marker, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "";
      if (code === "ENOENT" || code === "EISDIR") return undefined;
      if (process.platform === "win32" && TRANSIENT_READ_CODES.has(code) && attempt < 3) {
        await delay(25 * (attempt + 1));
        continue;
      }
      throw error;
    }
  }
}

function parseActivity(raw: string): ProjectActivity | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const result = activitySchema.safeParse(parsed);
  return result.success ? result.data : undefined;
}

async function writeActivityMarker(
  temporary: string,
  marker: string,
  activity: ProjectActivity,
  signal?: AbortSignal,
): Promise<void> {
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(activity), "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await renameWithWindowsRetry(temporary, marker, { signal });
}

async function* activeProjects(
  directory: string,
  options?: { cleanOrphanedTemps?: boolean },
): AsyncGenerator<ProjectActivity> {
  const entries = await fs.readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const name of entries) {
    if (options?.cleanOrphanedTemps === true && TEMP_MARKER_PATTERN.test(name)) {
      await removeMarker(path.join(directory, name));
      continue;
    }
    if (!MARKER_PATTERN.test(name)) continue;
    const marker = path.join(directory, name);
    const raw = await readMarkerText(marker);
    if (raw === undefined) continue;
    const activity = parseActivity(raw);
    if (activity === undefined) {
      await removeMarker(marker);
      continue;
    }
    // Checking the process start time catches recycled PIDs for older records.
    // On Windows this requires a system query, so recent records use a PID check.
    const identity = Date.now() - activity.startedAt >= 5 * 60_000 ? activity.pidIdentity : undefined;
    if (!isProcessAlive(activity.pid, identity)) {
      await removeMarker(marker);
      continue;
    }
    yield activity;
  }
}

export async function activeProjectRoots(directory = activityDirectory()): Promise<string[]> {
  const roots = new Set<string>();
  for await (const activity of activeProjects(directory)) {
    for (const root of activity.roots) roots.add(root);
  }
  return [...roots];
}

async function registerActivity(
  roots: readonly string[],
  kind: ProjectActivity["kind"],
  signal?: AbortSignal,
  directory = activityDirectory(),
): Promise<() => void> {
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
    for await (const activity of activeProjects(directory, { cleanOrphanedTemps: true })) {
      if ((kind === "restore" || activity.kind === "restore") && projectsOverlap(roots, activity.roots)) {
        throw new Error(kind === "restore" && activity.kind === "work" ? RESTORE_BUSY :
          "The affected project is busy. Try again after the current operation finishes.");
      }
    }
    signal?.throwIfAborted();
    const activity: ProjectActivity = { kind, pid: process.pid, pidIdentity, startedAt: Date.now(), roots: [...new Set(roots)] };
    await writeActivityMarker(temporary, marker, activity, signal);
  } finally {
    try {
      await removeMarker(temporary);
    } finally {
      unlock();
    }
  }
  return () => {
    try {
      rmSync(marker, { force: true });
    } catch {
      // A concurrent scan can briefly have the marker open on Windows.
      void fs.rm(marker, { force: true, maxRetries: 3, retryDelay: 25 }).catch(() => {});
    }
  };
}

export async function registerProjectWork(
  roots: readonly string[],
  signal?: AbortSignal,
  directory = activityDirectory(),
): Promise<() => void> {
  const projects = await Promise.all(roots.map(projectFor));
  return registerActivity(projects, "work", signal, directory);
}

export function registerProjectRestore(
  roots: readonly string[],
  directory = activityDirectory(),
): Promise<() => void> {
  return registerActivity(roots, "restore", undefined, directory);
}
