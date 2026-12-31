import { abortError } from "../../abort.js";

export const DEFAULT_DDG_MIN_INTERVAL_MS = 1_500;
export const DEFAULT_DDG_COOLDOWN_MS = 3_000;
export const DEFAULT_DDG_MAX_COOLDOWN_MS = 60_000;

export class SearchRateLimitError extends Error {
  override readonly name = "SearchRateLimitError";
  constructor(
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

export class DuckDuckGoCooldownError extends Error {
  override readonly name = "DuckDuckGoCooldownError";
  constructor(readonly remainingMs: number) {
    const seconds = Math.max(1, Math.ceil(remainingMs / 1000));
    super(`DuckDuckGo is temporarily rate-limited (cooling down for ${seconds}s).`);
  }
}

export interface DuckDuckGoGuardConfig {
  minIntervalMs?: number;
  baseCooldownMs?: number;
  maxCooldownMs?: number;
  now?: () => number;
}

interface GuardState {
  minIntervalMs: number;
  baseCooldownMs: number;
  maxCooldownMs: number;
  now: () => number;
  inFlight: boolean;
  waiters: Array<() => void>;
  lastRequestFinishedAt: number;
  cooldownUntil: number;
  consecutiveBlocks: number;
}

const state: GuardState = {
  minIntervalMs: DEFAULT_DDG_MIN_INTERVAL_MS,
  baseCooldownMs: DEFAULT_DDG_COOLDOWN_MS,
  maxCooldownMs: DEFAULT_DDG_MAX_COOLDOWN_MS,
  now: () => Date.now(),
  inFlight: false,
  waiters: [],
  lastRequestFinishedAt: 0,
  cooldownUntil: 0,
  consecutiveBlocks: 0,
};

export function resetDuckDuckGoGuard(config?: DuckDuckGoGuardConfig): void {
  state.minIntervalMs = config?.minIntervalMs ?? DEFAULT_DDG_MIN_INTERVAL_MS;
  state.baseCooldownMs = config?.baseCooldownMs ?? DEFAULT_DDG_COOLDOWN_MS;
  state.maxCooldownMs = config?.maxCooldownMs ?? DEFAULT_DDG_MAX_COOLDOWN_MS;
  state.now = config?.now ?? (() => Date.now());
  state.inFlight = false;
  state.waiters.length = 0;
  state.lastRequestFinishedAt = 0;
  state.cooldownUntil = 0;
  state.consecutiveBlocks = 0;
}

export function getDuckDuckGoCooldownRemainingMs(): number {
  return Math.max(0, state.cooldownUntil - state.now());
}

export function parseRetryAfterMs(raw: string, nowMs = Date.now()): number | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (/^\d+$/u.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - nowMs);
  }
  return undefined;
}

function sleepWithSignalAndDeadline(
  delayMs: number,
  signal: AbortSignal,
  deadlineMs: number,
  timeoutMs: number,
): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError());
  const remaining = deadlineMs - state.now();
  if (remaining <= 0) {
    return Promise.reject(new Error(`Web request timed out after ${timeoutMs} ms.`));
  }
  const boundedDelay = Math.min(delayMs, remaining);
  const willTimeOut = delayMs >= remaining;
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(abortError());
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      if (willTimeOut) {
        reject(new Error(`Web request timed out after ${timeoutMs} ms.`));
      } else {
        resolve();
      }
    }, Math.max(0, boundedDelay));
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function acquireSlot(
  signal: AbortSignal,
  deadlineMs: number,
  timeoutMs: number,
): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError());
  if (!state.inFlight) {
    state.inFlight = true;
    return Promise.resolve();
  }
  const remaining = deadlineMs - state.now();
  if (remaining <= 0) {
    return Promise.reject(new Error(`Web request timed out after ${timeoutMs} ms.`));
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const removeWaiter = (): void => {
      const idx = state.waiters.indexOf(wake);
      if (idx !== -1) state.waiters.splice(idx, 1);
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    const wake = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      removeWaiter();
      cleanup();
      reject(abortError());
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      removeWaiter();
      cleanup();
      reject(new Error(`Web request timed out after ${timeoutMs} ms.`));
    }, Math.max(0, remaining));
    state.waiters.push(wake);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function releaseSlot(): void {
  const next = state.waiters.shift();
  if (next !== undefined) {
    next();
  } else {
    state.inFlight = false;
  }
}

export async function runWithDuckDuckGoGuard<T>(
  signal: AbortSignal,
  timeoutMs: number,
  fn: (remainingTimeoutMs: number) => Promise<T>,
): Promise<T> {
  if (signal.aborted) throw abortError();
  const initialCooldown = getDuckDuckGoCooldownRemainingMs();
  if (initialCooldown > 0) {
    throw new DuckDuckGoCooldownError(initialCooldown);
  }

  const deadlineMs = state.now() + timeoutMs;
  await acquireSlot(signal, deadlineMs, timeoutMs);
  try {
    if (signal.aborted) throw abortError();
    const activeCooldown = getDuckDuckGoCooldownRemainingMs();
    if (activeCooldown > 0) {
      throw new DuckDuckGoCooldownError(activeCooldown);
    }

    if (state.lastRequestFinishedAt > 0 && state.minIntervalMs > 0) {
      const elapsed = state.now() - state.lastRequestFinishedAt;
      const waitMs = state.minIntervalMs - elapsed;
      if (waitMs > 0) {
        await sleepWithSignalAndDeadline(waitMs, signal, deadlineMs, timeoutMs);
        if (signal.aborted) throw abortError();
        const postWaitCooldown = getDuckDuckGoCooldownRemainingMs();
        if (postWaitCooldown > 0) {
          throw new DuckDuckGoCooldownError(postWaitCooldown);
        }
      }
    }

    const remainingTimeoutMs = deadlineMs - state.now();
    if (remainingTimeoutMs <= 0) {
      throw new Error(`Web request timed out after ${timeoutMs} ms.`);
    }

    try {
      const result = await fn(remainingTimeoutMs);
      state.lastRequestFinishedAt = state.now();
      state.consecutiveBlocks = 0;
      state.cooldownUntil = 0;
      return result;
    } catch (error) {
      state.lastRequestFinishedAt = state.now();
      if (error instanceof SearchRateLimitError) {
        state.consecutiveBlocks += 1;
        const exponent = Math.min(state.consecutiveBlocks - 1, 10);
        const backoffMs = Math.min(
          state.maxCooldownMs,
          state.baseCooldownMs * 2 ** exponent,
        );
        const cooldownMs =
          error.retryAfterMs !== undefined
            ? Math.min(state.maxCooldownMs, Math.max(backoffMs, error.retryAfterMs))
            : backoffMs;
        state.cooldownUntil = state.now() + cooldownMs;
      }
      throw error;
    }
  } finally {
    releaseSlot();
  }
}
