import * as NodeCrypto from "node:crypto";
import { ARRAY_FIELDS, type ArrayField, type ArrayFingerprints, type ArrayFingerprintSnapshots, type JournalArrayPatch, type JournalRecord, type PrimitiveItemSnapshot, type StoredSession } from "./types.js";
import { eventHasMedia, metaFromSession } from "./validation.js";

export class LargeStringFingerprintCache {
  private readonly entries = new Map<string, { fingerprint?: string; attachment?: { hash: string; bytes: number } }>();
  private chars = 0;
  private readonly maxChars = 192 * 1024 * 1024;

  clear(): void {
    this.entries.clear();
    this.chars = 0;
  }

  private get(value: string): { fingerprint?: string; attachment?: { hash: string; bytes: number } } | undefined {
    const cached = this.entries.get(value);
    if (cached !== undefined) {
      this.entries.delete(value);
      this.entries.set(value, cached);
    }
    return cached;
  }

  private put(value: string, entry: { fingerprint?: string; attachment?: { hash: string; bytes: number } }): void {
    if (value.length < 65_536 || value.length > this.maxChars) return;
    if (this.entries.has(value)) {
      this.entries.delete(value);
      this.entries.set(value, entry);
      return;
    }
    if (value.length <= this.maxChars) {
      while (this.chars + value.length > this.maxChars) {
        const oldest = this.entries.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        this.entries.delete(oldest);
        this.chars -= oldest.length;
      }
      this.entries.set(value, entry);
      this.chars += value.length;
    }
  }

  attachment(value: string): { hash: string; bytes: number } | undefined {
    return this.get(value)?.attachment;
  }

  rememberAttachment(value: string, hash: string, bytes: number): void {
    const entry = this.get(value) ?? {};
    entry.attachment = { hash, bytes };
    this.put(value, entry);
  }

  fingerprint(value: string): string {
    const entry = this.get(value) ?? {};
    if (entry.fingerprint !== undefined) return entry.fingerprint;
    // UTF-16 preserves distinct unpaired surrogates in JSON strings.
    const hash = NodeCrypto.createHash("sha256").update(value, "utf16le").digest("hex");
    entry.fingerprint = hash;
    this.put(value, entry);
    return hash;
  }
}

function likelyHasLargeString(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return typeof value === "string" && value.length >= 65_536;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.content === "string" && record.content.length >= 65_536) return true;
  if (Array.isArray(record.content)) {
    for (const part of record.content) {
      if (part !== null && typeof part === "object") {
        const p = part as Record<string, unknown>;
        if ((typeof p.data === "string" && p.data.length >= 65_536) || (typeof p.text === "string" && p.text.length >= 65_536)) {
          return true;
        }
      }
    }
  }
  if (typeof record.text === "string" && record.text.length >= 65_536) return true;
  if (Array.isArray(record.parts)) {
    for (const part of record.parts) {
      if (part !== null && typeof part === "object") {
        const p = part as Record<string, unknown>;
        if ((typeof p.data === "string" && p.data.length >= 65_536) || (typeof p.text === "string" && p.text.length >= 65_536)) {
          return true;
        }
      }
    }
  }
  if (record.event !== undefined) return eventHasMedia(record.event);
  return false;
}

function itemFingerprint(value: unknown, largeStrings: LargeStringFingerprintCache): string {
  let serialized: string;
  try {
    if (!likelyHasLargeString(value)) {
      const fast = JSON.stringify(value);
      if (fast !== undefined && fast.length < 65_536) {
        return NodeCrypto.createHash("sha256").update("f:").update(fast).digest("hex");
      }
    }
    serialized = "l:" + (JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item !== "string") return item;
      // Tag every string so a literal value cannot impersonate a long-string digest.
      return item.length < 65_536
        ? `s:${item}`
        : `h:${item.length}:${largeStrings.fingerprint(item)}`;
    }) ?? String(value));
  } catch {
    serialized = `e:${String(value)}`;
  }
  return NodeCrypto.createHash("sha256").update(serialized).digest("hex");
}

