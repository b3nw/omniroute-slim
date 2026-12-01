/**
 * Quota Cache — Domain Layer
 *
 * In-memory cache of provider quota data per connectionId.
 * Populated by:
 *   - Dashboard usage endpoint (GET /api/usage/[connectionId])
 *   - 429 responses marking account as exhausted
 *
 * Background refresh runs every 1 minute:
 *   - Active accounts (quota > 0%): refetch every 5 minutes
 *   - Exhausted accounts: refetch every 5 minutes (or immediately after resetAt passes)
 *
 * @changes
 * - [2026-07-24] [Composer] - Scope Antigravity per-model exhaustion to exact model + family weekly windows
 * - [2026-09-27] - Scope Gemini CLI per-model exhaustion to its shared tier window (pro/flash/flash_lite)
 *
 * @module domain/quotaCache
 */

import { getUsageForProvider } from "@omniroute/open-sse/services/usage.ts";
import { getCachedProviderConnectionById } from "@/lib/db/readCache";
import { resolveProxyForConnection } from "@/lib/db/settings";
import { runWithProxyContext } from "@omniroute/open-sse/utils/proxyFetch.ts";
import { safePercentage } from "@/shared/utils/formatting";
import {
  saveQuotaSnapshot,
  cleanupOldSnapshots,
  getLatestQuotaSnapshotsForConnection,
} from "@/lib/db/quotaSnapshots";
import { recordProviderQuotaResetEventIfChanged } from "@/lib/db/quotaResetEvents";
import {
  CODEX_SPARK_QUOTA_SESSION,
  CODEX_SPARK_QUOTA_WEEKLY,
  getCodexQuotaWindowFilterForModel,
} from "@omniroute/open-sse/config/codexQuotaScopes.ts";
import {
  createCodexAccountPool,
  getCodexChildQuotaHydration,
  resolveCodexAccount,
  type CodexPersistedQuotaState,
} from "@omniroute/open-sse/services/codexAccount/index.ts";
import { isClaudeExtraUsageAllowed } from "@/lib/providers/claudeExtraUsage";
import { selectAntigravityQuotaWindowNames } from "@omniroute/open-sse/services/antigravityQuotaFamily.ts";
import {
  getGeminiCliQuotaTier,
  getGeminiCliTierForQuotaKey,
  isGeminiCliProvider,
} from "@omniroute/open-sse/services/geminiCliQuotaTier.ts";
import { resolveQuotaHealthyScope } from "@omniroute/open-sse/services/quotaHealthyScope.ts";
import {
  hasOnlyInformationalQuotas,
  routingQuotaWindows,
} from "@/shared/utils/informationalQuotaSources";

import {
  EXHAUSTED_MAX_PARK_MS,
  getQuotaCacheState as getState,
  type QuotaCacheEntry,
  type QuotaInfo,
  unmarkQuotaHealthy,
  isQuotaHealthy,
} from "./quotaCacheState";

// #14359 — re-exported so existing callers (chat.ts, tests) keep importing from here.
export { markQuotaHealthy } from "./quotaCacheState";

// ─── Types ──────────────────────────────────────────────────────────────────

interface QuotaWindowStatus {
  remainingPercentage: number;
  usedPercentage: number;
  resetAt: string | null;
  reachedThreshold: boolean;
}

export interface QuotaWindowObservation {
  usedPercentage: number;
  resetAt: string | null;
  observedAt: string | null;
}

// ─── Constants ──────────────────────────────────────────────────────────────

const ACTIVE_TTL_MS = 5 * 60 * 1000; // 5 minutes for active accounts
const EXHAUSTED_TTL_MS = 5 * 60 * 1000; // 5 minutes for 429-sourced entries (no resetAt)
const EXHAUSTED_REFRESH_MS = 5 * 60 * 1000; // 5 minutes: recheck exhausted accounts (aligned with TTL)
const REFRESH_INTERVAL_MS = 60 * 1000; // Background tick every 1 minute
export const DEFAULT_QUOTA_THRESHOLD_PERCENT = 99;

// ─── State ──────────────────────────────────────────────────────────────────
//
// Shared `globalThis` state (#8065) and the #14359 healthy override live in the
// dependency-free leaf `./quotaCacheState` so `open-sse/services/quotaPreflight.ts`
// can read the override without importing this module (see the import note there).

