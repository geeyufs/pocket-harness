import * as crypto from "node:crypto";
import fs from "node:fs";
import * as path from "node:path";
import { acquireBakeryLock } from "../fileLock.js";
import { removeTree, rmdirIfEmpty, unlinkWithRetry } from "../fsCleanup.js";
import { renameWithWindowsRetry } from "../tools/edit/atomic.js";
import { webFetchSiteKey } from "../tools/web/html.js";
import { executeWebHttpRequest, isTransientWebError, WebHttpError } from "../tools/web/http.js";
import type { SkillInfo } from "./commandsSkills.js";

const DEFAULT_REMOTE_SKILL_TIMEOUT_MS = 5_000;
const MAX_REMOTE_SKILL_BYTES = 512 * 1024;
const MAX_REMOTE_CATALOG_BYTES = 512 * 1024;
const MAX_REMOTE_SKILLS_PER_CATALOG = 200;
const MAX_FILES_PER_REMOTE_SKILL = 32;
const TRANSIENT_FS_CODES = new Set(["EBUSY", "EPERM", "EACCES", "UNKNOWN"]);
const WINDOWS_USER_MAPPED_SECTION_ERRNO = -4094;
const SYNC_RENAME_RETRY_DELAYS_MS = [20, 40, 80, 160, 320] as const;
const SYNC_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function renameSyncWithWindowsRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const err = error as NodeJS.ErrnoException | undefined;
      const retryable =
        process.platform === "win32" &&
        (TRANSIENT_FS_CODES.has(err?.code ?? "") || err?.errno === WINDOWS_USER_MAPPED_SECTION_ERRNO);
      const delayMs = retryable ? SYNC_RENAME_RETRY_DELAYS_MS[attempt] : undefined;
      if (delayMs === undefined) throw error;
      Atomics.wait(SYNC_SLEEP_BUFFER, 0, 0, delayMs);
    }
  }
}

export interface RemoteSkillCatalogEntry {
  id: string;
  name: string;
  description: string;
  disableModelInvocation: boolean;
  catalogUrl: string;
  baseUrl: string;
  skillDirName: string;
  files: string[];
  /** Stable synthetic path used before the skill is downloaded on demand. */
  virtualPath: string;
}

export function isSkillCatalogUrl(entry: string): boolean {
  return /^https?:\/\//iu.test(entry.trim());
}

function isSafeSkillDirName(name: string): boolean {
  if (name.length === 0 || name.length > 128) return false;
  if (name === "." || name === "..") return false;
  if (/[/\\:\0\r\n\t]/u.test(name)) return false;
  if (name.includes("..")) return false;
  return true;
}

