/**
 * Process-wide in-memory counter state for geminiRateLimitTracker.ts (#51), anchored on
 * globalThis so sibling Next.js route chunks share one set of maps, plus its bounds:
 * a cap on tracked (connection, model) keys with stale/unknown/oldest pruning on insert,
 * and a memory-pressure evictor. The SQLite persistence adapter re-hydrates capped-out
 * keys on demand, so dropping them only costs a re-read; keys it cannot restore are only
 * ever dropped once their windows have expired.
 */
import {
  getGlobalSingleton,
  registerMemoryPressureEvictor,
  registerMemoryStoreInspector,
} from "../utils/heapPressure.ts";
import { getPacificDateKey } from "./geminiQuotaSelfHeal.ts";

export interface DailyCount {
  date: string; // Pacific "YYYY-MM-DD"
  count: number;
}

/** Upper bound on distinct (connection, model) keys held in memory. */
export const MAX_TRACKED_GEMINI_KEYS = 512;
const MINUTE_WINDOW_MS = 60_000;
/** Mirrors `DEFAULT_CONNECTION_KEY` in geminiRateLimitTracker.ts. */
const DEFAULT_CONNECTION_KEY = "default";

export const geminiTrackerState = getGlobalSingleton("omniroute.geminiRateLimitTracker", () => ({
  dailyCounts: new Map<string, DailyCount>(),
  dailyTokenCounts: new Map<string, DailyCount>(),
  minuteWindows: new Map<string, number[]>(),
  tokenWindows: new Map<string, number[]>(),
  hydratedKeys: new Set<string>(),
}));

const { dailyCounts, dailyTokenCounts, minuteWindows, tokenWindows, hydratedKeys } =
  geminiTrackerState;

function isTracked(key: string): boolean {
  return (
    dailyCounts.has(key) ||
    dailyTokenCounts.has(key) ||
    minuteWindows.has(key) ||
    tokenWindows.has(key) ||
    hydratedKeys.has(key)
  );
}

function trackedKeys(): Set<string> {
  return new Set([
    ...dailyCounts.keys(),
    ...dailyTokenCounts.keys(),
    ...minuteWindows.keys(),
    ...tokenWindows.keys(),
    ...hydratedKeys,
  ]);
}

function dropKey(key: string): void {
  dailyCounts.delete(key);
  dailyTokenCounts.delete(key);
  minuteWindows.delete(key);
  tokenWindows.delete(key);
  hydratedKeys.delete(key);
}

/**
 * Drop non-today daily entries and fully expired minute windows; then forget the
 * hydration marker of any key left without counters (re-hydrates from SQLite on demand).
 */
export function pruneStaleGeminiCounters(nowMs: number = Date.now()): void {
  const today = getPacificDateKey(nowMs);
  const cutoff = nowMs - MINUTE_WINDOW_MS;
  for (const map of [dailyCounts, dailyTokenCounts]) {
    for (const [key, entry] of map) if (entry.date !== today) map.delete(key);
  }
  // Request windows hold ascending timestamps; token windows are flat [ts, tokens, ...].
  for (const [key, ts] of minuteWindows) {
    if (!ts.length || ts[ts.length - 1] < cutoff) minuteWindows.delete(key);
  }
  for (const [key, flat] of tokenWindows) {
    if (flat.length < 2 || flat[flat.length - 2] < cutoff) tokenWindows.delete(key);
  }
  for (const key of hydratedKeys) {
    if (!dailyCounts.has(key) && !dailyTokenCounts.has(key)) {
      if (!minuteWindows.has(key) && !tokenWindows.has(key)) hydratedKeys.delete(key);
    }
  }
}

/**
 * Whether SQLite can rebuild `compositeKey`'s counters after it is dropped. Mirrors the
 * tracker's `ensureHydrated` / `persistCounterDelta` guards: the "default" connection key
 * (no connectionId) is never hydrated from or written to SQLite, and nothing is without an
 * adapter. Such a key's live counters exist only here.
 */
function isRestorableKey(compositeKey: string, persisted: boolean): boolean {
  return persisted && !compositeKey.startsWith(`${DEFAULT_CONNECTION_KEY}\0`);
}

/**
 * Make room before `compositeKey` (`${connKey}\0${modelKey}`) is minted: at the cap,
 * prune stale counters, then SQLite-restorable keys for models outside the static
 * registry, then the oldest restorable keys. Already-tracked keys are never pruned on
 * their own access. A non-restorable key still in an active window is never capped out
 * (#51 r2): dropping it would read zero usage and re-admit an exhausted quota before its
 * reset, so those keys are bounded by window expiry instead.
 * @param persisted - Whether the calling tracker has a SQLite persistence adapter.
 */
export function admitGeminiTrackerKey(
  compositeKey: string,
  isKnownModelKey: (modelKey: string) => boolean,
  persisted: boolean
): void {
  if (isTracked(compositeKey)) return;
  const sizeUpperBound =
    dailyCounts.size + dailyTokenCounts.size + minuteWindows.size + tokenWindows.size;
  if (sizeUpperBound + hydratedKeys.size < MAX_TRACKED_GEMINI_KEYS) return;
  let keys = trackedKeys();
  if (keys.size < MAX_TRACKED_GEMINI_KEYS) return;
  pruneStaleGeminiCounters();
  keys = trackedKeys();
  const restorable = [...keys].filter((key) => isRestorableKey(key, persisted));
  const byPriority = restorable.sort(
    (a, b) =>
      Number(isKnownModelKey(a.slice(a.indexOf("\0") + 1))) -
      Number(isKnownModelKey(b.slice(b.indexOf("\0") + 1)))
  );
  for (const key of byPriority) {
    if (keys.size < MAX_TRACKED_GEMINI_KEYS) break;
    dropKey(key);
    keys.delete(key);
  }
}

registerMemoryPressureEvictor("quota.geminiRateLimitTracker", () => pruneStaleGeminiCounters());
registerMemoryStoreInspector("quota.geminiRateLimitTracker", () => ({
  entries: trackedKeys().size,
  cap: MAX_TRACKED_GEMINI_KEYS,
}));