function makePrimitiveSnapshot(value: unknown, fingerprint: string): PrimitiveItemSnapshot | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.role === "string" &&
    (record.content === null || typeof record.content === "string") &&
    record.tool_calls === undefined &&
    record.reasoning_items === undefined &&
    record.loadedInstructionPaths === undefined &&
    record.removedInstructionPaths === undefined &&
    record.discoveredSkillPaths === undefined &&
    record.instructionUpdate === undefined &&
    record.skillOutputLength === undefined &&
    (record.tool_call_id === undefined || typeof record.tool_call_id === "string") &&
    (record.origin === undefined || typeof record.origin === "string")
  ) {
    const keys = Object.keys(record);
    let expected = 2;
    if (record.tool_call_id !== undefined) expected += 1;
    if (record.origin !== undefined) expected += 1;
    if (keys.length === expected) {
      return {
        kind: "message",
        keyCount: keys.length,
        a: record.role,
        b: record.content,
        c: record.tool_call_id,
        d: record.origin,
        e: undefined,
        fingerprint,
      };
    }
  }
  if (
    typeof record.id === "string" &&
    typeof record.role === "string" &&
    typeof record.text === "string" &&
    record.parts === undefined
  ) {
    const keys = Object.keys(record);
    if (record.event === undefined && keys.length === 3) {
      return {
        kind: "transcript",
        keyCount: 3,
        a: record.id,
        b: record.role,
        c: record.text,
        d: undefined,
        e: undefined,
        fingerprint,
      };
    }
    if (
      keys.length === 4 &&
      record.role === "event" &&
      record.event !== null &&
      typeof record.event === "object" &&
      !Array.isArray(record.event)
    ) {
      const ev = record.event as Record<string, unknown>;
      if (
        (ev.type === "message_delta" || ev.type === "thought_delta") &&
        typeof ev.messageId === "string" &&
        typeof ev.text === "string" &&
        Object.keys(ev).length === 3
      ) {
        return {
          kind: "delta_event",
          keyCount: 4,
          a: record.id,
          b: record.text,
          c: ev.type,
          d: ev.messageId,
          e: ev.text,
          fingerprint,
        };
      }
    }
  }
  return undefined;
}

function matchesPrimitiveSnapshot(value: unknown, snapshot: PrimitiveItemSnapshot | undefined): boolean {
  if (snapshot === undefined || value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== snapshot.keyCount) return false;
  if (snapshot.kind === "message") {
    return (
      record.role === snapshot.a &&
      record.content === snapshot.b &&
      record.tool_call_id === snapshot.c &&
      record.origin === snapshot.d &&
      record.tool_calls === undefined &&
      record.reasoning_items === undefined &&
      record.loadedInstructionPaths === undefined &&
      record.removedInstructionPaths === undefined &&
      record.discoveredSkillPaths === undefined &&
      record.instructionUpdate === undefined &&
      record.skillOutputLength === undefined
    );
  }
  if (snapshot.kind === "transcript") {
    return (
      record.id === snapshot.a &&
      record.role === snapshot.b &&
      record.text === snapshot.c &&
      record.parts === undefined &&
      record.event === undefined
    );
  }
  if (
    record.id !== snapshot.a ||
    record.role !== "event" ||
    record.text !== snapshot.b ||
    record.parts !== undefined ||
    record.event === null ||
    typeof record.event !== "object" ||
    Array.isArray(record.event)
  ) {
    return false;
  }
  const ev = record.event as Record<string, unknown>;
  return (
    Object.keys(ev).length === 3 &&
    ev.type === snapshot.c &&
    ev.messageId === snapshot.d &&
    ev.text === snapshot.e
  );
}

// Tool events (including forwarded subagent events) hold most of a long transcript's bytes. They
// are cloned when recorded and replaced, never edited, so a fingerprint stays valid for as long as
// the entry object exists.
const toolEventFingerprints = new WeakMap<object, string>();

