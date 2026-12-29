import { modelInputLimit, type CatalogModel } from "./catalog.js";
import { modelReasoningEfforts } from "./providerProfile.js";
import type {
  CompactionEffortSetting,
  HarnessConfig,
  ReasoningEffort,
} from "./config.js";

const EFFORT_ORDER: readonly ReasoningEffort[] = [
  "off",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

const ROLE_FALLBACK_ORDER = [
  "compaction",
  "default",
  "smol",
  "slow",
  "vision",
  "plan",
  "commit",
  "tiny",
  "task",
  "advisor",
] as const;

function findCaseInsensitive<T>(
  map: Record<string, T>,
  key: string,
): [string, T] | undefined {
  if (Object.hasOwn(map, key)) return [key, map[key]!];
  const lower = key.toLowerCase();
  for (const [candidate, value] of Object.entries(map)) {
    if (candidate.toLowerCase() === lower) return [candidate, value];
  }
  return undefined;
}

export function clampCompactionEffort(
  requested: ReasoningEffort,
  supportedEfforts: readonly ReasoningEffort[] | undefined,
): ReasoningEffort {
  if (requested === "off") return "off";
  if (supportedEfforts === undefined || supportedEfforts.length === 0) return requested;
  const supported = new Set(supportedEfforts);
  if (supported.has(requested)) return requested;
  const requestedIndex = EFFORT_ORDER.indexOf(requested);
  for (let index = requestedIndex; index >= 1; index--) {
    const candidate = EFFORT_ORDER[index]!;
    if (supported.has(candidate)) return candidate;
  }
  for (let index = requestedIndex + 1; index < EFFORT_ORDER.length; index++) {
    const candidate = EFFORT_ORDER[index]!;
    if (supported.has(candidate)) return candidate;
  }
  return "off";
}

export function resolveCompactionEffort(input: {
  setting: CompactionEffortSetting | undefined;
  sessionThinkingLevel: ReasoningEffort | undefined;
  supportedEfforts: readonly ReasoningEffort[] | undefined;
}): ReasoningEffort {
  const setting = input.setting ?? "inherit";
  if (setting === "off") return "off";
  const requested =
    setting === "inherit" ? (input.sessionThinkingLevel ?? "high") : setting;
  return clampCompactionEffort(requested, input.supportedEfforts);
}

export function supportedEffortsForModel(
  modelId: string,
  config: HarnessConfig,
  catalogModel: CatalogModel | undefined,
): readonly ReasoningEffort[] | undefined {
  return modelReasoningEfforts(config, modelId, catalogModel);
}

function expandModelRefs(
  refs: readonly string[],
  roles: Record<string, string[]>,
  output: string[],
  seenRoles: Set<string>,
  depth = 0,
): void {
  if (depth > 6) return;
  for (const rawRef of refs) {
    const ref = rawRef.trim();
    if (ref.length === 0) continue;
    if (!ref.startsWith("@")) {
      output.push(ref);
      continue;
    }
    const roleName = ref.slice(1).trim();
    if (roleName.length === 0) continue;
    const found = findCaseInsensitive(roles, roleName);
    if (found === undefined) continue;
    const [roleKey, roleRefs] = found;
    if (seenRoles.has(roleKey)) continue;
    seenRoles.add(roleKey);
    expandModelRefs(roleRefs, roles, output, seenRoles, depth + 1);
  }
}

function toRefArray(value: string | readonly string[] | undefined): string[] {
  if (value === undefined) return [];
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length === 0 ? [] : [trimmed];
  }
  return Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : [];
}

export function resolveModelRefs(refs: readonly string[], roles: Record<string, string[]>): string[] {
  const models: string[] = [];
  expandModelRefs(refs, roles, models, new Set());
  return [...new Set(models)];
}

function configuredRoleRefs(config: HarnessConfig, activeModel: string): string[] {
  const explicit: string[] = [];
  const perModel =
    config.compactionModels === undefined
      ? undefined
      : (findCaseInsensitive(config.compactionModels, activeModel)?.[1] ??
        config.compactionModels["*"]);
  explicit.push(...toRefArray(perModel));
  explicit.push(...toRefArray(config.compactionModel));
  return explicit;
}

export function resolveCompactionCandidates(input: {
  activeModel: string;
  config: HarnessConfig;
  catalogModels: readonly CatalogModel[];
  catalogLive: boolean;
}): string[] {
  const { activeModel, config, catalogModels, catalogLive } = input;
  const roles = config.modelRoles ?? {};
  const candidates: string[] = [];
  const seenRoles = new Set<string>();

  const explicit = configuredRoleRefs(config, activeModel);
  if (explicit.length > 0) {
    expandModelRefs(explicit, roles, candidates, seenRoles);
  } else {
    candidates.push(activeModel);
  }

  const orderedRoles: string[] = [];
  for (const role of ROLE_FALLBACK_ORDER) {
    const found = findCaseInsensitive(roles, role);
    if (found !== undefined) orderedRoles.push(found[0]);
  }
  const remainingRoles = Object.keys(roles)
    .filter((role) => !orderedRoles.includes(role))
    .sort((left, right) => left.localeCompare(right));
  orderedRoles.push(...remainingRoles);
  for (const roleKey of orderedRoles) {
    if (seenRoles.has(roleKey)) continue;
    seenRoles.add(roleKey);
    expandModelRefs(roles[roleKey] ?? [], roles, candidates, seenRoles, 1);
  }

  const hasExplicitAllowedModels =
    config.availableModels !== undefined &&
    config.availableModels.some((entry) => entry.trim().length > 0);
  const allowedSet = hasExplicitAllowedModels
    ? new Set([
        ...(activeModel.trim().length > 0 ? [activeModel.trim()] : []),
        ...(config.availableModels ?? []).map((entry) => entry.trim()).filter(Boolean),
      ])
    : undefined;
  const fallbackPool: CatalogModel[] =
    catalogModels.length > 0
      ? [...catalogModels]
      : Object.entries(config.modelCatalog ?? {}).map(([id, meta]) => ({
          id,
          name: meta.name ?? id,
          ...(meta.contextLength === undefined ? {} : { contextLength: meta.contextLength }),
          ...(meta.inputLimit === undefined ? {} : { inputLimit: meta.inputLimit }),
        }));
  const withWindow = fallbackPool.filter(
    (model) =>
      modelInputLimit(model) !== undefined &&
      (allowedSet === undefined || allowedSet.has(model.id)),
  );
  let largest: CatalogModel | undefined;
  for (const model of withWindow) {
    if (largest === undefined || modelInputLimit(model)! > modelInputLimit(largest)!) {
      largest = model;
    }
  }
  if (largest !== undefined) candidates.push(largest.id);

  let unique = [...new Set(candidates.map((candidate) => candidate.trim()).filter(Boolean))];
  if ((catalogLive || hasExplicitAllowedModels) && catalogModels.length > 0) {
    const known = new Set(catalogModels.map((model) => model.id));
    const filtered = unique.filter((candidate) => known.has(candidate));
    if (filtered.length > 0) {
      unique = filtered;
    } else {
      unique = [largest?.id ?? catalogModels[0]!.id];
    }
  } else if (allowedSet !== undefined) {
    const filtered = unique.filter((candidate) => allowedSet.has(candidate));
    if (filtered.length > 0) unique = filtered;
  }
  if (unique.length === 0) unique = [activeModel];
  return unique;
}