const MAX_CONCURRENT_REFRESHES = 5;

// ─── #14359 park window ─────────────────────────────────────────────────────

// #14359 — cap the park deadline at `anchorMs + EXHAUSTED_MAX_PARK_MS`; unparseable passes through (fixed EXHAUSTED_TTL applies).
function capParkWindow(resetAt: string | null, anchorMs: number): string | null {
  if (!resetAt) return resetAt;
  const ms = parseDate(resetAt);
  if (ms === null) return resetAt;
  if (ms > anchorMs + EXHAUSTED_MAX_PARK_MS) {
    return new Date(anchorMs + EXHAUSTED_MAX_PARK_MS).toISOString();
  }
  return resetAt;
}

// #14359 — keep the prior deadline while the exhausted streak continues, so the quota monitor's rewrites cannot re-anchor the park.
function preserveParkDeadline(
  resetAt: string | null,
  prior: QuotaCacheEntry | null | undefined
): string | null {
  if (prior?.exhausted && prior.nextResetAt) {
    const priorMs = parseDate(prior.nextResetAt);
    if (priorMs !== null && priorMs > Date.now()) return prior.nextResetAt;
  }
  return capParkWindow(resetAt, Date.now());
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function isExhausted(quotas: Record<string, QuotaInfo>): boolean {
  const entries = Object.values(quotas);
  if (entries.length === 0) return false;
  // #10095 — a window whose fraction was never reported by upstream must
  // never single-handedly flip the whole connection to exhausted; treat it
  // as available (mirrors the guard in genericQuotaFetcher.ts).
  return entries.every((q) => q.fractionReported !== false && q.remainingPercentage <= 0);
}

/**
 * T08 — Auto-advance quota window.
 * If we know the window duration, advance past the expired window(s) to
 * avoid blocking requests when the quota reset already happened but the
 * background refresh hasn't run yet.
 */
function advancedWindowResetAt(entry: QuotaCacheEntry, now: number): { exhausted: false } | null {
  if (!entry.nextResetAt) return null;

  const resetMs = parseDate(entry.nextResetAt);
  if (resetMs === null) return null;

  // If the window's resetAt is in the past, the quota has been renewed.
  // Eagerly mark as available so requests don't wait for the 5-min TTL.
  if (resetMs <= now) {
    return { exhausted: false };
  }

  return null;
}

function parseDate(value: string): number | null {
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? null : ms;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

function normalizeWindowKey(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function resolveQuotaWindow(
  quotas: Record<string, QuotaInfo>,
  windowName: string
): QuotaInfo | null {
  const direct = quotas[windowName];
  if (direct) return direct;

  const normalizedTarget = normalizeWindowKey(windowName);
  if (!normalizedTarget) return null;

  const prefixMatches: Array<{ key: string; quota: QuotaInfo }> = [];
  for (const [key, quota] of Object.entries(quotas)) {
    const normalizedKey = normalizeWindowKey(key);
    if (!normalizedKey) continue;
    if (normalizedKey === normalizedTarget) return quota;
    // Support canonical selection of generic windows from labeled windows,
    // e.g. "weekly" from "weekly (7d)" or "session" from "session (5h)".
    if (normalizedKey.startsWith(`${normalizedTarget} `)) {
      prefixMatches.push({ key, quota });
    }
  }

  // Deterministic fallback: choose the lexicographically first matching key.
  if (prefixMatches.length > 0) {
    prefixMatches.sort((a, b) => a.key.localeCompare(b.key));
    return prefixMatches[0].quota;
  }

  return null;
}

function earliestResetAt(quotas: Record<string, QuotaInfo>): string | null {
  let earliest: string | null = null;
  let earliestMs = Infinity;
  for (const q of Object.values(quotas)) {
    if (!q.resetAt) continue;
    const ms = parseDate(q.resetAt);
    if (ms !== null && ms < earliestMs) {
      earliestMs = ms;
      earliest = q.resetAt;
    }
  }
  return earliest;
}

/**
 * #4438 — Decide whether a quota snapshot row is worth persisting.
 *
 * The background refresh ticks every 60s for ALL connections, so idle accounts
 * (whose quota never changes) were generating 400K+ identical snapshot rows/day.
 * Returns true only when this window has no prior cached observation, or when its
 * `remaining_percentage` / `is_exhausted` differs from the last cached entry — so
 * the first observation and every real change persist, but idle no-op refreshes
 * stop writing. Pure (no I/O) for trivial unit testing.
 */
export function quotaSnapshotChanged(
  prior:
    | { quotas?: Record<string, { remainingPercentage: number }>; exhausted?: boolean }
    | null
    | undefined,
  windowKey: string,
  remainingPercentage: number,
  exhausted: boolean
): boolean {
  if (!prior) return true;
  const priorWindow = prior.quotas?.[windowKey];
  if (!priorWindow) return true;
  return (
    priorWindow.remainingPercentage !== remainingPercentage ||
    (prior.exhausted ?? false) !== exhausted
  );
}

function normalizeQuotas(rawQuotas: Record<string, any>): Record<string, QuotaInfo> {
  const result: Record<string, QuotaInfo> = {};
  for (const [key, q] of Object.entries(rawQuotas)) {
    if (q && typeof q === "object") {
      result[key] = {
        remainingPercentage:
          safePercentage(q.remainingPercentage) ??
          (q.total > 0 ? Math.round(((q.total - (q.used || 0)) / q.total) * 100) : 0),
        resetAt: q.resetAt || null,
        // #10095 — thread through the "did upstream actually report this
        // window's fraction" signal (see UsageQuota in usage/quota.ts).
        fractionReported: q.fractionReported === false ? false : undefined,
      };
    }
  }
  return result;
}

// ─── Public API ─────────────────────────────────────────────────────────────

export function __clearForTests() {
  getState().cache.clear();
}

function resolveAntigravityQuotaWindowsForModel(
  quotaNames: string[],
  requestedModel: string
): string[] {
  return selectAntigravityQuotaWindowNames(quotaNames, requestedModel);
}

function isAntigravityQuotaExhausted(
  connectionId: string,
  entry: QuotaCacheEntry,
  requestedModel: string | null
): boolean {
  if (!requestedModel) return entry.exhausted;
  const quotaNames = Object.keys(entry.quotas || {});
  if (quotaNames.length === 0) return entry.exhausted;
  const matchingWindows = resolveAntigravityQuotaWindowsForModel(quotaNames, requestedModel);
  return (
    matchingWindows.length > 0 &&
    matchingWindows.some(
      (windowName) =>
        getQuotaWindowStatus(connectionId, windowName, DEFAULT_QUOTA_THRESHOLD_PERCENT)
          ?.reachedThreshold
    )
  );
}

/**
 * Gemini CLI (Cloud Code PA) shares one daily request pool per model tier, so a
 * request only depends on its own tier's window: an exhausted Pro pool must not
 * block Flash / Flash Lite. When a tier window (canonical or alias) is cached it
 * is authoritative and legacy per-model windows (e.g. a stale pre-upgrade
 * `gemini-2.5-pro` snapshot row) are ignored; legacy windows are only matched
 * exactly when no tier window exists for the requested tier.
 */
export function resolveGeminiCliQuotaWindowsForModel(
  quotaNames: string[],
  requestedModel: string
): string[] {
  const bareModel = requestedModel.trim().replace(/^.*\//, "").toLowerCase();
  const requestedTier = getGeminiCliQuotaTier(bareModel);
  if (requestedTier) {
    const tierWindows = quotaNames.filter(
      (windowName) => getGeminiCliTierForQuotaKey(windowName) === requestedTier
    );
    if (tierWindows.length > 0) return tierWindows;
  }
  return quotaNames.filter(
    (windowName) =>
      !getGeminiCliTierForQuotaKey(windowName) &&
      windowName.replace(/^.*\//, "").toLowerCase() === bareModel
  );
}

/** A single window is exhausted only while its own reset time is still in the future. */
function isGeminiCliWindowExhausted(quota: QuotaInfo | undefined, now: number): boolean {
  if (!quota) return false;
  // #10095 — an unreported fraction is "unknown", never exhaustion.
  if (quota.fractionReported === false) return false;
  if (quota.resetAt) {
    const resetMs = parseDate(quota.resetAt);
    if (resetMs !== null && resetMs <= now) return false;
  }
  const remaining = clampPercent(quota.remainingPercentage);
  return remaining <= 0 || 100 - remaining >= DEFAULT_QUOTA_THRESHOLD_PERCENT;
}

function isGeminiCliQuotaExhausted(
  entry: QuotaCacheEntry,
  requestedModel: string | null,
  now: number
): boolean {
  const quotaNames = Object.keys(entry.quotas || {});
  // No window data (e.g. a 429-sourced mark): fall back to the connection-wide
  // flag, which may self-clear once its reset passes.
  if (quotaNames.length === 0) {
    if (advancedWindowResetAt(entry, now)) {
      entry.exhausted = false;
      return false;
    }
    return isStandardQuotaExhausted(entry, now);
  }

  if (requestedModel?.trim()) {
    const matchingWindows = resolveGeminiCliQuotaWindowsForModel(quotaNames, requestedModel);
    if (matchingWindows.length > 0) {
      return matchingWindows.some((windowName) =>
        isGeminiCliWindowExhausted(entry.quotas[windowName], now)
      );
    }
    // A recognized tier with no cached window of its own is unmeasured, not
    // exhausted — another tier's windows must not block it. Only unknown models
    // fall through to the connection-wide view.
    if (getGeminiCliQuotaTier(requestedModel) !== null) return false;
  }

  // Connection-wide view: exhausted only while EVERY window is still exhausted.
  // One tier resetting early must not unblock the tiers whose reset is later.
  if (!entry.exhausted) return false;
  const stillExhausted = quotaNames.every((windowName) =>
    isGeminiCliWindowExhausted(entry.quotas[windowName], now)
  );
  if (!stillExhausted) entry.exhausted = false;
  return stillExhausted;
}

function remainingPercent(usage: unknown, limit: unknown): number | null {
  const used = Number(usage);
  const total = Number(limit);
  if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) return null;
  return clampPercent(((total - used) / total) * 100);
}

function mergeCodexPersistedQuota(
  entry: QuotaCacheEntry,
  scope: "codex" | "spark",
  quotaState: CodexPersistedQuotaState
): void {
  const sessionKey = scope === "spark" ? CODEX_SPARK_QUOTA_SESSION : "session";
  const weeklyKey = scope === "spark" ? CODEX_SPARK_QUOTA_WEEKLY : "weekly";
  const sessionRemaining = remainingPercent(quotaState.usage5h, quotaState.limit5h);
  const weeklyRemaining = remainingPercent(quotaState.usage7d, quotaState.limit7d);
  if (sessionRemaining !== null) {
    entry.quotas[sessionKey] = {
      remainingPercentage: sessionRemaining,
      resetAt: quotaState.resetAt5h ?? null,
    };
  }
  if (weeklyRemaining !== null) {
    entry.quotas[weeklyKey] = {
      remainingPercentage: weeklyRemaining,
      resetAt: quotaState.resetAt7d ?? null,
    };
  }
}

/** Overlay one Codex child's persisted quota facts into the existing request cache. */
export function hydrateCodexQuotaCacheForRequest(
  connection: {
    id: string;
    provider: string;
    providerSpecificData?: Readonly<Record<string, unknown>> | null;
  },
  requestedModel: string | null
): void {
  if (connection.provider !== "codex" || !requestedModel?.trim()) return;
  const pool = createCodexAccountPool({
    id: connection.id,
    provider: connection.provider,
    providerSpecificData: connection.providerSpecificData ?? {},
  });
  const account = resolveCodexAccount(pool, requestedModel);
  if (account.kind !== "child") return;
  const hydration = getCodexChildQuotaHydration(account);
  if (!hydration.quotaState) return;

  const { cache } = getState();
  const entry = cache.get(connection.id) ||
    hydrateQuotaCacheFromSnapshots(connection.id) || {
      connectionId: connection.id,
      provider: connection.provider,
      quotas: {},
      fetchedAt: Date.now(),
      exhausted: false,
      nextResetAt: null,
    };
  mergeCodexPersistedQuota(entry, hydration.scope, hydration.quotaState);
  let exhaustedResetAt: string | null = null;
  if (hydration.exhaustedWindow) {
    const windowName =
      hydration.scope === "spark"
        ? hydration.exhaustedWindow === "5h"
          ? CODEX_SPARK_QUOTA_SESSION
          : CODEX_SPARK_QUOTA_WEEKLY
        : hydration.exhaustedWindow === "5h"
          ? "session"
          : "weekly";
    const window = entry.quotas[windowName];
    if (window) {
      entry.quotas[windowName] = { ...window, remainingPercentage: 0 };
      exhaustedResetAt = window.resetAt;
    }
  }
  entry.exhausted = isExhausted(entry.quotas);
  if (exhaustedResetAt) entry.nextResetAt = capParkWindow(exhaustedResetAt, Date.now());
  cache.set(connection.id, entry);
}

function isCodexQuotaExhausted(
  connectionId: string,
  entry: QuotaCacheEntry,
  requestedModel: string | null
): boolean {
  if (!requestedModel) return entry.exhausted;
  const quotaNames = Object.keys(entry.quotas || {});
  if (quotaNames.length === 0) return entry.exhausted;
  const filterWindow = getCodexQuotaWindowFilterForModel(requestedModel);
  const scopedWindowNames = quotaNames.filter((windowName) => filterWindow?.(windowName));
  return (
    scopedWindowNames.length > 0 &&
    // Exhaustion is distinct from the operator-configured early quota cutoff.
    scopedWindowNames.every(
      (windowName) => getQuotaWindowStatus(connectionId, windowName, 100)?.reachedThreshold
    )
  );
}

function isStandardQuotaExhausted(entry: QuotaCacheEntry, now: number): boolean {
  if (!entry.exhausted) return false;
  const age = now - entry.fetchedAt;
  if (!entry.nextResetAt && age > EXHAUSTED_TTL_MS) return false;
  return true;
}

export function isQuotaExhaustedForRequest(
  connectionId: string,
  provider: string,
  requestedModel: string | null = null,
  providerSpecificData?: unknown
): boolean {
  // #14359 — a recent successful dispatch stands the predicates down for a park
  // window, but only for the quota bucket that success actually drew from.
  if (isQuotaHealthy(connectionId, resolveQuotaHealthyScope(provider, requestedModel))) {
    return false;
  }
  // #12803 — operator-enabled Claude extra usage is billed past the 5h window; never skip it here.
  if (isClaudeExtraUsageAllowed(provider, providerSpecificData)) return false;
  const entry = getState().cache.get(connectionId) || hydrateQuotaCacheFromSnapshots(connectionId);
  if (!entry) return false;

  const now = Date.now();

  // Gemini CLI tiers reset independently; the connection-wide `nextResetAt`
  // (earliest tier reset) must not clear every tier's exhaustion at once.
  if (isGeminiCliProvider(provider)) {
    return isGeminiCliQuotaExhausted(entry, requestedModel, now);
  }

  const advanced = advancedWindowResetAt(entry, now);
  if (advanced) {
    entry.exhausted = false;
    return false;
  }

  if (provider === "antigravity" || provider === "agy") {
    return isAntigravityQuotaExhausted(connectionId, entry, requestedModel);
  }

  if (provider === "codex") {
    return isCodexQuotaExhausted(connectionId, entry, requestedModel);
  }

  // Standard (non-per-model-quota) providers: check connection-wide aggregate
  return isStandardQuotaExhausted(entry, now);
}

/**
 * Store quota data for a connection (called by usage endpoint and background refresh).
 */
export function setQuotaCache(
  connectionId: string,
  provider: string,
  rawQuotas: Record<string, any>
) {
  // INVARIANT: a Kilo Code / InferX credit balance is informational only —
  // `exhausted` must be structurally unreachable from a credit-balance payload on
  // EVERY cache write path, not just the provider-limits one. A payload carrying
  // only informational credit windows cannot create, refresh, renew or snapshot a
  // routing cache entry: drop it here, before normalizeQuotas()/isExhausted(), so
  // no caller (refreshEntry, providerLimits, or any future consumer) can leak a
  // $0 balance into connection-wide exhaustion. A payload with no usable windows
  // at all keeps its legacy behaviour (writes a non-exhausted entry).
  if (hasOnlyInformationalQuotas(rawQuotas)) return;

  // Same predicate set as providerLimits.ts / saturationSignals.ts, so the paths
  // cannot drift: informational windows are excluded from the exhaustion
  // aggregate AND from the snapshot loop (a persisted 0% credits row would
  // re-hydrate as exhaustion through hydrateQuotaCacheFromSnapshots).
  const routingQuotas = routingQuotaWindows(rawQuotas);

  const quotas = normalizeQuotas(routingQuotas);
  const exhausted = isExhausted(quotas);
  // #4438 — capture the prior entry BEFORE overwriting the cache so we can skip
  // redundant snapshot writes for idle connections whose quota didn't change.
  const prior = getState().cache.get(connectionId);
  const entry: QuotaCacheEntry = {
    connectionId,
    provider,
    quotas,
    fetchedAt: Date.now(),
    exhausted,
    // #14359 — cap the park; keep the prior deadline while the streak continues (monitor rewrites must not extend it).
    nextResetAt: exhausted ? preserveParkDeadline(earliestResetAt(quotas), prior) : null,
  };
  getState().cache.set(connectionId, entry);

  if (entry && routingQuotas) {
    for (const [windowKey, quotaInfo] of Object.entries(routingQuotas)) {
      if (!quotaInfo || typeof quotaInfo !== "object") continue;
      const remainingPercentage =
        safePercentage(quotaInfo.remainingPercentage) ??
        (quotaInfo.total > 0
          ? Math.round(((quotaInfo.total - (quotaInfo.used || 0)) / quotaInfo.total) * 100)
          : 0);
      recordProviderQuotaResetEventIfChanged({
        provider,
        connectionId,
        windowKey,
        currentResetAt: quotaInfo.resetAt ?? null,
        currentRemainingPercentage: remainingPercentage,
        previousObservation: prior?.quotas?.[windowKey]
          ? {
              resetAt: prior.quotas[windowKey].resetAt,
              remainingPercentage: prior.quotas[windowKey].remainingPercentage,
            }
          : null,
      });
      // #5923 (Finding #5) — is_exhausted must reflect THIS window's own remaining
      // percentage, not the connection-wide AND-across-all-windows aggregate
      // (`entry.exhausted`). A connection with one 0% window and other non-zero
      // windows previously never flagged that window's row as exhausted.
      const windowExhausted = remainingPercentage <= 0;
      // #4438 — only persist on the first observation or a real change.
      if (!quotaSnapshotChanged(prior, windowKey, remainingPercentage, windowExhausted)) continue;
      try {
        saveQuotaSnapshot({
          provider,
          connection_id: connectionId,
          window_key: windowKey,
          remaining_percentage: remainingPercentage,
          is_exhausted: windowExhausted ? 1 : 0,
          next_reset_at: quotaInfo.resetAt ?? null,
          window_duration_ms: entry.windowDurationMs ?? null,
          raw_data: null,
        });
      } catch (error) {
        console.error("[quotaCache] Failed to save snapshot:", error);
      }
    }
  }
}

/**
 * Get cached quota entry (returns null if not cached).
 */
export function getQuotaCache(connectionId: string): QuotaCacheEntry | null {
  return getState().cache.get(connectionId) || null;
}

function hydrateQuotaCacheFromSnapshots(connectionId: string): QuotaCacheEntry | null {
  const { cache } = getState();
  if (cache.has(connectionId)) return cache.get(connectionId) || null;

  let snapshots;
  try {
    snapshots = getLatestQuotaSnapshotsForConnection(connectionId);
  } catch {
    return null;
  }
  if (!snapshots.length) return null;

  const quotas: Record<string, QuotaInfo> = {};
  let provider = "";
  let fetchedAt = 0;
  let windowDurationMs: number | null = null;

  for (const snapshot of snapshots) {
    const camelSnapshot = snapshot as unknown as {
      windowKey?: string;
      remainingPercentage?: number | null;
      isExhausted?: number;
      nextResetAt?: string | null;
      windowDurationMs?: number | null;
      createdAt?: string;
    };
    const windowKey = camelSnapshot.windowKey ?? snapshot.window_key;
    if (!windowKey) continue;
    provider = provider || snapshot.provider || "";
    quotas[windowKey] = {
      remainingPercentage: clampPercent(
        Number(camelSnapshot.remainingPercentage ?? snapshot.remaining_percentage ?? 0)
      ),
      resetAt: camelSnapshot.nextResetAt ?? snapshot.next_reset_at ?? null,
    };
    const snapshotWindowDurationMs =
      camelSnapshot.windowDurationMs ?? snapshot.window_duration_ms ?? null;
    if (snapshotWindowDurationMs && snapshotWindowDurationMs > 0) {
      windowDurationMs = snapshotWindowDurationMs;
    }
    const createdAtVal = camelSnapshot.createdAt ?? snapshot.created_at;
    const createdAtMs = createdAtVal ? parseDate(createdAtVal) : null;
    if (createdAtMs !== null) fetchedAt = Math.max(fetchedAt, createdAtMs);
  }

  if (Object.keys(quotas).length === 0) return null;
  const exhausted = isExhausted(quotas);

  const entry: QuotaCacheEntry = {
    connectionId,
    provider,
    quotas,
    fetchedAt: fetchedAt || Date.now(),
    exhausted,
    // #14359 — cap the hydrated park relative to the snapshot's observation time.
    nextResetAt: exhausted ? capParkWindow(earliestResetAt(quotas), fetchedAt || Date.now()) : null,
    windowDurationMs,
  };
  cache.set(connectionId, entry);
  return entry;
}

/**
 * Check if an account's quota is exhausted based on cached data.
 * Returns false if no cache entry exists (unknown = assume available).
 */
export function isAccountQuotaExhausted(connectionId: string): boolean {
  // #14359 — mirror of the request-time predicate: honour the healthy override.
  if (isQuotaHealthy(connectionId)) return false;
  const entry = getState().cache.get(connectionId) || hydrateQuotaCacheFromSnapshots(connectionId);
  if (!entry) return false;
  if (!entry.exhausted) return false;

  const now = Date.now();

  // T08 — Auto window advance: if resetAt is in the past, eagerly treat as not exhausted.
  // This prevents stale exhaustion blocking when background refresh hasn't run yet.
  const advanced = advancedWindowResetAt(entry, now);
  if (advanced) {
    // Optimistically clear the exhausted flag so we unblock requests immediately.
    // The next background refresh will update with the real quota state.
    entry.exhausted = false;
    return false;
  }

  // Exhausted entries without resetAt expire after fixed TTL
  const age = now - entry.fetchedAt;
  if (!entry.nextResetAt && age > EXHAUSTED_TTL_MS) return false;

  return true;
}

/**
 * Return quota window status for a connection (e.g., session/weekly).
 * Returns null when no cache or no window data is available.
 */
export function getQuotaWindowStatus(
  connectionId: string,
  windowName: string,
  thresholdPercent = DEFAULT_QUOTA_THRESHOLD_PERCENT
): QuotaWindowStatus | null {
  const entry = getState().cache.get(connectionId) || hydrateQuotaCacheFromSnapshots(connectionId);
  if (!entry) return null;

  const now = Date.now();

  const window = resolveQuotaWindow(entry.quotas, windowName);
  if (!window) return null;

  const remainingPercentage = clampPercent(window.remainingPercentage);
  const usedPercentage = clampPercent(100 - remainingPercentage);

  let resetAt = window.resetAt || null;
  let windowExpired = false;
  if (resetAt) {
    const resetMs = parseDate(resetAt);
    if (resetMs !== null && resetMs <= now) {
      resetAt = null;
      windowExpired = true;
    }
  }

  return {
    remainingPercentage,
    usedPercentage,
    resetAt,
    // If reset time has already passed, avoid stale cached percentages blocking selection.
    // #10095 — a window whose fraction upstream never reported is "unknown",
    // not "0% remaining"; never let it reach the exhaustion threshold.
    reachedThreshold:
      windowExpired || window.fractionReported === false
        ? false
        : remainingPercentage <= 0
          ? true
          : usedPercentage >= thresholdPercent,
  };
}

/** Return the display-safe observation behind the routing decision for one quota window. */
export function getQuotaWindowObservation(
  connectionId: string,
  windowName: string
): QuotaWindowObservation | null {
  const entry = getState().cache.get(connectionId) || hydrateQuotaCacheFromSnapshots(connectionId);
  if (!entry) return null;

  const window = resolveQuotaWindow(entry.quotas, windowName);
  if (!window || window.fractionReported === false) return null;

  const status = getQuotaWindowStatus(connectionId, windowName);
  if (!status) return null;
  const observedDate = new Date(entry.fetchedAt);

  return {
    usedPercentage: status.usedPercentage,
    resetAt: status.resetAt,
    observedAt: Number.isFinite(observedDate.getTime()) ? observedDate.toISOString() : null,
  };
}

/**
 * Mark an account as quota-exhausted from a 429 response (no quota data available).
 * Uses 5-minute fixed TTL since we don't know the actual resetAt.
 */
export function markAccountExhaustedFrom429(connectionId: string, provider: string) {
  // #14359 — a real upstream 429 is authoritative: drop any healthy override.
  unmarkQuotaHealthy(connectionId);
  getState().cache.set(connectionId, {
    connectionId,
    provider,
    quotas: {},
    fetchedAt: Date.now(),
    exhausted: true,
    nextResetAt: null,
  });
}

// ─── Background Refresh ─────────────────────────────────────────────────────

async function refreshEntry(entry: QuotaCacheEntry) {
  const { cache, refreshingSet } = getState();
  if (refreshingSet.has(entry.connectionId)) return;
  refreshingSet.add(entry.connectionId);

  try {
    const connection = await getCachedProviderConnectionById(entry.connectionId);
    if (!connection || connection.authType !== "oauth" || !connection.isActive) {
      cache.delete(entry.connectionId);
      return;
    }

    const proxyInfo = await resolveProxyForConnection(entry.connectionId);
    const usage = await runWithProxyContext(proxyInfo?.proxy || null, () =>
      getUsageForProvider(connection)
    );

    if (usage?.quotas) {
      setQuotaCache(entry.connectionId, entry.provider, usage.quotas);
    }
  } catch (err) {
    console.warn(
      `[QuotaCache] Refresh failed for ${entry.connectionId.slice(0, 8)}:`,
      (err as any)?.message || err
    );
  } finally {
    refreshingSet.delete(entry.connectionId);
  }
}
// Exposed alongside the pre-existing `__clearForTests()` so the unit suite can
// drive the SAME `refreshEntry` the background ticker uses (quotaCache.ts:854)
// and assert on exported cache state. A test-only re-implementation of the
// refresh path would not prove the shipped path is neutralized, so the alias is
// deliberate; it adds no runtime behaviour and no production caller.
export const __refreshEntryForTests = refreshEntry;

function needsRefresh(entry: QuotaCacheEntry, now: number): boolean {
  const age = now - entry.fetchedAt;
  if (entry.exhausted) {
    if (entry.nextResetAt) {
      const resetMs = parseDate(entry.nextResetAt);
      if (resetMs !== null && resetMs <= now) return true;
    }
    return age >= EXHAUSTED_REFRESH_MS;
  }
  return age >= ACTIVE_TTL_MS;
}

async function backgroundRefreshTick() {
  const state = getState();
  if (state.tickRunning) return;
  state.tickRunning = true;

  try {
    cleanupOldSnapshots();
    const now = Date.now();
    const pending = [...state.cache.values()].filter((e) => needsRefresh(e, now));

    // Refresh in batches to avoid thundering herd
    for (let i = 0; i < pending.length; i += MAX_CONCURRENT_REFRESHES) {
      const batch = pending.slice(i, i + MAX_CONCURRENT_REFRESHES);
      await Promise.allSettled(batch.map(refreshEntry));
    }
  } finally {
    state.tickRunning = false;
  }
}

/**
 * Start the background refresh timer.
 */
export function startBackgroundRefresh() {
  const state = getState();
  if (state.refreshTimer) return;
  state.refreshTimer = setInterval(backgroundRefreshTick, REFRESH_INTERVAL_MS);
  state.refreshTimer?.unref?.();
}

/**
 * Stop the background refresh timer.
 */
export function stopBackgroundRefresh() {
  const state = getState();
  if (state.refreshTimer) {
    clearInterval(state.refreshTimer);
    state.refreshTimer = null;
  }
}

/**
 * Get cache stats (for debugging/dashboard).
 */
export function getQuotaCacheStats() {
  const entries: Array<{
    connectionId: string;
    provider: string;
    exhausted: boolean;
    nextResetAt: string | null;
    ageMs: number;
  }> = [];

  const { cache } = getState();
  for (const entry of cache.values()) {
    entries.push({
      connectionId: entry.connectionId.slice(0, 8) + "...",
      provider: entry.provider,
      exhausted: entry.exhausted,
      nextResetAt: entry.nextResetAt,
      ageMs: Date.now() - entry.fetchedAt,
    });
  }

  return { total: cache.size, entries };
}