function isToolEvent(item: unknown): item is object {
  if (item === null || typeof item !== "object") return false;
  const type = (item as { event?: { type?: unknown } }).event?.type;
  return type === "tool_call" || type === "tool_call_update" || type === "subagent_event";
}

function fingerprintsFor(
  items: readonly unknown[],
  largeStrings: LargeStringFingerprintCache,
  previousSnapshots?: readonly (PrimitiveItemSnapshot | undefined)[],
): { fingerprints: string[]; snapshots: Array<PrimitiveItemSnapshot | undefined> } {
  const fingerprints = new Array<string>(items.length);
  const snapshots = new Array<PrimitiveItemSnapshot | undefined>(items.length);
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    const previous = previousSnapshots?.[index];
    if (matchesPrimitiveSnapshot(item, previous)) {
      fingerprints[index] = previous!.fingerprint;
      snapshots[index] = previous;
    } else if (isToolEvent(item)) {
      let fingerprint = toolEventFingerprints.get(item);
      if (fingerprint === undefined) {
        fingerprint = itemFingerprint(item, largeStrings);
        toolEventFingerprints.set(item, fingerprint);
      }
      fingerprints[index] = fingerprint;
    } else {
      const fingerprint = itemFingerprint(item, largeStrings);
      fingerprints[index] = fingerprint;
      snapshots[index] = makePrimitiveSnapshot(item, fingerprint);
    }
  }
  return { fingerprints, snapshots };
}

export function computeFingerprints(
  session: StoredSession,
  largeStrings: LargeStringFingerprintCache,
  previousSnapshots?: ArrayFingerprintSnapshots,
): ArrayFingerprints {
  const messages = fingerprintsFor(session.messages, largeStrings, previousSnapshots?.messages);
  const archivedMessages = fingerprintsFor(
    session.archivedMessages ?? [],
    largeStrings,
    previousSnapshots?.archivedMessages,
  );
  const transcript = fingerprintsFor(session.transcript, largeStrings, previousSnapshots?.transcript);
  return {
    messages: messages.fingerprints,
    archivedMessages: archivedMessages.fingerprints,
    transcript: transcript.fingerprints,
    snapshots: {
      messages: messages.snapshots,
      archivedMessages: archivedMessages.snapshots,
      transcript: transcript.snapshots,
    },
  };
}

function commonPrefixSuffix(
  previousFingerprints: readonly string[],
  pattern: readonly string[],
): number {
  const patternLength = pattern.length;
  if (patternLength === 0 || previousFingerprints.length === 0) return 0;
  const prefixTable = new Array<number>(patternLength).fill(0);
  for (let index = 1; index < patternLength; index++) {
    let matched = prefixTable[index - 1]!;
    while (matched > 0 && pattern[index] !== pattern[matched]) {
      matched = prefixTable[matched - 1]!;
    }
    if (pattern[index] === pattern[matched]) matched += 1;
    prefixTable[index] = matched;
  }
  let matched = 0;
  let fullMatchAtEnd = false;
  for (let index = 0; index < previousFingerprints.length; index++) {
    const token = previousFingerprints[index]!;
    while (matched > 0 && pattern[matched] !== token) {
      matched = prefixTable[matched - 1]!;
    }
    if (pattern[matched] === token) matched += 1;
    if (matched === patternLength) {
      if (index === previousFingerprints.length - 1) fullMatchAtEnd = true;
      matched = prefixTable[matched - 1]!;
    }
  }
  return fullMatchAtEnd ? patternLength : matched;
}