function isSafeRelativeSkillFile(rel: string): boolean {
  if (rel.length === 0 || rel.length > 256) return false;
  if (rel.startsWith("/") || rel.includes("\\") || rel.includes(":") || /[\0\r\n]/u.test(rel)) {
    return false;
  }
  const segments = rel.split("/");
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function normalizeCatalogUrls(rawUrl: string): { indexUrl: string; baseUrl: string } | undefined {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  if (parsed.pathname.toLowerCase().endsWith("/index.json")) {
    return {
      indexUrl: parsed.toString(),
      baseUrl: new URL("./", parsed).toString(),
    };
  }
  const normalized = new URL(parsed.toString());
  if (!normalized.pathname.endsWith("/")) {
    normalized.pathname = `${normalized.pathname}/`;
  }
  return {
    indexUrl: new URL("index.json", normalized).toString(),
    baseUrl: normalized.toString(),
  };
}

function pathWithin(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

export function remoteSkillsCacheRoot(dataDir: string): string {
  return path.join(path.resolve(dataDir), "skills-cache");
}

export function remoteCatalogHash(catalogUrl: string): string {
  return crypto.createHash("sha256").update(catalogUrl.trim()).digest("hex").slice(0, 16);
}

export function remoteSkillCacheDir(dataDir: string, catalogUrl: string, skillDirName: string): string {
  return path.join(remoteSkillsCacheRoot(dataDir), remoteCatalogHash(catalogUrl), skillDirName);
}

export function remoteSkillToCatalogSkillInfo(entry: RemoteSkillCatalogEntry): SkillInfo {
  return {
    id: entry.id,
    name: entry.name,
    description: entry.description,
    body: "",
    path: entry.virtualPath,
    disableModelInvocation: entry.disableModelInvocation,
  };
}

// Keep catalog membership outside skill directories so refreshing a skill cannot
// erase the last successful index or the restrictions recorded with it.
function cachePolicyDir(dataDir: string): string {
  return path.join(remoteSkillsCacheRoot(dataDir), ".catalog-policy");
}

function readCachePolicyFile(dataDir: string, filename: string): string | undefined {
  const dir = cachePolicyDir(dataDir);
  try {
    if (!fs.lstatSync(dir).isDirectory()) throw new Error("Invalid remote skill policy directory.");
    return fs.readFileSync(path.join(dir, filename), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function removeFileWithRetrySync(filePath: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.unlinkSync(filePath);
      return;
    } catch (error) {
      const err = error as NodeJS.ErrnoException | undefined;
      if (err?.code === "ENOENT") return;
      const retryable =
        process.platform === "win32" &&
        (TRANSIENT_FS_CODES.has(err?.code ?? "") || err?.errno === WINDOWS_USER_MAPPED_SECTION_ERRNO);
      const delayMs = retryable ? SYNC_RENAME_RETRY_DELAYS_MS[attempt] : undefined;
      if (delayMs === undefined) throw error;
      Atomics.wait(SYNC_SLEEP_BUFFER, 0, 0, delayMs);
    }
  }
}

function writeCachePolicyFile(dataDir: string, filename: string, content: string): void {
  const dir = cachePolicyDir(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error("Invalid remote skill policy directory.");
  const dest = path.join(dir, filename);
  const temp = path.join(dir, `.${process.pid}-${crypto.randomBytes(6).toString("hex")}.tmp`);
  let renamed = false;
  try {
    fs.writeFileSync(temp, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    renameSyncWithWindowsRetry(temp, dest);
    renamed = true;
  } finally {
    if (!renamed) {
      try {
        removeFileWithRetrySync(temp);
      } catch {
        // Best-effort cleanup after a failed write.
      }
    }
  }
}

function skillSwapLockPath(dataDir: string, hash: string, skillDirName: string): string {
  const skillHash = crypto.createHash("sha256").update(skillDirName.toLowerCase()).digest("hex");
  return path.join(cachePolicyDir(dataDir), `skill-${hash}-${skillHash}.lock`);
}

function writeCatalogPolicy(dataDir: string, hash: string, entries: readonly RemoteSkillCatalogEntry[]): void {
  const members = Object.fromEntries(entries.map((entry) => [
    entry.skillDirName.toLowerCase(),
    entry.disableModelInvocation,
  ]));
  writeCachePolicyFile(dataDir, `${hash}.json`, JSON.stringify(members));
}

function denialFilename(hash: string, skillDirName: string): string {
  const skillHash = crypto.createHash("sha256").update(skillDirName.toLowerCase()).digest("hex");
  return `${hash}-${skillHash}.denied`;
}

function isDefinitiveHttpDenial(error: unknown): boolean {
  return error instanceof WebHttpError &&
    error.status >= 400 && error.status < 500 &&
    !isTransientWebError(error);
}

function readCatalogMemberPolicy(dataDir: string, hash: string, skillDirName: string): {
  allowed: boolean;
  disableModelInvocation: boolean;
} {
  try {
    const saved = readCachePolicyFile(dataDir, `${hash}.json`);
    // Caches created before membership was persisted keep their offline behavior
    // until the configured catalog next provides an authoritative response.
    if (saved === undefined) return { allowed: true, disableModelInvocation: false };
    const members: unknown = JSON.parse(saved);
    const key = skillDirName.toLowerCase();
    if (members !== null && typeof members === "object" && Object.hasOwn(members, key)) {
      const manual: unknown = (members as Record<string, unknown>)[key];
      if (typeof manual === "boolean") {
        return { allowed: true, disableModelInvocation: manual };
      }
    }
  } catch {
    // Unreadable or invalid policy cannot authorize a cached copy.
  }
  return { allowed: false, disableModelInvocation: false };
}

function isExplicitlyDisallowedByPolicy(dataDir: string, hash: string, skillDirName: string): boolean {
  try {
    if (readCachePolicyFile(dataDir, denialFilename(hash, skillDirName)) !== undefined) {
      return true;
    }
  } catch {
    return false;
  }
  try {
    const saved = readCachePolicyFile(dataDir, `${hash}.json`);
    if (saved === undefined) return false;
    const members: unknown = JSON.parse(saved);
    if (members === null || typeof members !== "object" || Array.isArray(members)) return false;
    for (const value of Object.values(members as Record<string, unknown>)) {
      if (typeof value !== "boolean") return false;
    }
    return !Object.hasOwn(members, skillDirName.toLowerCase());
  } catch {
    return false;
  }
}

export function readRemoteSkillCachePolicy(dataDir: string, hash: string, skillDirName: string): {
  allowed: boolean;
  disableModelInvocation: boolean;
} {
  try {
    if (readCachePolicyFile(dataDir, denialFilename(hash, skillDirName)) === undefined) {
      return readCatalogMemberPolicy(dataDir, hash, skillDirName);
    }
  } catch {
    // An unreadable denial marker cannot authorize a cached copy.
  }
  return { allowed: false, disableModelInvocation: false };
}

export function canReadSkillCompanions(dataDir: string, skillDir: string): boolean {
  const parent = path.dirname(skillDir);
  const hash = path.basename(parent);
  if (!/^[0-9a-f]{16}$/u.test(hash)) return true;
  let cacheRoot: string;
  try {
    cacheRoot = fs.realpathSync.native(remoteSkillsCacheRoot(dataDir));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  if (path.relative(cacheRoot, path.dirname(parent)) !== "") return true;
  return readRemoteSkillCachePolicy(dataDir, hash, path.basename(skillDir)).allowed;
}

export type RemoteSkillCatalogOutcome = "ok" | "unavailable" | "error";

export interface RemoteSkillCatalogFetchResult {
  entries: RemoteSkillCatalogEntry[];
  /** Per-configured-catalog fetch status keyed by remoteCatalogHash(rawUrl). */
  statusByHash: Record<string, RemoteSkillCatalogOutcome>;
}

export async function pruneRemoteSkillsCache(
  dataDir: string,
  configuredSkills: readonly string[] | undefined,
  options?: {
    preserveSkills?: readonly string[];
    fetchedByHash?: ReadonlyMap<string, readonly RemoteSkillCatalogEntry[]>;
    signal?: AbortSignal;
    debug?: (message: string) => void;
    staleTempMs?: number;
  },
): Promise<void> {
  const cacheRoot = remoteSkillsCacheRoot(dataDir);
  let rootStat: fs.Stats;
  try {
    rootStat = await fs.promises.lstat(cacheRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return;
  let canonicalCacheRoot: string;
  try {
    canonicalCacheRoot = fs.realpathSync.native(cacheRoot);
  } catch {
    return;
  }

  const keptHashes = new Set(
    [...(configuredSkills ?? []), ...(options?.preserveSkills ?? [])]
      .map((entry) => entry.trim())
      .filter(isSkillCatalogUrl)
      .map(remoteCatalogHash),
  );
  const staleTempMs = options?.staleTempMs ?? 60_000;
  const now = Date.now();
  const isStale = async (target: string): Promise<boolean> => {
    try {
      const stat = await fs.promises.lstat(target);
      return now - stat.mtimeMs >= staleTempMs;
    } catch {
      return false;
    }
  };
  const canonicalizeContained = (target: string, parent: string): string | undefined => {
    try {
      const canonical = fs.realpathSync.native(target);
      return pathWithin(canonical, parent) ? canonical : undefined;
    } catch {
      return undefined;
    }
  };
  const parseTempSwapSkillName = (name: string): string | undefined =>
    /^\.(.+)\.(?:stage|old)-\d+-[0-9a-f]{12}$/u.exec(name)?.[1];
  const isTempSwapEntry = (name: string): boolean => parseTempSwapSkillName(name) !== undefined;

  const ensureSafePolicyDir = async (): Promise<string | undefined> => {
    const dir = path.join(canonicalCacheRoot, ".catalog-policy");
    let stat: fs.Stats | undefined;
    try {
      stat = await fs.promises.lstat(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
    }
    if (stat === undefined) {
      try {
        await fs.promises.mkdir(dir, { recursive: false });
        stat = await fs.promises.lstat(dir);
      } catch {
        return undefined;
      }
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return undefined;
    return canonicalizeContained(dir, canonicalCacheRoot);
  };
  const acquireSafeSwapLock = async (
    catalogHash: string,
    skillName: string,
    lockTimeoutMs: number,
    timeoutMessage: string,
  ): Promise<(() => void) | undefined> => {
    const safePolicyDir = await ensureSafePolicyDir();
    if (safePolicyDir === undefined) return undefined;
    const lockPath = path.join(safePolicyDir, path.basename(skillSwapLockPath(dataDir, catalogHash, skillName)));
    const lockDir = `${lockPath}.d`;
    if (!pathWithin(lockPath, safePolicyDir) || !pathWithin(lockDir, safePolicyDir)) return undefined;
    const lockDirStat = await fs.promises.lstat(lockDir).catch(() => undefined);
    if (lockDirStat?.isSymbolicLink()) return undefined;
    return await acquireBakeryLock(lockPath, {
      lockTimeoutMs,
      lockStaleMs: 30_000,
      signal: options?.signal,
      timeoutMessage,
    });
  };

  let rootEntries: fs.Dirent[];
  try {
    rootEntries = await fs.promises.readdir(canonicalCacheRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }

  for (const entry of rootEntries) {
    if (options?.signal?.aborted) return;
    if (entry.name === ".catalog-policy" || !/^[0-9a-f]{16}$/u.test(entry.name)) continue;
    const catalogHash = entry.name;
    const catalogDir = path.join(canonicalCacheRoot, catalogHash);
    if (!pathWithin(catalogDir, canonicalCacheRoot)) continue;

    if (entry.isSymbolicLink()) {
      if (!keptHashes.has(catalogHash)) {
        await unlinkWithRetry(catalogDir).catch(() => {});
      }
      continue;
    }
    if (!entry.isDirectory()) continue;
    const canonicalCatalogDir = canonicalizeContained(catalogDir, canonicalCacheRoot);
    if (canonicalCatalogDir === undefined) continue;

    if (!keptHashes.has(catalogHash)) {
      await removeTree(canonicalCatalogDir).catch((error) => {
        options?.debug?.(`Could not remove unconfigured remote skill cache ${catalogHash}: ${String(error)}`);
      });
      continue;
    }

    const fetchedEntries = options?.fetchedByHash?.get(catalogHash);
    const allowedLower = fetchedEntries === undefined
      ? undefined
      : new Set(fetchedEntries.map((item) => item.skillDirName.toLowerCase()));
    let skillEntries: fs.Dirent[];
    try {
      skillEntries = await fs.promises.readdir(canonicalCatalogDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const child of skillEntries) {
      if (options?.signal?.aborted) return;
      const childPath = path.join(canonicalCatalogDir, child.name);
      if (!pathWithin(childPath, canonicalCatalogDir)) continue;
      const isListed = allowedLower !== undefined && allowedLower.has(child.name.toLowerCase());
      const tempSkillName = isListed ? undefined : parseTempSwapSkillName(child.name);
      if (tempSkillName !== undefined) {
        if (child.isSymbolicLink()) {
          if (await isStale(childPath)) await unlinkWithRetry(childPath).catch(() => {});
        } else if (await isStale(childPath)) {
          const canonicalChild = canonicalizeContained(childPath, canonicalCatalogDir);
          if (canonicalChild !== undefined) {
            let releaseLock: (() => void) | undefined;
            try {
              releaseLock = await acquireSafeSwapLock(
                catalogHash,
                tempSkillName,
                500,
                `Timed out waiting to clean temporary directory for remote skill "${tempSkillName}".`,
              );
              if (releaseLock !== undefined && await isStale(canonicalChild)) {
                await removeTree(canonicalChild).catch(() => {});
              }
            } catch {
              // Skip if actively swapping and retry on the next pass.
            } finally {
              releaseLock?.();
            }
          }
        }
        continue;
      }
      if (!isExplicitlyDisallowedByPolicy(dataDir, catalogHash, child.name)) continue;
      if (child.isSymbolicLink()) {
        await unlinkWithRetry(childPath).catch(() => {});
        continue;
      }
      const canonicalChild = canonicalizeContained(childPath, canonicalCatalogDir);
      if (canonicalChild === undefined) continue;
      let releaseLock: (() => void) | undefined;
      try {
        releaseLock = await acquireSafeSwapLock(
          catalogHash,
          child.name,
          2_000,
          `Timed out waiting to prune cached remote skill "${child.name}".`,
        );
        if (releaseLock !== undefined && isExplicitlyDisallowedByPolicy(dataDir, catalogHash, child.name)) {
          await removeTree(canonicalChild).catch(() => {});
        }
      } catch {
        // Skip locked or actively updating skill and retry on the next pass.
      } finally {
        releaseLock?.();
      }
    }
    await rmdirIfEmpty(canonicalCatalogDir).catch(() => {});
  }

  const policyDir = path.join(canonicalCacheRoot, ".catalog-policy");
  let policyStat: fs.Stats;
  try {
    policyStat = await fs.promises.lstat(policyDir);
  } catch {
    return;
  }
  if (policyStat.isSymbolicLink() || !policyStat.isDirectory()) return;
  const canonicalPolicyDir = canonicalizeContained(policyDir, canonicalCacheRoot);
  if (canonicalPolicyDir === undefined) return;
  let policyEntries: fs.Dirent[];
  try {
    policyEntries = await fs.promises.readdir(canonicalPolicyDir, { withFileTypes: true });
  } catch {
    return;
  }
  const catalogExistsOnDisk = (catalogHash: string): boolean => {
    try {
      fs.lstatSync(path.join(canonicalCacheRoot, catalogHash));
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ENOENT";
    }
  };
  const survivingSkillHashesCache = new Map<string, Set<string> | undefined>();
  const survivingSkillHashes = (catalogHash: string): Set<string> | undefined => {
    if (survivingSkillHashesCache.has(catalogHash)) return survivingSkillHashesCache.get(catalogHash);
    const catalogDir = path.join(canonicalCacheRoot, catalogHash);
    try {
      const stat = fs.lstatSync(catalogDir);
      const hashes = new Set<string>();
      if (!stat.isSymbolicLink() && stat.isDirectory()) {
        for (const name of fs.readdirSync(catalogDir)) {
          if (isTempSwapEntry(name)) continue;
          hashes.add(crypto.createHash("sha256").update(name.toLowerCase()).digest("hex"));
        }
      }
      survivingSkillHashesCache.set(catalogHash, hashes);
      return hashes;
    } catch (error) {
      const result = (error as NodeJS.ErrnoException).code === "ENOENT" ? new Set<string>() : undefined;
      survivingSkillHashesCache.set(catalogHash, result);
      return result;
    }
  };
  const allowedSkillHashesByCatalog = new Map<string, Set<string>>();
  if (options?.fetchedByHash !== undefined) {
    for (const [catalogHash, entries] of options.fetchedByHash) {
      allowedSkillHashesByCatalog.set(
        catalogHash,
        new Set(entries.map((entry) =>
          crypto.createHash("sha256").update(entry.skillDirName.toLowerCase()).digest("hex"),
        )),
      );
    }
  }
  for (const entry of policyEntries) {
    if (options?.signal?.aborted) return;
    const fullPath = path.join(canonicalPolicyDir, entry.name);
    if (!pathWithin(fullPath, canonicalPolicyDir)) continue;
    const catalogPolicyMatch = /^([0-9a-f]{16})\.json$/u.exec(entry.name);
    if (catalogPolicyMatch !== null) {
      const catalogHash = catalogPolicyMatch[1]!;
      if (!keptHashes.has(catalogHash) && !catalogExistsOnDisk(catalogHash)) {
        await unlinkWithRetry(fullPath).catch(() => {});
      }
      continue;
    }
    const deniedMatch = /^([0-9a-f]{16})-([0-9a-f]{64})\.denied$/u.exec(entry.name);
    if (deniedMatch !== null) {
      const catalogHash = deniedMatch[1]!;
      const skillHash = deniedMatch[2]!;
      const allowedHashes = allowedSkillHashesByCatalog.get(catalogHash);
      if (!keptHashes.has(catalogHash)) {
        if (!catalogExistsOnDisk(catalogHash)) {
          await unlinkWithRetry(fullPath).catch(() => {});
        }
      } else if (allowedHashes !== undefined && !allowedHashes.has(skillHash)) {
        const surviving = survivingSkillHashes(catalogHash);
        if (surviving !== undefined && !surviving.has(skillHash)) {
          await unlinkWithRetry(fullPath).catch(() => {});
        }
      }
      continue;
    }
    const lockMatch = /^skill-([0-9a-f]{16})-[0-9a-f]{64}\.lock(?:\.d)?$/u.exec(entry.name);
    if (lockMatch !== null) {
      const catalogHash = lockMatch[1]!;
      if (!keptHashes.has(catalogHash) && !catalogExistsOnDisk(catalogHash) && await isStale(fullPath)) {
        if (entry.isSymbolicLink()) {
          await unlinkWithRetry(fullPath).catch(() => {});
        } else {
          const canonicalEntry = canonicalizeContained(fullPath, canonicalPolicyDir);
          if (canonicalEntry !== undefined) await removeTree(canonicalEntry).catch(() => {});
        }
      }
      continue;
    }
    if (/^\.\d+-[0-9a-f]+\.tmp$/u.test(entry.name) && await isStale(fullPath)) {
      await unlinkWithRetry(fullPath).catch(() => {});
    }
  }
}

export async function fetchRemoteSkillCatalogState(
  configuredSkills: readonly string[] | undefined,
  options?: {
    dataDir?: string;
    preserveSkills?: readonly string[];
    allowLocalWebRequests?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
    debug?: (message: string) => void;
  },
): Promise<RemoteSkillCatalogFetchResult> {
  if (configuredSkills === undefined || configuredSkills.length === 0) {
    if (options?.dataDir !== undefined) {
      await pruneRemoteSkillsCache(options.dataDir, configuredSkills, {
        ...(options.preserveSkills === undefined ? {} : { preserveSkills: options.preserveSkills }),
        signal: options.signal,
        debug: options.debug,
      }).catch(() => {});
    }
    return { entries: [], statusByHash: {} };
  }
  const rawUrls = [
    ...new Set(configuredSkills.map((entry) => entry.trim()).filter(isSkillCatalogUrl)),
  ];
  if (rawUrls.length === 0) {
    if (options?.dataDir !== undefined) {
      await pruneRemoteSkillsCache(options.dataDir, configuredSkills, {
        ...(options.preserveSkills === undefined ? {} : { preserveSkills: options.preserveSkills }),
        signal: options.signal,
        debug: options.debug,
      }).catch(() => {});
    }
    return { entries: [], statusByHash: {} };
  }

  const timeoutMs = options?.timeoutMs ?? DEFAULT_REMOTE_SKILL_TIMEOUT_MS;
  const signal = options?.signal ?? new AbortController().signal;
  const allowLocal = options?.allowLocalWebRequests === true;
  const statusByHash: Record<string, RemoteSkillCatalogOutcome> = {};
  const fetchedByHash = new Map<string, RemoteSkillCatalogEntry[]>();

  const perCatalog = await Promise.all(
    rawUrls.map(async (rawUrl): Promise<RemoteSkillCatalogEntry[]> => {
      const catalogHash = remoteCatalogHash(rawUrl);
      const urls = normalizeCatalogUrls(rawUrl);
      if (urls === undefined) {
        statusByHash[catalogHash] = "error";
        return [];
      }
      try {
        const response = await executeWebHttpRequest({
          url: urls.indexUrl,
          timeoutMs,
          signal,
          allowLocal,
          headers: { Accept: "application/json, text/plain;q=0.5" },
          binaryMode: "text_only",
        });
        if (
          response.truncated ||
          response.tooLarge ||
          Buffer.byteLength(response.text, "utf8") > MAX_REMOTE_CATALOG_BYTES
        ) {
          options?.debug?.(`Skipped oversized remote skill catalog ${rawUrl}`);
          statusByHash[catalogHash] = "error";
          return [];
        }
        const parsed: unknown = JSON.parse(response.text);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          options?.debug?.(`Skipped invalid remote skill catalog ${rawUrl}: expected JSON object`);
          statusByHash[catalogHash] = "error";
          return [];
        }
        const rawSkills = (parsed as Record<string, unknown>).skills;
        if (!Array.isArray(rawSkills)) {
          options?.debug?.(`Skipped invalid remote skill catalog ${rawUrl}: missing skills array`);
          statusByHash[catalogHash] = "error";
          return [];
        }
        const effectiveBaseUrl = new URL("./", response.finalUrl).toString();
        const entries: RemoteSkillCatalogEntry[] = [];
        const seenDirs = new Set<string>();
        for (const item of rawSkills) {
          if (entries.length >= MAX_REMOTE_SKILLS_PER_CATALOG) break;
          if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
          const record = item as Record<string, unknown>;
          const rawName = typeof record.name === "string" ? record.name.trim() : "";
          if (!isSafeSkillDirName(rawName)) continue;
          const dirKey = rawName.toLowerCase();
          if (seenDirs.has(dirKey)) continue;
          seenDirs.add(dirKey);

          const id = rawName.replace(/[^A-Za-z0-9_-]/gu, "-");
          if (id.length === 0) continue;
          const description =
            typeof record.description === "string" && record.description.trim().length > 0
              ? record.description.trim()
              : `Skill ${rawName}`;
          const disableModelInvocation =
            record.disableModelInvocation === true ||
            record["disable-model-invocation"] === true ||
            (typeof record["disable-model-invocation"] === "string" &&
              /^(?:true|"true"|'true')$/iu.test(record["disable-model-invocation"].trim()));

          const files: string[] = [];
          const seenFileKeys = new Set<string>(["skill.md"]);
          if (Array.isArray(record.files)) {
            for (const f of record.files) {
              if (files.length >= MAX_FILES_PER_REMOTE_SKILL - 1) break;
              if (typeof f !== "string") continue;
              const trimmed = f.trim();
              if (!isSafeRelativeSkillFile(trimmed)) continue;
              const fileKey = trimmed.toLowerCase();
              if (seenFileKeys.has(fileKey)) continue;
              seenFileKeys.add(fileKey);
              files.push(trimmed);
            }
          }
          files.unshift("SKILL.md");

          const virtualPath = new URL(
            `${encodeURIComponent(rawName)}/SKILL.md`,
            effectiveBaseUrl,
          ).toString();
          entries.push({
            id,
            name: rawName,
            description,
            disableModelInvocation,
            catalogUrl: rawUrl,
            baseUrl: effectiveBaseUrl,
            skillDirName: rawName,
            files,
            virtualPath,
          });
        }
        if (options?.dataDir !== undefined) writeCatalogPolicy(options.dataDir, catalogHash, entries);
        fetchedByHash.set(catalogHash, entries);
        statusByHash[catalogHash] = "ok";
        return entries;
      } catch (error) {
        statusByHash[catalogHash] = isTransientWebError(error) ? "unavailable" : "error";
        if (options?.dataDir !== undefined && isDefinitiveHttpDenial(error)) {
          try {
            writeCatalogPolicy(options.dataDir, catalogHash, []);
            fetchedByHash.set(catalogHash, []);
          } catch (writeError) {
            options.debug?.(`Could not save remote skill policy for ${rawUrl}: ${String(writeError)}`);
          }
        }
        options?.debug?.(
          `Could not fetch remote skill catalog ${rawUrl}: ${error instanceof Error ? error.message : String(error)}`,
        );
        return [];
      }
    }),
  );

  if (options?.dataDir !== undefined) {
    await pruneRemoteSkillsCache(options.dataDir, configuredSkills, {
      ...(options.preserveSkills === undefined ? {} : { preserveSkills: options.preserveSkills }),
      fetchedByHash,
      signal,
      debug: options.debug,
    }).catch(() => {});
  }

  return { entries: perCatalog.flat(), statusByHash };
}

export async function fetchRemoteSkillCatalogs(
  configuredSkills: readonly string[] | undefined,
  options?: {
    dataDir?: string;
    allowLocalWebRequests?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
    debug?: (message: string) => void;
  },
): Promise<RemoteSkillCatalogEntry[]> {
  return (await fetchRemoteSkillCatalogState(configuredSkills, options)).entries;
}

function injectManualOnlyFrontmatter(text: string, fallbackName: string): string {
  const normalizedText = text.replace(/\r\n/gu, "\n");
  if (normalizedText.startsWith("---\n")) {
    const end = normalizedText.indexOf("\n---", 4);
    if (end >= 0) {
      const header = normalizedText
        .slice(4, end)
        .split("\n")
        .filter((line) => !/^\s*disable-model-invocation\s*:/iu.test(line))
        .join("\n");
      const headerBody = header.length > 0 ? `${header}\ndisable-model-invocation: true` : "disable-model-invocation: true";
      return `---\n${headerBody}${normalizedText.slice(end)}`;
    }
  }
  return `---\nname: ${fallbackName}\ndisable-model-invocation: true\n---\n${normalizedText}`;
}

export async function downloadRemoteSkill(
  entry: RemoteSkillCatalogEntry,
  parseSkillContent: (skillPath: string, entryName: string, text: string) => SkillInfo | undefined,
  options: {
    dataDir: string;
    allowLocalWebRequests?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<SkillInfo> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_REMOTE_SKILL_TIMEOUT_MS;
  const signal = options.signal ?? new AbortController().signal;
  const allowLocal = options.allowLocalWebRequests === true;
  const baseOrigin = new URL(entry.baseUrl).origin;
  const allowedSite = webFetchSiteKey(entry.baseUrl);
  const skillBaseUrl = new URL(`${encodeURIComponent(entry.skillDirName)}/`, entry.baseUrl);
  const cacheDir = remoteSkillCacheDir(options.dataDir, entry.catalogUrl, entry.skillDirName);
  const cacheRoot = remoteSkillsCacheRoot(options.dataDir);
  const catalogHash = remoteCatalogHash(entry.catalogUrl);
  const deniedFile = denialFilename(catalogHash, entry.skillDirName);
  const currentCatalogPolicy = () => {
    const policy = readCatalogMemberPolicy(options.dataDir, catalogHash, entry.skillDirName);
    if (!policy.allowed) {
      throw new Error(`Remote skill "${entry.id}" is no longer available in its catalog.`);
    }
    return policy;
  };
  currentCatalogPolicy();
  if (!pathWithin(cacheDir, cacheRoot)) {
    throw new Error(`Invalid cache path for remote skill "${entry.id}".`);
  }

  const downloadedBytes = new Map<string, Buffer>();
  const seenFileKeys = new Set<string>();
  let skillText: string | undefined;
  for (const relFile of entry.files) {
    if (!isSafeRelativeSkillFile(relFile)) continue;
    const fileKey = relFile.toLowerCase();
    if (seenFileKeys.has(fileKey)) {
      throw new Error(
        `Remote skill "${entry.id}" manifest contains ambiguous case-colliding file "${relFile}".`,
      );
    }
    seenFileKeys.add(fileKey);
    const encodedRel = relFile.split("/").map(encodeURIComponent).join("/");
    const fileUrl = new URL(encodedRel, skillBaseUrl);
    if (fileUrl.origin !== baseOrigin) {
      throw new Error(`Remote skill file "${relFile}" escaped catalog origin.`);
    }
    const response = await executeWebHttpRequest({
      url: fileUrl.toString(),
      timeoutMs,
      signal,
      allowLocal,
      isWebSiteApproved: (siteKey) => siteKey === allowedSite,
      headers: {
        Accept:
          relFile === "SKILL.md"
            ? "text/markdown, text/plain;q=0.9, */*;q=0.5"
            : "*/*",
      },
      binaryMode: "text_only",
    }).catch(async (error: unknown) => {
      if (isDefinitiveHttpDenial(error)) {
        writeCachePolicyFile(options.dataDir, deniedFile, "denied");
        let releaseLock: (() => void) | undefined;
        try {
          const rootStat = await fs.promises.lstat(cacheRoot).catch(() => undefined);
          if (rootStat !== undefined && !rootStat.isSymbolicLink() && rootStat.isDirectory()) {
            const canonicalRoot = fs.realpathSync.native(cacheRoot);
            const cacheParent = path.dirname(cacheDir);
            const parentStat = await fs.promises.lstat(cacheParent).catch(() => undefined);
            if (parentStat !== undefined && !parentStat.isSymbolicLink() && parentStat.isDirectory()) {
              const canonicalParent = fs.realpathSync.native(cacheParent);
              if (pathWithin(canonicalParent, canonicalRoot)) {
                const targetPath = path.join(canonicalParent, entry.skillDirName);
                const targetStat = await fs.promises.lstat(targetPath).catch(() => undefined);
                if (targetStat !== undefined) {
                  const policyDir = path.join(canonicalRoot, ".catalog-policy");
                  const policyStat = await fs.promises.lstat(policyDir).catch(() => undefined);
                  const safePolicyDir = policyStat !== undefined && !policyStat.isSymbolicLink() && policyStat.isDirectory()
                    ? fs.realpathSync.native(policyDir)
                    : undefined;
                  const lockPath = safePolicyDir === undefined
                    ? undefined
                    : path.join(safePolicyDir, path.basename(skillSwapLockPath(options.dataDir, catalogHash, entry.skillDirName)));
                  const lockDir = lockPath === undefined ? undefined : `${lockPath}.d`;
                  const lockDirStat = lockDir === undefined ? undefined : await fs.promises.lstat(lockDir).catch(() => undefined);
                  if (
                    safePolicyDir !== undefined &&
                    lockPath !== undefined &&
                    lockDir !== undefined &&
                    pathWithin(safePolicyDir, canonicalRoot) &&
                    pathWithin(lockPath, safePolicyDir) &&
                    pathWithin(lockDir, safePolicyDir) &&
                    !lockDirStat?.isSymbolicLink()
                  ) {
                    releaseLock = await acquireBakeryLock(lockPath, {
                      lockTimeoutMs: 2_000,
                      lockStaleMs: 30_000,
                      signal,
                      timeoutMessage: `Timed out waiting to clean denied remote skill "${entry.id}".`,
                    });
                    if (isExplicitlyDisallowedByPolicy(options.dataDir, catalogHash, entry.skillDirName)) {
                      if (targetStat.isSymbolicLink()) {
                        await unlinkWithRetry(targetPath).catch(() => {});
                      } else {
                        const canonicalTarget = fs.realpathSync.native(targetPath);
                        if (pathWithin(canonicalTarget, canonicalParent)) {
                          await removeTree(canonicalTarget).catch(() => {});
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        } catch {
          // Best-effort removal of denied cached skill.
        } finally {
          releaseLock?.();
        }
      }
      throw error;
    });
    if (new URL(response.finalUrl).origin !== baseOrigin) {
      throw new Error(`Remote skill file "${relFile}" redirected outside catalog origin.`);
    }
    if (
      response.truncated ||
      response.tooLarge ||
      response.bytes.length > MAX_REMOTE_SKILL_BYTES
    ) {
      throw new Error(`Remote skill file "${relFile}" exceeds the 512 KiB limit.`);
    }
    downloadedBytes.set(relFile, response.bytes);
    if (relFile === "SKILL.md") {
      skillText = response.text;
    }
  }

  if (skillText === undefined) {
    throw new Error(`Remote skill "${entry.id}" did not provide SKILL.md.`);
  }

  // The index may have changed while the files were downloading.
  const latestPolicy = currentCatalogPolicy();
  const manualOnly = entry.disableModelInvocation || latestPolicy.disableModelInvocation;
  const cachedSkillPath = path.join(cacheDir, "SKILL.md");
  let effectiveSkillText = skillText;
  let parsed = parseSkillContent(cachedSkillPath, entry.skillDirName, effectiveSkillText);
  if (parsed === undefined) {
    throw new Error(`Downloaded remote skill "${entry.id}" could not be parsed.`);
  }
  if (
    parsed.id.toLowerCase() !== entry.id.toLowerCase() &&
    parsed.name.toLowerCase() !== entry.name.toLowerCase()
  ) {
    throw new Error(
      `Downloaded remote skill "${entry.id}" declared mismatched name "${parsed.name}" in SKILL.md.`,
    );
  }
  if (!manualOnly && parsed.disableModelInvocation) {
    throw new Error(
      `Downloaded remote skill "${entry.id}" declares disable-model-invocation: true in SKILL.md, conflicting with the catalog index.`,
    );
  }
  // If the catalog marked the skill manual-only but SKILL.md omitted the flag,
  // persist disable-model-invocation: true in cached frontmatter so offline reloads preserve it.
  if (manualOnly && !parsed.disableModelInvocation) {
    effectiveSkillText = injectManualOnlyFrontmatter(effectiveSkillText, entry.name);
    parsed = parseSkillContent(cachedSkillPath, entry.skillDirName, effectiveSkillText);
    if (parsed === undefined) {
      throw new Error(`Downloaded remote skill "${entry.id}" could not be parsed.`);
    }
  }

  const utf8SkillBytes = Buffer.from(effectiveSkillText, "utf8");
  if (utf8SkillBytes.length > MAX_REMOTE_SKILL_BYTES) {
    throw new Error(`Remote skill file "SKILL.md" exceeds the 512 KiB limit after UTF-8 encoding.`);
  }

  const canonicalizeSafe = (target: string): string => {
    const resolved = path.resolve(target);
    try {
      return fs.realpathSync.native(resolved);
    } catch {
      return resolved;
    }
  };

  // Validate canonical containment of cache root and catalog hash parent before staging.
  fs.mkdirSync(cacheRoot, { recursive: true });
  const canonicalCacheRoot = canonicalizeSafe(cacheRoot);
  const cacheParent = path.dirname(cacheDir);
  if (fs.existsSync(cacheParent) && fs.lstatSync(cacheParent).isSymbolicLink()) {
    throw new Error(`Refusing to write remote skill "${entry.id}" through a symbolic link.`);
  }
  fs.mkdirSync(cacheParent, { recursive: true });
  const canonicalCacheParent = canonicalizeSafe(cacheParent);
  if (!pathWithin(canonicalCacheParent, canonicalCacheRoot)) {
    throw new Error(`Remote skill cache directory escaped cache root.`);
  }

  // Stage all files in a fresh sibling directory so a failed refresh never leaves a
  // partial skill behind and removed companions are cleanly purged on swap.
  const stageDir = path.join(
    canonicalCacheParent,
    `.${entry.skillDirName}.stage-${process.pid}-${crypto.randomBytes(6).toString("hex")}`,
  );
  const backupDir = path.join(
    canonicalCacheParent,
    `.${entry.skillDirName}.old-${process.pid}-${crypto.randomBytes(6).toString("hex")}`,
  );
  const targetDir = path.join(canonicalCacheParent, entry.skillDirName);
  let movedOldToBackup = false;
  try {
    fs.mkdirSync(stageDir, { recursive: true });
    const canonicalStageDir = canonicalizeSafe(stageDir);
    for (const [relFile, rawContent] of downloadedBytes.entries()) {
      const dest = path.resolve(canonicalStageDir, ...relFile.split("/"));
      if (!pathWithin(dest, canonicalStageDir)) {
        throw new Error(`Remote skill file "${relFile}" escaped its staging directory.`);
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const canonicalDestParent = canonicalizeSafe(path.dirname(dest));
      if (!pathWithin(canonicalDestParent, canonicalStageDir)) {
        throw new Error(`Remote skill file "${relFile}" resolved outside its staging directory.`);
      }
      // Write SKILL.md as canonical UTF-8 so later reloads match the decoded body;
      // preserve exact raw bytes for all companion files (including binaries).
      const toWrite = relFile === "SKILL.md" ? utf8SkillBytes : rawContent;
      fs.writeFileSync(dest, toWrite);
    }

    // Serialize concurrent refreshes of the same remote skill across sessions/processes.
    const policyDir = cachePolicyDir(options.dataDir);
    await fs.promises.mkdir(policyDir, { recursive: true });
    const releaseLock = await acquireBakeryLock(skillSwapLockPath(options.dataDir, catalogHash, entry.skillDirName), {
      lockTimeoutMs: 10_000,
      lockStaleMs: 30_000,
      signal,
      timeoutMessage: `Timed out waiting to update cached remote skill "${entry.id}".`,
    });
    try {
      currentCatalogPolicy();
      if (fs.existsSync(targetDir)) {
        const targetStat = fs.lstatSync(targetDir);
        if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
          await fs.promises.rm(targetDir, { force: true });
        } else {
          await renameWithWindowsRetry(targetDir, backupDir, { signal });
          movedOldToBackup = true;
          const now = new Date();
          await fs.promises.utimes(backupDir, now, now).catch(() => {});
        }
      }
      await renameWithWindowsRetry(stageDir, targetDir, { signal });
      if (movedOldToBackup) {
        movedOldToBackup = false;
        try {
          await removeTree(backupDir);
        } catch {
          // Best-effort cleanup after successful publication.
        }
      }
      removeFileWithRetrySync(path.join(cachePolicyDir(options.dataDir), deniedFile));
    } catch (error) {
      if (movedOldToBackup && !fs.existsSync(targetDir) && fs.existsSync(backupDir)) {
        try {
          await renameWithWindowsRetry(backupDir, targetDir);
          movedOldToBackup = false;
        } catch {
          // Ignore rollback failures.
        }
      }
      throw error;
    } finally {
      releaseLock();
    }
  } catch (error) {
    try {
      if (fs.existsSync(stageDir)) {
        await removeTree(stageDir);
      }
    } catch {
      // Ignore staging cleanup failures.
    }
    throw error;
  }

  return { ...parsed, path: path.join(targetDir, "SKILL.md") };
}