function buildArrayPatch(
  previousFingerprints: readonly string[],
  nextItems: readonly unknown[],
  nextFingerprints: readonly string[],
): JournalArrayPatch | undefined {
  const previousLength = previousFingerprints.length;
  const nextLength = nextFingerprints.length;
  if (previousLength === 0 && nextLength === 0) return undefined;
  if (nextLength >= previousLength) {
    let same = 0;
    while (same < previousLength && previousFingerprints[same] === nextFingerprints[same]) same += 1;
    if (same === previousLength) {
      if (nextLength === previousLength) return undefined;
      return { append: nextItems.slice(previousLength).map((item) => item) };
    }
    // A reply that is still being written, or parallel tools that finish out of order, change only the last items.
    if (same * 2 >= previousLength) {
      return { keepFront: same, append: nextItems.slice(same).map((item) => item) };
    }
  }
  const remaining = Math.min(
  commonPrefixSuffix(previousFingerprints, nextFingerprints),
    previousLength - 1,
  );
  if (remaining > 0) {
    const patch: JournalArrayPatch = { dropFront: previousLength - remaining };
    if (nextLength > remaining) {
      patch.append = nextItems.slice(remaining).map((item) => item);
    }
    return patch;
  }
  return { replace: nextItems.map((item) => item) };
}

export function buildJournalRecord(
  previousMeta: Record<string, unknown>,
  previousFingerprints: ArrayFingerprints,
  nextState: StoredSession,
  nextFingerprints: ArrayFingerprints,
): Omit<JournalRecord, "v" | "g"> | undefined {
  const nextMeta = metaFromSession(nextState);
  const meta: Record<string, unknown> = {};
  const removed: string[] = [];
  const metaKeys = new Set([...Object.keys(previousMeta), ...Object.keys(nextMeta)]);
  for (const key of metaKeys) {
    const hasPrevious = Object.hasOwn(previousMeta, key);
    const hasNext = Object.hasOwn(nextMeta, key);
    if (hasNext && (!hasPrevious || previousMeta[key] !== nextMeta[key])) {
      const previousValue = previousMeta[key];
      const nextValue = nextMeta[key];
      let equal = false;
      try {
        equal = JSON.stringify(previousValue) === JSON.stringify(nextValue);
      } catch {
        equal = false;
      }
      if (!equal) meta[key] = nextValue;
    } else if (hasPrevious && !hasNext) {
      removed.push(key);
    }
  }
  const arrays: Partial<Record<ArrayField, JournalArrayPatch>> = {};
  for (const field of ARRAY_FIELDS) {
    const nextItems =
      field === "messages"
        ? nextState.messages
        : field === "transcript"
          ? nextState.transcript
          : (nextState.archivedMessages ?? []);
    const patch = buildArrayPatch(
      previousFingerprints[field],
      nextItems,
      nextFingerprints[field],
    );
    if (patch !== undefined) arrays[field] = patch;
  }
  const result: Omit<JournalRecord, "v" | "g"> = {};
  if (Object.keys(meta).length > 0) result.meta = meta;
  if (removed.length > 0) result.removed = removed;
  if (Object.keys(arrays).length > 0) result.arrays = arrays;
  if (result.meta === undefined && result.removed === undefined && result.arrays === undefined) {
    return undefined;
  }
  return result;
}

export function applyJournalRecord(state: StoredSession, record: JournalRecord): void {
  const asRecord = state as unknown as Record<string, unknown>;
  if (record.meta !== undefined) {
    for (const [key, value] of Object.entries(record.meta)) {
      asRecord[key] = value;
    }
  }
  if (record.removed !== undefined) {
    for (const key of record.removed) delete asRecord[key];
  }
  if (record.arrays === undefined) return;
  for (const field of ARRAY_FIELDS) {
    const patch = record.arrays[field];
    if (patch === undefined) continue;
    if (patch.replace !== undefined) {
      asRecord[field] = patch.replace.map((item) => item);
      continue;
    }
    let items: unknown[] =
      field === "messages"
        ? [...state.messages]
        : field === "transcript"
          ? [...state.transcript]
          : [...(state.archivedMessages ?? [])];
    if (patch.keepFront !== undefined) {
      items = items.slice(0, patch.keepFront);
    } else if (patch.dropFront !== undefined && patch.dropFront > 0) {
      items = items.slice(patch.dropFront);
    }
    if (patch.append !== undefined) {
      items = [...items, ...patch.append];
    }
    asRecord[field] = items;
  }
}
